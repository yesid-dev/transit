"""Crowding family: reported vehicle occupancy levels weighted by vehicle time."""

from __future__ import annotations

from typing import Any

import duckdb

from transit_engine.clean_manifest import FEED_POLLS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.declarations import provider_declaration
from transit_engine.measures.families.vehicles import (
    vehicle_cadence_join,
    vehicle_cadence_sql,
    vehicle_duration_us_sql,
    vehicle_end_sql,
    vehicle_gap_us_sql,
    vehicle_hour_weight_sql,
    vehicle_tail_sql,
)
from transit_engine.measures.model import (
    CROWDING_ID,
    MIN_CROWDING_VEHICLE_HOURS,
    US_PER_HOUR,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
)
from transit_engine.measures.window import (
    ReadWindow,
    cuts,
    entity_sql,
    hour_range_sql,
    route_type_clause,
)
from transit_engine.series import (
    HOUR_GROUPS,
    LOCAL_HOUR_BUCKET,
    local_hour_sql,
    local_offset_periods,
)
from transit_engine.store import table_scan

OCCUPANCY_LEVELS = {
    0: (
        "crowding_empty",
        Text(
            "Share of reported vehicle time when vehicles reported being empty.",
            "Part du temps-véhicule signalé pendant laquelle les véhicules se déclaraient vides.",
        ),
    ),
    1: (
        "crowding_many_seats",
        Text(
            "Share of reported vehicle time when vehicles reported many seats available.",
            "Part du temps-véhicule signalé pendant laquelle les véhicules déclaraient "
            "plusieurs places assises libres.",
        ),
    ),
    2: (
        "crowding_few_seats",
        Text(
            "Share of reported vehicle time when vehicles reported few seats available.",
            "Part du temps-véhicule signalé pendant laquelle les véhicules déclaraient "
            "peu de places assises libres.",
        ),
    ),
    3: (
        "crowding_standing",
        Text(
            "Share of reported vehicle time when vehicles reported standing room only.",
            "Part du temps-véhicule signalé pendant laquelle les véhicules déclaraient "
            "des places debout seulement.",
        ),
    ),
    4: (
        "crowding_crushed",
        Text(
            "Share of reported vehicle time when vehicles reported limited standing room.",
            "Part du temps-véhicule signalé pendant laquelle les véhicules déclaraient "
            "peu de places debout.",
        ),
    ),
    5: (
        "crowding_full",
        Text(
            "Share of reported vehicle time when vehicles reported being full.",
            "Part du temps-véhicule signalé pendant laquelle les véhicules se déclaraient pleins.",
        ),
    ),
}
CROWDING_COLUMNS = {
    "intervals": Text("Vehicle state intervals", "Intervalles d’état des véhicules"),
    "readings": Text("Vehicle readings", "Relevés de véhicules"),
    "occupancy_readings": Text("Readings with occupancy", "Relevés avec occupation"),
    "occupancy_vehicle_seconds": Text(
        "Vehicle-seconds with occupancy", "Secondes-véhicules avec occupation"
    ),
    "readings_without_occupancy": Text("Readings without occupancy", "Relevés sans occupation"),
    "capped_intervals": Text(
        "Intervals with a capped tail", "Intervalles avec prolongement plafonné"
    ),
    "level_vehicle_seconds": Text("Vehicle-seconds by level", "Secondes-véhicules par niveau"),
}


def crowding_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    filters, arguments = cuts(question, None)
    join = ""
    direction = "NULL::INTEGER"
    tie_breaker = ", filename" if len(paths[VEHICLE_POSITIONS]) > 1 else ""
    pos_scan = table_scan(paths[VEHICLE_POSITIONS], city=question.city, version=version)
    inputs: list[object] = [*pos_scan.params]
    if question.line is not None:
        # A position on a different line can end an interval on the requested line.
        # Keep the whole partition for every vehicle seen on the requested line.
        sequenced_ctes = f"""
        raw_positions AS MATERIALIZED (
            SELECT provider, cleaning_version, service_date, trip_id, route_id, stop_id,
                vehicle_id, captured_at_utc, last_seen_at_utc, readings, occupancy_status,
                occupancy_percentage{tie_breaker}
            {pos_scan.from_where}
        ), line_vehicles AS (
            SELECT DISTINCT vehicle_id FROM raw_positions WHERE route_id = ?
        ), sequenced AS (
            SELECT provider, cleaning_version, service_date, trip_id, route_id, stop_id,
                captured_at_utc, last_seen_at_utc, readings, occupancy_status,
                occupancy_percentage, lead(captured_at_utc) OVER (
                    PARTITION BY vehicle_id ORDER BY captured_at_utc{tie_breaker}
                ) AS next_start
            FROM raw_positions
            WHERE vehicle_id IN (
                SELECT vehicle_id FROM line_vehicles WHERE vehicle_id IS NOT NULL
            ) OR (
                vehicle_id IS NULL AND EXISTS (
                    SELECT 1 FROM line_vehicles WHERE vehicle_id IS NULL
                )
            )
        )"""
        inputs.append(question.line)
    else:
        sequenced_ctes = f"""
        sequenced AS (
            SELECT provider, cleaning_version, service_date, trip_id, route_id, stop_id,
                captured_at_utc, last_seen_at_utc, readings, occupancy_status,
                occupancy_percentage, lead(captured_at_utc) OVER (
                    PARTITION BY vehicle_id ORDER BY captured_at_utc{tie_breaker}
                ) AS next_start
            {pos_scan.from_where}
        )"""
    if (
        question.direction is not None
        or question.group == "direction"
        or question.route_type is not None
    ):
        if question.direction is not None or question.group == "direction":
            direction = "t.direction_id"
        trip_join_scan = table_scan(paths[TRIP_DAYS], alias="t")
        join = f"""
            LEFT JOIN {trip_join_scan.relation}
              ON (v.provider, v.cleaning_version, v.service_date, v.trip_id) =
                 (t.provider, t.cleaning_version, t.service_date, t.trip_id)
        """
        inputs.extend(trip_join_scan.params)
    rt_clause, rt_params = route_type_clause(question.route_type, version, alias="t")
    weight = vehicle_duration_us_sql(
        "captured_at_utc", "last_seen_at_utc", "tail_us", "cadence_us"
    )
    reading_cut = "matches"
    segments = ""
    entity_hour = "NULL"
    if question.group in HOUR_GROUPS:
        periods = local_offset_periods(conn, question.start, question.end)
        entity_hour = local_hour_sql(
            conn, "hour_start", question.start, question.end, periods=periods
        )
        bucket = LOCAL_HOUR_BUCKET.format("captured_at_utc")
        segments = f"""
            CROSS JOIN LATERAL generate_series({bucket},
                ends_at, INTERVAL '1 hour') AS hours(hour_start)
            WHERE hour_start < ends_at OR hour_start <= captured_at_utc
        """
        reading_cut = f"matches AND hour_start = {bucket}"
        weight = f"""
            least(epoch_us(ends_at), epoch_us(hour_start) + {US_PER_HOUR})
                - greatest(epoch_us(captured_at_utc), epoch_us(hour_start))
        """
    elif question.hour is not None:
        periods = local_offset_periods(conn, question.start, question.end)
        start_hour = local_hour_sql(
            conn, "captured_at_utc", question.start, question.end, periods=periods
        )
        segment_hour = local_hour_sql(
            conn, "hour_start", question.start, question.end, periods=periods
        )
        weight = vehicle_hour_weight_sql(segment_hour)
        reading_cut = f"matches AND {start_hour} = ?"
        arguments.extend([question.hour] * 2)
    elif (hours := question.hour_range()) is not None:
        periods = local_offset_periods(conn, question.start, question.end)
        start_hour = local_hour_sql(
            conn, "captured_at_utc", question.start, question.end, periods=periods
        )
        segment_hour = local_hour_sql(
            conn, "hour_start", question.start, question.end, periods=periods
        )
        seg_predicate, seg_bounds = hour_range_sql(segment_hour, hours)
        start_predicate, start_bounds = hour_range_sql(start_hour, hours)
        weight = vehicle_hour_weight_sql(segment_hour, predicate=seg_predicate)
        reading_cut = f"matches AND {start_predicate}"
        arguments.extend([*seg_bounds, *start_bounds])
    tail = vehicle_tail_sql("v.next_start", "v.last_seen_at_utc", "cadence.cadence_us")
    rows = conn.execute(
        f"""
        WITH cadence AS ({vehicle_cadence_sql()}
        ), {sequenced_ctes}, vehicles AS (
            SELECT v.route_id, v.stop_id, {direction} AS direction_id,
                v.captured_at_utc, v.last_seen_at_utc, cadence.cadence_us, v.readings,
                {tail} AS tail_us,
                {vehicle_gap_us_sql("cadence.cadence_us")} AS cap_us,
                {vehicle_end_sql(
                    "v.captured_at_utc", "v.last_seen_at_utc", "tail_us", "cadence.cadence_us"
                )} AS ends_at,
                CASE WHEN v.occupancy_status BETWEEN 0 AND 5 THEN v.occupancy_status END AS status,
                CASE WHEN status IS NULL AND v.occupancy_percentage >= 0
                     THEN v.occupancy_percentage END AS percentage
            FROM sequenced v
            {vehicle_cadence_join("v.last_seen_at_utc")}
            {join}
            WHERE (?::VARCHAR IS NULL OR v.route_id = ?) {rt_clause}
        ), cuts AS (
            SELECT *, {entity_sql(group, question.group, entity_hour)} AS entity,
                {filters} AS matches,
                {weight} AS weight, {reading_cut} AS reading_cut
            FROM vehicles {segments}
        )
        SELECT entity, status, percentage,
            count(*) FILTER (reading_cut OR (matches AND weight > 0)) AS intervals,
            coalesce(sum(readings) FILTER (reading_cut), 0) AS readings,
            coalesce(sum(weight) FILTER (matches), 0) AS vehicle_us,
            coalesce(sum(weight::HUGEINT * weight) FILTER (matches), 0) AS squared_us,
            count(*) FILTER (tail_us > cap_us AND (reading_cut OR (matches AND weight > 0))),
            count(*)
        FROM cuts GROUP BY entity, status, percentage
        """,
        [
            paths[FEED_POLLS],
            question.city,
            version,
            *inputs,
            question.line,
            question.line,
            *rt_params,
            *arguments,
        ],
    ).fetchall()
    # Some agencies send the same level for every vehicle at all times. Their file marks the field
    # as not published, so its values never become a crowding statement.
    unpublished = provider_declaration(question.city).get("unpublished_vehicle_fields")
    published = not (isinstance(unpublished, list) and "occupancy" in unpublished)
    result: dict[EntityKey, Batch] = {}
    for key, status, percentage, intervals, readings, weight, squared, capped, baseline in rows:
        counts = result.setdefault(tuple(key) if group or question.group else (), Batch()).counts
        counts.update(
            intervals=intervals,
            readings=readings,
            capped_intervals=capped,
        )
        if not published or (status is None and percentage is None):
            continue
        counts.update(
            published_intervals=baseline,
            occupancy_readings=readings,
            occupancy_us=weight,
            squared_occupancy_us=squared,
        )
        if status is not None:
            counts[OCCUPANCY_LEVELS[status][0]] += weight
        else:
            counts[f"percentage:{percentage}"] += weight
    return result


def crowding_answer(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    counts = totals.counts
    weight = counts["occupancy_us"]
    state = "measured"
    if window.no_days_measured:
        state = "not_measured"
    elif not counts["published_intervals"]:
        state = "not_tracked"
    elif not weight and not counts["occupancy_readings"]:
        state = "unknown"
    elif weight < MIN_CROWDING_VEHICLE_HOURS * US_PER_HOUR:
        state = "too_few_to_judge"
    levels = {name: counts[name] for name, _ in OCCUPANCY_LEVELS.values()}
    percentages = {
        int(key.removeprefix("percentage:")): value
        for key, value in counts.items()
        if key.startswith("percentage:") and value
    }
    levels["crowding_full"] += sum(us for pct, us in percentages.items() if pct >= 100)
    values = {m.id: levels[m.id] / weight if state == "measured" else None for m in selected}
    seconds = {name: us / 1_000_000 for name, us in levels.items()}
    readings, occupied = counts["readings"], counts["occupancy_readings"]
    evidence = {
        "counts": {
            "intervals": counts["intervals"] if window.included else None,
            "readings": readings if window.included else None,
            "occupancy_readings": occupied if window.included else None,
            "occupancy_vehicle_seconds": weight / 1_000_000 if weight else None,
            "level_vehicle_seconds": seconds if weight else None,
        },
        "excluded": {
            "readings_without_occupancy": readings - occupied if window.included else None,
            "capped_intervals": counts["capped_intervals"] if window.included else None,
        },
        "share_occupancy_readings": occupied / readings if readings else None,
        "percentage_levels": [
            {
                "percentage": pct,
                "vehicle_seconds": us / 1_000_000,
                "share": us / weight if state == "measured" else None,
            }
            for pct, us in sorted(percentages.items())
        ],
    }
    return state, values, evidence, dict.fromkeys(values, weight)


CROWDING = Family(
    id=CROWDING_ID,
    label=Text("Crowding", "Occupation des véhicules"),
    method_version="crowding-v4",
    since="2026-11-22",
    tables=(VEHICLE_POSITIONS, TRIP_DAYS, FEED_POLLS),
    minimum_sample=MIN_CROWDING_VEHICLE_HOURS,
    ranking_floors={"line": {"occupancy_vehicle_hours": 10}},
    query=crowding_rows,
    evaluator=crowding_answer,
    columns=CROWDING_COLUMNS,
    evidence_columns={
        "share_occupancy_readings": Text(
            "Share of readings with occupancy", "Part avec occupation"
        ),
        "percentage_levels": Text("Percentage-only levels", "Niveaux publiés en pourcentage"),
    },
    counts=Text(
        "Divides vehicle time spent at each level by total vehicle time with a usable occupancy "
        "report. Coverage divides readings carrying occupancy by all readings in the selection. "
        "Each state runs from the first time it is received to the last, then extends toward the "
        "vehicle’s next report by up to three reporting intervals (or one for the day’s last "
        "report), where the reporting interval is that day’s median spacing between feed "
        "publications. Vehicle time splits at hour boundaries; readings count in their interval’s "
        "starting hour. Published categories take priority over percentages, and percentage-only "
        "values of 100% or higher also count toward full.",
        "Divise le temps-véhicule passé à chaque niveau par le temps-véhicule total disposant "
        "d’un relevé d’occupation utilisable. La couverture divise les relevés comportant "
        "l’occupation par l’ensemble des relevés de la sélection. Chaque état court de sa "
        "première à sa dernière réception, puis se prolonge jusqu’au relevé suivant du véhicule, "
        "jusqu’à trois intervalles de signalement (ou un seul pour le dernier relevé du jour), "
        "l’intervalle de signalement étant l’écart médian entre les publications du flux ce "
        "jour-là. Le temps-véhicule est réparti aux changements d’heure et les relevés sont "
        "comptés dans l’heure de début de l’intervalle. L’état publié a priorité sur le "
        "pourcentage, et les pourcentages seuls d’au moins 100\u00a0% entrent aussi dans la part "
        "des véhicules pleins.",
    ),
    exclusions=Text(
        "Reports without a usable occupancy level, boarding restrictions and unavailable codes "
        "are left out of the shares. Those reports still count in coverage. Filtering by "
        "direction requires a matched trip, and filtering by stop uses the stop reported by "
        "the vehicle. A network or line is marked not tracked when no usable occupancy was "
        "published.",
        "Les relevés sans niveau d’occupation utilisable, les restrictions d’embarquement et "
        "les codes d’indisponibilité sont exclus des parts. Ces relevés restent comptés dans "
        "la couverture. Le filtre par direction exige un trajet reconnu et le filtre par arrêt "
        "utilise l’arrêt signalé par le véhicule. Un réseau ou une ligne est marqué comme non "
        "suivi lorsqu’aucune valeur d’occupation utilisable n’a été publiée.",
    ),
    limits=Text(
        "It cannot tell how many riders were on board or guarantee a seat: it reflects vehicle "
        "time in broad levels reported by the agency. At least one vehicle-hour is required so "
        "a few minutes of reports do not swing the shares.",
        "Elle ne dit pas combien d’usagers étaient à bord et ne garantit pas une place "
        "assise\u00a0: elle reflète le temps-véhicule réparti dans les niveaux publiés par la "
        "société de transport. Il faut au moins une heure-véhicule pour éviter que quelques "
        "minutes de relevés ne déterminent les parts.",
    ),
    measures=tuple(
        Measure(
            key,
            "share",
            definition,
            worst_first_descending=True,
            ranking_kinds=("line",) if status == 5 else (),
        )
        for status, (key, definition) in OCCUPANCY_LEVELS.items()
    ),
)
