"""Corridor, clear-run and stretch timing families: segment travel-time loss and GPS passes."""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable
from datetime import date
from time import perf_counter
from typing import Any

import duckdb

from transit_engine.cancellation import check_query
from transit_engine.capture import MAX_POLL_AGE_SECONDS, MAX_POLL_SPACING_SECONDS
from transit_engine.cities import service_query
from transit_engine.clean_manifest import (
    FEED_POLLS,
    SEGMENT_RUNS,
    SEGMENT_RUNS_VERSION,
    STOP_ELIGIBILITY_VERSION,
    STOP_EVENTS,
    TRIP_DAYS,
)
from transit_engine.corridors import (
    CORRIDOR_RUNS_SQL,
    MAX_SEGMENT_RUN_MULTIPLE,
    MIN_SEGMENT_RUNS,
    SEGMENT_BIN_SECONDS,
    SEGMENT_RUNS_SQL,
)
from transit_engine.histogram import percentile as _percentile
from transit_engine.measures.model import (
    CLEAR_RUN_ID,
    CLEAR_RUN_TIME_LOST,
    CORRIDOR_RANKING_DEFAULT,
    CORRIDORS_ID,
    EVIDENCE_COLUMNS,
    SELECTIONS,
    STRETCH_CLEAR_RUN_SPEED,
    STRETCH_ID,
    STRETCH_TIME_LOST,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    compute_state,
    coverage_evidence,
    info,
)
from transit_engine.measures.window import (
    ReadWindow,
    cuts,
    entity_sql,
    grouped_batches,
    read_window,
    route_type_clause,
    trip_type_cut,
)
from transit_engine.series import local_hour_sql
from transit_engine.store import ROUTE_WITHOUT_LIVE_DATA, Store
from transit_engine.stretches import MIN_PASSES as MIN_STRETCH_PASSES
from transit_engine.stretches import Cut as StretchCut
from transit_engine.stretches import (
    month_rollup,
    stretch_day,
    stretch_readings,
)

CORRIDOR_EXCLUSIONS = {
    "route_without_live_data": Text("Runs without live data", "Parcours sans données en direct"),
    "cancelled": Text("Cancelled runs", "Parcours annulés"),
    "missing_observation": Text("Missing endpoint observation", "Observation manquante à un arrêt"),
    "incomparable_basis": Text("Incomparable observations", "Observations non comparables"),
    "invalid_scheduled_run": Text("Invalid scheduled run time", "Durée prévue invalide"),
    "negative_observed_run": Text("Negative observed run time", "Durée observée négative"),
    "excessive_observed_run": Text("Excessive observed run time", "Durée observée excessive"),
    "capture_gap": Text(
        "Runs across data interruptions", "Parcours touchés par une interruption de la réception"
    ),
}
CORRIDOR_BASES = {
    "vehicle_stopped": Text("Runs from stopped vehicles", "Parcours de véhicules vus à l’arrêt"),
    "vehicle_nearby": Text("Runs from vehicle GPS", "Parcours tirés du GPS des véhicules"),
    "trip_update_reported": Text("Runs from exact reports", "Parcours tirés de rapports exacts"),
    "trip_update_passed": Text("Runs from passed-stop estimates", "Parcours estimés après passage"),
}
CORRIDOR_COUNTS = {
    "scheduled_runs": Text("Scheduled runs", "Parcours prévus"),
    "observed_runs": Text("Observed runs", "Parcours observés"),
    "scheduled_seconds": Text("Matched scheduled seconds", "Secondes prévues appariées"),
    "observed_seconds": Text("Matched observed seconds", "Secondes observées appariées"),
    **CORRIDOR_BASES,
}


def stretch_answer(
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    started: float,
    *,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    hours = question.layer_hours()
    assert hours is not None
    lines = question.lines or ((question.line,) if question.line is not None else ())
    cut = StretchCut(hours, question.route_type, lines, question.direction)
    with service_query(store, question.city) as conn:
        window = read_window(conn, store, question, family, selected)
        remote = store.remote_stretch_store(conn)
        measured = set(window.measured)
        months: list[dict[str, str]] = []
        rolled: set[str] = set()
        if not cut.by_line:
            for month in sorted({day_key[:7] for day_key in window.included}):
                rollup = month_rollup(conn, remote or store, question.city, month)
                if rollup is None:
                    continue
                month_paths, rollup_days = rollup
                keys = {day.isoformat() for day in rollup_days}
                # A month stands in for its days only when every one of them is in the
                # window and measured; otherwise its days are read one by one.
                inside = all(question.start <= day <= question.end for day in rollup_days)
                if inside and keys <= measured:
                    months.append(month_paths)
                    rolled |= keys
        days, trip_days, included = [], [], []
        for index, day_key in enumerate(window.included):
            if day_key in rolled:
                included.append(day_key)
                continue
            day = date.fromisoformat(day_key)
            paths = stretch_day(conn, store, question.city, day)
            if paths is None and remote is not None:
                paths = stretch_day(conn, remote, question.city, day)
            if paths is None:
                # The v13 day exists, but its stretch timing is not published yet.
                window.measured.remove(day_key)
                window.missing.append(day_key)
                window.unmeasured_reasons[day_key] = "stretch_timing_missing"
                continue
            included.append(day_key)
            days.append(paths)
            trip_days.append(window.paths[TRIP_DAYS][index])
        window.included = included
        window.missing.sort()
        readings = stretch_readings(
            conn,
            days,
            cut,
            trip_days,
            months,
            question.day_type,
            start=question.start,
            end=question.end,
        )
    columns = (
        "from_stop", "to_stop", "pieces", "piece", "length_m",
        "from_lat", "from_lon", "to_lat", "to_lon", "passes",
        "clear_run_seconds", "median_seconds", "time_lost_seconds",
        "total_time_lost_seconds", "clear_run_speed_kmh",
    )  # fmt: skip
    fields: dict[str, list[Any]] = {column: [] for column in (*columns, "value", "state")}
    value_of = {
        STRETCH_TIME_LOST: "time_lost_seconds",
        STRETCH_CLEAR_RUN_SPEED: "clear_run_speed_kmh",
    }.get(question.measure)
    for reading in readings:
        check_query()
        for column in columns:
            fields[column].append(getattr(reading, column))
        timed = reading.clear_run_seconds is not None
        fields["value"].append(getattr(reading, value_of) if value_of and timed else None)
        fields["state"].append("measured" if timed else "too_few_to_judge")
    return {
        "measure": question.measure,
        "minimum_sample": family.minimum_sample,
        **fields,
        "evidence": window.evidence(store, question, family, started, clock=clock),
        "info": [info(family, measure) for measure in selected],
    }


STRETCH_TIMING = Family(
    id=STRETCH_ID,
    label=Text("Stretch timing", "Temps par tronçon"),
    method_version="stretch-timing-v1",
    since="2026-11-28",
    tables=(TRIP_DAYS,),
    minimum_cleaning_version=SEGMENT_RUNS_VERSION,
    minimum_sample=MIN_STRETCH_PASSES,
    query=None,
    counts=Text(
        "Each stop-to-stop run is cut into pieces of about 100 m, and each vehicle's pass "
        "through a piece is timed from its position readings. For each piece, passes are "
        "sorted by time. The clear run is the pass time at the fastest tenth's boundary. "
        "Time lost is the exact median minus that time. Total time lost adds, over every "
        "pass slower than the clear run, how much slower it was. The clear-run speed is the "
        "speed while moving at the same boundary from the fast end, in whole km/h. At least "
        "20 passes are needed. By default, a pass must start from 06:00 up to midnight in "
        "the local time zone.",
        "Chaque parcours entre deux arrêts est découpé en morceaux d’environ 100 m, et le "
        "passage de chaque véhicule dans un morceau est chronométré à partir de ses positions. "
        "Pour chaque morceau, les passages sont classés par durée. Le parcours fluide est la "
        "durée à la limite du dixième le plus rapide. Le temps perdu est la médiane exacte "
        "moins cette durée. Le temps perdu total additionne, pour chaque passage plus lent que "
        "le parcours fluide, l’écart avec celui-ci. La vitesse du parcours fluide est la "
        "vitesse en mouvement à la même limite, du côté rapide, en km/h entiers. Il faut au "
        "moins 20 passages. Par défaut, un passage doit commencer de 6 h à minuit, heure locale.",
    ),
    exclusions=Text(
        "Uses passes timed from readings at most 90 s apart, with a measured speed. "
        "The first and last 30 m of each trip and layovers at line ends are left out. A "
        "position repeated while the vehicle moved on is not counted as a stop.",
        "Utilise les passages chronométrés à partir de positions espacées d’au plus 90 s, "
        "avec une vitesse mesurée. Les 30 premiers et 30 derniers mètres de chaque "
        "trajet et les battements en bout de ligne sont exclus. Une position répétée alors que "
        "le véhicule avançait n’est pas comptée comme un arrêt.",
    ),
    limits=Text(
        "Positions arrive about every 20 to 60 s, so a single pass is timed to about 15 s. "
        "The result locates extra time on the stretch. It cannot identify the "
        "cause, and a slowdown shared by all passes is already part of the clear run. A "
        "stretch with fewer than 20 passes in the chosen period is not measured.",
        "Les positions arrivent environ toutes les 20 à 60 s, donc un passage est "
        "chronométré à environ 15 s près. Le résultat situe le temps supplémentaire "
        "sur le tronçon. Il ne précise pas la cause, et un ralentissement commun à tous les "
        "passages fait déjà partie du parcours fluide. Un tronçon qui compte moins de 20 "
        "passages sur la période choisie n’est pas mesuré.",
    ),
    measures=(
        Measure(
            STRETCH_TIME_LOST,
            "seconds",
            Text(
                "Extra time a typical pass takes on this stretch, compared with the fastest "
                "tenth of passes.",
                "Temps supplémentaire d’un passage typique sur ce tronçon, par rapport au "
                "dixième le plus rapide des passages.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            STRETCH_CLEAR_RUN_SPEED,
            "km_per_hour",
            Text(
                "How fast vehicles move on this stretch when nothing holds them up. Time "
                "stopped is not counted.",
                "Vitesse des véhicules sur ce tronçon quand rien ne les retient. Le temps "
                "d’arrêt n’est pas compté.",
            ),
            ranking_kinds=(),
        ),
    ),
)


def clear_run_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    hour = local_hour_sql(conn, "scheduled_departure_at", question.start, question.end)
    cut, parameters = cuts(question, hour)
    type_cut, type_parameters = trip_type_cut(question, version, paths)
    window = [question.city, version, question.start, question.end]
    runs = SEGMENT_RUNS_SQL.format(
        cut=f"route_id IS NOT NULL AND ({cut}) {type_cut}", trip_identity="trip_id,"
    )
    rows = conn.execute(
        f"""
        WITH {runs}, timed_runs AS (
            SELECT *, exclusion IS NULL AND observed_seconds > 0 AS timed FROM runs
        )
        SELECT row(route_id, direction_id, from_stop, to_stop),
            histogram(observed_seconds) FILTER (timed),
            count(*) AS scheduled_runs,
            count(*) FILTER (timed) AS observed_runs,
            count(DISTINCT (service_date, trip_id)) FILTER (timed) AS trips_counted,
            coalesce(sum(observed_seconds) FILTER (timed), 0) AS observed_seconds,
            count(*) FILTER (exclusion = '{ROUTE_WITHOUT_LIVE_DATA}') AS without_live,
            count(*) FILTER (exclusion = 'cancelled') AS cancelled,
            count(*) FILTER (exclusion = 'capture_gap') AS capture_gap
        FROM timed_runs GROUP BY route_id, direction_id, from_stop, to_stop
        """,
        [
            paths[FEED_POLLS], *window, paths[SEGMENT_RUNS], *window,
            *parameters, *type_parameters,
        ],
    ).fetchall()
    names = (
        "scheduled_runs", "observed_runs", "trips_counted", "observed_seconds",
        "route_without_live_data", "cancelled", "capture_gap",
    )
    return {
        tuple(key): Batch(
            counts=Counter(dict(zip(names, counts, strict=True))),
            histogram=Counter(histogram or {}),
        )
        for key, histogram, *counts in rows
    }


CLEAR_RUN = Family(
    id=CLEAR_RUN_ID,
    label=Text("Clear run", "Parcours fluide"),
    method_version="clear-run-v1",
    since="2026-11-27",
    tables=(SEGMENT_RUNS, FEED_POLLS),
    minimum_cleaning_version=SEGMENT_RUNS_VERSION,
    minimum_sample=MIN_SEGMENT_RUNS,
    coverage=(0.25, 0.50),
    query=clear_run_rows,
    counts=Text(
        "Sorts eligible stop-to-stop times for the same line and direction. The clear run "
        "is the observed time at the fastest tenth's boundary. Time lost is the exact median "
        "minus that time. At least 20 runs are needed. By default, the scheduled departure "
        "at the first stop must fall from 06:00 up to midnight in the local time zone.",
        "Classe les durées admissibles entre deux arrêts pour la même ligne et la même direction. "
        "Le parcours fluide est la durée observée à la limite du dixième le plus rapide. "
        "Le temps perdu est la médiane exacte moins cette durée. Il faut au moins 20 parcours. "
        "Par défaut, le départ prévu au premier arrêt doit tomber de 6 h à minuit, heure locale.",
    ),
    exclusions=Text(
        "Uses consecutive stop observations with comparable timing sources and continuous "
        "feed coverage. Runs with missing readings, equal timestamps or implausible times "
        "are left out.",
        "Utilise les signalements à deux arrêts consécutifs, de source comparable, avec une "
        "réception continue. Les parcours aux relevés manquants, aux heures identiques ou aux "
        "durées invraisemblables sont exclus.",
    ),
    limits=Text(
        "A run can include time spent stopped at one end. The result locates extra time "
        "on the stretch. It cannot identify the cause, and a slowdown shared by all trips "
        "is already part of the reference.",
        "Un parcours peut inclure le temps passé à l’un des deux arrêts. Le résultat situe "
        "le temps supplémentaire sur le tronçon. Il ne précise pas la cause, et un "
        "ralentissement commun à tous les trajets fait déjà partie de la référence.",
    ),
    measures=(Measure(
        CLEAR_RUN_TIME_LOST,
        "seconds",
        Text(
            "Extra time on a typical trip compared with the fastest tenth of observed runs.",
            "Temps supplémentaire d’un trajet typique par rapport au dixième le plus rapide "
            "des parcours observés.",
        ),
        ranking_kinds=(),
    ),),
)


def corridor_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    hour_col = "scheduled_departure_at" if SEGMENT_RUNS in paths else "departure_at"
    hour = local_hour_sql(conn, hour_col, question.start, question.end)
    entity_hour = local_hour_sql(conn, "departure_at", question.start, question.end)
    # Resolve the line and chosen direction on the trip scan before pairing stops.
    trip_parameters: list[object] = []
    trip_filter = ""
    if question.line is not None:
        trip_filter += " AND t.route_id = ?"
        trip_parameters.append(question.line)
    if question.direction is not None:
        trip_filter += " AND t.direction_id = ?"
        trip_parameters.append(question.direction)
    if question.lines:
        trip_filter += " AND t.route_id = ANY(?)"
        trip_parameters.append(list(question.lines))
    clean_events = int(version) >= STOP_ELIGIBILITY_VERSION
    stop_filter = trip_filter.replace("t.", "s.") if clean_events else ""
    stop_parameters = trip_parameters.copy() if clean_events else []
    cut, parameters = cuts(question, hour)
    _, selected = SELECTIONS[question.measure]
    edge = (
        f"(floor(lost_seconds / {family.bin_seconds}) * {family.bin_seconds})::BIGINT"
        if any(m.percentile for m in selected)
        else "NULL::BIGINT"
    )
    counters = {
        "scheduled_runs": "count(*)",
        "observed_runs": "count(*) FILTER (exclusion IS NULL)",
        "scheduled_seconds": "coalesce(sum(scheduled_seconds) FILTER (exclusion IS NULL), 0)",
        "observed_seconds": "coalesce(sum(observed_seconds) FILTER (exclusion IS NULL), 0)",
        **{
            basis: f"count(*) FILTER (exclusion IS NULL AND basis = '{basis}')"
            for basis in CORRIDOR_BASES
        },
        **{key: f"count(*) FILTER (exclusion = '{key}')" for key in CORRIDOR_EXCLUSIONS},
    }
    if question.map_view:
        # The compact map returns the mean, eligibility state and sample count.
        counters = {
            key: counters[key]
            for key in (
                "scheduled_runs", "observed_runs", "scheduled_seconds", "observed_seconds",
                "route_without_live_data", "cancelled", "capture_gap",
            )
        }
    entity_columns = (
        "route_id, direction_id, from_stop, to_stop"
        if group == "segment" or question.group == "segment"
        else "entity"
    )
    entity = entity_sql(group, question.group, entity_hour)
    if question.network_corridors:
        entity_columns = "from_stop, to_stop"
        entity = "row(from_stop, to_stop)"
    routes = "list(DISTINCT route_id)" if group or question.network_corridors else "NULL"
    window = [question.city, version, question.start, question.end]
    if SEGMENT_RUNS in paths:
        type_cut, type_parameters = trip_type_cut(question, version, paths)
        runs = SEGMENT_RUNS_SQL.format(cut=f"({cut}) {type_cut}", trip_identity="")
        args = [
            paths[FEED_POLLS], *window, paths[SEGMENT_RUNS], *window, *parameters, *type_parameters
        ]
    else:
        rt_clause, rt_params = route_type_clause(question.route_type, version, alias="t")
        if rt_clause:
            trip_filter += f" {rt_clause}"
            trip_parameters.extend(rt_params)
        runs = CORRIDOR_RUNS_SQL.format(cut=cut, trip_filter=trip_filter, stop_filter=stop_filter)
        args = [
            paths[STOP_EVENTS], *window, *stop_parameters,
            paths[TRIP_DAYS], *window, *trip_parameters,
            paths[FEED_POLLS], *window, *parameters,
        ]
    rows = conn.execute(
        f"""
        WITH {runs}
        SELECT {entity} AS entity,
            CASE WHEN exclusion IS NULL THEN {edge} END AS edge,
            {routes}, {", ".join(counters.values())}
        FROM runs GROUP BY {entity_columns}, edge
        """,
        args,
    ).fetchall()
    return grouped_batches(rows, counters, "observed_runs", bool(group or question.group))


def corridor_state(
    family: Family, counts: Counter[str], window: ReadWindow
) -> tuple[str, int]:
    without_live = counts["route_without_live_data"]
    scheduled = counts["scheduled_runs"] - without_live - counts["cancelled"]
    return compute_state(
        family, counts["observed_runs"], scheduled, counts["capture_gap"],
        without_live, window.no_days_measured,
    ), scheduled


def corridor_answer(
    family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    counts = totals.counts
    sample = counts["observed_runs"]
    state, scheduled = corridor_state(family, counts, window)
    values: dict[str, float | None] = dict.fromkeys(m.id for m in selected)
    if state == "measured":
        lost = counts["observed_seconds"] - counts["scheduled_seconds"]
        histogram = sorted(totals.histogram.items())
        for measure in selected:
            if measure.percentile:
                values[measure.id] = _percentile(
                    histogram, sample, measure.percentile, width=family.bin_seconds
                )
            else:
                values[measure.id] = lost / (sample if measure.id == "mean_time_lost" else 60)
    evidence = {
        "counts": {key: counts[key] if window.included else None for key in CORRIDOR_COUNTS},
        "excluded": {key: counts[key] if window.included else None for key in CORRIDOR_EXCLUSIONS},
        **coverage_evidence(family, sample, scheduled),
    }
    return state, values, evidence, dict.fromkeys(values, sample)


CORRIDORS = Family(
    id=CORRIDORS_ID,
    label=Text("Corridors", "Corridors"),
    method_version="2",
    since="2026-11-22",
    tables=(STOP_EVENTS, TRIP_DAYS, FEED_POLLS),
    minimum_sample=MIN_SEGMENT_RUNS,
    coverage=(0.25, 0.50),
    bin_seconds=SEGMENT_BIN_SECONDS,
    counts=Text(
        "Compares observed travel time between two consecutive stops of the same trip against "
        "the timetable. Time lost is observed elapsed time minus scheduled elapsed time between "
        "matching stop events; an arrival at the first stop or departure at the second includes "
        "that stop’s dwell in both durations. Hour uses the first stop’s scheduled departure "
        "(or arrival if missing), and day type uses the trip’s service date.",
        "Compare le temps de parcours observé entre deux arrêts consécutifs d’un même trajet "
        "au temps prévu à l’horaire. Le temps perdu correspond à la durée observée moins la "
        "durée prévue entre les passages correspondants\u00a0; une arrivée au premier arrêt ou un "
        "départ au second inclut le temps d’arrêt correspondant dans les deux durées. L’heure "
        "suit le départ prévu au premier arrêt (ou son arrivée à défaut), et le type de jour "
        "suit la date de service du trajet.",
    ),
    exclusions=Text(
        "Cancelled trips, lines without live data, segments missing an endpoint observation, "
        "mismatched observation types and data interruptions are left out. Both stops must share "
        "the same observation basis (stopped vehicle, nearby GPS fix, exact agency report or "
        "passed-stop estimate). Runs with nonpositive scheduled time, negative observed time or "
        f"observed time above {MAX_SEGMENT_RUN_MULTIPLE} times the schedule are also excluded. "
        "Every recorded trip or vehicle feed must cover the run with readings at most "
        f"{MAX_POLL_SPACING_SECONDS} s apart (or the city’s declared longer spacing) and "
        f"publication age at most {MAX_POLL_AGE_SECONDS} s plus the declared source lag.",
        "Les trajets annulés, les lignes sans données en direct, les segments sans observation "
        "aux deux extrémités, les observations de types non comparables et les interruptions de "
        "la réception sont exclus. Les deux arrêts doivent reposer sur la même base d’observation "
        "(véhicule à l’arrêt, GPS à proximité, rapport exact ou estimation après passage). Les "
        "parcours ayant une durée prévue nulle ou négative, une durée observée négative ou une "
        f"durée dépassant {MAX_SEGMENT_RUN_MULTIPLE} fois la durée prévue sont aussi exclus. "
        "Chaque flux de trajets ou de véhicules enregistré doit couvrir le parcours avec des "
        f"relevés espacés d’au plus {MAX_POLL_SPACING_SECONDS}\u00a0s (ou de l’espacement plus "
        "long déclaré pour la ville) et une publication datant "
        f"d’au plus {MAX_POLL_AGE_SECONDS}\u00a0s plus le décalage déclaré de la source.",
    ),
    limits=Text(
        "It shows where vehicles lose time relative to the schedule, not the cause of delay or "
        f"how many riders were delayed. At least {MIN_SEGMENT_RUNS} observed runs are required "
        "per result so the upper tenth represents at least two runs. Line totals pool matched "
        "runs across segments.",
        "Elle indique où les véhicules perdent du temps par rapport à l’horaire, sans dire la "
        f"cause du retard ni le nombre d’usagers touchés. Il faut au moins {MIN_SEGMENT_RUNS} "
        "parcours observés par résultat afin que le dixième supérieur représente au moins deux "
        "parcours. Les totaux d’une ligne regroupent les parcours appariés de ses segments.",
    ),
    measures=(
        Measure(
            CORRIDOR_RANKING_DEFAULT,
            "seconds",
            Text(
                "Middle time lost per stop-to-stop run compared with the schedule.",
                "Temps perdu médian par parcours entre deux arrêts par rapport à l’horaire.",
            ),
            percentile=50,
            worst_first_descending=True,
            ranking_kinds=("segment",),
        ),
        Measure(
            "p90_time_lost",
            "seconds",
            Text(
                "Time lost per run at or below which about 9 in 10 observed runs fall.",
                "Temps perdu par parcours que ne dépassent pas environ 90\u00a0% des parcours "
                "observés.",
            ),
            percentile=90,
            ranking_kinds=(),
        ),
        Measure(
            "mean_time_lost",
            "seconds",
            Text(
                "Average time lost per stop-to-stop run compared with the schedule.",
                "Temps perdu moyen par parcours entre deux arrêts par rapport à l’horaire.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "total_vehicle_minutes_lost",
            "vehicle_minutes",
            Text(
                "Net vehicle-minutes lost across observed runs, counting time saved against "
                "time lost.",
                "Minutes-véhicules nettes perdues sur l’ensemble des parcours observés, en "
                "tenant compte du temps gagné.",
            ),
            worst_first_descending=True,
            ranking_kinds=("segment", "line"),
        ),
    ),
    query=corridor_rows,
    evaluator=corridor_answer,
    columns={**CORRIDOR_COUNTS, **CORRIDOR_EXCLUSIONS},
    evidence_columns={"share_observed": EVIDENCE_COLUMNS["share_observed"]},
)
