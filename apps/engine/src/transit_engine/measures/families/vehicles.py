"""Vehicles family: service activity, reporting silences and vehicle-level punctuality."""

from __future__ import annotations

from collections import Counter
from dataclasses import replace
from typing import Any

import duckdb

from transit_engine.capture import MAX_POLL_AGE_SECONDS, MAX_POLL_SPACING_SECONDS
from transit_engine.clean_manifest import FEED_POLLS, STOP_EVENTS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.measures.families.punctuality import (
    PUNCTUALITY,
    punctuality_answer,
    punctuality_query,
)
from transit_engine.measures.model import (
    COVERAGE_COLUMNS,
    EVIDENCE_COLUMNS,
    MIN_VEHICLE_REPORTING_HOURS,
    PUNCTUALITY_BASES,
    PUNCTUALITY_COUNTS,
    TRIP_END_NOT_OBSERVABLE,
    US_PER_HOUR,
    VEHICLE_COMPLETION_IDS,
    VEHICLE_PUNCTUALITY_IDS,
    VEHICLE_RANKING_DEFAULT,
    VEHICLE_REPORTING_IDS,
    VEHICLES_ID,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    fr_pct,
)
from transit_engine.measures.window import ReadWindow, grouped_batches
from transit_engine.vehicles import (
    MIN_REPORTING_SILENCE_MINUTES,
    MIN_STABLE_ID_READINGS,
    MIN_STABLE_READING_SHARE,
    MIN_VEHICLE_RANKING_HOURS,
    MIN_VEHICLE_TERMINUS_SHARE,
    TRACKED_VEHICLES_SQL,
    VEHICLE_COUNTS,
    VEHICLE_STAT_COLUMNS,
    vehicle_stats_query,
)

# Transit R5, "Owner decisions" and "What each screen answers":
# https://app.notion.com/p/41e3e863069081e193eaeee433839958
_VEHICLE_PUNCTUALITY_CAUTION = Text(
    "A vehicle’s lateness mostly reflects the lines and hours it is assigned to.",
    "Le retard d’un véhicule reflète surtout les lignes et les heures auxquelles il est affecté.",
)
_VEHICLE_PUNCTUALITY = tuple(
    replace(
        measure,
        id=f"vehicle_{measure.id}",
        counts=PUNCTUALITY.counts,
        exclusions=PUNCTUALITY.exclusions,
        limits=Text(
            f"{_VEHICLE_PUNCTUALITY_CAUTION.en} {PUNCTUALITY.limits.en}",
            f"{_VEHICLE_PUNCTUALITY_CAUTION.fr} {PUNCTUALITY.limits.fr}",
        ),
        extra_tables=(STOP_EVENTS,),
        ranking_kinds=(),
    )
    for measure in PUNCTUALITY.measures
)
VEHICLE_COLUMNS = {
    "days_in_service": Text("Days in service", "Jours en service"),
    "hours_in_service": Text("Vehicle-hours in service", "Heures-véhicules en service"),
    "lines_run": Text("Distinct lines", "Lignes distinctes"),
    "trips_run": Text("Trips run", "Trajets effectués"),
    "reporting_gaps": Text("Times reporting stopped", "Interruptions des signalements"),
    "silent_hours": Text("Hours without reports", "Heures sans signalement"),
    "longest_silent_seconds": Text("Longest silence (s)", "Plus long silence (s)"),
    "longest_silent_date": Text("Date of longest silence", "Date du plus long silence"),
    "reporting_gaps_capture_gap": Text(
        "Silences excluded for capture gaps", "Silences exclus pour interruption de la collecte"
    ),
    "reporting_gaps_capture_gap_hours": Text(
        "Hours excluded for capture gaps", "Heures exclues pour interruption de la collecte"
    ),
    "completion_confirmed_upstream_reassignments": Text(
        "Confirmed upstream reassignments", "Réaffectations confirmées avant le terminus"
    ),
    "completion_sample": Text("Trips assessed for completion", "Trajets évalués"),
    "completion_capture_gap": Text("Trips with capture gaps", "Trajets avec collecte interrompue"),
    "completion_unknown": Text("Trips with unknown status", "Trajets à l’état inconnu"),
    **{f"punctuality_{key}": label for key, (_, label) in PUNCTUALITY_COUNTS.items()},
    **{f"punctuality_{key}": label for key, label in PUNCTUALITY_BASES.items()},
    **{
        f"punctuality_{m.id}": m.count_label
        for m in PUNCTUALITY.measures
        if m.count_label is not None
    },
}
_VEHICLE_LIMITS = Text(
    "A reporting gap shows silence in the captured feed: it cannot tell whether the vehicle "
    "was in the garage or on the road with a silent transmitter. A day is marked not tracked "
    f"when fewer than {MIN_STABLE_READING_SHARE:.0%} of vehicle readings carry an ID seen at "
    f"least {MIN_STABLE_ID_READINGS} times, or when fewer than that share of confirmed trips "
    "link to those IDs. Repeated IDs provide continuity within the day. Vehicle hours use "
    "capture times and never extend past the next capture.",
    "Une interruption signale un silence dans le flux capturé\u00a0: elle ne dit pas si le "
    "véhicule était au garage ou sur la route avec un émetteur silencieux. Un jour est marqué "
    f"comme non suivi si moins de {fr_pct(MIN_STABLE_READING_SHARE)} des relevés portent un "
    f"identifiant vu au moins {MIN_STABLE_ID_READINGS} fois, ou si une part inférieure des "
    "trajets confirmés est liée à ces identifiants. La répétition d’un identifiant témoigne "
    "de sa continuité dans la journée. Les heures-véhicules utilisent les heures de collecte "
    "et ne dépassent jamais le relevé suivant.",
)
_VEHICLE_REPORTING_EXCLUSIONS = Text(
    "Silences that overlap a capture outage are left out of the count and duration. The "
    "vehicle-position feed must have continuous capture across the silence, with advancing, "
    f"nonempty publications at most {MAX_POLL_AGE_SECONDS} s old plus the declared source lag "
    f"and at most {MAX_POLL_SPACING_SECONDS} s apart. Excluded silences appear separately in "
    "the evidence.",
    "Les silences qui coïncident avec une interruption de la collecte sont exclus du nombre "
    "et de la durée. La collecte du flux de positions doit être continue pendant le silence, "
    "avec des publications non vides et plus récentes que les précédentes datant d’au plus "
    f"{MAX_POLL_AGE_SECONDS}\u00a0s plus le décalage déclaré de la source et espacées d’au "
    f"plus {MAX_POLL_SPACING_SECONDS}\u00a0s. Les silences exclus figurent à part dans les "
    "données justificatives.",
)
# Keep the upstream reassignment rule as diagnostic evidence. Revisit publication when a feed
# demonstrates confirmed reassignments on real service dates and terminus coverage is sufficient.
_VEHICLE_COMPLETION_METHOD = Text(
    "Trips not finished are marked not tracked because live feeds do not reliably show when "
    "a trip ends early.",
    "Les trajets non terminés sont marqués comme non suivis parce que les flux en direct ne "
    "montrent pas de façon fiable quand un trajet se termine tôt.",
)


def vehicle_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
    *,
    include_network: bool = False,
) -> dict[EntityKey, Batch]:
    stats, stats_params = vehicle_stats_query(
        paths,
        [question.city, version, question.start, question.end],
        group == "vehicle" or question.group == "vehicle",
        question.measure == family.id or question.measure in VEHICLE_REPORTING_IDS,
        question.measure == family.id or question.measure in VEHICLE_COMPLETION_IDS,
        by_hour=question.group == "hour",
        by_line=question.group == "line",
        vehicle=question.vehicle,
        include_network=include_network,
    )
    timing_cte = ""
    timing_rows = ""
    timing_params: list[object] = []
    timing_counters: dict[str, str] = {}
    if group is None and (
        question.measure == family.id or question.measure in VEHICLE_PUNCTUALITY_IDS
    ):
        timing, timing_params, timing_counters, _ = punctuality_query(
            PUNCTUALITY, paths, question, version, None, for_vehicles=True
        )
        timing_columns = ", ".join(("entity", "edge", "routes", *timing_counters))
        timing_cte = f", timing({timing_columns}) AS ({timing})"
        timing_rows = "UNION ALL SELECT NULL, timing, false FROM timing"

    stats_columns = ", ".join(("entity", "routes", *VEHICLE_STAT_COLUMNS))
    rows = conn.execute(
        f"""
        WITH tracking AS ({TRACKED_VEHICLES_SQL}), selected_vehicles AS (
            SELECT vehicle_id FROM tracking, unnest(ids) AS stable(vehicle_id)
            WHERE (?::VARCHAR IS NULL OR vehicle_id = ?)
        ), stats({stats_columns}) AS ({stats})
        {timing_cte}
        SELECT stats, NULL, false FROM stats
        {timing_rows}
        UNION ALL SELECT NULL, NULL, true FROM tracking WHERE ids IS NULL
        """,
        [
            paths[VEHICLE_POSITIONS],
            question.city,
            version,
            paths[TRIP_DAYS],
            question.city,
            version,
            question.vehicle,
            question.vehicle,
            *stats_params,
            *timing_params,
        ],
    ).fetchall()
    results: dict[EntityKey, Batch] = {}
    timing_batches = []
    for stats_row, timing_row, untracked in rows:
        if untracked:
            return {(None,): Batch()}
        if stats_row is not None:
            entity = stats_row["entity"]
            network_total = include_network and entity is None
            key = (entity,) if (group or question.group) and not network_total else ()
            longest_us = stats_row["longest_silent_us"]
            longest_date = stats_row["longest_silent_date"]
            longest_silent = (
                (int(longest_us), str(longest_date))
                if longest_us is not None and longest_date is not None
                else None
            )
            results[key] = Batch(
                counts=Counter(
                    {
                        "tracked_vehicle_days": 1,
                        **{name: stats_row[name] for name in VEHICLE_COUNTS},
                    }
                ),
                vehicle_routes=set(stats_row["routes"] or ()),
                longest_silent=longest_silent,
            )
        elif timing_row is not None:
            timing_batches.append(
                (
                    timing_row["entity"],
                    timing_row["edge"],
                    timing_row["routes"],
                    *(timing_row[name] for name in timing_counters),
                )
            )
    for timing_key, punctuality in grouped_batches(
        timing_batches, timing_counters, "classified", bool(question.group)
    ).items():
        if timing_key in results:
            results[timing_key].update(punctuality)
    return results


def vehicle_answer(
    selected: tuple[Measure, ...], totals: Batch, window: ReadWindow
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    counts = totals.counts
    tracked = counts["tracked_vehicle_days"] > 0
    if window.no_days_measured:
        state = "not_measured"
    elif window.not_tracked and len(window.not_tracked) == len(window.included):
        state = "not_tracked"
    else:
        state = "measured" if tracked else "unknown"

    hours = counts["service_us"] / US_PER_HOUR
    completion_sample = counts["completion_sample"]
    days_below_threshold = counts["completion_days_below_threshold"]
    ran_trips = counts["completion_ran_trips"]
    observed_termini = counts["completion_observed_termini"]
    vcounts = {
        "days_in_service": counts["days_in_service"],
        "hours_in_service": hours,
        "lines_run": len(totals.vehicle_routes),
        "trips_run": counts["trips_run"],
        "reporting_gaps": counts["reporting_gaps"],
        "silent_hours": counts["silent_us"] / US_PER_HOUR,
        "completion_sample": completion_sample,
    }
    excluded = {key: counts[key] for key in ("completion_capture_gap", "completion_unknown")}
    states = dict.fromkeys((m.id for m in selected), state)
    completion_ids = states.keys() & VEHICLE_COMPLETION_IDS
    states.update(dict.fromkeys(completion_ids, "not_tracked"))
    values: dict[str, float | None] = dict.fromkeys(states)
    samples = dict.fromkeys(states, 0)
    punctuality_selected = tuple(
        measure for measure in PUNCTUALITY.measures if f"vehicle_{measure.id}" in states
    )
    timing_evidence: dict[str, int | None] = {}
    timing_coverage: dict[str, Any] = {}
    if punctuality_selected:
        timing_state, timing_values, timing, timing_samples = punctuality_answer(
            PUNCTUALITY,
            punctuality_selected,
            counts,
            totals.histogram,
            window.included if tracked else [],
            window.no_days_measured,
        )
        timing_evidence = {**timing["counts"], **timing["excluded"]}
        timing_coverage = {
            key: timing[key] for key in ("share_observed", *COVERAGE_COLUMNS) if key in timing
        }
        for key, value in timing_values.items():
            name = f"vehicle_{key}"
            states[name] = timing_state if tracked else state
            values[name] = value if tracked else None
            samples[name] = timing_samples[key]
    if tracked:
        for name in states.keys() - VEHICLE_PUNCTUALITY_IDS - completion_ids:
            if name == VEHICLE_RANKING_DEFAULT:
                samples[name] = counts["service_us"]
                if hours >= MIN_VEHICLE_REPORTING_HOURS:
                    values[name] = 100 * counts["reporting_gaps"] / hours
                else:
                    states[name] = "too_few_to_judge"
            else:
                values[name] = vcounts[name.removeprefix("vehicle_")]

    if not any(value is not None for value in values.values()):
        state = next(iter(states.values()))
    reporting_measured = tracked and any(m.id in VEHICLE_REPORTING_IDS for m in selected)
    longest_silent = (
        totals.longest_silent if reporting_measured and counts["reporting_gaps"] > 0 else None
    )
    completion_diagnostics = tracked and bool(completion_ids)
    return (
        state,
        values,
        {
            "counts": {
                **{
                    key: value if tracked else None
                    for key, value in vcounts.items()
                    if key
                    not in {
                        "completion_sample",
                        "reporting_gaps",
                        "silent_hours",
                    }
                },
                "completion_confirmed_upstream_reassignments": (
                    counts["unfinished_trips"] if completion_diagnostics else None
                ),
                "completion_sample": completion_sample if completion_diagnostics else None,
                "reporting_gaps": counts["reporting_gaps"] if reporting_measured else None,
                "silent_hours": vcounts["silent_hours"] if reporting_measured else None,
                "longest_silent_seconds": (
                    round(longest_silent[0] / 1_000_000, 1) if longest_silent is not None else None
                ),
                "longest_silent_date": longest_silent[1] if longest_silent is not None else None,
                **{
                    key: timing_evidence.get(key.removeprefix("punctuality_"))
                    for key in VEHICLE_COLUMNS
                    if key.startswith("punctuality_")
                },
            },
            "excluded": {
                **{
                    key: value if completion_diagnostics else None
                    for key, value in excluded.items()
                },
                "reporting_gaps_capture_gap": (
                    counts["reporting_gaps_capture_gap"] if reporting_measured else None
                ),
                "reporting_gaps_capture_gap_hours": (
                    counts["reporting_gaps_capture_gap_us"] / US_PER_HOUR
                    if reporting_measured
                    else None
                ),
            },
            "measure_states": states,
            **(
                {
                    "completion_coverage": {
                        "ran_trips": ran_trips if completion_diagnostics else None,
                        "observed_termini": observed_termini if completion_diagnostics else None,
                        "observed_terminus_share": (
                            observed_termini / ran_trips if ran_trips else None
                        ),
                        "minimum_share": MIN_VEHICLE_TERMINUS_SHARE,
                        "days_below_threshold": days_below_threshold,
                        "reason": TRIP_END_NOT_OBSERVABLE,
                    },
                }
                if completion_ids
                else {}
            ),
            **timing_coverage,
        },
        samples,
    )


def _evaluate_vehicles(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    _hour: int | None,
    _hour_range: tuple[int, int] | None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    return vehicle_answer(selected, totals, window)


VEHICLES = Family(
    id=VEHICLES_ID,
    label=Text("Vehicles", "Véhicules"),
    method_version="vehicles-v5",
    since="2026-11-22",
    tables=(VEHICLE_POSITIONS, TRIP_DAYS, FEED_POLLS),
    query=vehicle_rows,
    evaluator=_evaluate_vehicles,
    minimum_sample=1,
    counts=Text(
        "Follows vehicles carrying a stable identifier during the day across their trip-linked "
        "reports. Network days count dates with at least one tracked vehicle in service; "
        "network hours add time across vehicles, while lines and dated trips count once across "
        "the fleet.",
        "Suit les véhicules dotés d’un identifiant stable au fil de la journée à partir de "
        "leurs relevés liés à un trajet. À l’échelle du réseau, les jours comptent les dates "
        "où au moins un véhicule suivi est en service; les heures s’additionnent entre "
        "véhicules, tandis que les lignes et les trajets datés sont comptés une seule fois.",
    ),
    exclusions=Text(
        "Reports without a stable vehicle ID or without a trip link are left out of vehicle "
        "service totals. Because live feeds cannot reliably confirm early trip endings, "
        "unfinished-trip measures remain marked not tracked while diagnostic evidence separates "
        "reached termini, confirmed reassignments, unknown outcomes and capture gaps.",
        "Les relevés sans identifiant de véhicule stable ou sans trajet associé sont exclus "
        "des totaux de service par véhicule. Comme les flux en direct ne permettent pas de "
        "confirmer de façon fiable les fins de trajet anticipées, les mesures sur les trajets "
        "non terminés restent marquées comme non suivies, tandis que les données de diagnostic "
        "distinguent les terminus atteints, les réaffectations confirmées, les issues "
        "inconnues et les interruptions de collecte.",
    ),
    limits=_VEHICLE_LIMITS,
    columns=VEHICLE_COLUMNS,
    evidence_columns={
        "share_observed": EVIDENCE_COLUMNS["share_observed"],
        "days_not_tracked": Text("Days without vehicle tracking", "Jours sans suivi des véhicules"),
    },
    measures=(
        Measure(
            "vehicle_days_in_service",
            "count",
            Text(
                "Days on which a tracked vehicle sent at least one position while on a trip.",
                "Jours où un véhicule suivi a transmis au moins une position pendant un trajet.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_hours_in_service",
            "hours",
            Text(
                "Observed time a vehicle spent on trips. Each reading extends up to three "
                "reporting intervals toward the next state, or one reporting interval for the "
                "final reading, using that day’s median spacing between feed publications.",
                "Durée observée pendant laquelle un véhicule a assuré des trajets. Chaque "
                "relevé est augmenté d’au plus trois intervalles de signalement jusqu’à l’état "
                "suivant, ou d’un intervalle pour le dernier relevé, selon l’écart médian "
                "entre les publications du flux ce jour-là.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_lines_run",
            "count",
            Text(
                "Distinct lines a vehicle served on confirmed trips or trip-linked reports.",
                "Lignes distinctes desservies par un véhicule selon les trajets confirmés et "
                "les relevés liés à un trajet.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_trips_run",
            "count",
            Text(
                "Distinct dated trips confirmed or linked to a vehicle’s position reports.",
                "Trajets datés distincts confirmés ou liés aux relevés de position d’un véhicule.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_reporting_gaps",
            "count",
            Text(
                f"Counts pauses longer than {MIN_REPORTING_SILENCE_MINUTES} minutes and longer "
                "than three times the feed’s median reporting interval that day, between two "
                "successive vehicle reports on the same trip.",
                f"Compte les interruptions de plus de {MIN_REPORTING_SILENCE_MINUTES} minutes "
                "qui dépassent aussi trois fois l’intervalle de signalement médian du flux "
                "ce jour-là, entre deux relevés successifs du véhicule sur le même trajet.",
            ),
            extra_tables=(FEED_POLLS,),
            exclusions=_VEHICLE_REPORTING_EXCLUSIONS,
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_silent_hours",
            "hours",
            Text(
                "Total time spent inside counted reporting gaps.",
                "Durée totale passée dans les interruptions de signalement comptées.",
            ),
            extra_tables=(FEED_POLLS,),
            exclusions=_VEHICLE_REPORTING_EXCLUSIONS,
            ranking_kinds=(),
        ),
        Measure(
            VEHICLE_RANKING_DEFAULT,
            "per_100_vehicle_hours",
            Text(
                "Rate of reporting gaps per 100 observed vehicle-hours in service. A gap "
                f"counts when it exceeds {MIN_REPORTING_SILENCE_MINUTES} minutes and three "
                "times the feed’s median reporting interval that day, between successive "
                "reports on the same trip.",
                "Taux d’interruptions du signal par 100 heures-véhicules observées en service. "
                f"Une interruption compte si elle dépasse {MIN_REPORTING_SILENCE_MINUTES} minutes "
                "et trois fois l’intervalle de signalement médian du flux ce jour-là, entre "
                "deux relevés successifs sur le même trajet.",
            ),
            counts=Text(
                "Divides counted reporting gaps by observed hours in service, scaled to 100 "
                f"hours. Rankings require at least {MIN_VEHICLE_RANKING_HOURS} hours in "
                "service so one gap changes the rate by at most 10 per 100 hours.",
                "Divise le nombre d’interruptions comptées par les heures observées en "
                "service, ramené à 100 heures. Le classement exige au moins "
                f"{MIN_VEHICLE_RANKING_HOURS} heures en service afin qu’une interruption ne "
                "modifie le taux que d’au plus 10 par 100 heures.",
            ),
            extra_tables=(FEED_POLLS,),
            exclusions=_VEHICLE_REPORTING_EXCLUSIONS,
            worst_first_descending=True,
            ranking_kinds=("vehicle",),
            ranking_minimum_sample=MIN_VEHICLE_RANKING_HOURS,
            minimum_sample=MIN_VEHICLE_REPORTING_HOURS,
        ),
        Measure(
            "vehicle_unfinished_trips",
            "count",
            _VEHICLE_COMPLETION_METHOD,
            extra_tables=(STOP_EVENTS, FEED_POLLS),
            ranking_kinds=(),
        ),
        Measure(
            "vehicle_unfinished_trips_per_100_trips",
            "per_100_trips",
            _VEHICLE_COMPLETION_METHOD,
            extra_tables=(STOP_EVENTS, FEED_POLLS),
            ranking_kinds=(),
        ),
        *_VEHICLE_PUNCTUALITY,
    ),
)
