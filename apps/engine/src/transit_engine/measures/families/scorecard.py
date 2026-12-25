"""Open-data scorecard family: feed polling, vehicle fields, coverage and predictions."""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from functools import partial as bind
from time import perf_counter
from typing import Any

import duckdb

from transit_engine.capture import (
    MAX_POLL_SPACING_SECONDS,
    POLL_FEED_PATTERN,
    capture_gap_seconds,
    feed_family_sql,
)
from transit_engine.clean_manifest import (
    ALERT_VERSION,
    FEED_POLLS,
    PREDICTION_SAMPLES,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_engine.histogram import DELAY_BIN_SECONDS, percentile
from transit_engine.measures.families.vehicles import (
    vehicle_cadence_join,
    vehicle_cadence_sql,
    vehicle_duration_us_sql,
    vehicle_end_sql,
    vehicle_hour_weight_sql,
    vehicle_tail_sql,
)
from transit_engine.measures.model import (
    FEED_MEASURES,
    MIN_PREDICTION_SAMPLES,
    PARTIAL,
    PRODUCT_NAME,
    SCORECARD,
    STATES,
    Family,
    Measure,
    Question,
    Text,
    info,
)
from transit_engine.measures.window import (
    DayProbeCache,
    cuts,
    daily_partial,
    hour_range_sql,
    read_window,
    route_type_clause,
)
from transit_engine.series import (
    LOCAL_HOUR,
    LOCAL_HOUR_BUCKET,
    local_hour_sql,
    local_offset_periods,
)
from transit_engine.store import Store, parquet_relation, parquet_scope, table_scan

FEEDS = ("trip_updates", "vehicle_positions", "alerts")
VEHICLE_FIELDS = {
    "trip": "trip_id IS NOT NULL",
    "route": "route_id IS NOT NULL",
    "stop": "stop_id IS NOT NULL",
    "current_status": "current_status IS NOT NULL",
    "occupancy": "occupancy_status IS NOT NULL OR occupancy_percentage IS NOT NULL",
    "position": "latitude IS NOT NULL AND longitude IS NOT NULL",
}
HORIZONS = (1, 3, 5, 10, 15, 20, 30)
MIN_SCORECARD_SAMPLES = 20
MAX_FEED_SECONDS = 600
_OVERFLOW = MAX_FEED_SECONDS + 1
_PREDICTION_BASES = (
    "vehicle_stopped",
    "vehicle_nearby",
    "trip_update_reported",
    "trip_update_passed",
)
_VALID_POLL_RESULTS = ("ok", "empty", "duplicate")
_VALID_POLL_RESULTS_SQL = ", ".join(f"'{result}'" for result in _VALID_POLL_RESULTS)
POLL_BATCH_SECONDS = 14 * 86_400
_MICROSECONDS = 1_000_000
_STATE_PRIORITY = (
    "measured",
    "too_few_to_judge",
    "unknown",
    "no_live_data",
    "not_published",
    "not_tracked",
    "not_measured",
)
_POLL_SCOPE = f"""
    {parquet_scope(multi_version=True)}
    AND regexp_matches(feed, '{POLL_FEED_PATTERN}')
"""
_FAMILY = feed_family_sql(pattern=POLL_FEED_PATTERN)
# Clean windows can overlap around midnight. Time batches keep each attempt and all
# its copies together, even when those copies come from different cleaning versions.
# ``endpoint`` keeps the publishing endpoint; ``feed`` is its scorecard family.
_POLLS = f"""
    SELECT DISTINCT ON (endpoint, captured_at_utc, attempt_id)
        CASE WHEN family IN ('i3_alerts', 'service_alerts') THEN 'alerts' ELSE family END
            AS feed,
        endpoint, epoch_us(captured_at_utc) AS captured, attempt_id, result,
        epoch_us(feed_timestamp_utc) AS published
    FROM (
        SELECT *, feed AS endpoint, {_FAMILY} AS family
        FROM {parquet_relation()}
        WHERE {_POLL_SCOPE} AND captured_at_utc >= ? AND captured_at_utc < ?
    )
    ORDER BY endpoint, captured_at_utc, attempt_id,
        CASE result WHEN 'ok' THEN 0 WHEN 'empty' THEN 1 WHEN 'duplicate' THEN 2 ELSE 3 END,
        service_date
"""

_FEED_HISTOGRAM_LIMITS = Text(
    "Percentiles above 10 minutes are reported as over 10 minutes. Median and 90th percentile "
    "use 1-s bins up to 10 minutes.",
    "Un centile dépassant 10 minutes est indiqué comme supérieur à 10 minutes. La médiane et "
    "le 90e centile utilisent des classes de 1\u00a0s jusqu’à 10 minutes.",
)
_VEHICLE_SCORECARD_LIMITS = Text(
    "Vehicle reporting time is inferred from received positions rather than continuous tracking. "
    "Each state extends toward the vehicle’s next report, capped at three reporting intervals "
    "after its last sighting (or one interval for the final sighting), using that day’s median "
    "spacing between feed publications; an hour filter keeps only time within that local hour.",
    "La durée de signalement est estimée à partir des positions reçues plutôt que d’un suivi "
    "continu. Chaque état se prolonge jusqu’au relevé suivant du véhicule, au plus trois "
    "intervalles de signalement après son dernier relevé (ou un intervalle pour le dernier), selon "
    "l’écart médian entre les publications du flux ce jour-là\u00a0; le filtre horaire ne retient "
    "que la "
    "durée comprise dans cette heure locale.",
)


@dataclass
class Result:
    value: Any = None
    state: str = "not_measured"
    counts: dict[str, Any] = field(default_factory=dict)
    excluded: dict[str, Any] = field(default_factory=dict)
    states: dict[str, str] = field(default_factory=dict)
    gap_days: list[str] = field(default_factory=list)


def _state(states: dict[str, str], fallback: str = "not_measured") -> str:
    return next(
        (state for state in _STATE_PRIORITY if state in states.values()),
        fallback,
    )


def _poll_batches(
    conn: duckdb.DuckDBPyConnection, paths: list[str], city: str, versions: list[str]
) -> Iterator[list[object]]:
    if not paths:
        return
    batch_us = POLL_BATCH_SECONDS * _MICROSECONDS
    files: defaultdict[int, list[str]] = defaultdict(list)
    for path, first, last in conn.execute(
        f"""
        SELECT filename, epoch_us(min(captured_at_utc)), epoch_us(max(captured_at_utc))
        FROM {parquet_relation()}
        WHERE {_POLL_SCOPE} GROUP BY filename
        """,
        [paths, city, versions],
    ).fetchall():
        for batch in range(first // batch_us, last // batch_us + 1):
            files[batch].append(path)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    for batch, inputs in sorted(files.items()):
        lower = epoch + timedelta(seconds=batch * POLL_BATCH_SECONDS)
        yield [inputs, city, versions, lower, lower + timedelta(seconds=POLL_BATCH_SECONDS)]


def _feed_batch_metrics(
    conn: duckdb.DuckDBPyConnection,
    scope: list[object],
    *,
    want_interval: bool,
    want_age: bool,
    previous: list[dict[str, object]],
    max_gap_seconds: int = MAX_POLL_SPACING_SECONDS,
) -> tuple[
    list[tuple[Any, ...]],
    list[tuple[Any, ...]],
    list[tuple[Any, ...]],
]:
    if not want_interval and not want_age:
        outcomes = conn.execute(
            f"SELECT feed, result, count(*), count(published) FROM ({_POLLS}) "
            "GROUP BY feed, result",
            scope,
        ).fetchall()
        return outcomes, [], []

    ctes = [
        f"polls AS MATERIALIZED ({_POLLS})",
        "outcomes AS (SELECT feed, result, count(*) AS attempts, count(published) AS dated "
        "FROM polls GROUP BY feed, result)",
        f"""timed AS (
            SELECT feed, endpoint, captured, attempt_id,
                CASE WHEN result IN ({_VALID_POLL_RESULTS_SQL}) THEN published END AS published
            FROM polls
        )""",
    ]
    params: list[object] = list(scope)
    if want_interval:
        # Carry the last attempt time, last valid publication and outstanding gap
        # since the last update across batches. Seed rows participate in windows only.
        # Each endpoint is its own publisher: spacing, runs and timestamp order are
        # followed per endpoint, and only the bins combine a family's endpoints.
        ctes.append(
            f"""entries AS (
                SELECT feed, endpoint, captured, attempt_id, published, false AS prior_gap
                FROM timed
                UNION ALL
                SELECT feed, endpoint, captured, '' AS attempt_id, published, prior_gap
                FROM (SELECT unnest(?::STRUCT(
                    feed VARCHAR, endpoint VARCHAR, captured BIGINT, published BIGINT,
                    prior_gap BOOLEAN
                )[], recursive := true))
            ), steps AS (
                SELECT *, captured - lag(captured) OVER captures AS spacing
                FROM entries
                WINDOW captures AS (PARTITION BY endpoint ORDER BY captured, attempt_id)
            ), runs AS (
                SELECT *, count(*) FILTER (spacing > {max_gap_seconds * _MICROSECONDS})
                    OVER (PARTITION BY endpoint ORDER BY captured, attempt_id
                          ROWS UNBOUNDED PRECEDING) - prior_gap::INTEGER AS run
                FROM steps
            ), timestamped AS (
                SELECT *, lag(published) OVER (
                    PARTITION BY endpoint ORDER BY captured, attempt_id
                ) AS previous
                FROM runs WHERE published IS NOT NULL
            ), changes AS (
                SELECT * FROM timestamped WHERE published IS DISTINCT FROM previous
            ), updates AS (
                SELECT feed, (published - previous) / {_MICROSECONDS} AS seconds,
                    run <> lag(run) OVER (PARTITION BY endpoint ORDER BY captured, attempt_id)
                        AS capture_gap
                FROM changes
            ), last_update AS (
                SELECT endpoint, max(run) AS update_run FROM changes GROUP BY endpoint
            ), checkpoint AS (
                SELECT any_value(feed) AS feed, endpoint,
                    arg_max(captured, row(captured, attempt_id)) AS captured,
                    arg_max(published, row(captured, attempt_id)) AS published,
                    coalesce(max(run + runs.prior_gap::INTEGER) > update_run, false) AS prior_gap
                FROM runs LEFT JOIN last_update USING (endpoint)
                GROUP BY endpoint, update_run
            ), interval_classified AS (
                SELECT feed, seconds, CASE WHEN capture_gap THEN 'capture_gap'
                    WHEN seconds < 0 THEN 'backwards_timestamp' END AS reason
                FROM updates WHERE seconds IS NOT NULL
            ), interval_bins AS (
                SELECT feed, reason, CASE WHEN reason IS NULL THEN
                        CASE WHEN seconds > {MAX_FEED_SECONDS} THEN {_OVERFLOW}
                             ELSE floor(seconds)::BIGINT END
                    END AS edge, count(*) AS occurrences,
                    count(*) FILTER (seconds < 0) AS negatives
                FROM interval_classified GROUP BY feed, reason, edge
            )"""
        )
        params.append(previous)
    if want_age:
        ctes.append(
            f"""age_classified AS (
                SELECT feed, seconds, CASE WHEN seconds < 0 THEN 'clock_skew' END AS reason
                FROM (
                    SELECT feed, (captured - published) / {_MICROSECONDS} AS seconds
                    FROM timed
                ) WHERE seconds IS NOT NULL
            ), age_bins AS (
                SELECT feed, reason, CASE WHEN reason IS NULL THEN
                        CASE WHEN seconds > {MAX_FEED_SECONDS} THEN {_OVERFLOW}
                             ELSE floor(seconds)::BIGINT END
                    END AS edge, count(*) AS occurrences,
                    count(*) FILTER (seconds < 0) AS negatives
                FROM age_classified GROUP BY feed, reason, edge
            )"""
        )
    interval_select = (
        "(SELECT list(row(feed, reason, edge, occurrences, negatives)) FROM interval_bins)"
        if want_interval
        else "NULL"
    )
    checkpoint_select = "(SELECT list(checkpoint) FROM checkpoint)" if want_interval else "NULL"
    age_select = (
        "(SELECT list(row(feed, reason, edge, occurrences, negatives)) FROM age_bins)"
        if want_age
        else "NULL"
    )
    row = conn.execute(
        f"""
        WITH {", ".join(ctes)}
        SELECT (SELECT list(row(feed, result, attempts, dated)) FROM outcomes),
            {interval_select},
            {checkpoint_select},
            {age_select}
        """,
        params,
    ).fetchone() or (None, None, None, None)
    outcomes_rows, interval_rows, checkpoint, age_rows = row
    if want_interval:
        previous[:] = checkpoint or []
    return outcomes_rows or [], interval_rows or [], age_rows or []


def _feed_percentile(
    bins: Counter[int], count: int, percent: int, *, continuous: bool
) -> float | str:
    rank, remainder = divmod((count - 1) * percent, 100)
    if rank + bool(remainder) >= count - bins[_OVERFLOW]:
        return "over_10_minutes"
    return percentile(
        sorted(bins.items()),
        count,
        percent,
        width=1,
        ceiling=MAX_FEED_SECONDS,
        continuous=continuous,
    )


def feed_results(
    conn: duckdb.DuckDBPyConnection,
    paths: list[str],
    city: str,
    versions: list[str],
    selected: set[str],
    declared_feeds: set[str],
    max_gap_seconds: int = MAX_POLL_SPACING_SECONDS,
) -> dict[str, Result]:
    batches = list(_poll_batches(conn, paths, city, versions))
    by_result: dict[str, Counter[str]] = {feed: Counter() for feed in FEEDS}
    dated = Counter[str]()
    want_interval = "feed_update_interval" in selected
    want_age = "feed_age_at_capture" in selected
    measure_bins: dict[str, dict[str, Counter[int]]] = {
        "feed_update_interval": {feed: Counter() for feed in FEEDS},
        "feed_age_at_capture": {feed: Counter() for feed in FEEDS},
    }
    measure_exclusions: dict[str, dict[str, Counter[str]]] = {
        "feed_update_interval": {feed: Counter() for feed in FEEDS},
        "feed_age_at_capture": {feed: Counter() for feed in FEEDS},
    }
    backwards = Counter[str]()
    previous: list[dict[str, object]] = []
    for scope in batches:
        outcomes_rows, interval_rows, age_rows = _feed_batch_metrics(
            conn,
            scope,
            want_interval=want_interval,
            want_age=want_age,
            previous=previous,
            max_gap_seconds=max_gap_seconds,
        )
        for feed, result, count, timestamps in outcomes_rows:
            by_result[feed][result] += count
            if result in _VALID_POLL_RESULTS:
                dated[feed] += timestamps
        for feed, reason, edge, count, negatives in interval_rows:
            backwards[feed] += negatives
            if reason is None:
                measure_bins["feed_update_interval"][feed][edge] += count
            else:
                measure_exclusions["feed_update_interval"][feed][reason] += count
        for feed, reason, edge, count, _negatives in age_rows:
            if reason is None:
                measure_bins["feed_age_at_capture"][feed][edge] += count
            else:
                measure_exclusions["feed_age_at_capture"][feed][reason] += count

    present = {
        feed for feed in FEEDS if by_result[feed] or feed in declared_feeds or feed != "alerts"
    }
    results = {}
    for measure in FEED_MEASURES:
        if measure not in selected:
            continue
        bins = (
            {feed: measure_bins[measure][feed] for feed in present}
            if measure != "poll_success"
            else {feed: Counter[int]() for feed in present}
        )
        exclusions = (
            {feed: Counter(measure_exclusions[measure][feed]) for feed in present}
            if measure != "poll_success"
            else {feed: Counter[str]() for feed in present}
        )
        states = {}
        counts = {}
        values: dict[str, Any] = {}
        for feed in FEEDS:
            if feed not in present:
                continue
            outcomes = by_result[feed]
            attempts = outcomes.total()
            successes = sum(outcomes[result] for result in _VALID_POLL_RESULTS)
            count = bins[feed].total()
            counts[feed] = {
                "attempts": attempts,
                "successful": successes,
                "by_result": {
                    result: outcomes[result] for result in (*_VALID_POLL_RESULTS, "error")
                },
            }
            if feed == "alerts" and not attempts:
                counts[feed]["reason"] = "no_alert_attempt_rows"
            if measure != "poll_success":
                counts[feed].update(
                    timestamped_successes=dated[feed],
                    samples=count,
                    overflow=bins[feed][_OVERFLOW],
                )
                exclusions[feed]["missing_timestamp"] = successes - dated[feed]
            if measure == "feed_update_interval":
                counts[feed]["backwards_timestamps"] = backwards[feed]
            sample = attempts if measure == "poll_success" else count
            has_value = sample >= MIN_SCORECARD_SAMPLES
            states[feed] = (
                "measured"
                if has_value
                else "too_few_to_judge"
                if sample
                else "unknown"
                if attempts
                else "not_measured"
            )
            if measure == "poll_success":
                counts[feed]["empty_share"] = outcomes["empty"] / attempts if has_value else None
                values[feed] = successes / attempts if has_value else None
            else:
                values[feed] = {
                    f"{label}_seconds": _feed_percentile(
                        bins[feed], count, percent, continuous=measure == "feed_age_at_capture"
                    )
                    if has_value
                    else None
                    for label, percent in (("median", 50), ("p90", 90))
                }
        results[measure] = Result(
            values, _state(states, "not_measured"), counts, exclusions, states
        )
    return results


def vehicle_counts(
    conn: duckdb.DuckDBPyConnection,
    paths: list[str],
    polls: list[str],
    trips: list[str] | None,
    city: str,
    versions: list[str],
    filters: str,
    arguments: list[object],
    hour: int | None,
    hour_range: tuple[int, int] | None = None,
    *,
    start_date: date | None = None,
    end_date: date | None = None,
) -> tuple[dict[str, int], list[str]]:
    direction = "t.direction_id" if trips else "NULL::INTEGER"
    trip_join_scan = table_scan(trips, alias="t") if trips else None
    join = (
        f"""
        LEFT JOIN {trip_join_scan.relation}
        ON (v.provider, v.cleaning_version, v.service_date, v.trip_id) =
           (t.provider, t.cleaning_version, t.service_date, t.trip_id)
    """
        if trip_join_scan is not None
        else ""
    )
    tail = vehicle_tail_sql("v.next_start", "v.last_seen_at_utc", "cadence.cadence_us")
    weight = vehicle_duration_us_sql(
        "captured_at_utc", "last_seen_at_utc", "tail_us", "cadence_us"
    )
    tie_breaker = ", filename" if len(paths) > 1 else ""
    reading = "true"
    weight_args: list[object] = []
    reading_args: list[object] = []
    if hour is not None or hour_range is not None:
        if start_date is not None and end_date is not None:
            periods = local_offset_periods(conn, start_date, end_date)
            segment_hour = local_hour_sql(
                conn, "hour_start", start_date, end_date, periods=periods
            )
            captured_hour = local_hour_sql(
                conn, "captured_at_utc", start_date, end_date, periods=periods
            )
        else:
            segment_hour = LOCAL_HOUR.format("hour_start")
            captured_hour = LOCAL_HOUR.format("captured_at_utc")
        if hour is not None:
            weight = vehicle_hour_weight_sql(
                segment_hour,
                LOCAL_HOUR_BUCKET.format("captured_at_utc"),
            )
            reading = f"(weight > 0 OR {captured_hour} = ?)"
            weight_args = [hour]
            reading_args = [hour]
        else:
            assert hour_range is not None
            seg_predicate, seg_bounds = hour_range_sql(segment_hour, hour_range)
            cap_predicate, cap_bounds = hour_range_sql(captured_hour, hour_range)
            weight = vehicle_hour_weight_sql(
                segment_hour,
                LOCAL_HOUR_BUCKET.format("captured_at_utc"),
                predicate=seg_predicate,
            )
            reading = f"(weight > 0 OR {cap_predicate})"
            weight_args = seg_bounds
            reading_args = cap_bounds
    fields = ", ".join(
        f"coalesce(sum(weight) FILTER ({published}), 0)" for published in VEHICLE_FIELDS.values()
    )
    pos_scan = table_scan(paths, city=city, version=versions)
    row = conn.execute(
        f"""
        WITH sequenced AS (
            SELECT *, lead(captured_at_utc) OVER (
                PARTITION BY vehicle_id ORDER BY captured_at_utc{tie_breaker}
            ) AS next_start
            {pos_scan.from_where}
        ), cadence AS ({vehicle_cadence_sql("cleaning_version = ANY(?)")}
        ), vehicles AS (
            SELECT v.*, cadence.cadence_us, {direction} AS direction_id,
                {vehicle_end_sql(
                    "v.captured_at_utc", "v.last_seen_at_utc", tail, "cadence.cadence_us"
                )} AS ends_at,
                {tail} AS tail_us
            FROM sequenced v {vehicle_cadence_join("v.last_seen_at_utc")} {join}
        ), weighted AS (
            SELECT *, {weight} AS weight FROM vehicles WHERE {filters}
        ), selected AS (
            SELECT * FROM weighted WHERE {reading}
        )
        SELECT coalesce(sum(weight), 0), count(*), {fields},
            list(DISTINCT vehicle_id) FILTER (trip_id IS NULL)
        FROM selected
        """,
        [
            *pos_scan.params,
            polls,
            city,
            versions,
            *(trip_join_scan.params if trip_join_scan is not None else ()),
            *weight_args,
            *arguments,
            *reading_args,
        ],
    ).fetchone()
    assert row is not None
    return dict(zip(("reporting_us", "intervals", *VEHICLE_FIELDS), row[:-1], strict=True)), (
        row[-1] or []
    )


def coverage_counts(
    conn: duckdb.DuckDBPyConnection,
    batches: list[dict[str, list[str]]],
    city: str,
    versions: list[str],
    filters: str,
    arguments: list[object],
    stop: str | None,
    route_type: int | None = None,
) -> Result:
    rt_clause, rt_params = route_type_clause(
        route_type, str(min(int(v) for v in versions)) if versions else "0", alias="t"
    )
    stop_filter = (
        f"""
        AND EXISTS (
            SELECT 1 FROM {parquet_relation(alias="s")}
            WHERE (t.provider, t.cleaning_version, t.service_date, t.trip_id) =
                  (s.provider, s.cleaning_version, s.service_date, s.trip_id) AND s.stop_id = ?
        )
    """
        if stop is not None
        else ""
    )
    if not batches:
        return Result()
    gap_days: list[str] = []
    covered_routes: set[str] = set()
    scheduled_by_route: Counter[str | None] = Counter()
    eligible_by_route: Counter[str | None] = Counter()
    appeared_by_route: Counter[str | None] = Counter()
    added = 0
    for paths in batches:
        trip_scan = table_scan(paths[TRIP_DAYS], city=city, version=versions)
        days, routes, rows = conn.execute(
            f"""
            WITH trips AS MATERIALIZED (
                SELECT * {trip_scan.from_where}
            ), gap_days AS (
                SELECT DISTINCT service_date FROM trips WHERE state_reason = 'capture_gap'
            ), selected AS (
                SELECT route_id, state = 'added' AS added, first_capture_utc IS NOT NULL AS seen,
                    service_date IN (SELECT service_date FROM gap_days) AS capture_gap
                FROM trips t WHERE {filters} {rt_clause} {stop_filter}
            ), by_route AS (
                SELECT route_id, count(*) FILTER (added) AS added,
                    count(*) FILTER (NOT added) AS scheduled,
                    count(*) FILTER (NOT added AND NOT capture_gap) AS eligible,
                    count(*) FILTER (NOT added AND NOT capture_gap AND seen) AS appeared
                FROM selected GROUP BY route_id
            )
            SELECT (SELECT list(service_date::VARCHAR) FROM gap_days),
                (SELECT list(DISTINCT route_id) FROM trips
                    WHERE route_has_live_data AND route_id IS NOT NULL),
                (SELECT list(by_route) FROM by_route)
            """,
            [
                *trip_scan.params,
                *arguments,
                *rt_params,
                *([paths[STOP_EVENTS], stop] if stop is not None else []),
            ],
        ).fetchone() or (None, None, None)
        gap_days.extend(days or [])
        covered_routes.update(routes or [])
        for row in rows or []:
            route = row["route_id"]
            added += row["added"]
            scheduled_by_route[route] += row["scheduled"]
            eligible_by_route[route] += row["eligible"]
            appeared_by_route[route] += row["appeared"]
    scheduled = scheduled_by_route.total()
    never_seen = sum(n for route, n in scheduled_by_route.items() if route not in covered_routes)
    eligible = sum(eligible_by_route[route] for route in covered_routes)
    appeared = sum(appeared_by_route[route] for route in covered_routes)
    # The same split over the days without a capture gap, so a reader can state both
    # readings on the one base the coverage share uses.
    never_seen_measured = sum(
        n for route, n in eligible_by_route.items() if route not in covered_routes
    )
    covered_gap = scheduled - never_seen - eligible
    state = (
        "measured"
        if eligible >= MIN_SCORECARD_SAMPLES
        else "too_few_to_judge"
        if eligible
        else "not_measured"
        if covered_gap
        else "no_live_data"
        if never_seen
        else "unknown"
    )
    return Result(
        appeared / eligible if state == "measured" else None,
        state,
        {
            "scheduled": scheduled,
            "eligible": eligible,
            "appeared": appeared,
            "never_seen": never_seen,
            "never_seen_share": never_seen / scheduled if scheduled else None,
            "scheduled_on_measured_days": eligible + never_seen_measured,
            "never_seen_on_measured_days": never_seen_measured,
        },
        {"added": added, "capture_gap": covered_gap},
        gap_days=sorted(gap_days),
    )


def prediction_result(
    conn: duckdb.DuckDBPyConnection,
    batches: list[dict[str, list[str]]],
    city: str,
    versions: list[str],
    filters: str,
    arguments: list[object],
    route_type: int | None = None,
) -> Result:
    bases = {horizon: Counter[str]() for horizon in HORIZONS}
    signed = {horizon: Counter[int]() for horizon in HORIZONS}
    absolute = {horizon: Counter[int]() for horizon in HORIZONS}
    within = Counter[int]()
    rt_clause, rt_params = route_type_clause(
        route_type, str(min(int(v) for v in versions)) if versions else "0", alias="t"
    )
    for batch in batches:
        pred_scan = table_scan(
            batch[PREDICTION_SAMPLES], city=city, version=versions, alias="p"
        )
        type_cut = ""
        type_args: list[object] = []
        if rt_clause:
            if rt_params:
                trip_type_scan = table_scan(batch[TRIP_DAYS], alias="t")
                type_cut = f"""
                    AND EXISTS (
                        SELECT 1 FROM {trip_type_scan.relation}
                        WHERE t.provider = p.provider
                            AND t.cleaning_version = p.cleaning_version
                            AND t.service_date = p.service_date AND t.trip_id = p.trip_id
                            {rt_clause}
                    )
                """
                type_args = [*trip_type_scan.params, *rt_params]
            else:
                type_cut = rt_clause
        rows = conn.execute(
            f"""
            WITH samples AS (
                SELECT p.horizon_minutes, p.basis, p.error_seconds
                {pred_scan.from_where} AND {filters} {type_cut}
            )
            SELECT horizon_minutes, basis,
                CASE WHEN basis = 'vehicle_stopped' THEN
                    floor(error_seconds::DOUBLE / {DELAY_BIN_SECONDS})::BIGINT * {DELAY_BIN_SECONDS}
                END AS signed,
                CASE WHEN basis = 'vehicle_stopped' THEN
                    floor(abs(error_seconds)::DOUBLE / {DELAY_BIN_SECONDS})::BIGINT
                        * {DELAY_BIN_SECONDS}
                END AS absolute,
                count(*), count(*) FILTER (basis = 'vehicle_stopped' AND abs(error_seconds) <= 60)
            FROM samples GROUP BY horizon_minutes, basis, signed, absolute
            """,
            [*pred_scan.params, *arguments, *type_args],
        ).fetchall()
        for horizon, basis, signed_edge, absolute_edge, count, in_band in rows:
            bases[horizon][basis] += count
            if basis == "vehicle_stopped":
                signed[horizon][signed_edge] += count
                absolute[horizon][absolute_edge] += count
                within[horizon] += in_band
    values = {}
    counts = {}
    exclusions = {}
    states = {}
    for horizon in HORIZONS:
        key = str(horizon)
        count = bases[horizon]["vehicle_stopped"]
        measured = count >= MIN_PREDICTION_SAMPLES
        values[key] = {
            "sample_count": count if batches else None,
            "median_signed_seconds": percentile(sorted(signed[horizon].items()), count, 50)
            if measured
            else None,
            "p90_absolute_seconds": percentile(sorted(absolute[horizon].items()), count, 90)
            if measured
            else None,
            "within_60_seconds_share": within[horizon] / count if measured else None,
        }
        counts[key] = {
            "by_basis": {basis: bases[horizon][basis] for basis in _PREDICTION_BASES}
            if batches
            else {},
            "within_60_seconds": within[horizon] if batches else None,
        }
        exclusions[key] = {
            "trip_update_passed": bases[horizon]["trip_update_passed"],
            "reason": "observed time is itself a prediction",
            "reason_fr": "L’heure observée est elle-même une prédiction",
        }
        states[key] = "measured" if measured else "too_few_to_judge" if batches else "not_measured"
    return Result(values, _state(states, "not_measured"), counts, exclusions, states)


SCORECARD_FAMILY = Family(
    id=SCORECARD,
    label=Text("Open data scorecard", "Bilan des données ouvertes"),
    method_version="3",
    since="2026-11-22",
    tables=(),
    minimum_sample=MIN_SCORECARD_SAMPLES,
    counts=Text(
        "Counts accompany each scorecard result.",
        "Les effectifs accompagnent chaque résultat du bilan.",
    ),
    exclusions=Text(
        "Days without the required daily data are left out.",
        "Les jours sans les données quotidiennes requises sont exclus.",
    ),
    limits=Text(
        f"This scorecard reflects only the public feeds {PRODUCT_NAME} received, not internal "
        "agency systems.",
        f"Ce bilan porte uniquement sur les flux publics reçus par {PRODUCT_NAME}, et non sur les "
        "systèmes internes de la société de transport.",
    ),
    measures=(
        Measure(
            "poll_success",
            "share",
            Text(
                "Share of attempts to receive a feed that returned a valid one, including empty or "
                "unchanged replies.",
                "Part des tentatives de réception ayant renvoyé un flux valide, y compris les flux "
                "vides ou inchangés.",
            ),
            counts=Text(
                "Counts attempts by outcome and tracks how often a feed came back empty.",
                "Compte les tentatives par résultat et suit la part des réponses vides.",
            ),
            exclusions=Text(
                "Duplicate attempts spanning two day windows count once.",
                "Les tentatives communes à deux journées ne comptent qu’une fois.",
            ),
            limits=Text(
                "Feeds without recorded attempts have no measured share.",
                "La part reste non mesurée pour les flux sans tentative enregistrée.",
            ),
            extra_tables=(FEED_POLLS,),
        ),
        Measure(
            "feed_update_interval",
            "seconds",
            Text(
                "Time between consecutive changes in a feed’s published timestamp.",
                "Temps entre deux changements successifs de l’horodatage publié par un flux.",
            ),
            counts=Text(
                "Counts valid timestamped files received, intervals between updates and values "
                "over 10 minutes.",
                "Compte les fichiers reçus valides et horodatés, les intervalles entre mises à "
                "jour et les valeurs dépassant 10 minutes.",
            ),
            exclusions=Text(
                "Intervals crossing a data interruption of more than 2 minutes or moving backward "
                "in time are left out. Updates use valid timestamped attempts, while all attempts "
                "(including errors) are checked for gaps.",
                "Les intervalles qui traversent une interruption de plus de 2 minutes ou dont "
                "l’horodatage recule sont exclus. Les mises à jour utilisent les tentatives "
                "valides horodatées, mais toutes les tentatives (erreurs comprises) servent à "
                "repérer les interruptions.",
            ),
            limits=Text(
                f"How often data is received limits the updates {PRODUCT_NAME} can see: faster "
                "feeds appear to update each time data is received. " + _FEED_HISTOGRAM_LIMITS.en,
                f"La fréquence de réception limite les mises à jour que {PRODUCT_NAME} peut "
                "observer\u00a0: un flux plus rapide semble se mettre à jour à chaque réception. "
                + _FEED_HISTOGRAM_LIMITS.fr,
            ),
            extra_tables=(FEED_POLLS,),
        ),
        Measure(
            "feed_age_at_capture",
            "seconds",
            Text(
                "Elapsed time from when a feed says it was published to when "
                f"{PRODUCT_NAME} received it.",
                "Temps écoulé entre l’horodatage publié par un flux et sa réception par "
                f"{PRODUCT_NAME}.",
            ),
            counts=Text(
                "Counts valid timestamped files received, measured ages and values over 10 "
                "minutes.",
                "Compte les fichiers reçus valides et horodatés, les âges mesurés et les valeurs "
                "dépassant 10 minutes.",
            ),
            exclusions=Text(
                "Files received with a missing timestamp or a negative age are left out and "
                "counted separately.",
                "Les fichiers reçus sans horodatage ou dont l’âge est négatif sont exclus et "
                "comptés à part.",
            ),
            limits=_FEED_HISTOGRAM_LIMITS,
            extra_tables=(FEED_POLLS,),
        ),
        Measure(
            "vehicle_field_completeness",
            "share",
            Text(
                "Share of vehicle reporting time that includes each field: trip, line, stop, "
                "current state, occupancy level or percentage, and position.",
                "Part de la durée de signalement des véhicules où chaque champ est "
                "présent\u00a0: trajet, ligne, arrêt, état actuel, niveau ou pourcentage "
                "d’occupation et position.",
            ),
            counts=Text(
                "Compares vehicle reporting time carrying each field against total reporting "
                "time.",
                "Compare la durée de signalement comportant chaque champ à la durée totale de "
                "signalement.",
            ),
            exclusions=Text(
                "Fields declared unpublished by the network are shown as not published.",
                "Les champs déclarés non publiés par le réseau sont indiqués comme non publiés.",
            ),
            limits=_VEHICLE_SCORECARD_LIMITS,
            extra_tables=(VEHICLE_POSITIONS, FEED_POLLS),
        ),
        Measure(
            "live_trip_coverage",
            "share",
            Text(
                "Share of scheduled trips on live-tracked lines that appeared at least once in "
                "the live feed.",
                "Part des trajets prévus sur les lignes suivies en direct qui sont apparus au "
                "moins une fois dans le flux de données en direct.",
            ),
            counts=Text(
                "Compares trips seen in live data with scheduled trips on lines seen on any "
                "measured day. Evidence also reports the count and share of scheduled trips on "
                "lines never seen in the selection.",
                "Compare les trajets vus dans les données en direct aux trajets prévus sur les "
                "lignes vues au moins un jour mesuré. Les données indiquent aussi le nombre et "
                "la part des trajets sur des lignes jamais vues dans la sélection.",
            ),
            exclusions=Text(
                "Added trips, days with data interruptions and lines never seen in live data are "
                "left out of the coverage rate.",
                "Les trajets ajoutés, les jours touchés par une interruption de la réception et "
                "les lignes jamais vues dans les données en direct sont exclus du taux.",
            ),
            limits=Text(
                "A line only has to appear once in the selected dates to enter the live-tracked "
                "group; unseen trips may reflect missing feeds rather than cancelled service. "
                "Verified trip days can still confirm a line’s presence even when a data "
                "interruption excludes that day from the rate. Hour uses scheduled trip start, and "
                "stop filters keep trips serving that stop.",
                "Il suffit qu’une ligne apparaisse une fois aux dates choisies pour entrer "
                "dans le groupe suivi en direct\u00a0; un trajet absent peut refléter un manque du "
                "flux plutôt qu’une annulation. Les jours vérifiés peuvent confirmer la "
                "présence d’une ligne même lorsqu’une interruption exclut ce jour du taux. "
                "L’heure suit le départ prévu du trajet et le filtre d’arrêt retient les "
                "trajets qui desservent cet arrêt.",
            ),
            extra_tables=(TRIP_DAYS,),
        ),
        Measure(
            "vehicles_without_trip",
            "share",
            Text(
                "Share of vehicle reporting time sent without a trip identifier.",
                "Part de la durée de signalement des véhicules transmise sans identifiant de "
                "trajet.",
            ),
            counts=Text(
                "Compares reporting time missing a trip ID against total reporting time, and "
                "counts distinct vehicles affected.",
                "Compare la durée de signalement sans identifiant de trajet à la durée totale, "
                "et compte les véhicules distincts touchés.",
            ),
            exclusions=Text(
                "Line, direction and stop filters keep only reports that include a matching "
                "line, direction or stop.",
                "Les filtres par ligne, direction et arrêt retiennent uniquement les relevés "
                "contenant une correspondance.",
            ),
            limits=_VEHICLE_SCORECARD_LIMITS,
            extra_tables=(VEHICLE_POSITIONS, FEED_POLLS),
        ),
        Measure(
            "prediction_error",
            "seconds",
            Text(
                "How close arrival predictions were to observed stops at each lead time, "
                "reporting median error (predicted minus observed), 90th percentile error and "
                "share within 1 minute.",
                "Écart entre les prévisions d’arrivée et les passages observés selon "
                "l’horizon, en indiquant l’erreur médiane (prévision moins observation), le "
                "90e centile de l’erreur absolue et la part à au plus une minute près.",
            ),
            counts=Text(
                "Counts recorded stop arrivals by observation type and how many predictions "
                "landed within 1 minute of actual arrival.",
                "Compte les passages enregistrés par type d’observation et le nombre "
                "de prévisions tombant à au plus une minute de l’arrivée réelle.",
            ),
            exclusions=Text(
                "Passed stops are left out because their recorded time is itself a prediction. "
                "Error figures use vehicles seen stopped at a stop, while nearby GPS fixes and "
                "exact agency times are counted separately.",
                "Les arrêts dépassés sont exclus parce que leur heure enregistrée est "
                "elle-même une prévision. Les statistiques d’erreur reposent sur les véhicules "
                "vus à l’arrêt, tandis que les positions GPS à proximité et les heures exactes "
                "de la société de transport sont comptées à part.",
            ),
            limits=Text(
                "It checks only stops where a vehicle was observed stopped, not every "
                "prediction riders saw on a screen. Each horizon requires at least "
                f"{MIN_PREDICTION_SAMPLES} recorded stop arrivals. Percentiles use "
                f"{DELAY_BIN_SECONDS}-s bins, and the ±1-minute band includes both boundaries. "
                "The whole record was recomputed with this method on 22 November 2026. "
                "Each horizon takes the latest forecast from its lower "
                "lead bound up to the next horizon (exclusive), with the 30-minute bucket "
                "ending before 40 minutes ahead. Trip updates must keep arriving throughout the "
                "lead window, and hour uses the observed local hour.",
                "Elle ne vérifie que les arrêts où un véhicule a été observé à l’arrêt, et non "
                "toutes les prévisions affichées aux usagers. Chaque horizon exige au moins "
                f"{MIN_PREDICTION_SAMPLES} passages enregistrés. Les centiles "
                f"utilisent des classes de {DELAY_BIN_SECONDS}\u00a0s, et la bande d’au plus "
                "une minute inclut ses bornes. Tout le bilan a été recalculé avec cette méthode "
                "le 22 novembre 2026. Chaque horizon retient la prévision la plus récente "
                "entre son délai minimal et l’horizon "
                "suivant, exclu\u00a0; l’horizon de 30 minutes exclut les prévisions faites "
                "40 minutes ou plus à l’avance. La réception des mises à jour des trajets doit "
                "être continue pendant cette période, et l’heure suit l’heure locale observée.",
            ),
            extra_tables=(PREDICTION_SAMPLES,),
        ),
    ),
    query=None,
    columns={
        "counts": Text("Counts", "Effectifs"),
        "excluded": Text("Exclusions", "Exclusions"),
        "dimension_states": Text("States by dimension", "États par dimension"),
        "capture_gap_days": Text("Days with interrupted data", "Jours avec réception interrompue"),
    },
)


def scorecard_answer(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    started: float,
    *,
    batch_days: int | None = None,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    source_groups = (
        FEED_MEASURES,
        ("vehicle_field_completeness", "vehicles_without_trip"),
        ("live_trip_coverage",),
        ("prediction_error",),
    )
    results: dict[str, Result] = {}
    measure_days: dict[str, dict[str, Any]] = {}
    days_pending: set[str] = set()
    unmeasured_reasons: dict[str, str] = {}
    probe_cache: DayProbeCache = {}
    periods: tuple[tuple[int, int, int], ...] | None = None
    for group in source_groups:
        items = tuple(measure for measure in selected if measure.id in group)
        if not items:
            continue
        manifests: dict[str, dict[str, Any]] = {}
        extra_tables: tuple[str, ...] = ()
        if group == source_groups[1] and question.direction is not None:
            extra_tables = (TRIP_DAYS,)
        if group == source_groups[2] and question.stop is not None:
            extra_tables = (STOP_EVENTS,)
        if group == source_groups[3] and question.route_type is not None:
            extra_tables = (TRIP_DAYS,)
        window = read_window(
            conn,
            store,
            question,
            family,
            items,
            extra_tables=extra_tables,
            manifests=manifests,
            probe_cache=probe_cache,
            batch_days=batch_days,
        )
        days_pending.update(window.pending)
        unmeasured_reasons.update(window.unmeasured_reasons)
        included = [(day, manifests[day]) for day in window.included]
        versions = sorted({str(window.versions[day]) for day in window.included})
        declarations = {
            day: declaration if isinstance(declaration, dict) else {}
            for day, receipt in included
            for declaration in (receipt.get("scorecard_declaration"),)
        }
        if group == FEED_MEASURES:
            feeds = {feed for entry in declarations.values() for feed in entry.get("feeds", [])}
            if any(
                window.versions[day] >= ALERT_VERSION and "alerts" not in receipt
                for day, receipt in included
            ):
                feeds.add("alerts")
            results.update(
                feed_results(
                    conn,
                    window.paths[FEED_POLLS],
                    question.city,
                    versions,
                    {item.id for item in items},
                    feeds,
                    # One spacing judges the window: the widest any included day used.
                    max_gap_seconds=max(
                        (capture_gap_seconds(question.city, receipt) for _, receipt in included),
                        default=MAX_POLL_SPACING_SECONDS,
                    ),
                )
            )
        elif group == source_groups[1]:
            filters, arguments = cuts(question, None)
            totals: Counter[str] = Counter()
            denominator: Counter[str] = Counter()
            unpublished: dict[str, list[str]] = {name: [] for name in VEHICLE_FIELDS}
            interval_denominator: Counter[str] = Counter()
            without_trip: set[str] = set()
            for day, paths in zip(window.included, window.batches(), strict=True):
                day_date = date.fromisoformat(day)
                counts, ids = daily_partial(
                    store,
                    window,
                    family,
                    question,
                    day,
                    "vehicle_fields",
                    bind(
                        vehicle_counts,
                        conn,
                        paths[VEHICLE_POSITIONS],
                        paths[FEED_POLLS],
                        paths.get(TRIP_DAYS),
                        question.city,
                        [str(window.versions[day])],
                        filters,
                        arguments,
                        question.hour,
                        question.hour_range(),
                        start_date=day_date,
                        end_date=day_date,
                    ),
                )
                without_trip.update(ids)
                totals.update(reporting_us=counts["reporting_us"], intervals=counts["intervals"])
                totals["without_trip_us"] += counts["reporting_us"] - counts["trip"]
                fields = declarations[day].get("unpublished_vehicle_fields", [])
                for name in VEHICLE_FIELDS:
                    if name in fields:
                        unpublished[name].append(day)
                    else:
                        totals[name] += counts[name]
                        denominator[name] += counts["reporting_us"]
                        interval_denominator[name] += counts["intervals"]
            declared = [entry["feeds"] for entry in declarations.values() if "feeds" in entry]
            empty = (
                "not_measured"
                if not window.included
                else "not_tracked"
                if len(declared) == len(window.included)
                and all("vehicle_positions" not in feeds for feeds in declared)
                else "unknown"
            )
            values = {}
            states = {}
            for name in VEHICLE_FIELDS:
                sample = interval_denominator[name]
                enough = sample >= family.minimum_sample and denominator[name]
                values[name] = totals[name] / denominator[name] if enough else None
                states[name] = (
                    "measured"
                    if enough
                    else "too_few_to_judge"
                    if sample and denominator[name]
                    else "not_published"
                    if unpublished[name] and len(unpublished[name]) == len(window.included)
                    else empty
                )
            results[group[0]] = Result(
                values,
                "measured"
                if "measured" in states.values()
                else "too_few_to_judge"
                if "too_few_to_judge" in states.values()
                else "not_published"
                if all(state == "not_published" for state in states.values())
                else empty,
                {
                    "intervals": totals["intervals"],
                    **{
                        name: {
                            "present_us": totals[name],
                            "reporting_us": denominator[name],
                            "intervals": interval_denominator[name],
                        }
                        for name in VEHICLE_FIELDS
                    },
                },
                {"not_published_days": unpublished},
                states,
            )
            reporting = totals["reporting_us"]
            enough = totals["intervals"] >= family.minimum_sample and reporting
            results[group[1]] = Result(
                totals["without_trip_us"] / reporting if enough else None,
                "measured" if enough else "too_few_to_judge" if reporting else empty,
                {
                    "intervals": totals["intervals"],
                    "reporting_us": reporting,
                    "without_trip_us": totals["without_trip_us"],
                    "distinct_vehicles_without_trip": len(without_trip)
                    if totals["intervals"]
                    else None,
                },
            )
        elif group == source_groups[2]:
            hour_sql = None
            if question.hour is not None or question.hour_range() is not None:
                if periods is None:
                    periods = local_offset_periods(conn, question.start, question.end)
                hour_sql = local_hour_sql(
                    conn, "scheduled_start_utc", question.start, question.end, periods=periods
                )
            filters, arguments = cuts(replace(question, stop=None), hour_sql)
            results[group[0]] = coverage_counts(
                conn,
                list(window.batches()),
                question.city,
                versions,
                filters,
                arguments,
                question.stop,
                question.route_type,
            )
        else:
            hour_sql = None
            if question.hour is not None or question.hour_range() is not None:
                if periods is None:
                    periods = local_offset_periods(conn, question.start, question.end)
                hour_sql = local_hour_sql(
                    conn,
                    "published_at_utc + actual_lead_seconds * INTERVAL '1 second'",
                    question.start,
                    question.end,
                    periods=periods,
                )
            filters, arguments = cuts(question, hour_sql)
            results[group[0]] = prediction_result(
                conn,
                list(window.batches()),
                question.city,
                versions,
                filters,
                arguments,
                question.route_type,
            )
        for item in items:
            gap_days = set(results[item.id].gap_days)
            dates = window.evidence(store, question, family, started, clock=clock)
            for key in ("days_measured", "days_included"):
                dates[key] = [day for day in dates[key] if day not in gap_days]
            dates["days_not_measured"] = sorted(set(dates["days_not_measured"]) | gap_days)
            measure_days[item.id] = {
                key: dates[key] for key in ("days_measured", "days_included", "days_not_measured")
            }
            measure_days[item.id]["cleaning_versions"] = sorted(
                {window.versions[day] for day in window.included}
            )

    asked = {item.id: results[item.id] for item in selected}
    states_by_measure = {key: result.state for key, result in asked.items()}
    state = _state(states_by_measure, "not_measured")
    dates = {
        key: sorted({day for days in measure_days.values() for day in days[key]})
        for key in ("days_measured", "days_included", "days_not_measured", "cleaning_versions")
    }
    partial = dates["days_included"] and dates["days_not_measured"]
    dates["days_not_measured"] = sorted(
        set(dates["days_not_measured"]) - set(dates["days_measured"])
    )
    return {
        "measure": question.measure,
        "value": {key: result.value for key, result in asked.items()},
        "state": state,
        "state_text": STATES[state]._asdict(),
        "coverage_note": PARTIAL._asdict() if partial else None,
        "evidence": {
            "city": question.city,
            "start_date": str(question.start),
            "end_date": str(question.end),
            "cuts": question.cuts(),
            **dates,
            "days_pending": sorted(days_pending),
            "days_not_measured_reasons": {
                day: unmeasured_reasons[day]
                for day in dates["days_not_measured"]
                if day in unmeasured_reasons
            },
            "method_version": family.method_version,
            "query_ms": (clock() - started) * 1000,
            "measure_states": states_by_measure,
            "measure_days": measure_days,
            "counts": {key: result.counts for key, result in asked.items()},
            "excluded": {key: result.excluded for key, result in asked.items()},
            "dimension_states": {key: result.states for key, result in asked.items()},
            "capture_gap_days": {key: result.gap_days for key, result in asked.items()},
        },
        "info": [info(family, item) for item in selected],
    }
