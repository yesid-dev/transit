"""Series, map-layer, delay-distribution aggregation and CSV rendering for measures."""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterator
from dataclasses import replace
from datetime import date, timedelta
from functools import partial as bind
from time import perf_counter
from typing import Any

import duckdb

from transit_engine.cancellation import check_query
from transit_engine.cities import service_query
from transit_engine.clean_manifest import STOP_ELIGIBILITY_VERSION
from transit_engine.corridors import clear_run_times
from transit_engine.measures import window as _window
from transit_engine.measures.families.alerts import alert_answer
from transit_engine.measures.families.punctuality import punctuality_values
from transit_engine.measures.families.schedule import offered_answer, offered_units
from transit_engine.measures.families.stretches import corridor_answer, corridor_state
from transit_engine.measures.families.vehicles import vehicle_answer
from transit_engine.measures.families.waiting import waiting_state
from transit_engine.measures.model import (
    ALERT_COUNTS_ID,
    ALERT_ENTITY_GROUPS,
    ALERT_MESSAGE_COLUMN,
    CLEAR_RUN_ID,
    CROWDING_ID,
    DELAY_DISTRIBUTION_COLUMNS,
    DELAY_DISTRIBUTION_ID,
    DELAY_MINUTE_SECONDS,
    DELAY_TAIL_END,
    DELAY_TAIL_START,
    DEPARTURE_STOP_COLUMN,
    EARLY_LIMIT_SECONDS,
    GROUP_LABELS,
    LATE_LIMIT_SECONDS,
    PUNCTUALITY_ID,
    SCORECARD,
    SELECTIONS,
    SERVICE_OFFERED_ID,
    STATES,
    VEHICLE_COMPLETION_IDS,
    VEHICLES_ID,
    Batch,
    EntityKey,
    Family,
    Language,
    Measure,
    Question,
    coverage_evidence,
    csv_columns,
    departure_stop_order,
    evaluate,
    format_gtfs_time,
    info,
    render_csv,
)
from transit_engine.measures.window import (
    ReadWindow,
    attach_punctuality_coverage,
    daily_partial,
    hour_in_range,
    read_window,
)
from transit_engine.series import DAY_TYPES as _DAY_TYPES
from transit_engine.series import (
    GROUP_COLUMNS,
    HOUR_GROUPS,
    SeriesGroup,
    matches_date,
    week_start_iso,
)
from transit_engine.store import Store

# Unmeasured (0) covers both insufficient coverage and an unknown observation.
_MAP_STATES = {"too_few_to_judge": 1, "no_live_data": 2, "measured": 3}


def delay_distribution_cells(
    totals: Batch, state: str, included: list[str]
) -> list[dict[str, Any]]:
    if state != "measured":
        return []
    cells = []
    for edge in range(
        DELAY_TAIL_START - DELAY_MINUTE_SECONDS,
        DELAY_TAIL_END + DELAY_MINUTE_SECONDS,
        DELAY_MINUTE_SECONDS,
    ):
        count = totals.histogram[edge]
        next_edge = edge + DELAY_MINUTE_SECONDS
        lower = edge + 1 if edge == LATE_LIMIT_SECONDS else edge
        upper = next_edge if next_edge == LATE_LIMIT_SECONDS else next_edge - 1
        cells.append({
            "key": {
                "min_seconds": None if edge < DELAY_TAIL_START else lower,
                "max_seconds": None if edge == DELAY_TAIL_END else upper,
                "band": (
                    "early" if edge < EARLY_LIMIT_SECONDS else
                    "on_time" if edge < LATE_LIMIT_SECONDS else "late"
                ),
            },
            "value": {
                DELAY_DISTRIBUTION_ID: count / totals.counts["classified"],
                "stop_events": count,
            },
            "state": state,
            "state_text": STATES[state]._asdict(),
            "evidence": {
                "counts": {"stop_events": count}, "excluded": {}, "days_included": included,
            },
        })
    return cells


def _date_key(group: SeriesGroup, day: str, hour_key: EntityKey = ()) -> EntityKey:
    if group == "day":
        return (day,)
    if group == "week":
        return (week_start_iso(day),)
    if group == "day_type":
        return (_DAY_TYPES[date.fromisoformat(day).weekday()],)
    if group == "weekday_hour":
        return (date.fromisoformat(day).isoweekday(), *hour_key)
    return hour_key


def _series_keys(
    question: Question,
    group: SeriesGroup,
    observed: set[EntityKey],
    stop_positions: dict[EntityKey, int],
) -> list[EntityKey]:
    if group == "day":
        return [
            (date.fromordinal(day).isoformat(),)
            for day in range(question.start.toordinal(), question.end.toordinal() + 1)
        ]
    if group == "week":
        start_week = question.start - timedelta(days=question.start.weekday())
        end_week = question.end - timedelta(days=question.end.weekday())
        weeks: list[EntityKey] = []
        cursor = start_week
        while cursor <= end_week:
            weeks.append((cursor.isoformat(),))
            cursor += timedelta(days=7)
        return weeks
    if group == "day_type":
        return [(kind,) for kind in ("weekday", "saturday", "sunday")]
    if group == "hour":
        return [(hour,) for hour in range(24)]
    if group == "weekday_hour":
        return [(weekday, hour) for weekday in range(1, 8) for hour in range(24)]
    if group == "stop":
        if departure_stop_order(question):
            return sorted(observed, key=lambda key: (key[1], key[2]))
        return sorted(
            observed,
            key=lambda key: (key[0] is None, key[0], stop_positions[key], key[1]),
        )
    if group == "departure":
        return sorted(
            (key for key in observed if key[1] is not None),
            key=lambda key: (key[0] is None, key),
        )
    if group in {"line", "stop_id", "vehicle"}:
        return sorted(key for key in observed if key[0] is not None)
    if group == "segment":
        return sorted(observed, key=lambda key: (key[0], key[1] is None, *key[1:]))
    if group in ("effect", "cause"):
        return sorted(observed, key=lambda key: (key[0] is None, key[0]))
    return [(0,), (1,), *([(None,)] if (None,) in observed else [])]


def series_query_batches(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    family: Family,
    question: Question,
    window: ReadWindow,
) -> Iterator[dict[EntityKey, Batch]]:
    query = family.query
    assert query is not None
    version = str(store.cleaning_version)
    batch_limit = window.batch_days or _window.DAYS_PER_QUERY_BATCH
    if (
        family.id == PUNCTUALITY_ID
        and store.cleaning_version >= STOP_ELIGIBILITY_VERSION
        and store.memory_mib >= 2048
        and question.group in HOUR_GROUPS
        and len(window.included) > batch_limit
    ):
        # Merge each hour's bins in DuckDB before transferring them to Python.
        try:
            result = query(conn, family, window.paths, question, version, None)
        except duckdb.OutOfMemoryException:
            pass
        else:
            yield result
            return
    for offset, batch in enumerate(window.batches()):
        if window.partial_receipts:
            yield daily_partial(
                store, window, family, question, window.included[offset], question.measure,
                bind(query, conn, family, batch, question, version, None),
            )
        else:
            yield query(conn, family, batch, question, version, None)


def _layer_totals(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    question: Question,
    family: Family,
    window: ReadWindow,
) -> dict[EntityKey, Batch]:
    query = family.query
    assert query is not None
    version = str(store.cleaning_version)

    def daily(paths: dict[str, list[str]]) -> dict[
        EntityKey, tuple[dict[str, int], dict[int, int], float]
    ]:
        return {
            key: (dict(part.counts), dict(part.histogram), part.waiting_weighted_excess)
            for key, part in query(conn, family, paths, question, version, None).items()
        }

    totals: dict[EntityKey, Batch] = {}
    for offset, paths in enumerate(window.batches()):
        parts = daily_partial(
            store, window, family, question, window.included[offset],
            question.measure, bind(daily, paths),
        )
        for key, (counts, histogram, weighted_excess) in parts.items():
            part = totals.get(key)
            if part is None:
                totals[key] = Batch(
                    counts=Counter(counts), histogram=Counter(histogram),
                    waiting_weighted_excess=weighted_excess,
                )
            else:
                part.counts.update(counts)
                part.histogram.update(histogram)
                part.waiting_weighted_excess += weighted_excess
    return totals


def layer_map_answer(
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    group: SeriesGroup,
    started: float,
    window: ReadWindow,
    totals: dict[EntityKey, Batch],
    *,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    fields: dict[str, list[Any]] = {column: [] for column in GROUP_COLUMNS[group]}
    for column in ("value", "sample", "state", "share_observed", "low_coverage"):
        fields[column] = []
    clear = family.id == CLEAR_RUN_ID
    extras = (
        ("clear_run_seconds", "median_run_seconds", "trips_counted", "observed_seconds")
        if clear else ("frequent_headways", "wait_weight", "weighted_excess")
    )
    fields.update({column: [] for column in extras})
    for key in sorted(totals, key=lambda row: tuple((value is None, value) for value in row)):
        check_query()
        part = totals[key]
        counts = part.counts
        readings: tuple[int | float | None, ...]
        if clear:
            state, scheduled = corridor_state(family, counts, window)
            sample = counts["observed_runs"]
            coverage = coverage_evidence(family, sample, scheduled)
            reference = median = value = None
            if state == "measured":
                reference, median = clear_run_times(part.histogram, sample)
                value = median - reference
            readings = (reference, median, counts["trips_counted"], counts["observed_seconds"])
        else:
            state = waiting_state(family, counts, window)
            sample, frequent = counts["observed_headways"], counts["frequent_headways"]
            coverage = coverage_evidence(family, min(sample, frequent), frequent)
            weight = counts["wait_weight"]
            weighted = part.waiting_weighted_excess if weight else None
            value = weighted / weight if state == "measured" and weighted is not None else None
            if state == "measured" and value is None:
                state = "unknown"
            readings = (frequent, weight, weighted)
        for column, item in zip(GROUP_COLUMNS[group], key, strict=True):
            fields[column].append(item)
        for column, reading in zip(extras, readings, strict=True):
            fields[column].append(reading)
        fields["value"].append(value)
        fields["sample"].append(sample)
        fields["state"].append(state)
        fields["share_observed"].append(coverage.get("share_observed"))
        fields["low_coverage"].append(coverage.get("low_coverage", False))
    return {
        "measure": question.measure,
        "minimum_sample": family.minimum_sample,
        **fields,
        "evidence": window.evidence(store, question, family, started, clock=clock),
        "info": [info(family, measure) for measure in selected],
    }


def map_series(
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    group: SeriesGroup,
    started: float,
    window: ReadWindow,
    totals: dict[EntityKey, Batch],
    *,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    """Encode parallel arrays for the map, using the same eligibility as the Record."""
    stops = group == "stop_id"
    columns: tuple[str, ...] = ("stop",) if stops else ("direction", "from_stop", "to_stop")
    network = question.network_corridors
    if network:
        columns = ("from_stop", "to_stop")
    keys: dict[str, list[str | int | None]] = {column: [] for column in columns}
    lines: list[list[str]] = []
    samples: list[int] = []
    states: list[int] = []
    values: list[float | int | None] = []
    ordered_keys = sorted(totals) if network else _series_keys(question, group, set(totals), {})
    for key in ordered_keys:
        part = totals[key]
        if stops:
            state, metrics = punctuality_values(
                family, selected, part.counts, part.histogram, window.no_days_measured
            )
            value = metrics["late"]
            value = round(value * 1000) if value is not None else None
            sample = part.counts["classified"]
        else:
            state, metrics, _, eligible = corridor_answer(family, selected, part, window)
            value = metrics["mean_time_lost"]
            sample = eligible["mean_time_lost"]
        if network:
            lines.append(sorted(part.scheduled_routes))
        for column, item in zip(columns, key if stops or network else key[1:], strict=True):
            keys[column].append(item)
        samples.append(sample)
        states.append(_MAP_STATES.get(state, 0))
        values.append(value)
    return {
        "measure": question.measure,
        **keys,
        **({"lines": lines} if network else {}),
        "value": values,
        "sample": samples,
        "state": states,
        "evidence": window.evidence(store, question, family, started, clock=clock),
    }


def series_answer(
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    group: SeriesGroup,
    started: float,
    *,
    batch_days: int | None = None,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    totals: dict[EntityKey, Batch] = {}
    overall = Batch()
    stop_sequences: dict[EntityKey, Counter[int]] = {}
    alerts = family.id == ALERT_COUNTS_ID
    alert_entities = alerts and group in ALERT_ENTITY_GROUPS
    vehicles = family.id == VEHICLES_ID
    crowding = family.id == CROWDING_ID
    offered = family.id == SERVICE_OFFERED_ID
    hourly = group in HOUR_GROUPS
    # Position files are already queried one service day at a time. Their manifest
    # date also covers occupancy observations that have no trip or service date.
    position_series = (vehicles or crowding) and group != "direction"
    assert family.query is not None
    query = (
        replace(question, group="hour" if hourly else None, include_overall=False)
        if position_series and group not in ("line", "vehicle")
        else question
    )
    occupancy_days: set[str] = set()
    with service_query(store, question.city) as conn:
        window = read_window(conn, store, question, family, selected, batch_days=batch_days)
        if family.id == PUNCTUALITY_ID and not question.map_view:
            attach_punctuality_coverage(
                conn,
                store,
                question,
                window,
                exclude_low_coverage_days=(group != "day" and len(window.included) > 1),
            )
        if question.layer_map:
            layer_totals = _layer_totals(conn, store, question, family, window)
            return layer_map_answer(
                store, question, family, selected, group, started, window, layer_totals, clock=clock
            )
        alert_days = set(window.measured) if alerts else set()
        for offset, result in enumerate(series_query_batches(conn, store, family, query, window)):
            window.record_vehicle_tracking(family, offset, result)
            if crowding and any(part.counts["published_intervals"] for part in result.values()):
                occupancy_days.add(window.included[offset])
            for key, part in result.items():
                if alerts and not alert_entities:
                    day, *hours = key
                    if not isinstance(day, str) or day not in alert_days:
                        continue
                    key = _date_key(group, day, tuple(hours))
                elif position_series:
                    if vehicles and key == (None,):
                        continue
                    if question.include_overall:
                        overall.update(part)
                    if group not in ("line", "vehicle"):
                        key = _date_key(group, window.included[offset], key)
                elif group == "stop" and not departure_stop_order(question):
                    direction, sequence, stop = key
                    assert isinstance(sequence, int)
                    key = (direction, stop)
                    # Choose the position across the whole cut while pooling each stop's sample.
                    stop_sequences.setdefault(key, Counter())[sequence] += part.counts.pop(
                        "stop_occurrences"
                    )
                totals.setdefault(key, Batch()).update(part)

    if question.map_view:
        return map_series(
            store, question, family, selected, group, started, window, totals, clock=clock
        )

    stop_positions = {
        key: min(sequences, key=lambda sequence: (-sequences[sequence], sequence))
        for key, sequences in stop_sequences.items()
    }
    # A line's published timetable establishes that an empty hour can have zero service.
    schedule_units = offered_units(row for part in totals.values() for row in part.offered)
    cells = []
    columns = GROUP_COLUMNS[group]
    untracked = set(window.not_tracked)
    ordered_keys = _series_keys(question, group, set(totals), stop_positions)
    mixed_timepoint_directions: set[Any] = set()
    terminal_keys: set[EntityKey] = set()
    if group == "stop":
        direction_keys: dict[Any, list[EntityKey]] = {}
        for key in ordered_keys:
            direction_keys.setdefault(key[0], []).append(key)
        mixed_timepoint_directions = {
            direction
            for direction, keys in direction_keys.items()
            if any(totals[k].counts["timepoint_exact"] > 0 for k in keys)
            and any(totals[k].counts["timepoint_approx"] > 0 for k in keys)
        }
        terminal_keys = {
            k for keys in direction_keys.values() if keys for k in (keys[0], keys[-1])
        }
    hour_range = question.hour_range()
    for key in ordered_keys:
        cell_hour = key[-1] if hourly else question.hour
        assert cell_hour is None or isinstance(cell_hour, int)
        in_cut = (
            not hourly
            or (
                (question.hour is None or cell_hour == question.hour)
                and (
                    hour_range is None
                    or (cell_hour is not None and hour_in_range(cell_hour, hour_range))
                )
            )
        ) and (group != "direction" or question.direction is None or key[0] == question.direction)
        included = (
            window.included
            if group == "stop_id"
            else [day for day in window.included if in_cut and matches_date(group, key, day)]
        )
        cell_window = ReadWindow(
            {},
            measured=[day for day in included if not alerts or day not in untracked],
            included=included,
            not_tracked=[day for day in included if day in untracked],
        )
        part = totals.get(key, Batch()) if included else Batch()
        if offered:
            units = (
                {unit for unit in schedule_units if unit[2] == key[0]}
                if group == "direction" else schedule_units
            )
            state, values, evidence, _ = offered_answer(
                family,
                selected,
                part,
                cell_window,
                hour=cell_hour,
                hour_range=None if hourly else hour_range,
                schedule_units=units,
            )
        else:
            if hourly and occupancy_days.intersection(included):
                part.counts["published_intervals"] = 1
            state, values, evidence, _ = evaluate(
                family,
                selected,
                part,
                cell_window,
                hour=cell_hour,
                hour_range=None if hourly else hour_range,
            )
        if departure_stop_order(question):
            evidence["observed_delay_seconds"] = (
                part.counts["observed_delay_seconds"] if part.counts["classified"] == 1 else None
            )
        if group == "stop":
            if key[0] in mixed_timepoint_directions:
                evidence["timepoint"] = bool(
                    part.counts["timepoint_exact"] > 0
                    or (key in terminal_keys and part.counts["timepoint_approx"] == 0)
                )
            else:
                evidence["timepoint"] = None
        display_key = key
        if group == "stop" and not departure_stop_order(question):
            display_key = (key[0], stop_positions[key], key[1])
        elif group == "departure":
            direction, seconds = key
            assert isinstance(seconds, int)
            display_key = (direction, format_gtfs_time(seconds))
        cell_hours: dict[str, Any] | None = None
        if family.id == PUNCTUALITY_ID and window.day_coverage and group in ("day", "week"):
            from transit_engine.coverage import summarize_hours_covered

            cell_days = [
                day
                for day in (included or window.days_excluded_low_coverage)
                if matches_date(group, key, day) and day in window.day_coverage
            ]
            if (
                not cell_days
                and group == "day"
                and isinstance(key[0], str)
                and key[0] in window.day_coverage
            ):
                cell_days = [key[0]]
            cell_hours = summarize_hours_covered([window.day_coverage[d] for d in cell_days])
        cells.append(
            {
                "key": dict(zip(columns, display_key, strict=True)),
                "value": values,
                "state": state,
                "state_text": STATES[state]._asdict(),
                "evidence": {
                    **evidence,
                    **({"hours_covered": cell_hours} if cell_hours is not None else {}),
                    # Every stop has the same date window. Keep it once in the envelope.
                    **(
                        {}
                        if group == "stop_id" and not alerts
                        else {"days_included": [day for day in included if day not in untracked]}
                    ),
                },
            }
        )
    headings = {
        **{key: GROUP_LABELS[key] for key in columns},
        **csv_columns(family),
    }
    if departure_stop_order(question):
        headings.update(DEPARTURE_STOP_COLUMN)
    series_state = {}
    if alert_entities:
        state = alert_answer(family, selected, Batch(), window)[0]
        series_state = {"state": state, "state_text": STATES[state]._asdict()}
    elif question.measure in VEHICLE_COMPLETION_IDS:
        series_state = {"state": "not_tracked", "state_text": STATES["not_tracked"]._asdict()}
    elif vehicles and group in ("vehicle", "line"):
        state = "measured" if cells else vehicle_answer(family, selected, Batch(), window)[0]
        series_state = {"state": state, "state_text": STATES[state]._asdict()}
    combined = {}
    if question.include_overall:
        state, values, evidence, _ = vehicle_answer(family, selected, overall, window)
        overall_question = replace(question, group=None, include_overall=False)
        combined["overall"] = {
            "measure": question.measure,
            "value": values,
            "state": state,
            "state_text": STATES[state]._asdict(),
            "coverage_note": window.coverage_note,
            "evidence": {
                **window.evidence(store, overall_question, family, started, clock=clock),
                **evidence,
            },
            "info": [info(family, measure) for measure in selected],
        }
    top_hours: dict[str, Any] | None = None
    if family.id == PUNCTUALITY_ID and window.day_coverage:
        from transit_engine.coverage import summarize_hours_covered

        target_days = window.included or window.days_excluded_low_coverage
        top_hours = summarize_hours_covered(
            [window.day_coverage[day] for day in target_days if day in window.day_coverage]
        )
    return {
        "measure": question.measure,
        "group": group,
        "cells": cells,
        **series_state,
        **combined,
        "coverage_note": window.coverage_note,
        "evidence": {
            **window.evidence(store, question, family, started, clock=clock),
            **({"hours_covered": top_hours} if top_hours is not None else {}),
        },
        "info": [
            {
                **info(family, measure),
                "csv_columns": {
                    lang: [getattr(label, lang) for label in headings.values()]
                    for lang in ("en", "fr")
                },
            }
            for measure in selected
        ],
    }


def answer_csv(answer: dict[str, Any], language: Language) -> str:
    family, _ = SELECTIONS[answer["measure"]]
    columns = csv_columns(family)
    group = answer.get("group")
    if answer["measure"] == DELAY_DISTRIBUTION_ID:
        columns.update(DELAY_DISTRIBUTION_COLUMNS)
    elif group:
        columns = {**{key: GROUP_LABELS[key] for key in GROUP_COLUMNS[group]}, **columns}
    cut = answer["evidence"]
    if "alert_messages" in cut:
        columns.update(ALERT_MESSAGE_COLUMN)
    if group == "stop" and "departure" in cut["cuts"] and cut["start_date"] == cut["end_date"]:
        columns.update(DEPARTURE_STOP_COLUMN)
    info_entries = answer["info"]
    entries = (
        [(cell, info_entries) for cell in answer["cells"]]
        if group
        else [(answer, [m]) for m in info_entries]
    )
    rendered_rows: list[dict[str, Any]] = []
    for cell, measures in entries:
        evidence = {**answer["evidence"], **cell["evidence"]}
        states = evidence.get("measure_states", {})
        values = {
            measure["id"]: (
                cell["value"][measure["id"]],
                measure["text"][language]["unit"],
                getattr(STATES[states.get(measure["id"], cell["state"])], language),
            )
            for measure in measures
        }
        if len(values) == 1:
            key, (value, unit, state) = next(iter(values.items()))
        else:
            key = answer["measure"]
            value = {name: fields[0] for name, fields in values.items()}
            unit = {name: fields[1] for name, fields in values.items()}
            state = {name: fields[2] for name, fields in values.items()}
        row = {
            **evidence,
            **evidence["counts"],
            **evidence["excluded"],
            **cell.get("key", {}),
            "coverage_note": (answer["coverage_note"] or {}).get(language),
            "state": state,
            "measure": key,
            "unit": unit,
            "value": value,
        }
        if family.id == SCORECARD:
            row.update(evidence["measure_days"][key])
            for column in ("counts", "excluded", "dimension_states", "capture_gap_days"):
                row[column] = evidence[column][key]
        rendered_rows.append(row)
    return render_csv(columns, rendered_rows, language)
