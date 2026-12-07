"""The Answer contract: the JSON shape of each Record answer the web reads.

The Engine builds its answers as plain dictionaries. This module declares their shapes once,
as TypedDicts, and exports them as JSON Schema for the web, whose zod schemas are checked
against the export. Nothing here runs while answering: the declarations are only read by
`violations()` in the Engine's tests, which check real answers against them, and by
`public_contract()`, which writes the export. Refresh the export from apps/engine with

    uv run --locked python -m transit_engine.answer_contract

which rewrites apps/web/src/lib/engine/answer-contract.json. A test fails while it is stale.

Each object is closed: a key an answer sends that is not declared here, or a declared key
it leaves out without NotRequired, is a violation. Maps keyed by data (counts, cuts, cells'
keys) are `dict[str, ...]`; the count, exclusion and value names each measure family may
send are listed in FAMILY_KEYS instead.
"""

import json
import types
from collections.abc import Mapping
from pathlib import Path
from typing import (
    Any,
    Literal,
    NotRequired,
    TypeAliasType,
    TypedDict,
    Union,
    get_args,
    get_origin,
    get_type_hints,
    is_typeddict,
)

from transit_engine.measures.model import SELECTIONS, STATES

TARGET = (
    Path(__file__).resolve().parents[3] / "web" / "src" / "lib" / "engine" / "answer-contract.json"
)

type Json = Any
type IsoDate = str
type Number = float | int


class Bilingual(TypedDict):
    en: str
    fr: str


class NullableBilingual(TypedDict):
    en: str | None
    fr: str | None


type EngineState = Literal[
    "measured",
    "no_live_data",
    "not_measured",
    "not_tracked",
    "not_published",
    "too_few_to_judge",
    "unknown",
    "no_frequent_periods",
    "no_evening_or_weekend_periods",
]
type DayType = Literal["weekday", "saturday", "sunday"]


# --- Measure answers -----------------------------------------------------------------------


class HoursCovered(TypedDict):
    covered: int
    scheduled: int
    share: Number | None
    partial_day: bool
    partial_days: int
    days_evaluated: int
    missing_hours: NotRequired[list[int]]
    partial_dates: NotRequired[list[IsoDate]]


class AlertPeriod(TypedDict):
    start: str
    end: str


class AlertMessage(TypedDict):
    source: str
    id: str
    version: str
    reissue_ids: NotRequired[list[str]]
    routes: list[str]
    stops: list[str]
    effect: NotRequired[str | None]
    cause: NotRequired[str | None]
    header: NullableBilingual
    description: NullableBilingual
    periods: NotRequired[list[AlertPeriod]]


class OfferedPeriod(TypedDict):
    period: NotRequired[str]
    period_text: Bilingual
    start_hour: int
    end_hour: int
    day_type: str
    days: int
    scheduled_trips: int
    scheduled_clock_hours: int
    scheduled_frequency: Number


class BoundaryDeparture(TypedDict):
    measure: Literal["first_trip", "last_trip"]
    service_date: IsoDate
    scheduled_departure: str
    scheduled: int
    eligible: int
    ran: int
    unconfirmed: int
    capture_gap: int
    route_without_live_data: int


class BoundaryShare(TypedDict):
    share_eligible: Number | None


class BoundaryCoverage(TypedDict):
    first_trip: NotRequired[BoundaryShare]
    last_trip: NotRequired[BoundaryShare]


class PercentageLevel(TypedDict):
    percentage: int
    vehicle_seconds: Number
    share: Number | None


class CompletionCoverage(TypedDict):
    days_below_threshold: int
    minimum_share: Number
    observed_termini: int | None
    observed_terminus_share: Number | None
    ran_trips: int | None
    reason: str | None


class ScorecardDays(TypedDict):
    cleaning_versions: list[int]
    days_included: list[IsoDate]
    days_measured: list[IsoDate]
    days_not_measured: list[IsoDate]


class FamilyEvidence(TypedDict):
    """What a measure family adds to a cell's evidence. Every family sends its counts."""

    counts: dict[str, Json]
    excluded: dict[str, Json]
    share_observed: NotRequired[Number | None]
    share_eligible: NotRequired[Number | None]
    share_unconfirmed: NotRequired[Number | None]
    share_occupancy_readings: NotRequired[Number | None]
    low_coverage: NotRequired[bool]
    coverage_reason: NotRequired[Literal["insufficient_coverage"]]
    measure_states: NotRequired[dict[str, EngineState]]
    trip_ids: NotRequired[list[str]]
    alert_messages: NotRequired[list[AlertMessage] | None]
    periods: NotRequired[list[OfferedPeriod]]
    boundary_departures: NotRequired[list[BoundaryDeparture] | None]
    boundary_coverage: NotRequired[BoundaryCoverage]
    cancellation_lead_state: NotRequired[EngineState]
    median_cancellation_lead_seconds: NotRequired[Number | None]
    percentage_levels: NotRequired[list[PercentageLevel]]
    completion_coverage: NotRequired[CompletionCoverage]
    timepoint: NotRequired[bool | None]
    observed_delay_seconds: NotRequired[Number | None]
    dimension_states: NotRequired[dict[str, dict[str, EngineState]]]
    capture_gap_days: NotRequired[dict[str, list[IsoDate]]]
    measure_days: NotRequired[dict[str, ScorecardDays]]


class WindowEvidence(FamilyEvidence):
    """A whole answer's evidence: its window, cuts and days, then what its family adds.

    `days_pending` lists the dates still being prepared. The diagnostics count them instead.
    """

    city: str
    start_date: IsoDate
    end_date: IsoDate
    cuts: dict[str, str | int]
    days_measured: list[IsoDate]
    days_not_measured: list[IsoDate]
    days_not_measured_reasons: dict[IsoDate, str]
    days_pending: list[IsoDate]
    days_included: list[IsoDate]
    days_excluded_low_coverage: NotRequired[list[IsoDate]]
    source_date: NotRequired[IsoDate]
    cleaning_versions: list[int]
    method_version: str
    query_ms: Number
    days_not_tracked: NotRequired[list[IsoDate]]
    days_alerts_tracked: NotRequired[list[IsoDate]]
    days_not_tracked_reasons: NotRequired[dict[IsoDate, str]]
    hours_covered: NotRequired[HoursCovered]


class SeriesEvidence(TypedDict):
    """A series' own evidence: its window, without the family counts its cells carry."""

    city: str
    start_date: IsoDate
    end_date: IsoDate
    cuts: dict[str, str | int]
    days_measured: list[IsoDate]
    days_not_measured: list[IsoDate]
    days_not_measured_reasons: dict[IsoDate, str]
    days_pending: list[IsoDate]
    days_included: list[IsoDate]
    days_excluded_low_coverage: NotRequired[list[IsoDate]]
    source_date: NotRequired[IsoDate]
    cleaning_versions: list[int]
    method_version: str
    query_ms: Number
    days_not_tracked: NotRequired[list[IsoDate]]
    days_alerts_tracked: NotRequired[list[IsoDate]]
    days_not_tracked_reasons: NotRequired[dict[IsoDate, str]]
    hours_covered: NotRequired[HoursCovered]


class DistributionEvidence(SeriesEvidence):
    counts: dict[str, int | None]
    excluded: dict[str, int | None]
    share_observed: NotRequired[Number | None]
    low_coverage: NotRequired[bool]
    coverage_reason: NotRequired[Literal["insufficient_coverage"]]


class MethodText(TypedDict):
    definition: str
    unit: str
    counts: str
    exclusions: str
    limits: str
    histogram: NotRequired[str]


class BilingualMethodText(TypedDict):
    en: MethodText
    fr: MethodText


class BilingualColumns(TypedDict):
    en: list[str]
    fr: list[str]


class DepartureFloors(TypedDict):
    observed_service_dates: int
    classified: int


class RankingFloors(TypedDict):
    line: NotRequired[dict[str, int]]
    stop: NotRequired[dict[str, int]]
    departure: NotRequired[DepartureFloors]
    vehicle: NotRequired[dict[str, int]]
    segment: NotRequired[dict[str, int]]


class Method(TypedDict):
    """How one measure is computed: the `info` entries of an answer."""

    id: str
    family: str
    unit: str
    method_version: str
    since: IsoDate
    tables: list[str]
    minimum_sample: int
    ranking_minimum_sample: NotRequired[int]
    ranking_floors: NotRequired[RankingFloors]
    minimum_coverage: NotRequired[Number]
    low_coverage_below: NotRequired[Number]
    source: NotRequired[str]
    evidence_fields: list[str]
    csv_columns: BilingualColumns
    text: BilingualMethodText


class CatalogueMethod(Method):
    family_text: NotRequired[Bilingual]


class MeasureAnswer(TypedDict):
    """An ungrouped /measure answer: one value for each measure asked."""

    measure: str
    label: NotRequired[str]
    value: dict[str, Number | None]
    state: EngineState
    state_text: Bilingual
    coverage_note: Bilingual | None
    evidence: WindowEvidence
    info: list[Method]


class StopCellEvidence(FamilyEvidence):
    """A stop's evidence in a series by stop: its window is kept once, in the answer's."""

    hours_covered: NotRequired[HoursCovered]


class CellEvidence(StopCellEvidence):
    days_included: list[IsoDate]


class SeriesCell(TypedDict):
    key: dict[str, str | int | None]
    label: NotRequired[str]
    value: dict[str, Number | None]
    state: EngineState
    state_text: Bilingual
    evidence: CellEvidence


class StopCell(TypedDict):
    key: dict[str, str | int | None]
    value: dict[str, Number | None]
    state: EngineState
    state_text: Bilingual
    evidence: StopCellEvidence


class SeriesAnswer(TypedDict):
    """A grouped /measure answer: a cell for each key of the group."""

    measure: str
    group: str
    label: NotRequired[str]
    cells: list[SeriesCell]
    state: NotRequired[EngineState]
    state_text: NotRequired[Bilingual]
    overall: NotRequired[MeasureAnswer]
    coverage_note: Bilingual | None
    evidence: SeriesEvidence
    info: list[Method]


class StopSeriesAnswer(TypedDict):
    """A /measure answer grouped by stop (`group=stop_id`), whose cells leave out their days."""

    measure: str
    group: Literal["stop_id"]
    cells: list[StopCell]
    state: NotRequired[EngineState]
    state_text: NotRequired[Bilingual]
    coverage_note: Bilingual | None
    evidence: SeriesEvidence
    info: list[Method]


class DistributionKey(TypedDict):
    min_seconds: int | None
    max_seconds: int | None
    band: Literal["early", "on_time", "late"]


class DistributionValue(TypedDict):
    delay_distribution: Number
    stop_events: int


class DistributionCellEvidence(TypedDict):
    counts: dict[str, int | None]
    excluded: dict[str, int | None]
    days_included: list[IsoDate]


class DistributionCell(TypedDict):
    key: DistributionKey
    value: DistributionValue
    state: Literal["measured"]
    state_text: Bilingual
    evidence: DistributionCellEvidence


class DistributionAnswer(TypedDict):
    """/measure?measure=delay_distribution: one cell for each delay band."""

    measure: Literal["delay_distribution"]
    group: Literal["delay_minute"]
    cells: list[DistributionCell]
    state: EngineState
    state_text: Bilingual
    coverage_note: Bilingual | None
    evidence: DistributionEvidence
    info: list[Method]


type ScorecardReading = Number | Literal["over_10_minutes"] | None


class ScorecardAnswer(TypedDict):
    """An ungrouped open data scorecard answer: readings by feed, field or horizon."""

    measure: str
    value: dict[str, ScorecardReading | dict[str, ScorecardReading | dict[str, ScorecardReading]]]
    state: EngineState
    state_text: Bilingual
    coverage_note: Bilingual | None
    evidence: WindowEvidence
    info: list[Method]


# --- Rankings ------------------------------------------------------------------------------


class RankingRange(TypedDict):
    lower: Number | None
    upper: Number | None
    method: str


class RankingEntry(TypedDict):
    """What ranked and excluded entries share: who they are and their family evidence."""

    id: str
    label: NotRequired[str]
    classes: list[str]
    line: NotRequired[str]
    direction: NotRequired[int | None]
    departure: NotRequired[str]
    from_stop: NotRequired[str]
    to_stop: NotRequired[str]
    counts: dict[str, Json]
    excluded: NotRequired[dict[str, Json]]
    share_observed: NotRequired[Number | None]
    share_eligible: NotRequired[Number | None]
    share_unconfirmed: NotRequired[Number | None]
    share_occupancy_readings: NotRequired[Number | None]
    low_coverage: NotRequired[bool]
    coverage_reason: NotRequired[Literal["insufficient_coverage"]]
    measure_states: NotRequired[dict[str, EngineState]]
    boundary_departures: NotRequired[list[BoundaryDeparture] | None]
    cancellation_lead_state: NotRequired[EngineState]
    median_cancellation_lead_seconds: NotRequired[Number | None]
    completion_coverage: NotRequired[CompletionCoverage]
    hours_covered: NotRequired[HoursCovered]


class RankedRow(RankingEntry):
    rank: int
    value: Number
    sample: Number
    ranking_bound: NotRequired[Number | None]
    range: RankingRange
    class_: NotRequired[str | None]


type RankingState = EngineState | Literal["low_coverage"]


class ExcludedRow(RankingEntry):
    reason: RankingState
    reason_text: Bilingual
    sample: Number | None
    class_: NotRequired[str | None]


class RankingAnswer(TypedDict):
    """A /ranking answer: the ranked entries and those left out, with why."""

    measure: str
    kind: Literal["line", "stop", "departure", "vehicle", "segment"]
    class_: str | None
    available_classes: list[str]
    ranked_count: int
    rows: list[RankedRow]
    excluded: list[ExcludedRow]
    excluded_count: NotRequired[int]
    state: NotRequired[RankingState]
    state_text: NotRequired[Bilingual]
    coverage_note: Bilingual | None
    range_notes: dict[str, Bilingual]
    info: list[Method]
    evidence: SeriesEvidence
    reference: NotRequired[MeasureAnswer]


# --- Diagnostics ---------------------------------------------------------------------------


class DiagnosticEvidence(TypedDict):
    """A diagnostic's evidence. `days_pending` counts the days still being prepared."""

    cleaning_version: str
    method_version: str
    days_pending: int
    query_ms: Number


class TableHealth(TypedDict):
    status: Literal["present", "missing", "incomplete", "not_measured", "not_tracked"]
    reason: NotRequired[str]
    rows: NotRequired[int]


class DayHealth(TableHealth):
    service_date: IsoDate
    cleaning_version: str
    source_date: NotRequired[IsoDate]
    built_at_utc: NotRequired[str | None]
    tables: dict[str, TableHealth]


class DataHealthAnswer(TypedDict):
    city: str
    from_: IsoDate
    to: IsoDate
    cleaning_version: str
    days: list[DayHealth]


class StopBreakdown(TypedDict):
    scheduled: int
    observed: int
    bus_silent: int
    feed_down: int
    missing: int
    observed_share: Number | None
    missing_share: Number | None
    bus_silent_share: Number | None
    feed_down_share: Number | None


class TripBreakdown(TypedDict):
    scheduled: int
    ran: int
    bus_silent: int
    missing: int
    unconfirmed: int
    feed_down: int
    total_missing: int
    ran_share: Number | None
    missing_share: Number | None
    bus_silent_share: Number | None
    feed_down_share: Number | None


class PollBreakdown(TypedDict):
    usable: int
    empty: int
    error: int
    stale_or_duplicate: int
    largest_gap_seconds: int | None


class MissingDataSummary(TypedDict):
    days_in_range: int
    days_measured: int
    days_partial: int
    days_below_min_coverage: int
    days_not_measured: int
    days_missing: int
    covered_hours: int | None
    scheduled_hours: int | None
    hours_coverage_share: Number | None
    stops: StopBreakdown | None
    trips: TripBreakdown | None


class MissingDataDay(TypedDict):
    service_date: IsoDate
    week_start: IsoDate
    status: Literal["measured", "partial", "not_measured", "missing", "incomplete"]
    reason: str | None
    partial_day: bool
    covered_hours: int | None
    scheduled_hours: int | None
    hours_coverage_share: Number | None
    missing_hours: list[int]
    stops: StopBreakdown | None
    trips: TripBreakdown | None
    polls: PollBreakdown | None


class MissingDataWeek(TypedDict):
    week_start: IsoDate
    week_end: IsoDate
    days_in_range: int
    days_measured: int
    days_partial: int
    days_below_min_coverage: int
    covered_hours: int | None
    scheduled_hours: int | None
    hours_coverage_share: Number | None
    stops: StopBreakdown | None
    trips: TripBreakdown | None


class MissingDataEvidence(DiagnosticEvidence):
    city: str
    start_date: IsoDate
    end_date: IsoDate
    min_hour_capture_coverage: Number
    partial_day_hours_ratio: Number
    source_date: NotRequired[IsoDate]


class MissingDataAnswer(TypedDict):
    city: str
    from_: IsoDate
    to: IsoDate
    cleaning_version: str
    method_version: str
    summary: MissingDataSummary
    days: list[MissingDataDay]
    weeks: list[MissingDataWeek]
    evidence: MissingDataEvidence


class GpsCounts(TypedDict):
    total_positions: int | None
    with_coords: int | None
    missing_coords: int | None
    null_island: int | None
    out_of_bounds: int | None
    teleport_jumps: int | None
    flagged_positions: int | None
    flagged_share: Number | None
    affected_vehicles: int | None
    affected_routes: int | None


class GpsSummary(TypedDict):
    days_in_range: int
    days_measured: int
    days_not_measured: int
    days_missing: int
    total_positions: int
    with_coords: int
    missing_coords: int
    null_island: int
    out_of_bounds: int
    teleport_jumps: int
    flagged_positions: int
    flagged_share: Number | None
    affected_vehicles: int
    affected_routes: int


class GpsDay(GpsCounts):
    service_date: IsoDate
    week_start: IsoDate
    status: Literal["measured", "not_measured", "missing", "incomplete"]
    reason: str | None


class GpsWeek(GpsCounts):
    week_start: IsoDate
    week_end: IsoDate
    days_in_range: int
    days_measured: int


class GpsExample(TypedDict):
    service_date: IsoDate
    kind: Literal["null_island", "out_of_bounds", "teleport_jump"]
    vehicle_id: str
    vehicle_label: NotRequired[str]
    route_id: str | None
    observed_at_utc: str
    latitude: Number
    longitude: Number
    prev_latitude: NotRequired[Number | None]
    prev_longitude: NotRequired[Number | None]
    distance_m: NotRequired[Number | None]
    elapsed_seconds: NotRequired[Number | None]
    implied_speed_kmh: NotRequired[Number | None]


class GpsEvidence(DiagnosticEvidence):
    city: str
    start_date: IsoDate
    end_date: IsoDate
    max_plausible_speed_kmh: Number
    min_jump_metres: Number
    source_date: NotRequired[IsoDate]


class GpsIntegrityAnswer(TypedDict):
    city: str
    from_: IsoDate
    to: IsoDate
    cleaning_version: str
    method_version: str
    state: Literal["measured", "not_measured", "not_tracked"]
    bounds: list[Number] | None
    summary: GpsSummary | None
    days: list[GpsDay]
    weeks: list[GpsWeek]
    examples: list[GpsExample]
    evidence: GpsEvidence


class ServiceDay(TypedDict):
    """The day a day tool reads, as the Store inspects it."""

    service_date: IsoDate
    day_type: DayType
    cleaning_version: str
    status: Literal["present", "missing", "incomplete", "not_measured"]
    reason: str | None


class FleetDay(TypedDict):
    """Fleet supply's day: a day without stable vehicle ids is not tracked."""

    service_date: IsoDate
    day_type: DayType
    cleaning_version: str
    status: Literal["present", "missing", "incomplete", "not_measured", "not_tracked"]
    reason: str | None


class BlockTrip(TypedDict):
    trip_id: str
    route_id: str | None
    direction_id: int | None
    block_id: str | None
    vehicle_id: str | None
    vehicle_label: NotRequired[str]
    state: str
    state_reason: str | None
    route_has_live_data: bool
    scheduled_start_seconds: int | None
    scheduled_end_seconds: int | None
    scheduled_start: str | None
    scheduled_end: str | None
    first_delay_seconds: int | None
    last_delay_seconds: int | None
    scheduled_layover_seconds: int | None
    swapped_from_vehicle: str | None
    swapped_from_vehicle_label: NotRequired[str]


class BlocksSummary(TypedDict):
    trip_count: int
    ran_count: int
    cancelled_count: int
    missing_count: int
    unconfirmed_count: int
    not_measured_count: int
    block_count: int
    vehicle_count: int
    swap_count: int
    routes_touched: list[str]
    graph_truncated: bool


class BlockSummary(TypedDict):
    block_id: str
    trip_count: int
    routes: list[str]
    vehicles: list[str]
    swap_count: int


class VehicleSummary(TypedDict):
    vehicle_id: str
    label: NotRequired[str]
    trip_count: int
    routes: list[str]
    blocks: list[str]


class BlockCandidate(TypedDict):
    id: str
    label: NotRequired[str]
    kind: Literal["block", "vehicle"]
    trip_count: int
    ran_count: int
    cancelled_count: int
    missing_count: int
    first_departure: str | None
    last_departure: str | None
    routes: list[str]
    partners: list[str]
    partner_labels: NotRequired[dict[str, str]]


class BlockShiftsAnswer(TypedDict):
    city: str
    service_date: IsoDate
    day_type: DayType
    mode: Literal["block", "vehicle", "line"]
    query: str
    state: Literal["measured", "not_measured", "not_tracked", "not_published"]
    state_text: Bilingual
    block_tracking: Literal["published", "not_published", "not_tracked", "unknown"]
    reason: str | None
    day: ServiceDay
    summary: BlocksSummary | None
    blocks: list[BlockSummary]
    vehicles: list[VehicleSummary]
    trips: list[BlockTrip]
    candidates: list[BlockCandidate]
    candidates_truncated: NotRequired[bool]
    candidate_total: NotRequired[int]
    evidence: DiagnosticEvidence


class FleetSlot(TypedDict):
    slot: str
    start_seconds: int
    end_seconds: int
    state: Literal["measured", "not_measured"]
    capture_coverage: Number
    scheduled_trips_active: Number
    scheduled_no_live_data: Number
    vehicles_in_service: Number | None
    vehicles_out_of_service: Number | None
    supply_gap: Number | None
    supply_ratio: Number | None
    trips_cancelled_active: Number
    trips_missing_active: Number


class FleetSummary(TypedDict):
    scheduled_live_trips: int
    scheduled_no_live_data_trips: int
    trips_ran: int
    trips_cancelled: int
    trips_missing: int
    trips_unconfirmed: int
    trips_not_measured: int
    trips_capture_gap: int
    distinct_vehicles_in_service: int
    distinct_vehicles_out_of_service: int
    scheduled_hours: Number | None
    observed_vehicle_hours: Number | None
    peak_scheduled_trips: Number
    peak_scheduled_slot: str | None
    peak_vehicles_in_service: Number | None
    peak_vehicles_slot: str | None
    worst_deficit: Number | None
    worst_deficit_slot: str | None
    measured_slots: int
    unmeasured_slots: int
    total_slots: int
    capture_coverage_share: Number


class FleetEvidence(DiagnosticEvidence):
    min_slot_coverage_share: Number


class FleetSupplyAnswer(TypedDict):
    city: str
    service_date: IsoDate
    day_type: DayType
    # The step values the catalogue's fleet-supply question accepts, as numbers.
    step_minutes: Literal[15, 60]
    state: Literal["measured", "not_measured", "not_tracked"]
    state_text: Bilingual
    reason: str | None
    day: FleetDay
    summary: FleetSummary | None
    slots: list[FleetSlot]
    evidence: FleetEvidence


class ScheduleDay(TypedDict):
    service_date: IsoDate
    day_type: DayType
    cleaning_version: str
    schedule_sha256: str | None
    status: Literal["present", "missing", "incomplete", "not_measured"]
    reason: str | None


class ScheduleDiffCuts(TypedDict):
    line: NotRequired[str]
    direction: NotRequired[int]


class ScheduleDiffSummary(TypedDict):
    before_trips: int
    after_trips: int
    trips_delta: int
    trips_delta_pct: Number | None
    before_hours: Number | None
    after_hours: Number | None
    hours_delta: Number | None
    before_lines: int
    after_lines: int
    lines_added: int
    lines_removed: int


type ScheduleChange = Literal["added", "removed", "increased", "decreased", "unchanged"]


class ScheduleDiffPeriod(TypedDict):
    period: str
    period_text: Bilingual
    start_hour: int
    end_hour: int
    before_trips: int
    after_trips: int
    trips_delta: int
    before_frequency: Number
    after_frequency: Number
    frequency_delta: Number


class ScheduleDiffLine(TypedDict):
    route_id: str
    before_trips: int
    after_trips: int
    trips_delta: int
    trips_delta_pct: Number | None
    before_hours: Number | None
    after_hours: Number | None
    hours_delta: Number | None
    status: ScheduleChange


class ScheduleDiffDeparture(TypedDict):
    direction_id: int | None
    first_stop_id: str | None
    departure: str
    departure_seconds: int
    before_count: int
    after_count: int
    delta: int
    before_gap_seconds: int | None
    after_gap_seconds: int | None
    status: ScheduleChange


class ScheduleDiffAnswer(TypedDict):
    city: str
    before: IsoDate
    after: IsoDate
    cuts: ScheduleDiffCuts
    state: Literal["measured", "not_measured"]
    state_text: Bilingual
    same_schedule_edition: bool | None
    before_day: ScheduleDay
    after_day: ScheduleDay
    summary: ScheduleDiffSummary | None
    periods: list[ScheduleDiffPeriod]
    lines: list[ScheduleDiffLine]
    departures: list[ScheduleDiffDeparture]
    evidence: DiagnosticEvidence


# --- The questions and their answers -------------------------------------------------------

ANSWERS: tuple[type, ...] = (
    MeasureAnswer,
    SeriesAnswer,
    StopSeriesAnswer,
    DistributionAnswer,
    ScorecardAnswer,
    RankingAnswer,
    DataHealthAnswer,
    MissingDataAnswer,
    GpsIntegrityAnswer,
    BlockShiftsAnswer,
    FleetSupplyAnswer,
    ScheduleDiffAnswer,
)

# Which answers each catalogue question can give. A /measure answer's form follows from its
# parameters (see answer_for). Not declared here: map views and stretch timing, which answer in
# their own shapes, and include_method=0, which leaves out each method's text and CSV columns.
type MethodCatalogue = list[CatalogueMethod]

QUESTION_ANSWERS: dict[str, tuple[Any, ...]] = {
    "measure": (
        MeasureAnswer, SeriesAnswer, StopSeriesAnswer, DistributionAnswer, ScorecardAnswer,
    ),
    "ranking": (RankingAnswer,),
    "how-we-measure": (MethodCatalogue,),
    "data-health": (DataHealthAnswer,),
    "missing-data": (MissingDataAnswer,),
    "gps-integrity": (GpsIntegrityAnswer,),
    "blocks": (BlockShiftsAnswer,),
    "fleet-supply": (FleetSupplyAnswer,),
    "schedule-diff": (ScheduleDiffAnswer,),
}

# Python cannot name a key `from` or `class`; a trailing underscore stands for them.
_RENAMED = {"from_": "from", "class_": "class"}

# The names each measure family may send in its counts and exclusions. The value names are
# the family's own measure ids, read from the registry.
FAMILY_KEYS: dict[str, dict[str, tuple[str, ...]]] = {
    "punctuality": {
        "counts": (
            "scheduled", "classified", "on_time", "early", "late",
            "vehicle_stopped", "vehicle_nearby", "trip_update_reported", "trip_update_passed",
            "observed_trips", "observed_service_dates",
        ),
        "excluded": ("added", "cancelled", "capture_gap", "route_without_live_data",
                     "unclassified"),
    },
    "service_delivered": {
        "counts": (
            "scheduled", "eligible", "ran", "cancelled", "missing", "unconfirmed",
            "not_measured", "cancellation_notices", "cancellations_announced_after_departure",
            "ran_hours", "scheduled_hours", "trips_with_duration",
        ),
        "excluded": ("added", "route_without_live_data", "capture_gap", "unconfirmed"),
    },
    "crowding": {
        "counts": ("intervals", "readings", "occupancy_readings", "occupancy_vehicle_seconds",
                   "level_vehicle_seconds"),
        "excluded": ("capped_intervals", "readings_without_occupancy"),
    },
    "alert_counts": {
        "counts": ("notices", "alerts", "alert_versions", "alert_seconds", "active_spans"),
        "excluded": (),
    },
    "waiting_and_gaps": {
        "counts": (
            "scheduled_headways", "frequent_headways", "covered_scheduled_headways",
            "observed_headways", "observed_trip_pairs", "scheduled_seconds",
            "scheduled_squared_seconds", "observed_seconds", "observed_squared_seconds",
            "wait_weight", "weighted_excess", "bunching", "long_gaps",
        ),
        "excluded": ("capture_gap", "missing_observation", "non_frequent",
                     "route_without_live_data", "unknown_direction", "unknown_passage"),
    },
    "service_offered": {
        "counts": ("scheduled_trips", "scheduled_clock_hours", "service_units",
                   "eligible_periods", "below_minimum_service"),
        "excluded": (),
    },
    "vehicles": {
        "counts": (
            "days_in_service", "hours_in_service", "lines_run", "trips_run", "silent_hours",
            "reporting_gaps", "longest_silent_seconds", "longest_silent_date",
            "completion_sample", "completion_confirmed_upstream_reassignments",
            "punctuality_scheduled", "punctuality_classified", "punctuality_on_time",
            "punctuality_early", "punctuality_late", "punctuality_added",
            "punctuality_cancelled", "punctuality_capture_gap",
            "punctuality_route_without_live_data", "punctuality_unclassified",
            "punctuality_vehicle_stopped", "punctuality_vehicle_nearby",
            "punctuality_trip_update_reported", "punctuality_trip_update_passed",
        ),
        "excluded": ("completion_capture_gap", "completion_unknown",
                     "reporting_gaps_capture_gap", "reporting_gaps_capture_gap_hours"),
    },
    "corridors": {
        "counts": ("scheduled_runs", "observed_runs", "scheduled_seconds", "observed_seconds",
                   "vehicle_stopped", "vehicle_nearby", "trip_update_reported",
                   "trip_update_passed"),
        "excluded": ("route_without_live_data", "cancelled", "missing_observation",
                     "capture_gap", "incomparable_basis", "invalid_scheduled_run",
                     "negative_observed_run", "excessive_observed_run"),
    },
    "open_data_scorecard": {
        "counts": (
            "poll_success", "feed_update_interval", "feed_age_at_capture", "live_trip_coverage",
            "prediction_error", "vehicle_field_completeness", "vehicles_without_trip",
        ),
        "excluded": (
            "poll_success", "feed_update_interval", "feed_age_at_capture", "live_trip_coverage",
            "prediction_error", "vehicle_field_completeness", "vehicles_without_trip",
        ),
    },
    "accessibility": {
        "counts": (
            "trips_accessible", "trips_not_accessible", "trips_no_information",
            "trips_not_published", "stops_accessible", "stops_not_accessible",
            "stops_no_information", "stops_not_published",
        ),
        "excluded": (),
    },
}


def family_of(measure: str) -> str | None:
    """The family a measure or family id belongs to, as the registry selects it."""
    selection = SELECTIONS.get(measure)
    return selection[0].id if selection else None


def answer_for(question: str, params: Mapping[str, str]) -> Any:
    """The declared answer a question gives for these parameters, or None when undeclared."""
    if params.get("include_method") == "0":
        return None
    if question != "measure":
        answers = QUESTION_ANSWERS.get(question)
        return answers[0] if answers else None
    measure = params.get("measure", "")
    family = family_of(measure)
    if "view" in params or family in (None, "stretch_timing"):
        return None
    if family == "open_data_scorecard":
        return SeriesAnswer if "group" in params else ScorecardAnswer
    if measure == "delay_distribution":
        return DistributionAnswer
    if params.get("group") == "stop_id" and family != "alert_counts":
        return StopSeriesAnswer
    return SeriesAnswer if "group" in params else MeasureAnswer


# --- Checking an answer --------------------------------------------------------------------


def _key(field: str) -> str:
    return _RENAMED.get(field, field)


def _fields(declared: type) -> dict[str, tuple[Any, bool]]:
    hints = get_type_hints(declared, include_extras=True)
    required = declared.__required_keys__  # type: ignore[attr-defined]
    return {
        _key(name): (hint, name in required)
        for name, hint in hints.items()
    }


def _unwrap(hint: Any) -> Any:
    while isinstance(hint, TypeAliasType):
        hint = hint.__value__
    if get_origin(hint) is NotRequired:
        return _unwrap(get_args(hint)[0])
    return hint


def _check(value: Any, hint: Any, path: str, out: list[str]) -> None:
    hint = _unwrap(hint)
    origin = get_origin(hint)
    if hint is Any:
        return
    if origin in (Union, types.UnionType):
        options = get_args(hint)
        trials = []
        for option in options:
            found: list[str] = []
            _check(value, option, path, found)
            if not found:
                return
            trials.append(found)
        out.append(min(trials, key=len)[0] if trials else f"{path}: no option")
        return
    if origin is Literal:
        if value not in get_args(hint) or isinstance(value, bool):
            out.append(f"{path}: {value!r} is not one of {get_args(hint)}")
        return
    if hint is type(None):
        if value is not None:
            out.append(f"{path}: expected null")
        return
    if hint is bool:
        if not isinstance(value, bool):
            out.append(f"{path}: expected a boolean")
        return
    if hint is int:
        if not isinstance(value, int) or isinstance(value, bool):
            out.append(f"{path}: expected an integer")
        return
    if hint is float:
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            out.append(f"{path}: expected a number")
        return
    if hint is str:
        if not isinstance(value, str):
            out.append(f"{path}: expected a string")
        return
    if origin in (list, tuple):
        if not isinstance(value, (list, tuple)):
            out.append(f"{path}: expected a list")
            return
        (item,) = get_args(hint)[:1]
        for index, entry in enumerate(value):
            _check(entry, item, f"{path}[{index}]", out)
        return
    if origin is dict:
        if not isinstance(value, dict):
            out.append(f"{path}: expected an object")
            return
        _, item = get_args(hint)
        for name, entry in value.items():
            _check(entry, item, f"{path}.{name}", out)
        return
    if is_typeddict(hint):
        if not isinstance(value, dict):
            out.append(f"{path}: expected an object")
            return
        fields = _fields(hint)
        for name in value:
            if name not in fields:
                out.append(f"{path}.{name}: not declared in {hint.__name__}")
        for name, (field, required) in fields.items():
            if name in value:
                _check(value[name], field, f"{path}.{name}", out)
            elif required:
                out.append(f"{path}.{name}: missing from {hint.__name__}")
        return
    raise TypeError(f"{path}: unsupported declaration {hint!r}")


def _family_keys(answer: Mapping[str, Any], measure: str, out: list[str]) -> None:
    family = family_of(measure)
    if family is None or family not in FAMILY_KEYS or measure == "delay_distribution":
        return
    declared = FAMILY_KEYS[family]
    measures = family_measures(family)
    evidences: list[tuple[str, Mapping[str, Any]]] = []
    values: list[tuple[str, Any]] = []
    if isinstance(answer.get("evidence"), dict) and "cells" not in answer:
        evidences.append(("evidence", answer["evidence"]))
        values.append(("value", answer.get("value")))
    for index, cell in enumerate(answer.get("cells") or ()):
        evidences.append((f"cells[{index}].evidence", cell.get("evidence") or {}))
        values.append((f"cells[{index}].value", cell.get("value")))
    for path, evidence in evidences:
        for part in ("counts", "excluded"):
            for name in evidence.get(part) or {}:
                if name not in declared[part]:
                    out.append(f"{path}.{part}.{name}: not declared for {family}")
    for path, value in values:
        for name in value if isinstance(value, dict) else ():
            if name not in measures:
                out.append(f"{path}.{name}: not a {family} measure")


def family_measures(family: str) -> tuple[str, ...]:
    for selected_family, _ in SELECTIONS.values():
        if selected_family.id == family:
            return tuple(measure.id for measure in selected_family.measures)
    return ()


def violations(declared: type, answer: Any, measure: str | None = None) -> list[str]:
    """Where an answer departs from its declaration; empty when it conforms."""
    found: list[str] = []
    _check(answer, declared, "", found)
    if measure is not None and isinstance(answer, Mapping):
        _family_keys(answer, measure, found)
    return found


# --- The export ----------------------------------------------------------------------------


def _schema(hint: Any, defs: dict[str, Any]) -> dict[str, Any]:
    if isinstance(hint, TypeAliasType) and get_origin(hint.__value__) is Literal:
        # A named set of values is declared once, like an object.
        defs.setdefault(hint.__name__, {"enum": list(get_args(hint.__value__))})
        return {"$ref": f"#/$defs/{hint.__name__}"}
    hint = _unwrap(hint)
    origin = get_origin(hint)
    if hint is Any:
        return {}
    if origin in (Union, types.UnionType):
        options = [_schema(option, defs) for option in get_args(hint)]
        flat: list[dict[str, Any]] = []
        for option in options:
            flat.extend(option["anyOf"] if set(option) == {"anyOf"} else [option])
        # JSON numbers include integers, so a float or an int is one number.
        if {"type": "number"} in flat and {"type": "integer"} in flat:
            flat.remove({"type": "integer"})
        return {"anyOf": flat} if len(flat) > 1 else flat[0]
    if origin is Literal:
        return {"enum": list(get_args(hint))}
    if hint is type(None):
        return {"type": "null"}
    simple = {bool: "boolean", int: "integer", float: "number", str: "string"}
    if hint in simple:
        return {"type": simple[hint]}
    if origin in (list, tuple):
        return {"type": "array", "items": _schema(get_args(hint)[0], defs)}
    if origin is dict:
        return {"type": "object", "additionalProperties": _schema(get_args(hint)[1], defs)}
    if is_typeddict(hint):
        name = hint.__name__
        if name not in defs:
            defs[name] = {}
            fields = _fields(hint)
            defs[name] = {
                "type": "object",
                **({"description": " ".join(hint.__doc__.split())} if hint.__doc__ else {}),
                "properties": {key: _schema(field, defs) for key, (field, _) in fields.items()},
                "required": [key for key, (_, required) in fields.items() if required],
                "additionalProperties": False,
            }
        return {"$ref": f"#/$defs/{name}"}
    raise TypeError(f"unsupported declaration {hint!r}")


def public_contract() -> dict[str, Any]:
    """The JSON the web checks its answer schemas against."""
    defs: dict[str, Any] = {}
    questions = {
        name: [_schema(answer, defs) for answer in answers]
        for name, answers in QUESTION_ANSWERS.items()
    }
    for answer in ANSWERS:
        _schema(answer, defs)
    families = {
        family: {"measures": list(family_measures(family)), **{
            part: list(names) for part, names in keys.items()
        }}
        for family, keys in FAMILY_KEYS.items()
    }
    return {
        "generated_by": "uv run --locked python -m transit_engine.answer_contract",
        "states": list(STATES),
        "questions": questions,
        "families": families,
        "measures": {measure: family_of(measure) for measure in sorted(SELECTIONS)},
        "$defs": dict(sorted(defs.items())),
    }


def _json(value: Any, depth: int = 0) -> str:
    """Indented JSON whose leaves (no object or list of objects inside) fit on one line."""

    def leaf(item: Any) -> bool:
        children = item.values() if isinstance(item, dict) else item
        return not any(isinstance(child, (dict, list)) for child in children)

    if not isinstance(value, (dict, list)) or leaf(value):
        return json.dumps(value, ensure_ascii=False)
    pad, inner = "  " * depth, "  " * (depth + 1)
    if isinstance(value, list):
        items = [f"{inner}{_json(item, depth + 1)}" for item in value]
        return "[\n" + ",\n".join(items) + f"\n{pad}]"
    pairs = [f"{inner}{json.dumps(k)}: {_json(v, depth + 1)}" for k, v in value.items()]
    return "{\n" + ",\n".join(pairs) + f"\n{pad}}}"


def public_text() -> str:
    return _json(public_contract()) + "\n"


def main() -> None:
    TARGET.write_text(public_text(), "utf-8", newline="\n")


if __name__ == "__main__":
    main()
