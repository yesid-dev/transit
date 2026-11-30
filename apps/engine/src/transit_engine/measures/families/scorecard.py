"""Open-data scorecard family declaration and orchestration over transit_engine.scorecard."""

from __future__ import annotations

import json
from collections import Counter
from dataclasses import replace
from functools import partial as bind
from typing import Any

import duckdb

from transit_engine import scorecard as _scorecard
from transit_engine.clean_manifest import (
    FEED_POLLS,
    PREDICTION_SAMPLES,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_engine.histogram import DELAY_BIN_SECONDS
from transit_engine.measures.model import (
    PARTIAL,
    STATES,
    Family,
    Measure,
    Question,
    Text,
    info,
)
from transit_engine.measures.window import (
    cuts,
    daily_partial,
    now_perf_counter,
    read_window,
)
from transit_engine.scorecard import (
    FEED_MEASURES,
    MIN_PREDICTION_SAMPLES,
    MIN_SCORECARD_SAMPLES,
    SCORECARD,
    VEHICLE_FIELDS,
    Result,
)
from transit_engine.series import LOCAL_HOUR as _LOCAL_HOUR
from transit_engine.store import Store

_FEED_HISTOGRAM_LIMITS = Text(
    "Percentiles above 10 minutes are reported as over 10 minutes. Median and 90th percentile "
    "use 1-s bins up to 10 minutes.",
    "Un centile dépassant 10 minutes est indiqué comme supérieur à 10 minutes. La médiane et "
    "le 90e centile utilisent des classes de 1\u00a0s jusqu’à 10 minutes.",
)
_VEHICLE_SCORECARD_LIMITS = Text(
    "Vehicle reporting time is inferred from captured positions rather than continuous "
    "tracking. Each state extends to the next capture, capped at three reporting intervals "
    "after its last sighting (or one interval for the final sighting), using that day’s "
    "median spacing between feed publications; an hour filter keeps only time within that "
    "local hour.",
    "La durée de signalement est estimée à partir des positions captées plutôt que d’un suivi "
    "continu. Chaque état se prolonge jusqu’à la collecte suivante, au plus trois intervalles "
    "de signalement après sa dernière collecte (ou un intervalle pour la dernière), selon "
    "l’écart médian entre les publications du flux ce jour-là; le filtre horaire ne retient "
    "que la durée comprise dans cette heure locale.",
)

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
        "This scorecard reflects only the public feeds Transit collected, not internal agency "
        "systems.",
        "Ce bilan porte uniquement sur les flux publics recueillis par Transit, et non sur les "
        "systèmes internes de la société de transport.",
    ),
    measures=(
        Measure(
            "poll_success",
            "share",
            Text(
                "Share of capture attempts that returned a valid feed, including empty or "
                "unchanged replies.",
                "Part des tentatives de collecte ayant renvoyé un flux valide, y compris les "
                "flux vides ou inchangés.",
            ),
            counts=Text(
                "Counts capture attempts by outcome and tracks how often a feed came back empty.",
                "Compte les tentatives par résultat et suit la part des réponses vides.",
            ),
            exclusions=Text(
                "Duplicate attempts spanning two day windows count once.",
                "Les tentatives communes à deux journées ne comptent qu’une fois.",
            ),
            limits=Text(
                "Feeds without recorded capture attempts have no measured share.",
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
                "Counts valid timestamped captures, intervals between updates and values over "
                "10 minutes.",
                "Compte les collectes valides horodatées, les intervalles entre mises à jour "
                "et les valeurs dépassant 10 minutes.",
            ),
            exclusions=Text(
                "Intervals crossing a capture gap of more than 2 minutes or moving backward in "
                "time are left out. Updates use valid timestamped attempts, while all attempts "
                "(including errors) are checked for gaps.",
                "Les intervalles qui traversent une interruption de plus de 2 minutes ou dont "
                "l’horodatage recule sont exclus. Les mises à jour utilisent les tentatives "
                "valides horodatées, mais toutes les tentatives (erreurs comprises) servent à "
                "repérer les interruptions.",
            ),
            limits=Text(
                "Transit cannot see updates faster than its own polling interval: faster feeds "
                "appear to update on every poll. " + _FEED_HISTOGRAM_LIMITS.en,
                "Transit ne peut pas observer de mises à jour plus rapides que sa propre "
                "fréquence de collecte\u00a0: un flux plus rapide semble se mettre à jour à "
                "chaque collecte. " + _FEED_HISTOGRAM_LIMITS.fr,
            ),
            extra_tables=(FEED_POLLS,),
        ),
        Measure(
            "feed_age_at_capture",
            "seconds",
            Text(
                "Elapsed time from when a feed says it was published to when Transit collected "
                "it.",
                "Temps écoulé entre l’horodatage publié par un flux et sa collecte par Transit.",
            ),
            counts=Text(
                "Counts valid timestamped captures, measured ages and values over 10 minutes.",
                "Compte les collectes valides horodatées, les âges mesurés et les valeurs "
                "dépassant 10 minutes.",
            ),
            exclusions=Text(
                "Captures with a missing timestamp or a negative age are left out and counted "
                "separately.",
                "Les collectes sans horodatage ou dont l’âge est négatif sont exclues et "
                "comptées à part.",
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
                "Added trips, days with capture gaps and lines never seen in live data are left "
                "out of the coverage rate.",
                "Les trajets ajoutés, les jours touchés par une interruption de collecte et "
                "les lignes jamais vues dans les données en direct sont exclus du taux.",
            ),
            limits=Text(
                "A line only has to appear once in the selected dates to enter the live-tracked "
                "group; unseen trips may reflect missing feeds rather than cancelled service. "
                "Verified trip days can still confirm a line’s presence even when a capture "
                "gap excludes that day from the rate. Hour uses scheduled trip start, and stop "
                "filters keep trips serving that stop.",
                "Il suffit qu’une ligne apparaisse une fois aux dates choisies pour entrer "
                "dans le groupe suivi en direct; un trajet absent peut refléter un manque du "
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
                "ending before 40 minutes ahead. Trip-update capture must cover the lead window "
                "continuously, and hour uses the observed local hour.",
                "Elle ne vérifie que les arrêts où un véhicule a été observé à l’arrêt, et non "
                "toutes les prévisions affichées aux usagers. Chaque horizon exige au moins "
                f"{MIN_PREDICTION_SAMPLES} passages enregistrés. Les centiles "
                f"utilisent des classes de {DELAY_BIN_SECONDS}\u00a0s, et la bande d’au plus "
                "une minute inclut ses bornes. Tout le bilan a été recalculé avec cette méthode "
                "le 22 novembre 2026. Chaque horizon retient la prévision la plus récente "
                "entre son délai minimal et l’horizon "
                "suivant, exclu; l’horizon de 30 minutes exclut les prévisions faites "
                "40 minutes ou plus à l’avance. La collecte des mises à jour des trajets doit "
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
        "capture_gap_days": Text("Capture-gap days", "Jours de collecte interrompue"),
    },
)


def scorecard_answer(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    started: float,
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
    for group in source_groups:
        items = tuple(measure for measure in selected if measure.id in group)
        if not items:
            continue
        receipts: dict[str, bytes] = {}
        extra_tables: tuple[str, ...] = ()
        if group == source_groups[1] and question.direction is not None:
            extra_tables = (TRIP_DAYS,)
        if group == source_groups[2] and question.stop is not None:
            extra_tables = (STOP_EVENTS,)
        window = read_window(
            conn, store, question, family, items, extra_tables=extra_tables, receipts=receipts
        )
        days_pending.update(window.pending)
        unmeasured_reasons.update(window.unmeasured_reasons)
        included = [(day, json.loads(receipts[day])) for day in window.included]
        versions = sorted({str(window.versions[day]) for day in window.included})
        declarations = {
            day: declaration if isinstance(declaration, dict) else {}
            for day, receipt in included
            for declaration in (receipt.get("scorecard_declaration"),)
        }
        if group == FEED_MEASURES:
            feeds = {feed for entry in declarations.values() for feed in entry.get("feeds", [])}
            if any(
                window.versions[day] >= 5 and "alerts" not in receipt for day, receipt in included
            ):
                feeds.add("alerts")
            results.update(
                _scorecard.feed_results(
                    conn,
                    window.paths[FEED_POLLS],
                    question.city,
                    versions,
                    {item.id for item in items},
                    feeds,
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
                counts, ids = daily_partial(
                    store, window, family, question, day, "vehicle_fields",
                    bind(
                        _scorecard.vehicle_counts, conn,
                        paths[VEHICLE_POSITIONS], paths[FEED_POLLS], paths.get(TRIP_DAYS),
                        question.city, [str(window.versions[day])], filters, arguments,
                        question.hour, question.hour_range(),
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
                            "present_us": totals[name], "reporting_us": denominator[name],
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
            filters, arguments = cuts(
                replace(question, stop=None), _LOCAL_HOUR.format("scheduled_start_utc")
            )
            results[group[0]] = _scorecard.coverage_counts(
                conn,
                list(window.batches()),
                question.city,
                versions,
                filters,
                arguments,
                question.stop,
            )
        else:
            filters, arguments = cuts(
                question,
                _LOCAL_HOUR.format("published_at_utc + actual_lead_seconds * INTERVAL '1 second'"),
            )
            results[group[0]] = _scorecard.prediction_result(
                conn,
                [batch[PREDICTION_SAMPLES] for batch in window.batches()],
                question.city,
                versions,
                filters,
                arguments,
            )
        for item in items:
            gap_days = set(results[item.id].gap_days)
            dates = window.evidence(store, question, family, started)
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
    state = next(
        (
            value
            for value in (
                "measured",
                "too_few_to_judge",
                "unknown",
                "no_live_data",
                "not_published",
                "not_tracked",
                "not_measured",
            )
            if value in states_by_measure.values()
        ),
        "not_measured",
    )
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
            "query_ms": (now_perf_counter() - started) * 1000,
            "measure_states": states_by_measure,
            "measure_days": measure_days,
            "counts": {key: result.counts for key, result in asked.items()},
            "excluded": {key: result.excluded for key, result in asked.items()},
            "dimension_states": {key: result.states for key, result in asked.items()},
            "capture_gap_days": {key: result.gap_days for key, result in asked.items()},
        },
        "info": [info(family, item) for item in selected],
    }
