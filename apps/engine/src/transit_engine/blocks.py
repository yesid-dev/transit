"""Block and vehicle shift explorer over clean Parquet (with v13 block_id support)."""

from __future__ import annotations

from collections import defaultdict, deque
from datetime import date
from time import perf_counter
from typing import Any

import duckdb

from transit_engine.cancellation import check_query
from transit_engine.cities import public_declaration, service_query
from transit_engine.clean_manifest import (
    BLOCK_ID_VERSION,
    SCHEDULED_STOP_TIMES,
    STOP_EVENTS,
    TRIP_DAYS,
)
from transit_engine.measures.model import (
    STATES,
    VEHICLE_NUMBER_COLUMN,
    Language,
    Text,
    format_gtfs_time,
    render_csv,
)
from transit_engine.series import DAY_TYPES
from transit_engine.store import CITY, ProbeSession, Store
from transit_engine.vehicle_labels import load_vehicle_labels

BLOCKS_METHOD_VERSION = "blocks-v1"
MAX_BFS_HOPS = 4
MAX_GRAPH_NODES = 24
MAX_LINE_CANDIDATES = 150
_REQUIRED_TABLES = (TRIP_DAYS, SCHEDULED_STOP_TIMES, STOP_EVENTS)

_TRIP_STATE_LABELS: dict[str, Text] = {
    "ran": Text("Ran", "Effectué"),
    "cancelled": Text("Cancelled", "Annulé"),
    "missing": Text("Missing", "Manquant"),
    "unconfirmed": Text("Unconfirmed", "Non confirmé"),
    "not_measured": Text("Not measured", "Non mesuré"),
    "added": Text("Added", "Ajouté"),
}

_REASON_LABELS: dict[str, Text] = {
    "requires_v13": Text(
        "Block IDs are not stored for this service date",
        "Les identifiants de bloc ne sont pas enregistrés pour cette date de service",
    ),
    "blocks_not_published": Text(
        "This agency did not publish GTFS block IDs on this service date",
        "Cette société de transport n’a pas publié d’identifiants de bloc GTFS "
        "à cette date de service",
    ),
    "entity_not_found": Text(
        "No trips matched this block or vehicle on this service date",
        "Aucun trajet ne correspond à ce bloc ou véhicule à cette date de service",
    ),
    "no_manifest": Text("Service date not built yet", "Date de service pas encore construite"),
    "invalid_manifest": Text("Receipt unreadable", "Reçu illisible"),
    "file_missing": Text("Clean table missing", "Table propre manquante"),
    "size_mismatch": Text("Clean table incomplete", "Table propre incomplète"),
    "no_raw_captures": Text("No raw live data archived", "Aucune donnée brute en direct archivée"),
    "no_schedule_edition": Text("No GTFS timetable archived", "Aucun horaire GTFS archivé"),
    "schedule_archive_unreadable": Text(
        "Archived GTFS timetable unreadable", "Horaire GTFS archivé illisible"
    ),
}

_SHIFT_CSV_COLUMNS = {
    "block_id": Text("Block", "Bloc"),
    "vehicle_id": Text("Vehicle ID", "Identifiant du véhicule"),
    **VEHICLE_NUMBER_COLUMN,
    "route_id": Text("Line", "Ligne"),
    "direction_id": Text("Direction", "Direction"),
    "trip_id": Text("Trip", "Trajet"),
    "scheduled_start": Text("Scheduled start", "Départ prévu"),
    "scheduled_end": Text("Scheduled end", "Fin prévue"),
    "state": Text("State", "État"),
    "first_delay_seconds": Text("Start delay (s)", "Retard au départ (s)"),
    "last_delay_seconds": Text("End delay (s)", "Retard à la fin (s)"),
    "scheduled_layover_seconds": Text("Scheduled layover (s)", "Battement prévu (s)"),
    "vehicle_swap": Text("Vehicle swap", "Changement de véhicule"),
}

_CANDIDATE_CSV_COLUMNS = {
    "kind": Text("Kind", "Type"),
    "id": Text("Block or vehicle", "Bloc ou véhicule"),
    **VEHICLE_NUMBER_COLUMN,
    "trip_count": Text("Trips", "Trajets"),
    "ran_count": Text("Ran", "Effectués"),
    "cancelled_count": Text("Cancelled", "Annulés"),
    "missing_count": Text("Missing", "Manquants"),
    "first_departure": Text("First departure", "Premier départ"),
    "last_departure": Text("Last departure", "Dernier départ"),
    "routes": Text("Lines worked", "Lignes desservies"),
}

_UNMEASURED_CSV_COLUMNS = {
    "city": Text("City", "Ville"),
    "service_date": Text("Service date", "Date de service"),
    "state": Text("State", "État"),
    "reason": Text("Reason", "Raison"),
}


def _day_type(day: date) -> str:
    return DAY_TYPES[day.weekday()]


def _probe_day(
    store: Store,
    session: ProbeSession | duckdb.DuckDBPyConnection | None,
    city: str,
    version: str,
    day: date,
) -> tuple[dict[str, Any], dict[str, str] | None]:
    inspection = store.inspect_day(session, city, day, _REQUIRED_TABLES, version=version)
    base: dict[str, Any] = {
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "cleaning_version": version,
        "status": inspection.status,
        "reason": inspection.reason,
    }
    if inspection.status != "present":
        return base, None
    assert inspection.data_directory is not None
    paths = {table: f"{inspection.data_directory}/{table}" for table in _REQUIRED_TABLES}
    return base, paths


def _empty_answer(
    *,
    city: str,
    day: date,
    mode: str,
    query_value: str,
    version: str,
    state: str,
    block_tracking: str,
    reason: str | None,
    day_info: dict[str, Any],
    days_pending: int,
    started: float,
) -> dict[str, Any]:
    return {
        "city": city,
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "mode": mode,
        "query": query_value,
        "state": state,
        "state_text": STATES[state]._asdict(),
        "block_tracking": block_tracking,
        "reason": reason,
        "day": day_info,
        "summary": None,
        "blocks": [],
        "vehicles": [],
        "trips": [],
        "candidates": [],
        "evidence": {
            "cleaning_version": version,
            "method_version": BLOCKS_METHOD_VERSION,
            "days_pending": days_pending,
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


def _load_trip_days(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    trip_days_path: str,
    city: str,
    version: str,
    day: date,
    *,
    has_block_column: bool,
) -> list[dict[str, Any]]:
    """Read lightweight trip_days rows first so graph expansion avoids scanning stop_events."""
    check_query()
    block_expr = "block_id" if has_block_column else "NULL::VARCHAR"
    trip_scan = store.scan(trip_days_path, city=city, version=version, day=day)
    rows = conn.execute(
        f"""
        SELECT
            trip_id,
            route_id,
            direction_id,
            {block_expr} AS block_id,
            vehicle_id,
            state,
            state_reason,
            route_has_live_data,
            CASE WHEN scheduled_start_utc IS NOT NULL THEN epoch(scheduled_start_utc) END
        {trip_scan.from_where}
            AND state <> 'added'
        """,
        [*trip_scan.params],
    ).fetchall()
    trips: list[dict[str, Any]] = []
    for (
        trip_id,
        route_id,
        direction_id,
        block_id,
        vehicle_id,
        state,
        state_reason,
        route_has_live_data,
        start_ts,
    ) in rows:
        clean_block = str(block_id).strip() if block_id is not None else None
        clean_vehicle = str(vehicle_id).strip() if vehicle_id is not None else None
        trips.append(
            {
                "trip_id": str(trip_id),
                "route_id": str(route_id) if route_id is not None else None,
                "direction_id": int(direction_id) if direction_id is not None else None,
                "block_id": clean_block or None,
                "vehicle_id": clean_vehicle or None,
                "state": str(state),
                "state_reason": str(state_reason) if state_reason is not None else None,
                "route_has_live_data": bool(route_has_live_data),
                "_start_ts": float(start_ts) if start_ts is not None else None,
                "scheduled_start_seconds": None,
                "scheduled_end_seconds": None,
                "scheduled_start": None,
                "scheduled_end": None,
                "first_delay_seconds": None,
                "last_delay_seconds": None,
            }
        )
    return trips


def _attach_timings_and_delays(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    paths: dict[str, str],
    city: str,
    version: str,
    day: date,
    trips: list[dict[str, Any]],
    *,
    include_delays: bool,
) -> None:
    """Aggregate scheduled_stop_times (and optionally stop_events) only for matched trip_ids."""
    if not trips:
        return
    check_query()
    trip_ids = [trip["trip_id"] for trip in trips]
    sched_scan = store.scan(paths[SCHEDULED_STOP_TIMES], city=city, version=version, day=day)
    sched_rows = conn.execute(
        f"""
        SELECT
            trip_id,
            arg_min(
                coalesce(scheduled_departure_seconds, scheduled_arrival_seconds),
                stop_sequence
            ) AS start_sec,
            arg_max(
                coalesce(scheduled_arrival_seconds, scheduled_departure_seconds),
                stop_sequence
            ) AS end_sec
        {sched_scan.from_where}
            AND trip_id = ANY(?)
        GROUP BY trip_id
        """,
        [*sched_scan.params, trip_ids],
    ).fetchall()
    sched_map = {
        str(tid): (
            int(start_sec) if start_sec is not None else None,
            int(end_sec) if end_sec is not None else None,
        )
        for tid, start_sec, end_sec in sched_rows
    }

    delay_map: dict[str, tuple[int | None, int | None]] = {}
    if include_delays:
        check_query()
        stop_scan = store.scan(paths[STOP_EVENTS], city=city, version=version, day=day)
        delay_rows = conn.execute(
            f"""
            SELECT
                trip_id,
                arg_min(delay_seconds, stop_sequence)
                    FILTER (WHERE delay_seconds IS NOT NULL) AS first_delay,
                arg_max(delay_seconds, stop_sequence)
                    FILTER (WHERE delay_seconds IS NOT NULL) AS last_delay
            {stop_scan.from_where}
                AND trip_id = ANY(?)
            GROUP BY trip_id
            """,
            [*stop_scan.params, trip_ids],
        ).fetchall()
        delay_map = {
            str(tid): (
                int(first_d) if first_d is not None else None,
                int(last_d) if last_d is not None else None,
            )
            for tid, first_d, last_d in delay_rows
        }

    for trip in trips:
        tid = trip["trip_id"]
        start_sec, end_sec = sched_map.get(tid, (None, None))
        trip["scheduled_start_seconds"] = start_sec
        trip["scheduled_end_seconds"] = end_sec
        trip["scheduled_start"] = format_gtfs_time(start_sec) if start_sec is not None else None
        trip["scheduled_end"] = format_gtfs_time(end_sec) if end_sec is not None else None
        first_d, last_d = delay_map.get(tid, (None, None))
        trip["first_delay_seconds"] = first_d
        trip["last_delay_seconds"] = last_d
        trip.pop("_start_ts", None)


def _trip_sort_key(trip: dict[str, Any]) -> tuple[bool, int, str]:
    sec = trip["scheduled_start_seconds"]
    return (sec is None, sec if sec is not None else 0, trip["trip_id"])


def _expand_shift_graph(
    all_trips: list[dict[str, Any]],
    *,
    seed_kind: str,
    seed_id: str,
    use_blocks: bool,
) -> tuple[set[str], set[str], list[dict[str, Any]], bool]:
    by_block: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_vehicle: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for trip in all_trips:
        if use_blocks and trip["block_id"] is not None:
            by_block[trip["block_id"]].append(trip)
        if trip["vehicle_id"] is not None:
            by_vehicle[trip["vehicle_id"]].append(trip)

    if seed_kind == "block" and seed_id not in by_block:
        return set(), set(), [], False
    if seed_kind == "vehicle" and seed_id not in by_vehicle:
        return set(), set(), [], False

    visited_blocks: set[str] = set()
    visited_vehicles: set[str] = set()
    queue: deque[tuple[str, str, int]] = deque([(seed_kind, seed_id, 0)])
    if seed_kind == "block":
        visited_blocks.add(seed_id)
    else:
        visited_vehicles.add(seed_id)

    truncated = False
    while queue:
        kind, node_id, depth = queue.popleft()
        if kind == "block":
            neighbors = [
                trip["vehicle_id"]
                for trip in by_block.get(node_id, ())
                if trip["vehicle_id"] is not None and trip["vehicle_id"] not in visited_vehicles
            ]
            if depth >= MAX_BFS_HOPS:
                if neighbors:
                    truncated = True
                continue
            for vid in neighbors:
                if vid in visited_vehicles:
                    continue
                if len(visited_blocks) + len(visited_vehicles) >= MAX_GRAPH_NODES:
                    truncated = True
                    break
                visited_vehicles.add(vid)
                queue.append(("vehicle", vid, depth + 1))
        elif use_blocks:
            neighbors = [
                trip["block_id"]
                for trip in by_vehicle.get(node_id, ())
                if trip["block_id"] is not None and trip["block_id"] not in visited_blocks
            ]
            if depth >= MAX_BFS_HOPS:
                if neighbors:
                    truncated = True
                continue
            for bid in neighbors:
                if bid in visited_blocks:
                    continue
                if len(visited_blocks) + len(visited_vehicles) >= MAX_GRAPH_NODES:
                    truncated = True
                    break
                visited_blocks.add(bid)
                queue.append(("block", bid, depth + 1))
        if truncated:
            break

    matched = [
        dict(trip)
        for trip in all_trips
        if (use_blocks and trip["block_id"] in visited_blocks)
        or (trip["vehicle_id"] in visited_vehicles)
    ]
    return visited_blocks, visited_vehicles, matched, truncated


def _annotate_trips(
    trips: list[dict[str, Any]],
    *,
    layover_by_block: bool,
    detect_swaps: bool,
) -> tuple[list[dict[str, Any]], int]:
    """Attach scheduled layovers (grouped by active focus) and per-block vehicle-swap markers."""
    prev_end_by_group: dict[str, int | None] = {}
    prev_vehicle_by_block: dict[str, str | None] = {}
    swaps = 0
    annotated: list[dict[str, Any]] = []

    for trip in trips:
        if layover_by_block and trip["block_id"] is not None:
            group_key = f"b:{trip['block_id']}"
        elif trip["vehicle_id"] is not None:
            group_key = f"v:{trip['vehicle_id']}"
        elif trip["block_id"] is not None:
            group_key = f"b:{trip['block_id']}"
        else:
            group_key = trip["trip_id"]

        prev_end = prev_end_by_group.get(group_key)
        start_sec = trip["scheduled_start_seconds"]
        layover = (
            start_sec - prev_end
            if prev_end is not None and start_sec is not None
            else None
        )
        if trip["scheduled_end_seconds"] is not None:
            prev_end_by_group[group_key] = trip["scheduled_end_seconds"]

        swapped_from: str | None = None
        if detect_swaps and trip["block_id"] is not None and trip["vehicle_id"] is not None:
            last_v = prev_vehicle_by_block.get(trip["block_id"])
            if last_v is not None and last_v != trip["vehicle_id"]:
                swapped_from = last_v
                swaps += 1
            prev_vehicle_by_block[trip["block_id"]] = trip["vehicle_id"]

        annotated.append(
            {
                **trip,
                "scheduled_layover_seconds": layover,
                "swapped_from_vehicle": swapped_from,
            }
        )
    return annotated, swaps


def block_shifts(
    store: Store,
    city: str,
    day: date,
    *,
    block: str | None = None,
    vehicle: str | None = None,
    line: str | None = None,
) -> dict[str, Any]:
    """Explore a block shift, vehicle shift, or list of blocks/vehicles for a line on one day."""
    started = perf_counter()
    if not CITY.fullmatch(city):
        raise ValueError("invalid city")
    selectors = [
        name for name, val in (("block", block), ("vehicle", vehicle), ("line", line)) if val
    ]
    if len(selectors) != 1:
        raise ValueError("provide exactly one of block, vehicle or line")
    mode = selectors[0]
    query_value = (block or vehicle or line or "").strip()
    if not query_value:
        raise ValueError(f"invalid {mode}")

    public_declaration(city)
    version = str(store.cleaning_version)
    blocks_supported = store.cleaning_version >= BLOCK_ID_VERSION

    with store.probe_session() as probe_session:
        day_info, paths = _probe_day(store, probe_session, city, version, day)

    if paths is None:
        days_pending = 1 if day_info["status"] in ("missing", "incomplete") else 0
        return _empty_answer(
            city=city,
            day=day,
            mode=mode,
            query_value=query_value,
            version=version,
            state="not_measured",
            block_tracking="not_tracked" if not blocks_supported else "unknown",
            reason=day_info["reason"],
            day_info=day_info,
            days_pending=days_pending,
            started=started,
        )

    with service_query(store, city) as conn:
        store.prepare_paths(conn, paths.values())
        has_block_col = blocks_supported and store.parquet_has_column(
            conn, paths[TRIP_DAYS], "block_id"
        )
        if mode == "block" and not has_block_col:
            return _empty_answer(
                city=city,
                day=day,
                mode=mode,
                query_value=query_value,
                version=version,
                state="not_tracked",
                block_tracking="not_tracked",
                reason="requires_v13",
                day_info=day_info,
                days_pending=0,
                started=started,
            )

        all_trips = _load_trip_days(
            conn, store, paths[TRIP_DAYS], city, version, day, has_block_column=has_block_col
        )
        any_block_published = has_block_col and any(
            trip["block_id"] is not None for trip in all_trips
        )
        block_tracking = (
            "published"
            if any_block_published
            else "not_published"
            if has_block_col
            else "not_tracked"
        )

        if mode == "block" and not any_block_published:
            return _empty_answer(
                city=city,
                day=day,
                mode=mode,
                query_value=query_value,
                version=version,
                state="not_published",
                block_tracking="not_published",
                reason="blocks_not_published",
                day_info=day_info,
                days_pending=0,
                started=started,
            )

        if mode == "line":
            line_trips = [trip for trip in all_trips if trip["route_id"] == query_value]
            line_has_blocks = has_block_col and any(
                trip["block_id"] is not None for trip in line_trips
            )
            candidate_kind = "block" if line_has_blocks else "vehicle"
            line_block_tracking = (
                "published"
                if line_has_blocks
                else "not_published"
                if has_block_col
                else "not_tracked"
            )
            key_field = "block_id" if candidate_kind == "block" else "vehicle_id"
            selected_ids = {
                str(trip[key_field]) for trip in line_trips if trip[key_field] is not None
            }
            candidate_trips = [
                dict(trip)
                for trip in all_trips
                if trip[key_field] is not None and trip[key_field] in selected_ids
            ]
            _attach_timings_and_delays(
                conn, store, paths, city, version, day, candidate_trips, include_delays=False
            )
            grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for trip in candidate_trips:
                cid = trip[key_field]
                if cid is not None:
                    grouped[cid].append(trip)

            candidates: list[dict[str, Any]] = []
            for cid, group_trips in grouped.items():
                group_trips.sort(key=_trip_sort_key)
                starts = [
                    t["scheduled_start"] for t in group_trips if t["scheduled_start"] is not None
                ]
                routes = sorted({t["route_id"] for t in group_trips if t["route_id"] is not None})
                partner_field = "vehicle_id" if candidate_kind == "block" else "block_id"
                partners = sorted(
                    {t[partner_field] for t in group_trips if t[partner_field] is not None}
                )
                candidates.append(
                    {
                        "id": cid,
                        "kind": candidate_kind,
                        "trip_count": len(group_trips),
                        "ran_count": sum(t["state"] == "ran" for t in group_trips),
                        "cancelled_count": sum(t["state"] == "cancelled" for t in group_trips),
                        "missing_count": sum(t["state"] == "missing" for t in group_trips),
                        "first_departure": starts[0] if starts else None,
                        "last_departure": starts[-1] if starts else None,
                        "routes": routes,
                        "partners": partners,
                    }
                )
            candidates.sort(
                key=lambda row: (
                    -(row["cancelled_count"] + row["missing_count"]),
                    -row["trip_count"],
                    row["id"],
                )
            )
            total_candidates = len(candidates)
            truncated_candidates = total_candidates > MAX_LINE_CANDIDATES
            candidates = candidates[:MAX_LINE_CANDIDATES]
            vehicle_ids = (
                {row["id"] for row in candidates}
                if candidate_kind == "vehicle"
                else {pid for row in candidates for pid in row["partners"]}
            )
            labels = load_vehicle_labels(store, city, (day,), only_ids=vehicle_ids)
            if labels:
                for row in candidates:
                    if candidate_kind == "vehicle":
                        if row["id"] in labels:
                            row["label"] = labels[row["id"]]
                    else:
                        partner_labels = {
                            pid: labels[pid] for pid in row["partners"] if pid in labels
                        }
                        if partner_labels:
                            row["partner_labels"] = partner_labels
            return {
                "city": city,
                "service_date": day.isoformat(),
                "day_type": _day_type(day),
                "mode": mode,
                "query": query_value,
                "state": "measured",
                "state_text": STATES["measured"]._asdict(),
                "block_tracking": line_block_tracking,
                "reason": None,
                "day": day_info,
                "summary": {
                    "trip_count": len(line_trips),
                    "ran_count": sum(t["state"] == "ran" for t in line_trips),
                    "cancelled_count": sum(t["state"] == "cancelled" for t in line_trips),
                    "missing_count": sum(t["state"] == "missing" for t in line_trips),
                    "unconfirmed_count": sum(t["state"] == "unconfirmed" for t in line_trips),
                    "not_measured_count": sum(t["state"] == "not_measured" for t in line_trips),
                    "block_count": total_candidates if candidate_kind == "block" else 0,
                    "vehicle_count": total_candidates if candidate_kind == "vehicle" else 0,
                    "swap_count": 0,
                    "routes_touched": [query_value] if line_trips else [],
                    "graph_truncated": truncated_candidates,
                },
                "blocks": [],
                "vehicles": [],
                "trips": [],
                "candidates": candidates,
                "evidence": {
                    "cleaning_version": version,
                    "method_version": BLOCKS_METHOD_VERSION,
                    "days_pending": 0,
                    "query_ms": round((perf_counter() - started) * 1000, 1),
                },
            }

        # Mode == "block" or "vehicle": expand graph on trip_days first, then aggregate timings.
        visited_blocks, visited_vehicles, matched, truncated = _expand_shift_graph(
            all_trips,
            seed_kind=mode,
            seed_id=query_value,
            use_blocks=any_block_published,
        )
        if not matched:
            return _empty_answer(
                city=city,
                day=day,
                mode=mode,
                query_value=query_value,
                version=version,
                state="not_measured",
                block_tracking=block_tracking,
                reason="entity_not_found",
                day_info=day_info,
                days_pending=0,
                started=started,
            )

        _attach_timings_and_delays(
            conn, store, paths, city, version, day, matched, include_delays=True
        )
        matched.sort(key=_trip_sort_key)

    annotated, swap_count = _annotate_trips(
        matched,
        layover_by_block=(mode == "block" and any_block_published),
        detect_swaps=any_block_published,
    )

    vehicle_ids = set(visited_vehicles) | {
        t["swapped_from_vehicle"]
        for t in annotated
        if t.get("swapped_from_vehicle") is not None
    }
    labels = load_vehicle_labels(store, city, (day,), only_ids=vehicle_ids)
    if labels:
        for trip in annotated:
            vid = trip["vehicle_id"]
            if vid in labels:
                trip["vehicle_label"] = labels[vid]
            swapped = trip.get("swapped_from_vehicle")
            if swapped in labels:
                trip["swapped_from_vehicle_label"] = labels[swapped]

    block_summaries = [
        {
            "block_id": bid,
            "trip_count": sum(t["block_id"] == bid for t in annotated),
            "routes": sorted(
                {t["route_id"] for t in annotated if t["block_id"] == bid and t["route_id"]}
            ),
            "vehicles": sorted(
                {t["vehicle_id"] for t in annotated if t["block_id"] == bid and t["vehicle_id"]}
            ),
            "swap_count": sum(
                t["block_id"] == bid and t["swapped_from_vehicle"] is not None for t in annotated
            ),
        }
        for bid in sorted(visited_blocks)
    ]
    vehicle_summaries = [
        {
            "vehicle_id": vid,
            **({"label": labels[vid]} if vid in labels else {}),
            "trip_count": sum(t["vehicle_id"] == vid for t in annotated),
            "routes": sorted(
                {t["route_id"] for t in annotated if t["vehicle_id"] == vid and t["route_id"]}
            ),
            "blocks": sorted(
                {t["block_id"] for t in annotated if t["vehicle_id"] == vid and t["block_id"]}
            ),
        }
        for vid in sorted(visited_vehicles)
    ]
    routes_touched = sorted({t["route_id"] for t in annotated if t["route_id"] is not None})

    return {
        "city": city,
        "service_date": day.isoformat(),
        "day_type": _day_type(day),
        "mode": mode,
        "query": query_value,
        "state": "measured",
        "state_text": STATES["measured"]._asdict(),
        "block_tracking": block_tracking,
        "reason": None,
        "day": day_info,
        "summary": {
            "trip_count": len(annotated),
            "ran_count": sum(t["state"] == "ran" for t in annotated),
            "cancelled_count": sum(t["state"] == "cancelled" for t in annotated),
            "missing_count": sum(t["state"] == "missing" for t in annotated),
            "unconfirmed_count": sum(t["state"] == "unconfirmed" for t in annotated),
            "not_measured_count": sum(t["state"] == "not_measured" for t in annotated),
            "block_count": len(block_summaries),
            "vehicle_count": len(vehicle_summaries),
            "swap_count": swap_count,
            "routes_touched": routes_touched,
            "graph_truncated": truncated,
        },
        "blocks": block_summaries,
        "vehicles": vehicle_summaries,
        "trips": annotated,
        "candidates": [],
        "evidence": {
            "cleaning_version": version,
            "method_version": BLOCKS_METHOD_VERSION,
            "days_pending": 0,
            "query_ms": round((perf_counter() - started) * 1000, 1),
        },
    }


def _localized_reason(reason: str | None, language: Language) -> str:
    if not reason:
        return ""
    label = _REASON_LABELS.get(reason)
    return getattr(label, language) if label is not None else reason


def block_shifts_csv(answer: dict[str, Any], language: Language) -> str:
    if answer["state"] != "measured":
        return render_csv(
            _UNMEASURED_CSV_COLUMNS,
            [
                {
                    "city": answer["city"],
                    "service_date": answer["service_date"],
                    "state": answer["state_text"][language],
                    "reason": _localized_reason(answer["reason"], language),
                }
            ],
            language,
        )
    if answer["mode"] == "line":
        kind_labels = {
            "block": Text("Block", "Bloc"),
            "vehicle": Text("Vehicle", "Véhicule"),
        }
        return render_csv(
            _CANDIDATE_CSV_COLUMNS,
            [
                {
                    **row,
                    "vehicle_label": row.get("label"),
                    "kind": getattr(kind_labels[row["kind"]], language),
                    "routes": ", ".join(row["routes"]),
                }
                for row in answer["candidates"]
            ],
            language,
        )
    yes_no = {True: Text("Yes", "Oui"), False: Text("No", "Non")}
    return render_csv(
        _SHIFT_CSV_COLUMNS,
        [
            {
                **row,
                "state": getattr(
                    _TRIP_STATE_LABELS.get(row["state"], Text(row["state"], row["state"])),
                    language,
                ),
                "vehicle_swap": getattr(yes_no[row["swapped_from_vehicle"] is not None], language),
            }
            for row in answer["trips"]
        ],
        language,
    )
