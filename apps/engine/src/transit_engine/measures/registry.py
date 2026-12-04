"""Family registry, method catalog and top-level ask() entrypoint."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from time import perf_counter
from typing import Any

from transit_engine.cities import service_query
from transit_engine.clean_manifest import SEGMENT_RUNS_VERSION, STOP_EVENTS
from transit_engine.measures.diagnostics import diagnostic_methods
from transit_engine.measures.families.alerts import ALERT_COUNTS
from transit_engine.measures.families.crowding import CROWDING
from transit_engine.measures.families.delivery import SERVICE_DELIVERED, STOP_DELIVERY_COUNTS
from transit_engine.measures.families.punctuality import DELAY_DISTRIBUTION, PUNCTUALITY
from transit_engine.measures.families.schedule import ACCESSIBILITY, SERVICE_OFFERED
from transit_engine.measures.families.scorecard import SCORECARD_FAMILY, scorecard_answer
from transit_engine.measures.families.stretches import (
    CLEAR_RUN,
    CORRIDORS,
    STRETCH_TIMING,
    stretch_answer,
)
from transit_engine.measures.families.vehicles import VEHICLES
from transit_engine.measures.families.waiting import WAITING
from transit_engine.measures.model import (
    CLEAR_RUN_TIME_LOST,
    DELAY_DISTRIBUTION_COLUMNS,
    DELAY_DISTRIBUTION_ID,
    SELECTIONS,
    Batch,
    NetworkCorridorsUnavailable,
    Question,
    Text,
    info,
    measure_answer,
)
from transit_engine.measures.series import series_answer, series_query_batches
from transit_engine.measures.window import attach_punctuality_coverage, read_window
from transit_engine.store import Store

FAMILIES = (
    PUNCTUALITY,
    SERVICE_DELIVERED,
    CROWDING,
    ALERT_COUNTS,
    WAITING,
    SERVICE_OFFERED,
    VEHICLES,
    CORRIDORS,
    CLEAR_RUN,
    STRETCH_TIMING,
    SCORECARD_FAMILY,
    ACCESSIBILITY,
)

SELECTIONS.update(
    {
        key: (family, selected)
        for family in FAMILIES
        for key, selected in (
            (family.id, family.measures),
            *((measure.id, (measure,)) for measure in family.measures),
        )
    }
)
SELECTIONS[DELAY_DISTRIBUTION_ID] = (PUNCTUALITY, (DELAY_DISTRIBUTION,))


def methods() -> list[dict[str, Any]]:
    return [
        *(
            {
                **info(
                    family,
                    measure,
                    DELAY_DISTRIBUTION_COLUMNS if measure is DELAY_DISTRIBUTION else None,
                ),
                "family_text": {"en": family.label.en, "fr": family.label.fr},
            }
            for family in FAMILIES
            for measure in (
                (*family.measures, DELAY_DISTRIBUTION) if family is PUNCTUALITY else family.measures
            )
        ),
        *diagnostic_methods(),
    ]


def ask(
    store: Store,
    question: Question,
    *,
    batch_days: int | None = None,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    """Read validated days and compute the selected measure or family with its evidence."""
    started = clock()
    if (question.network_corridors or question.measure == CLEAR_RUN_TIME_LOST) and (
        store.cleaning_version < SEGMENT_RUNS_VERSION
    ):
        raise NetworkCorridorsUnavailable(
            "segment_runs_version_required",
            f"Network corridors require cleaning version {SEGMENT_RUNS_VERSION} or later",
        )
    family, selected = SELECTIONS[question.measure]
    if family is SERVICE_DELIVERED and question.stop is not None:
        family = replace(family, tables=(*family.tables, STOP_EVENTS))
        selected = tuple(
            replace(measure, counts=Text(
                f"{STOP_DELIVERY_COUNTS.en} {(measure.counts or family.counts).en}",
                f"{STOP_DELIVERY_COUNTS.fr} {(measure.counts or family.counts).fr}",
            ))
            for measure in selected
        )
    if family is STRETCH_TIMING:
        return stretch_answer(store, question, family, selected, started, clock=clock)
    if question.group:
        return series_answer(
            store, question, family, selected, question.group, started,
            batch_days=batch_days, clock=clock,
        )
    totals = Batch()
    with service_query(store, question.city) as conn:
        if family.query is None:
            return scorecard_answer(
                conn, store, question, family, selected, started,
                batch_days=batch_days, clock=clock,
            )
        window = read_window(conn, store, question, family, selected, batch_days=batch_days)
        if family is PUNCTUALITY:
            attach_punctuality_coverage(
                conn,
                store,
                question,
                window,
                exclude_low_coverage_days=len(window.included) > 1,
            )
        batches = series_query_batches(conn, store, family, question, window)
        for offset, result in enumerate(batches):
            window.record_vehicle_tracking(family, offset, result)
            if () in result:
                totals.update(result[()])
    return measure_answer(store, question, family, selected, totals, window, started, clock=clock)
