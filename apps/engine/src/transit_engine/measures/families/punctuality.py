"""Punctuality family: stop-event delay bands, percentiles and delay distribution."""

from __future__ import annotations

from collections import Counter
from typing import Any, Literal

import duckdb

from transit_engine.clean_manifest import (
    SCHEDULED_STOP_TIMES,
    STOP_ELIGIBILITY_VERSION,
    STOP_EVENTS,
    TRIP_DAYS,
)
from transit_engine.histogram import DELAY_BIN_SECONDS
from transit_engine.histogram import percentile as _percentile
from transit_engine.measures.model import (
    DELAY_DISTRIBUTION_ID,
    DELAY_MINUTE_SECONDS,
    DELAY_TAIL_END,
    DELAY_TAIL_START,
    DEPARTURE_SECONDS,
    EARLY_LIMIT_SECONDS,
    LATE_LIMIT_SECONDS,
    MIN_CLASSIFIED_STOP_EVENTS,
    PUNCTUALITY_BASES,
    PUNCTUALITY_COUNTS,
    PUNCTUALITY_COVERAGE,
    PUNCTUALITY_ID,
    SELECTIONS,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    compute_state,
    coverage_evidence,
    departure_stop_order,
)
from transit_engine.measures.window import (
    ReadWindow,
    cuts,
    entity_sql,
    grouped_batches,
    packed_batches,
    parquet_has_column,
    trip_type_cut,
)
from transit_engine.series import HOUR_GROUPS, local_hour_sql
from transit_engine.series import LOCAL_HOUR as _LOCAL_HOUR


def punctuality_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    by_exact_delay = (
        int(version) >= STOP_ELIGIBILITY_VERSION and group is None and not question.group
    )
    hour_sql = (
        local_hour_sql(conn, "scheduled_stop_utc", question.start, question.end)
        if int(version) < STOP_ELIGIBILITY_VERSION and question.group in HOUR_GROUPS
        else None
    )
    timepoint_source: Literal["stop_events", "scheduled_stop_times"] | None = None
    if question.group == "stop":
        if parquet_has_column(conn, paths[STOP_EVENTS], "timepoint"):
            timepoint_source = "stop_events"
        elif SCHEDULED_STOP_TIMES in paths and parquet_has_column(
            conn, paths[SCHEDULED_STOP_TIMES], "timepoint"
        ):
            timepoint_source = "scheduled_stop_times"
    sql, parameters, counters, packed = punctuality_query(
        family,
        paths,
        question,
        version,
        group,
        hour_sql=hour_sql,
        by_exact_delay=by_exact_delay,
        timepoint_source=timepoint_source,
    )
    try:
        rows = conn.execute(sql, parameters).fetchall()
    except duckdb.OutOfMemoryException:
        if not by_exact_delay:
            raise
        sql, parameters, counters, packed = punctuality_query(
            family, paths, question, version, group, timepoint_source=timepoint_source
        )
        rows = conn.execute(sql, parameters).fetchall()
    grouped = bool(group or question.group)
    if packed:
        return packed_batches(rows, counters, grouped)
    return grouped_batches(rows, counters, "classified", grouped)


def punctuality_query(
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
    *,
    for_vehicles: bool = False,
    hour_sql: str | None = None,
    by_exact_delay: bool = False,
    timepoint_source: Literal["stop_events", "scheduled_stop_times"] | None = None,
) -> tuple[str, list[object], dict[str, str], bool]:
    clean_events = int(version) >= STOP_ELIGIBILITY_VERSION
    hour = (
        "scheduled_local_hour"
        if clean_events
        else hour_sql or _LOCAL_HOUR.format("scheduled_stop_utc")
    )
    departure_sql = "scheduled_start_seconds" if clean_events else DEPARTURE_SECONDS
    cut_sql, filters = cuts(question, hour, departure_sql=departure_sql)
    scope = [question.city, version, question.start, question.end]
    trip_cut = "AND route_id = ?" if question.line is not None else ""
    type_cut, type_parameters = (
        trip_type_cut(question, version, paths) if clean_events else ("", [])
    )
    parameters: list[object] = [paths[STOP_EVENTS], *scope, *type_parameters, *filters]
    if not clean_events:
        trip_parameters: list[object] = [
            paths[TRIP_DAYS], *scope, *([question.line] if trip_cut else [])
        ]
        if question.route_type is not None:
            if int(version) >= 6:
                trip_cut += " AND route_type = ?"
                trip_parameters.append(question.route_type)
            else:
                trip_cut += " AND false"
        parameters[:0] = trip_parameters
    timepoint_cte = ""
    timepoint_join = ""
    timepoint_select = ""
    if timepoint_source == "stop_events":
        timepoint_select = ", s.timepoint AS timepoint"
    elif timepoint_source == "scheduled_stop_times":
        timepoint_cte = """stop_timepoints AS (
            SELECT service_date, trip_id, stop_sequence, timepoint
            FROM read_parquet(?, hive_partitioning = false, union_by_name = true)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
        ), """
        timepoint_join = (
            "LEFT JOIN stop_timepoints tp ON tp.service_date = s.service_date "
            "AND tp.trip_id = s.trip_id AND tp.stop_sequence = s.stop_sequence"
        )
        timepoint_select = ", tp.timepoint AS timepoint"
        parameters[:0] = [paths[SCHEDULED_STOP_TIMES], *scope]
    counters = {name: sql for name, (sql, _) in PUNCTUALITY_COUNTS.items()}
    counters.update({m.id: f"count(*) FILTER ({m.band})" for m in family.measures if m.band})
    if group:
        counters["live_candidates"] = "count(*) FILTER (NOT added AND route_has_live_data)"
    if question.group == "stop":
        cut_sql += " AND NOT added"
        counters["stop_occurrences"] = "count(*)"
        if timepoint_source is not None:
            counters["timepoint_exact"] = "count(*) FILTER (timepoint::INTEGER = 1)"
            counters["timepoint_approx"] = "count(*) FILTER (timepoint::INTEGER = 0)"
        if departure_stop_order(question):
            counters["observed_delay_seconds"] = "coalesce(sum(delay_seconds), 0)"
    elif question.group == "stop_id" or (question.group == "line" and question.stop is None):
        cut_sql += " AND NOT added"
    basis_counts = {
        name: f"count(*) FILTER (delay_seconds IS NOT NULL AND basis = '{name}')"
        for name in PUNCTUALITY_BASES
    }
    counters.update(basis_counts)
    aggregates = ", ".join(counters.values())
    group_columns = {
        "line": "route_id",
        "stop": "stop_id",
        "departure": "route_id, direction_id, departure_seconds",
    }.get(group or "")
    routes = "NULL"
    if group_columns and group in {"line", "departure"}:
        routes = (
            "CASE WHEN count(*) FILTER (NOT added AND route_id IS NOT NULL) > 0 THEN [route_id] END"
        )
    elif group:
        routes = "list(DISTINCT route_id) FILTER (NOT added AND route_id IS NOT NULL)"
    edge = f"floor(delay_seconds::DOUBLE / {DELAY_BIN_SECONDS})::BIGINT * {DELAY_BIN_SECONDS}"
    distribution = question.measure == DELAY_DISTRIBUTION_ID
    with_histogram = distribution or (for_vehicles and question.group is None) or any(
        measure.percentile is not None for measure in SELECTIONS[question.measure][1]
    )
    if not with_histogram:
        edge = "NULL::BIGINT"
    entity = (
        "row(route_id, direction_id, departure_seconds)"
        if group == "departure"
        else entity_sql(group, question.group, hour)
    )
    if clean_events:
        if question.group == "weekday_hour":
            entity = f"row(service_weekday, {hour})"
        elif question.group == "day_type":
            entity = (
                "row(CASE service_weekday WHEN 6 THEN 'saturday' "
                "WHEN 7 THEN 'sunday' ELSE 'weekday' END)"
            )
    group_by = f"GROUP BY {group_columns or 'entity'}, lower_edge"
    if group is None and question.group is None:
        group_by = "GROUP BY lower_edge"
    # Trip flags and the GTFS service-time conversion are invariant across a trip's stops.
    departure = f", ({departure_sql})::BIGINT AS departure_seconds" if group == "departure" else ""
    by_trip = (
        not with_histogram
        and group in {"line", "departure"}
        and question.hour is None
        and question.hour_range() is None
        and question.stop is None
    )
    stop_read_opts = (
        "hive_partitioning = false, union_by_name = true"
        if timepoint_source == "stop_events"
        else "hive_partitioning = false"
    )
    stop_scan = f"""
        FROM read_parquet(?, {stop_read_opts}) s
        WHERE s.provider = ? AND s.cleaning_version = ? AND s.service_date BETWEEN ? AND ?
        {type_cut}
    """
    rank_by_bin = group in {"line", "stop", "departure"} and (clean_events or not by_trip)
    by_delay_bin = rank_by_bin or (
        group is None and not for_vehicles and question.group != "stop"
    )
    stop_status = """
        CASE
            WHEN added THEN 1
            WHEN cancelled THEN 2
            WHEN without_live_data THEN 3
            WHEN scheduled AND capture_gap THEN 4
            WHEN scheduled THEN 5
            ELSE 6
        END AS unclassified_bucket
    """
    vehicle_filter = (
        "AND s.vehicle_id IN (SELECT vehicle_id FROM selected_vehicles)" if for_vehicles else ""
    )
    delay = (
        "s.delay_seconds"
        if by_delay_bin
        else "CASE WHEN scheduled AND NOT capture_gap THEN s.delay_seconds END"
    )
    ctes = f"""
        WITH {timepoint_cte}trips AS MATERIALIZED (
            SELECT service_date, trip_id, route_id, direction_id, scheduled_start_utc,
                scheduled_start_utc IS NULL AS added,
                NOT added AND state = 'cancelled' AS cancelled,
                NOT added AND NOT cancelled AND NOT route_has_live_data AS without_live_data,
                NOT (added OR cancelled OR without_live_data) AS scheduled,
                route_has_live_data,
                state_reason IS NOT DISTINCT FROM 'capture_gap' AS capture_gap
                {departure}
                {f", {stop_status}" if by_delay_bin else ""}
            FROM read_parquet(?, hive_partitioning = false)
            WHERE provider = ? AND cleaning_version = ? AND service_date BETWEEN ? AND ?
                {trip_cut}
        )"""
    if clean_events:
        clean_status = """
            CASE
                WHEN trip_exclusion_reason IS NULL THEN 5
                WHEN trip_exclusion_reason = 'added' THEN 1
                WHEN trip_exclusion_reason = 'cancelled' THEN 2
                WHEN trip_exclusion_reason = 'route_without_live_data' THEN 3
                WHEN trip_exclusion_reason = 'capture_gap' THEN 4
                ELSE 6
            END
        """
        ctes = f"""
            WITH {timepoint_cte}events AS (
                SELECT s.service_date, s.route_id, s.direction_id, s.stop_id, s.stop_sequence,
                    s.scheduled_local_hour, s.service_weekday, s.scheduled_start_seconds,
                    s.trip_exclusion_reason,
                    trip_exclusion_reason IS NOT DISTINCT FROM 'added' AS added,
                    trip_exclusion_reason IS NOT DISTINCT FROM 'cancelled' AS cancelled,
                    trip_exclusion_reason IS NOT DISTINCT FROM 'route_without_live_data'
                        AS without_live_data,
                    trip_exclusion_reason IS NOT DISTINCT FROM 'capture_gap' AS capture_gap,
                    (trip_exclusion_reason IS NULL OR capture_gap) AS scheduled,
                    route_has_live_data, s.trip_id, s.basis, {delay} AS delay_seconds
                    {timepoint_select}
                    {departure}
                    {f", {clean_status} AS unclassified_bucket" if by_delay_bin else ""}
                FROM read_parquet(?, {stop_read_opts}) s
                {timepoint_join}
                WHERE s.provider = ? AND s.cleaning_version = ? AND s.service_date BETWEEN ? AND ?
                {type_cut} {vehicle_filter}
            )"""
    elif by_trip:
        # Line and departure keys come from the trip. Roll up its stop counts before
        # joining so the range-wide aggregates process one row per trip.
        bands = {m.id: counters[m.id] for m in family.measures if m.band}
        stop_bands = ", ".join(
            f"{sql} AS {name}" for name, sql in bands.items() if name != "on_time"
        )
        classified = "scheduled AND NOT capture_gap"
        sums = (
            ("n", "scheduled"),
            ("classified", classified),
            ("n", "added"),
            ("n", "cancelled"),
            ("n", "without_live_data"),
            ("n", "scheduled AND capture_gap"),
            ("n - classified", classified),
            *(
                ("classified - early - late" if name == "on_time" else name, classified)
                for name in bands
            ),
            ("n", "NOT added AND route_has_live_data"),
            *((name, classified) for name in PUNCTUALITY_BASES),
        )
        aggregates = ", ".join(
            f"coalesce(sum({column}) FILTER ({condition}), 0)" for column, condition in sums
        )
        sample_key = "observed_trips" if group == "line" else "observed_service_dates"
        sample_expression = "count(*)" if group == "line" else "count(DISTINCT service_date)"
        counters[sample_key] = ""
        aggregates += f", {sample_expression} FILTER ({classified} AND classified > 0)"
        stop_bases = ", ".join(f"{sql} AS {key}" for key, sql in basis_counts.items())
        return (
            f"""
            {ctes}, stops AS (
                SELECT service_date, trip_id, count(*) AS n, count(delay_seconds) AS classified,
                    {stop_bands}, {stop_bases}
                {stop_scan}
                GROUP BY service_date, trip_id
            )
            SELECT {entity}, {edge} AS lower_edge, {routes}, {aggregates}
            FROM stops s JOIN trips t USING (service_date)
            WHERE s.trip_id IS NOT DISTINCT FROM t.trip_id AND {cut_sql}
            {group_by}
            """,
            parameters,
            counters,
            False,
        )
    else:
        ctes += f""", stops AS (SELECT * {stop_scan} {vehicle_filter}), events AS (
        SELECT s.service_date, t.route_id, t.direction_id, s.stop_id, s.stop_sequence,
            t.scheduled_start_utc,
            coalesce(s.scheduled_departure_utc, s.scheduled_arrival_utc) AS scheduled_stop_utc,
            added, cancelled, without_live_data, scheduled, route_has_live_data, capture_gap,
            s.trip_id, s.basis, {delay} AS delay_seconds
            {timepoint_select}
            {", departure_seconds" if departure else ""}
            {", unclassified_bucket" if by_delay_bin else ""}
        FROM stops s JOIN trips t USING (service_date)
        {timepoint_join}
        WHERE s.trip_id IS NOT DISTINCT FROM t.trip_id
    )"""
    # The Lines list applies the ranking floors itself, so the network-wide line series
    # carries the same observed-trip count a line ranking reads.
    line_series = (
        group is None
        and question.group == "line"
        and question.stop is None
        and question.line is None
        and clean_events
        and by_delay_bin
        and not for_vehicles
    )
    sample_columns: tuple[str, ...] = ()
    if group in {"line", "departure"} or line_series:
        sample_key = (
            "observed_trips" if group == "line" or line_series else "observed_service_dates"
        )
        distinct = "service_date" if group == "departure" else "(service_date, trip_id)"
        sample_columns = (
            ("route_id", "direction_id", "departure_seconds")
            if group == "departure"
            else ("route_id",)
        )
        sample_group = ", ".join(sample_columns)
        counters[sample_key] = ""
        # Both bins and ranking_samples aggregate directly from events so DuckDB can
        # stream one Parquet scan into both hash tables without materializing raw stops.
        ctes += f""", ranking_samples AS (
            SELECT {sample_group}, count(DISTINCT {distinct}) AS ranking_sample
            FROM events
            WHERE {cut_sql} AND scheduled AND NOT capture_gap AND delay_seconds IS NOT NULL
            GROUP BY {sample_group}
        )"""
        parameters.extend(filters)
    if by_delay_bin:
        # Delay bins are multiples of 15. Reserve 1 to 6 for unclassified stops, and
        # separate exactly +300 from its late neighbors until the final rollup.
        delay_bucket = (
            f"WHEN delay_seconds = {LATE_LIMIT_SECONDS} THEN {LATE_LIMIT_SECONDS + 1} ELSE {edge}"
            if with_histogram
            else (
                f"WHEN delay_seconds < {EARLY_LIMIT_SECONDS} THEN {EARLY_LIMIT_SECONDS - 1} "
                f"WHEN delay_seconds > {LATE_LIMIT_SECONDS} THEN {LATE_LIMIT_SECONDS + 2} "
                "ELSE 0"
            )
        )
        normalized_edge = (
            f"CASE WHEN bucket = {LATE_LIMIT_SECONDS + 1} THEN {LATE_LIMIT_SECONDS} "
            "WHEN bucket NOT BETWEEN 1 AND 6 THEN bucket END"
            if with_histogram
            else edge
        )
        if distribution:
            # Whole-minute bins share the punctuality cut: exactly +300 s
            # closes the last on-time bin, and +301 s opens the first late bin.
            delay_bucket = (
                f"WHEN delay_seconds < {DELAY_TAIL_START} "
                f"THEN {DELAY_TAIL_START - DELAY_MINUTE_SECONDS} "
                f"WHEN delay_seconds >= {DELAY_TAIL_END} THEN {DELAY_TAIL_END} "
                f"WHEN delay_seconds = {LATE_LIMIT_SECONDS} "
                f"THEN {LATE_LIMIT_SECONDS - DELAY_MINUTE_SECONDS} "
                f"ELSE floor(delay_seconds::DOUBLE / {DELAY_MINUTE_SECONDS})::BIGINT "
                f"* {DELAY_MINUTE_SECONDS}"
            )
        select_entity = f"{entity} AS entity, " if question.group else ""
        bin_group = final_group = "entity, " if question.group else ""
        result_entity = "entity" if question.group else entity
        bin_live = ""
        bin_routes = "NULL"
        bin_source = f"events WHERE {cut_sql}"
        bin_count = "count(*)"
        bin_bases = ", ".join(f"{sql} AS {name}" for name, sql in basis_counts.items())
        reason = "unclassified_bucket"
        excluded = "unclassified_bucket <> 5"
        if by_exact_delay:
            # The network has many stops at each exact delay. Compute the
            # histogram edges from those counts instead of from every stop.
            ctes += f""", delays AS (
                SELECT trip_exclusion_reason, delay_seconds, basis, count(*) AS n
                FROM events WHERE {cut_sql}
                GROUP BY trip_exclusion_reason, delay_seconds, basis
            )"""
            bin_source = "delays"
            bin_count = "sum(n)"
            bin_bases = ", ".join(
                f"sum(n) FILTER (delay_seconds IS NOT NULL AND basis = '{name}') AS {name}"
                for name in PUNCTUALITY_BASES
            )
            reason = clean_status
            excluded = "trip_exclusion_reason IS NOT NULL"
        if clean_events and question.group in HOUR_GROUPS:
            keys = (
                f"service_weekday, {hour}" if question.group == "weekday_hour" else hour
            )
            select_entity = bin_group = final_group = f"{keys}, "
            result_entity = f"row({keys})"
        elif line_series:
            select_entity = bin_group = final_group = "route_id, "
            result_entity = "row(route_id)"
        if rank_by_bin:
            assert group_columns is not None
            final_group = f"{group_columns}, "
            result_entity = entity
            if group == "stop":
                # Resolve distinct route membership on the partial counts.
                select_entity = bin_group = "stop_id, route_id, "
                bin_routes = "list(DISTINCT route_id) FILTER (bucket <> 1 AND route_id IS NOT NULL)"
            else:
                select_entity = bin_group = final_group
                bin_routes = (
                    "CASE WHEN count(*) FILTER (bucket <> 1 AND route_id IS NOT NULL) > 0 "
                    "THEN [route_id] END"
                )
            bin_live = ", count(*) FILTER (NOT added AND route_has_live_data) AS live"
        count_expressions = [
            (
                "scheduled",
                "coalesce(sum(n) FILTER (bucket IN (4, 5) OR bucket NOT BETWEEN 1 AND 6), 0)",
            ),
            ("classified", "coalesce(sum(n) FILTER (bucket NOT BETWEEN 1 AND 6), 0)"),
            ("added", "coalesce(sum(n) FILTER (bucket = 1), 0)"),
            ("cancelled", "coalesce(sum(n) FILTER (bucket = 2), 0)"),
            ("route_without_live_data", "coalesce(sum(n) FILTER (bucket = 3), 0)"),
            ("capture_gap", "coalesce(sum(n) FILTER (bucket = 4), 0)"),
            ("unclassified", "coalesce(sum(n) FILTER (bucket = 5), 0)"),
            ("early", f"coalesce(sum(n) FILTER (bucket < {EARLY_LIMIT_SECONDS}), 0)"),
            (
                "on_time",
                f"coalesce(sum(n) FILTER (bucket NOT BETWEEN 1 AND 6 "
                f"AND bucket BETWEEN {EARLY_LIMIT_SECONDS} AND {LATE_LIMIT_SECONDS - 1} "
                f"OR bucket = {LATE_LIMIT_SECONDS + 1}), 0)",
            ),
            (
                "late",
                f"coalesce(sum(n) FILTER (bucket >= {LATE_LIMIT_SECONDS} "
                f"AND bucket <> {LATE_LIMIT_SECONDS + 1}), 0)",
            ),
        ]
        if rank_by_bin:
            count_expressions.append(("live_candidates", "sum(live)"))
        count_expressions.extend(
            (name, f"coalesce(sum({name}) FILTER (bucket NOT BETWEEN 1 AND 6), 0)")
            for name in PUNCTUALITY_BASES
        )
        rollup_counts = ", ".join(f"{expr} AS {name}" for name, expr in count_expressions)
        packed_histogram = with_histogram and not distribution
        if packed_histogram:
            # Pack each entity's delay histogram into parallel lists so DuckDB returns
            # one row per entity instead of one row per (entity, delay bin).
            edge_select = (
                f"list(CASE WHEN bucket = {LATE_LIMIT_SECONDS + 1} THEN {LATE_LIMIT_SECONDS} "
                "ELSE bucket END) FILTER (bucket NOT BETWEEN 1 AND 6) AS hist_edges, "
                "list(n) FILTER (bucket NOT BETWEEN 1 AND 6) AS hist_counts"
            )
            outer_edge_select = "t.hist_edges, t.hist_counts"
            rollup_group_by = (
                f"GROUP BY {final_group[:-2]}" if final_group else "HAVING count(*) > 0"
            )
        else:
            edge_select = f"{normalized_edge} AS lower_edge"
            outer_edge_select = "t.lower_edge"
            rollup_group_by = f"GROUP BY {final_group}lower_edge"
        bins_cte = f"""
            bins AS (
                SELECT {select_entity}
                    CASE WHEN delay_seconds IS NULL OR {excluded}
                        THEN {reason} {delay_bucket} END AS bucket,
                    {bin_count} AS n {bin_live}, {bin_bases}
                FROM {bin_source}
                GROUP BY {bin_group}bucket
            )"""
        if sample_columns:
            sample_group = ", ".join(sample_columns)
            join_on = " AND ".join(
                f"t.{col} IS NOT DISTINCT FROM r.{col}" for col in sample_columns
            )
            outer_counts = ", ".join(f"t.{name}" for name, _ in count_expressions)
            return (
                f"""
                {ctes}, {bins_cte}, totals AS (
                    SELECT {sample_group}, {result_entity} AS entity, {edge_select},
                        {bin_routes} AS routes, {rollup_counts}
                    FROM bins
                    {rollup_group_by}
                )
                SELECT t.entity, {outer_edge_select}, t.routes, {outer_counts},
                    coalesce(r.ranking_sample, 0)
                FROM totals t
                LEFT JOIN ranking_samples r ON {join_on}
                """,
                parameters,
                counters,
                packed_histogram,
            )
        return (
            f"""
            {ctes}, {bins_cte}
            SELECT {result_entity} AS entity, {edge_select}, {bin_routes}, {rollup_counts}
            FROM bins
            {rollup_group_by}
            """,
            parameters,
            counters,
            packed_histogram,
        )
    return (
        f"""
        {ctes}
        SELECT {entity} AS entity,
            {edge} AS lower_edge, {routes}, {aggregates}
        FROM events WHERE {cut_sql}
        {group_by}
        """,
        parameters,
        counters,
        False,
    )


def punctuality_values(
    family: Family,
    selected: tuple[Measure, ...],
    counts: Counter[str],
    histogram: Counter[int],
    missing_days: bool,
) -> tuple[str, dict[str, float | None]]:
    classified, scheduled = counts["classified"], counts["scheduled"]
    state = compute_state(
        family,
        classified,
        scheduled,
        counts["capture_gap"],
        counts["route_without_live_data"],
        missing_days,
    )
    values: dict[str, float | None] = dict.fromkeys(m.id for m in selected)
    if state == "measured":
        bins = sorted(histogram.items()) if histogram else []
        for measure in selected:
            values[measure.id] = (
                counts[measure.id] / classified
                if measure.percentile is None
                else _percentile(bins, classified, measure.percentile)
            )
    return state, values


def punctuality_evidence(
    family: Family, counts: Counter[str], included: list[str]
) -> dict[str, Any]:
    scheduled = counts["scheduled"]
    return {
        "counts": {
            key: counts[key] if included else None
            for key in (
                "scheduled", "classified", *(m.id for m in family.measures if m.band),
                *PUNCTUALITY_BASES,
                *(key for key in ("observed_trips", "observed_service_dates") if key in counts),
            )
        },
        "excluded": {
            key: counts[key] if included else None
            for key in PUNCTUALITY_COUNTS
            if key not in ("scheduled", "classified")
        },
        **coverage_evidence(family, counts["classified"], scheduled),
    }


def punctuality_answer(
    family: Family,
    selected: tuple[Measure, ...],
    counts: Counter[str],
    histogram: Counter[int],
    included: list[str],
    missing_days: bool,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    state, values = punctuality_values(family, selected, counts, histogram, missing_days)
    return (
        state,
        values,
        punctuality_evidence(family, counts, included),
        dict.fromkeys(values, counts["classified"]),
    )


def _evaluate_punctuality(
    family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    _hour: int | None,
    _hour_range: tuple[int, int] | None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    return punctuality_answer(
        family, selected, totals.counts, totals.histogram, window.included, window.no_days_measured
    )


PUNCTUALITY = Family(
    id=PUNCTUALITY_ID,
    label=Text("Punctuality", "Ponctualité"),
    method_version="punctuality-v3",
    since="2026-11-22",
    tables=(STOP_EVENTS, TRIP_DAYS),
    query=punctuality_rows,
    evaluator=_evaluate_punctuality,
    minimum_sample=MIN_CLASSIFIED_STOP_EVENTS,
    coverage=PUNCTUALITY_COVERAGE,
    ranking_floors={
        "line": {"classified": 100, "observed_trips": 20},
        "stop": {"classified": 50},
        "departure": {"observed_service_dates": 5, "classified": 30},
    },
    counts=Text(
        "Each scheduled stop on each trip counts once, and each share is out of the "
        "stops with a measured delay. Negative values mean early; positive values mean late. "
        "Long trips and frequent lines carry more weight because each stop counts once, and "
        "multi-day totals pool stop events so busier weekdays weigh more. The whole record "
        "was recomputed with this method on 22 November 2026. The archived timetable and trip "
        "timing assign the service day, including trips that cross midnight. "
        "At a trip’s first stop, departure is taken from the last nearby "
        "stopped report before the vehicle is seen further along. When a feed never reports "
        "vehicles as stopped during the day’s capture window, arrival is estimated when "
        "consecutive GPS fixes at most 160 s apart cross into 50 m of the stop, and first-stop "
        "departure uses the last fix within 50 m before the vehicle reaches a later stop. "
        "Without a qualifying vehicle observation, Transit uses an exact agency time or the "
        "last prediction before confirmed passage.",
        "Chaque arrêt prévu de chaque trajet compte une fois, et chaque part se calcule "
        "sur les arrêts dont le retard a été mesuré. Un nombre négatif indique une "
        "avance et un nombre positif, un retard. Les trajets longs et les lignes fréquentes "
        "pèsent davantage parce que chaque arrêt compte une fois, et les totaux sur plusieurs "
        "jours regroupent les passages, donc les journées plus achalandées pèsent plus lourd. "
        "Tout le bilan a été recalculé avec cette méthode le 22 novembre 2026. L’horaire "
        "archivé et les heures du trajet déterminent le jour de service, même après minuit. "
        "Au premier arrêt, le départ correspond au dernier "
        "relevé du véhicule immobilisé à proximité avant qu’il soit vu plus loin. Si un flux "
        "ne signale aucun véhicule à l’arrêt pendant la collecte du jour de service, l’arrivée "
        "est estimée lorsque deux positions GPS espacées d’au plus 160\u00a0s entrent dans un "
        "rayon de 50\u00a0m de l’arrêt, et le départ au premier arrêt utilise la dernière "
        "position dans ce rayon avant qu’il soit vu à un arrêt suivant. Sans observation valide "
        "du véhicule, Transit utilise une heure exacte de la société de transport ou la "
        "dernière prévision avant le passage confirmé.",
    ),
    exclusions=Text(
        "Added trips, cancelled trips and lines without live data are left out of every rate. "
        "Scheduled stops without a measured delay stay in the scheduled count. An unobserved "
        "stop is marked as a capture gap when any required live feed lacked continuous "
        "capture at its scheduled time.",
        "Les trajets ajoutés, les trajets annulés et les lignes sans données en direct sont "
        "exclus de tous les taux. Les arrêts prévus sans retard mesuré restent dans le total "
        "prévu. Un arrêt non observé est marqué comme touché par "
        "une interruption si la collecte d’un flux requis n’était pas continue à l’heure prévue.",
    ),
    limits=Text(
        "It cannot tell how long riders waited, how many people were on board or why a vehicle "
        "was early or late. Results cover measured days only, and a small sample can be "
        "dominated by a few stops.",
        "Elle ne dit pas combien de temps les usagers ont attendu, combien de personnes "
        "étaient à bord ni pourquoi un véhicule était en avance ou en retard. Le résultat "
        "porte seulement sur les jours mesurés, et quelques arrêts peuvent peser lourd dans "
        "un petit échantillon.",
    ),
    measures=(
        Measure(
            "early",
            "share",
            Text(
                f"Share of measured stops more than {abs(EARLY_LIMIT_SECONDS) // 60} minute early.",
                "Part des arrêts mesurés avec plus d’une minute d’avance.",
            ),
            band=f"delay_seconds < {EARLY_LIMIT_SECONDS}",
            count_label=Text("Early stops", "Arrêts en avance"),
            worst_first_descending=True,
        ),
        Measure(
            "on_time",
            "share",
            Text(
                f"Share of measured stops from {abs(EARLY_LIMIT_SECONDS) // 60} minute early to "
                f"{LATE_LIMIT_SECONDS // 60} minutes late, including both limits.",
                f"Part des arrêts mesurés entre {abs(EARLY_LIMIT_SECONDS) // 60} minute d’avance "
                f"et {LATE_LIMIT_SECONDS // 60} minutes de retard, limites incluses.",
            ),
            band=f"delay_seconds BETWEEN {EARLY_LIMIT_SECONDS} AND {LATE_LIMIT_SECONDS}",
            count_label=Text("On-time stops", "Arrêts à l’heure"),
        ),
        Measure(
            "late",
            "share",
            Text(
                f"Share of measured stops more than {LATE_LIMIT_SECONDS // 60} minutes late.",
                f"Part des arrêts mesurés avec plus de {LATE_LIMIT_SECONDS // 60} minutes "
                "de retard.",
            ),
            band=f"delay_seconds > {LATE_LIMIT_SECONDS}",
            count_label=Text("Late stops", "Arrêts en retard"),
            worst_first_descending=True,
        ),
        Measure(
            "median_delay",
            "seconds",
            Text(
                "Middle delay across measured stops: half were at or below it, half at or above.",
                "Retard médian aux arrêts mesurés\u00a0: la moitié des passages étaient à ce "
                "niveau ou en dessous, l’autre moitié au-dessus.",
            ),
            percentile=50,
            worst_first_descending=True,
        ),
        Measure(
            "p90_delay",
            "seconds",
            Text(
                "Delay at or below which about 9 in 10 measured stops fall.",
                "Retard que ne dépassent pas environ 90\u00a0% des arrêts mesurés.",
            ),
            percentile=90,
            worst_first_descending=True,
        ),
    ),
)

DELAY_DISTRIBUTION = Measure(
    id=DELAY_DISTRIBUTION_ID,
    unit="share",
    definition=Text(
        "Share of recorded stop arrivals falling in each one-minute delay band against the "
        "timetable. Outer bands count more than 5 minutes early and 15 minutes late or more. "
        "Exactly 1 minute early and exactly 5 minutes late both count as on time.",
        "Part des passages enregistrés dans chaque tranche d’une minute par rapport à "
        "l’horaire. Les tranches extrêmes comptent plus de 5 minutes d’avance et 15 minutes de "
        "retard ou plus. Un passage avec exactement 1 minute d’avance ou 5 minutes de retard "
        "est à l’heure.",
    ),
    ranking_kinds=(),
)
