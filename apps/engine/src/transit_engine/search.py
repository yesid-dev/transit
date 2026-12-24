"""Search the latest available schedule edition and recent tracked vehicle numbers."""

from __future__ import annotations

import json
from contextlib import nullcontext
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal

import duckdb

from transit_engine.cancellation import check_query, track_connection
from transit_engine.clean_manifest import TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.declarations import public_declaration, service_zone
from transit_engine.measures.families.vehicles import (
    MIN_STABLE_ID_READINGS,
    MIN_STABLE_READING_SHARE,
)
from transit_engine.store import Store
from transit_engine.vehicle_labels import load_vehicle_labels


def schedule_index(
    store: Store, city: str, end: date, *, index: Literal["search", "maps", "corridors"] = "search"
) -> dict[str, Any] | None:
    schedule = None
    with store.probe_session() as session:
        for offset in range(7):
            check_query()
            day = end - timedelta(days=offset)
            relative = f"{index}/v1/{city}/{day}/v{store.cleaning_version}.json"
            raw = store.read_side_file(relative, session=session)
            if raw is not None:
                schedule = json.loads(raw)
                break

    return schedule


def _recent_vehicles(
    store: Store,
    conn: duckdb.DuckDBPyConnection | None,
    city: str,
    days: list[date],
) -> tuple[list[dict[str, str]] | None, str]:
    day_entries: list[dict[str, str]] = []
    for day in days:
        check_query()
        files = store.query_day(conn, city, day, (VEHICLE_POSITIONS, TRIP_DAYS)).files
        if files is None:
            continue
        positions, trips = files
        day_entries.append({"day_id": day.isoformat(), "pos_file": positions, "trip_file": trips})
    if not day_entries:
        return None, "unavailable"

    pos_files = [entry["pos_file"] for entry in day_entries]
    trip_files = [entry["trip_file"] for entry in day_entries]
    pos_scan = store.scan(pos_files, city=city, alias="p", filename=True)
    trip_scan = store.scan(trip_files, city=city, alias="t", filename=True)
    context = track_connection(store.connect()) if conn is None else nullcontext(conn)
    with context as query_conn:
        store.prepare_paths(query_conn, (*pos_files, *trip_files))
        # Use the fleet's stability and trip association rules across all recent days
        # in one pass, skipping interval ordering and per-vehicle service statistics.
        row = query_conn.execute(
            f"""
            WITH day_files AS (
                SELECT day_id, pos_file, trip_file
                FROM (
                    SELECT unnest(?::STRUCT(
                        day_id VARCHAR, pos_file VARCHAR, trip_file VARCHAR
                    )[], recursive := true)
                )
            ), positions AS MATERIALIZED (
                -- One row per day, vehicle and trip. Every later step only sums readings
                -- or looks for distinct trips, so summing here keeps the answer and keeps
                -- a week of raw readings out of memory.
                SELECT d.day_id, p.vehicle_id, sum(p.readings) AS readings,
                    p.service_date, p.trip_id
                FROM {pos_scan.relation}
                JOIN day_files d ON p.filename = d.pos_file
                WHERE {pos_scan.where}
                GROUP BY d.day_id, p.vehicle_id, p.service_date, p.trip_id
            ), readings AS (
                SELECT day_id, vehicle_id, sum(readings) AS n,
                    bool_or(service_date IS NOT NULL AND trip_id IS NOT NULL) AS in_service
                FROM positions
                GROUP BY day_id, vehicle_id
            ), identities AS (
                SELECT day_id, vehicle_id, n, in_service,
                    coalesce(trim(vehicle_id) <> '', false)
                        AND n >= {MIN_STABLE_ID_READINGS} AS stable
                FROM readings
            ), ran_trips AS (
                SELECT d.day_id, t.service_date, t.trip_id, coalesce(i.stable, false) AS stable
                FROM {trip_scan.relation}
                JOIN day_files d ON t.filename = d.trip_file
                LEFT JOIN identities i ON i.day_id = d.day_id AND i.vehicle_id = t.vehicle_id
                WHERE {trip_scan.where} AND t.state = 'ran'
            ), identified_trips AS (
                SELECT DISTINCT p.day_id, p.service_date, p.trip_id
                FROM positions p
                JOIN identities i ON i.day_id = p.day_id AND i.vehicle_id = p.vehicle_id
                SEMI JOIN (SELECT day_id, service_date, trip_id FROM ran_trips WHERE NOT stable) r
                    ON r.day_id = p.day_id AND r.service_date = p.service_date
                    AND r.trip_id = p.trip_id
                WHERE i.stable
            ), confirmed_trips AS (
                SELECT t.day_id, avg((t.stable OR p.trip_id IS NOT NULL)::INTEGER) AS share
                FROM ran_trips t
                LEFT JOIN identified_trips p USING (day_id, service_date, trip_id)
                GROUP BY t.day_id
            ), day_summary AS (
                SELECT i.day_id,
                    sum(i.n) FILTER (i.stable) / sum(i.n) >= {MIN_STABLE_READING_SHARE}
                        AND coalesce(c.share, 1) >= {MIN_STABLE_READING_SHARE} AS tracked,
                    list(i.vehicle_id) FILTER (i.stable AND i.in_service) AS in_service_ids
                FROM identities i
                LEFT JOIN confirmed_trips c USING (day_id)
                GROUP BY i.day_id, c.share
            )
            SELECT coalesce(bool_or(tracked), false),
                list_distinct(flatten(list(coalesce(in_service_ids, [])) FILTER (tracked)))
            FROM day_summary
            """,
            [day_entries, *pos_scan.params, *trip_scan.params],
        ).fetchone()
    assert row is not None
    any_tracked, raw_ids = row
    if not any_tracked:
        return None, "not_tracked"
    return [{"id": value} for value in sorted(raw_ids or ())], "ready"


def search_index(store: Store, city: str) -> dict[str, Any]:
    declaration, overrides = public_declaration(city)
    today = datetime.now(UTC).astimezone(service_zone(declaration)).date()
    end = today - timedelta(days=1)
    # A city's first day has an index published ahead of its first clean day.
    edition = schedule_index(store, city, today)
    schedule = {key: edition[key] for key in ("date", "routes", "stops")} if edition else None

    if overrides.get("stable_vehicle_ids") is False:
        vehicles, vehicle_state = None, "not_tracked"
    else:
        days = [end - timedelta(days=offset) for offset in range(7)]
        with store.probe_session() as session:
            vehicles, vehicle_state = _recent_vehicles(store, session.connection, city, days)
            if vehicles:
                labels = load_vehicle_labels(
                    store,
                    city,
                    days,
                    only_ids=[entry["id"] for entry in vehicles],
                    session=session,
                )
                if labels:
                    vehicles = [
                        {"id": entry["id"], "label": labels[entry["id"]]}
                        if entry["id"] in labels
                        else entry
                        for entry in vehicles
                    ]
    return {"schedule": schedule, "vehicles": vehicles, "vehicle_state": vehicle_state}
