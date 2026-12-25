"""Shared domain model, metadata, validation and evaluation for engine measures."""

from __future__ import annotations

import csv
import io
import json
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from dataclasses import InitVar, dataclass, field
from datetime import UTC, date, datetime, timedelta
from time import perf_counter
from typing import TYPE_CHECKING, Any, Literal, NamedTuple, Protocol

import duckdb

from transit_engine.histogram import DELAY_BIN_SECONDS as DELAY_BIN_SECONDS
from transit_engine.notice_reissues import (
    NoticeKey,
    NoticeVariant,
    NoticeWording,
    translation_reissues,
)
from transit_engine.schedule import PERIODS
from transit_engine.series import GROUP_COLUMNS, VALID_DAY_TYPES, SeriesGroup
from transit_engine.store import CITY, Store

if TYPE_CHECKING:
    from transit_engine.measures.window import ReadWindow

SCORECARD = "open_data_scorecard"
FEED_MEASURES = ("poll_success", "feed_update_interval", "feed_age_at_capture")
MIN_PREDICTION_SAMPLES = 30

Language = Literal["en", "fr"]
EntityKind = Literal["line", "stop", "departure", "vehicle", "segment"]
type EntityKey = tuple[str | int | None, ...]

type FamilyQuery = Callable[
    [
        duckdb.DuckDBPyConnection,
        Family,
        dict[str, list[str]],
        Question,
        str,
        EntityKind | None,
    ],
    dict[EntityKey, Batch],
]


class FamilyEvaluator(Protocol):
    def __call__(
        self,
        family: Family,
        selected: tuple[Measure, ...],
        totals: Batch,
        window: ReadWindow,
        /,
        *,
        hour: int | None = None,
        hour_range: tuple[int, int] | None = None,
    ) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]: ...


class Text(NamedTuple):
    en: str
    fr: str


# The product's public name, always in lower case, in English and French. It may open a text but
# not a later sentence: the web app splits texts into sentences, and a lower-case word after a
# full stop does not start one.
PRODUCT_NAME = "transitstats.ca"


# Each scheduled trip stop counts once. Lines without live data are outside every rate.
EARLY_LIMIT_SECONDS = -60
LATE_LIMIT_SECONDS = 300
# A display floor consistent with Transit's historical 30-observation floor.
# A few stop events can dominate a share or percentile. This is not a confidence interval.
MIN_CLASSIFIED_STOP_EVENTS = 30
# With at least 20 known-state trips, one trip moves an unweighted share by at most 5 points.
# Apply the same display floor to the duration sample and to each boundary departure.
MIN_SERVICE_DELIVERED_TRIPS = 20
# Bound trip join memory independently of the requested range. Counts and bins are additive.
DAYS_PER_QUERY_BATCH = 31
MAX_SERIES_DAYS = 400
MIN_CANCELLATION_NOTICES = 10
MIN_VEHICLE_REPORTING_HOURS = 2
MIN_CROWDING_VEHICLE_HOURS = 1
US_PER_HOUR = 3_600_000_000
PUNCTUALITY_COVERAGE = (0.25, 0.50)

PUNCTUALITY_ID = "punctuality"
SERVICE_DELIVERED_ID = "service_delivered"
CROWDING_ID = "crowding"
ALERT_COUNTS_ID = "alert_counts"
ALERT_ENTITY_GROUPS = ("line", "stop_id", "effect", "cause")
WAITING_ID = "waiting_and_gaps"
SERVICE_OFFERED_ID = "service_offered"
VEHICLES_ID = "vehicles"
CORRIDORS_ID = "corridors"
CLEAR_RUN_ID = "clear_run"
CLEAR_RUN_TIME_LOST = "clear_run_time_lost"
STRETCH_ID = "stretch_timing"
STRETCH_TIME_LOST = "stretch_time_lost"
STRETCH_CLEAR_RUN_SPEED = "stretch_clear_run_speed"
STRETCH_MEASURES = frozenset((STRETCH_ID, STRETCH_TIME_LOST, STRETCH_CLEAR_RUN_SPEED))
# The (measure, group) pairs a map view answers. Layer maps also take the layer cuts.
LAYER_MAP_READINGS = frozenset((
    (CLEAR_RUN_TIME_LOST, "segment"),
    *((measure, "stretch") for measure in STRETCH_MEASURES),
    ("excess_wait_time", "line_stop"),
))
MAP_READINGS = LAYER_MAP_READINGS | {("late", "stop_id"), ("mean_time_lost", "segment")}
CORRIDOR_RANKING_DEFAULT = "median_time_lost"
ACCESSIBILITY_ID = "accessibility"
DELAY_DISTRIBUTION_ID = "delay_distribution"
DELAY_MINUTE_SECONDS = 60
DELAY_TAIL_START = -5 * DELAY_MINUTE_SECONDS
DELAY_TAIL_END = 15 * DELAY_MINUTE_SECONDS
VEHICLE_RANKING_DEFAULT = "vehicle_reporting_gaps_per_100_hours"
VEHICLE_PUNCTUALITY_IDS = {
    "vehicle_early",
    "vehicle_on_time",
    "vehicle_late",
    "vehicle_median_delay",
    "vehicle_p90_delay",
}
VEHICLE_REPORTING_IDS = {"vehicle_reporting_gaps", "vehicle_silent_hours", VEHICLE_RANKING_DEFAULT}
VEHICLE_COMPLETION_IDS = {"vehicle_unfinished_trips", "vehicle_unfinished_trips_per_100_trips"}
TRIP_END_NOT_OBSERVABLE = "trip_end_not_observable"
BOUNDARIES = ("first_trip", "last_trip")

STATES = {
    "measured": Text("Measured", "Mesuré"),
    "no_live_data": Text("No live data", "Aucune donnée en direct"),
    "not_measured": Text("Not measured", "Non mesuré"),
    "not_tracked": Text("Not tracked", "Non suivi"),
    "not_published": Text("Not published", "Non publié"),
    "too_few_to_judge": Text("Too few to judge", "Trop peu de données pour conclure"),
    "low_coverage": Text(
        "Measured, but too little observed to rank",
        "Mesuré, mais trop peu observé pour être classé",
    ),
    "unknown": Text("Unknown", "Inconnu"),
    "no_frequent_periods": Text(
        "No frequent periods in this selection", "Aucune période de service fréquent dans ce choix"
    ),
    "no_evening_or_weekend_periods": Text(
        "No evening or weekend periods in this selection",
        "Aucune période en soirée ou en fin de semaine dans ce choix",
    ),
}
PARTIAL = Text("Only measured days are included.", "Seuls les jours mesurés sont inclus.")
# Reverse the cleaner's GTFS local-noon-minus-12-elapsed-hours anchor.
DEPARTURE_SECONDS = """
    epoch(scheduled_start_utc)
    - epoch(timezone(getvariable('service_timezone'), service_date + INTERVAL '12 hours')) + 43200
"""


@dataclass(frozen=True)
class Measure:
    id: str
    unit: str
    definition: Text
    band: str | None = None
    count_label: Text | None = None
    percentile: int | None = None
    counts: Text | None = None
    limits: Text | None = None
    ratio: tuple[str, str] | None = None
    extra_tables: tuple[str, ...] = ()
    worst_first_descending: bool = False
    ranking_kinds: tuple[EntityKind, ...] | None = None
    source: str | None = None
    ranking_minimum_sample: int | None = None
    exclusions: Text | None = None
    minimum_sample: int | None = None


class Departure(NamedTuple):
    measure: str
    service_date: str
    scheduled_departure: str
    scheduled: int
    eligible: int
    ran: int
    unconfirmed: int
    route_without_live_data: int
    capture_gap: int


class AlertSpan(NamedTuple):
    source: str
    alert_id: str
    version: str
    start: int
    end: int

    @property
    def publication(self) -> NoticeKey:
        return self.source, self.alert_id, self.version


class OfferedCounts(NamedTuple):
    route_id: str
    direction_id: int | None
    day_type: str
    period: str
    trips: int
    at_or_above_minimum: int
    service_dates: list[str]


@dataclass
class Batch:
    counts: Counter[str] = field(default_factory=Counter)
    histogram: Counter[int] = field(default_factory=Counter)
    departures: list[Departure] = field(default_factory=list)
    scheduled_routes: set[str] = field(default_factory=set)
    alert_spans: set[AlertSpan] = field(default_factory=set)
    offered: list[OfferedCounts] = field(default_factory=list)
    vehicle_routes: set[str] = field(default_factory=set)
    stop_accessibility: dict[str, tuple[date, int | None]] = field(default_factory=dict)
    trip_ids: set[str] = field(default_factory=set)
    alert_variants: dict[NoticeKey, NoticeVariant] = field(default_factory=dict)
    alert_messages: dict[NoticeKey, dict[str, Any]] = field(default_factory=dict)
    alert_wording: dict[NoticeKey, NoticeWording] = field(default_factory=dict)
    waiting_weighted_excess: float = 0.0
    longest_silent: tuple[int, str] | None = None

    def update(self, other: Batch) -> None:
        self.counts.update(other.counts)
        self.histogram.update(other.histogram)
        self.departures.extend(other.departures)
        self.scheduled_routes.update(other.scheduled_routes)
        self.alert_spans.update(other.alert_spans)
        self.offered.extend(other.offered)
        self.vehicle_routes.update(other.vehicle_routes)
        self.waiting_weighted_excess += other.waiting_weighted_excess
        if other.longest_silent is not None and (
            self.longest_silent is None or other.longest_silent > self.longest_silent
        ):
            self.longest_silent = other.longest_silent
        for stop, declaration in other.stop_accessibility.items():
            previous = self.stop_accessibility.get(stop)
            if previous is None or declaration[0] > previous[0]:
                self.stop_accessibility[stop] = declaration
        self.trip_ids.update(other.trip_ids)
        self.alert_variants.update(other.alert_variants)
        self.alert_messages.update(other.alert_messages)
        self.alert_wording.update(other.alert_wording)


@dataclass(frozen=True)
class Family:
    id: str
    label: Text
    method_version: str
    since: str
    tables: tuple[str, ...]
    minimum_sample: int
    counts: Text
    exclusions: Text
    limits: Text
    measures: tuple[Measure, ...]
    query: FamilyQuery | None
    evaluator: FamilyEvaluator | None = None
    columns: dict[str, Text] = field(default_factory=dict)
    evidence_columns: dict[str, Text] = field(default_factory=dict)
    bin_seconds: int = DELAY_BIN_SECONDS
    minimum_cleaning_version: int | None = None
    coverage: tuple[float, float] | None = None
    ranking_floors: dict[EntityKind, dict[str, int]] = field(default_factory=dict)


# Populated by measures/registry.py when the package is imported.
SELECTIONS: dict[str, tuple[Family, tuple[Measure, ...]]] = {}


class NetworkCorridorsUnavailable(Exception):
    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class Question:
    measure: str
    city: str
    start: date
    end: date
    line: str | None = None
    direction: int | None = None
    stop: str | None = None
    departure: str | None = None
    hour: int | None = None
    day_type: str | None = None
    ranking: InitVar[bool] = False
    effect: str | None = None
    cause: str | None = None
    vehicle: str | None = None
    group: SeriesGroup | None = None
    from_stop: str | None = None
    to_stop: str | None = None
    alert_details: bool = False
    map_view: bool = False
    include_overall: bool = False
    lines: tuple[str, ...] = ()
    route_type: int | None = None
    time_band: str | None = None
    hour_from: int | None = None
    hour_to: int | None = None

    def __post_init__(self, ranking: bool) -> None:
        if self.measure not in SELECTIONS:
            raise ValueError("unknown measure")
        if self.day_type is not None and self.day_type not in VALID_DAY_TYPES:
            raise ValueError("day_type must be weekday, weekend, saturday or sunday")
        if not CITY.fullmatch(self.city) or self.start > self.end:
            raise ValueError("provide a city and an ordered service date range")
        family, _ = SELECTIONS[self.measure]
        if (
            family.id in (STRETCH_ID, CLEAR_RUN_ID)
            or self.group in ("line_stop", "stretch")
        ):
            if not self.layer_map:
                raise ValueError("clear runs and waits by line and stop require their map view")
        if family.evaluator is None and family.query is not None and not self.layer_map:
            raise ValueError(f"{self.measure} requires a supported map view")
        map_reading = self.map_view and (self.measure, self.group) in MAP_READINGS
        if self.time_band is not None and (
            self.time_band != "all" and self.time_band not in {period.id for period in PERIODS}
        ):
            raise ValueError("invalid time_band")
        has_range = self.hour_from is not None or self.hour_to is not None
        if has_range and (
            self.hour_from is None
            or self.hour_to is None
            or not (0 <= self.hour_from <= 23 and 0 <= self.hour_to <= 24)
            or self.hour_from == self.hour_to
        ):
            raise ValueError("provide different start and end hours")
        if sum((has_range, self.hour is not None, self.time_band is not None)) > 1:
            raise ValueError("choose hour, time_band, or a custom hour range")
        if self.route_type is not None and not 0 <= self.route_type <= 9999:
            raise ValueError("invalid route_type")
        layer_cuts = {"lines"}
        if map_reading:
            allowed = layer_cuts | {
                "route_type", "line", "direction", "hour", "time_band", "hour_from", "hour_to",
                "day_type",
            }
            if self.group == "line_stop":
                allowed.add("stop")
            if self.cuts().keys() - allowed:
                raise ValueError("invalid map layer cut")
            if self.line is not None and self.lines:
                raise ValueError("choose line or lines")
        elif self.cuts().keys() & layer_cuts:
            raise ValueError("layer filters require a map reading")
        if self.measure == DELAY_DISTRIBUTION_ID and (ranking or self.group is not None):
            raise ValueError("delay_distribution requires an ungrouped measure")
        if self.include_overall and not (
            self.measure == VEHICLES_ID and self.group == "day" and self.vehicle is not None
        ):
            raise ValueError("include_overall requires vehicles by day for one vehicle")
        if self.map_view and not map_reading:
            raise ValueError("map view requires a supported map reading")
        if self.alert_details:
            if self.measure != ALERT_COUNTS_ID or self.group or ranking:
                raise ValueError("alert_details requires ungrouped alert_counts")
            if (self.end - self.start).days >= 7:
                raise ValueError("alert_details supports at most 7 service dates")
        if family.id == CORRIDORS_ID:
            if self.stop is not None or self.departure is not None:
                raise ValueError("corridors use from_stop, to_stop and scheduled departure hour")
            if (self.from_stop is None) != (self.to_stop is None):
                raise ValueError("provide both from_stop and to_stop")
        elif self.from_stop is not None or self.to_stop is not None:
            raise ValueError("from_stop and to_stop apply to corridors")
        if self.group is not None:
            if family.query is None and family.id != STRETCH_ID:
                raise ValueError("scorecard measures do not support group")
            if self.group not in GROUP_COLUMNS or ranking:
                raise ValueError("group must be " + ", ".join(GROUP_COLUMNS))
            if (self.end - self.start).days >= MAX_SERIES_DAYS:
                raise ValueError(f"a series can cover at most {MAX_SERIES_DAYS} days")
            if self.group == "direction" and (
                self.line is None or family.id in {ALERT_COUNTS_ID, VEHICLES_ID}
            ):
                raise ValueError(
                    "group=direction requires a measure that supports line and direction"
                )
        if family.id == SCORECARD:
            allowed = {"day_type"}
            if self.measure not in (*FEED_MEASURES, SCORECARD):
                allowed.update((
                    "line", "direction", "stop", "hour", "time_band", "hour_from", "hour_to",
                ))
                if self.measure not in ("vehicle_field_completeness", "vehicles_without_trip"):
                    allowed.add("route_type")
            if self.cuts().keys() - allowed:
                raise ValueError(
                    f"{self.measure} supports only {', '.join(sorted(allowed))}"
                    + (
                        ". Select an individual scorecard measure for other cuts."
                        if self.measure == SCORECARD
                        else ""
                    )
                )
        if self.group == "stop" and (self.line is None or family.id != PUNCTUALITY_ID):
            raise ValueError("group=stop requires a line and a punctuality measure")
        if self.group == "stop_id" and family.id not in {PUNCTUALITY_ID, ALERT_COUNTS_ID}:
            raise ValueError("group=stop_id requires punctuality or alert counts")
        if self.group == "segment" and not self.map_view:
            raise ValueError("group=segment requires map view")
        if self.group == "line" and not (
            family.id in {PUNCTUALITY_ID, ALERT_COUNTS_ID}
            or self.measure == "trips_run"
            or (family.id == WAITING_ID and self.stop is not None)
            or (self.vehicle is not None and self.measure == "vehicle_trips_run")
        ):
            raise ValueError(
                "group=line requires punctuality, alert counts, trips_run, "
                "waiting and gaps with a stop, or vehicle_trips_run with a vehicle"
            )
        if self.group in ("effect", "cause") and family.id != ALERT_COUNTS_ID:
            raise ValueError("group=effect and group=cause require alert counts")
        if self.group == "vehicle" and self.measure != "vehicle_days_in_service":
            raise ValueError("group=vehicle requires vehicle_days_in_service")
        if self.group == "departure" and (
            self.line is None or family.id != SERVICE_DELIVERED_ID or self.measure in BOUNDARIES
        ):
            raise ValueError("group=departure requires a line and a service delivery measure")
        if family.id == VEHICLES_ID:
            if any(name not in {"vehicle", "day_type", "route_type"} for name in self.cuts()):
                raise ValueError("vehicle measures support vehicle, day_type and route_type")
        elif self.vehicle is not None:
            raise ValueError("vehicle applies to vehicle measures")
        if family.id == ALERT_COUNTS_ID:
            if any(
                cut is not None
                for cut in (
                    self.direction,
                    self.departure,
                    self.hour,
                    self.time_band,
                    self.hour_from,
                    self.hour_to,
                    self.day_type,
                )
            ):
                raise ValueError("alert counts support line, stop, effect and cause")
        elif self.effect is not None or self.cause is not None:
            raise ValueError("effect and cause apply to alert counts")
        if family.id == CROWDING_ID and self.departure is not None:
            raise ValueError("crowding does not apply to scheduled departures")
        if family.id == ACCESSIBILITY_ID and self.departure is not None:
            raise ValueError("accessibility does not apply to scheduled departures")
        if family.id == ACCESSIBILITY_ID and self.group is not None:
            raise ValueError("accessibility does not support series grouping")
        if self.measure in BOUNDARIES:
            if self.stop is not None:
                raise ValueError("first and last departures do not support a stop cut")
            if (self.line is None and not ranking) or (
                self.day_type is None and self.group is None
            ):
                raise ValueError("first and last trip require line and day_type")
            if self.has_time_cut or self.departure is not None:
                raise ValueError("first and last trip use the full day, without hour or departure")
        if self.departure is not None and (self.line is None or self.direction is None):
            raise ValueError("departure requires line and direction")

    @property
    def network_corridors(self) -> bool:
        return (
            self.map_view and self.measure == "mean_time_lost"
            and self.group == "segment" and self.line is None
        )

    @property
    def layer_map(self) -> bool:
        return self.map_view and (self.measure, self.group) in LAYER_MAP_READINGS

    @property
    def has_time_cut(self) -> bool:
        return (
            self.hour is not None
            or self.time_band is not None
            or self.hour_from is not None
            or self.hour_to is not None
        )

    def hour_range(self) -> tuple[int, int] | None:
        if self.hour_from is not None and self.hour_to is not None:
            return self.hour_from, self.hour_to
        if self.time_band is not None:
            return next(
                ((p.start_hour, p.end_hour) for p in PERIODS if p.id == self.time_band), None
            )
        return None

    def layer_hours(self) -> tuple[int, int] | None:
        if (hours := self.hour_range()) is not None:
            return hours
        if self.time_band == "all":
            return None
        if self.hour is not None:
            return (self.hour, self.hour + 1) if self.measure in STRETCH_MEASURES else None
        timed = self.measure == CLEAR_RUN_TIME_LOST or self.measure in STRETCH_MEASURES
        return (6, 24) if timed else None

    def cuts(self) -> dict[str, str | int | tuple[str, ...]]:
        cuts = {
            "line": self.line,
            "direction": self.direction,
            "stop": self.stop,
            "departure": self.departure,
            "hour": self.hour,
            "day_type": self.day_type,
            "effect": self.effect,
            "cause": self.cause,
            "vehicle": self.vehicle,
            "from_stop": self.from_stop,
            "to_stop": self.to_stop,
            "lines": self.lines or None,
            "route_type": self.route_type,
            "time_band": self.time_band,
            "hour_from": self.hour_from,
            "hour_to": self.hour_to,
        }
        return {name: value for name, value in cuts.items() if value is not None}


PUNCTUALITY_COUNTS = {
    "scheduled": ("count(*) FILTER (scheduled)", Text("Scheduled stops", "Arrêts prévus")),
    "classified": ("count(delay_seconds)", Text("Classified stops", "Arrêts classés")),
    "added": ("count(*) FILTER (added)", Text("Added stops", "Arrêts ajoutés")),
    "cancelled": ("count(*) FILTER (cancelled)", Text("Cancelled stops", "Arrêts annulés")),
    "route_without_live_data": (
        "count(*) FILTER (without_live_data)",
        Text("Stops without live data", "Arrêts sans données en direct"),
    ),
    "capture_gap": (
        "count(*) FILTER (scheduled AND capture_gap)",
        Text(
            "Stops affected by data interruptions",
            "Arrêts touchés par une interruption de la réception",
        ),
    ),
    "unclassified": (
        "count(*) FILTER (scheduled AND NOT capture_gap AND delay_seconds IS NULL)",
        Text("Other unclassified stops", "Autres arrêts non classés"),
    ),
}
PUNCTUALITY_BASES = {
    "vehicle_stopped": Text("Vehicle stopped", "Véhicule à l’arrêt"),
    "vehicle_nearby": Text("Vehicle GPS near stop", "GPS du véhicule près de l’arrêt"),
    "trip_update_reported": Text("Trip update reported", "Mise à jour du trajet déclarée"),
    "trip_update_passed": Text("Trip update passed", "Mise à jour du trajet au passage"),
}
DELIVERY_COLUMNS = {
    "scheduled": Text("Scheduled trips", "Trajets prévus"),
    "eligible": Text("Scheduled trips with known status", "Trajets prévus à l’état connu"),
    "ran": Text("Trips that ran", "Trajets effectués"),
    "cancelled": Text("Cancelled trips", "Trajets annulés"),
    "missing": Text("Missing trips", "Trajets manquants"),
    "unconfirmed": Text("Unconfirmed trips", "Trajets non confirmés"),
    "not_measured": Text("Trips not measured", "Trajets non mesurés"),
    "added": Text("Added trips", "Trajets ajoutés"),
    "route_without_live_data": Text("Trips without live data", "Trajets sans données en direct"),
    "capture_gap": Text(
        "Trips affected by data interruptions",
        "Trajets touchés par une interruption de la réception",
    ),
    "cancellation_notices": Text("Cancellation notices", "Avis d’annulation"),
    "cancellations_announced_after_departure": Text(
        "Cancellations announced after scheduled start",
        "Annulations annoncées après le départ prévu",
    ),
    "trips_with_duration": Text(
        "Eligible trips with scheduled duration", "Trajets admissibles avec une durée prévue"
    ),
    "scheduled_hours": Text("Eligible scheduled hours", "Heures prévues admissibles"),
    "ran_hours": Text("Scheduled hours that ran", "Heures prévues effectuées"),
}
DELIVERY_EVIDENCE = {
    "share_eligible": Text("Eligible share", "Part admissible"),
    "share_unconfirmed": Text(
        "Unconfirmed share of scheduled trips", "Part des trajets non confirmés"
    ),
    "median_cancellation_lead_seconds": Text(
        "Median cancellation lead time (s)", "Préavis médian d’annulation (s)"
    ),
    "cancellation_lead_state": Text("Cancellation lead state", "État du préavis d’annulation"),
    "boundary_coverage": Text(
        "First and last departure coverage", "Couverture des départs limites"
    ),
    "boundary_departures": Text(
        "First and last departures by date", "Premiers et derniers départs par date"
    ),
}
EVIDENCE_COLUMNS = {
    "city": Text("City", "Ville"),
    "start_date": Text("From", "Du"),
    "end_date": Text("To", "Au"),
    "cuts": Text("Filters", "Filtres"),
    "days_measured": Text("Measured days", "Jours mesurés"),
    "days_not_measured": Text("Days not measured", "Jours non mesurés"),
    "days_included": Text("Included days", "Jours inclus"),
    "share_observed": Text("Observed share", "Part observée"),
    "cleaning_versions": Text("Cleaning versions", "Versions du nettoyage"),
    "method_version": Text("Method version", "Version de la méthode"),
}
CSV_COLUMNS = {
    "measure": Text("Measure", "Mesure"),
    "value": Text("Value", "Valeur"),
    "unit": Text("Unit", "Unité"),
    "state": Text("State", "État"),
    "coverage_note": Text("Coverage note", "Note sur la couverture"),
    **EVIDENCE_COLUMNS,
}
GROUP_LABELS = {
    "day": Text("Service date", "Date de service"),
    "week": Text("Week starting", "Semaine du"),
    "hour": Text("Local hour", "Heure locale"),
    "day_type": Text("Service day type", "Type de jour de service"),
    "weekday": Text("Service weekday", "Jour de la semaine de service"),
    "direction": Text("Direction", "Direction"),
    "stop_sequence": Text("Stop sequence", "Ordre de l’arrêt"),
    "stop": Text("Stop ID", "Identifiant de l’arrêt"),
    "line": Text("Line ID", "Identifiant de la ligne"),
    "vehicle": Text("Vehicle ID", "Identifiant du véhicule"),
    "departure": Text("Scheduled departure", "Départ prévu"),
    "effect": Text("Published effect", "Effet publié"),
    "cause": Text("Published cause", "Cause publiée"),
}
# The fleet number painted on the vehicle, beside its feed ID; empty where Transit has none.
VEHICLE_NUMBER_COLUMN = {"vehicle_label": Text("Vehicle number", "Numéro de véhicule")}


def group_headings(group: SeriesGroup) -> dict[str, Text]:
    """A grouped series' key columns, with the vehicle number after the vehicle ID."""
    headings = {key: GROUP_LABELS[key] for key in GROUP_COLUMNS[group]}
    return {**headings, **VEHICLE_NUMBER_COLUMN} if group == "vehicle" else headings


UNIT_LABELS = {
    "share": Text("Share", "Part"),
    "seconds": Text("Seconds", "Secondes"),
    "count": Text("Count", "Nombre"),
    "hours": Text("Hours", "Heures"),
    "vehicle_minutes": Text("Vehicle-minutes", "Minutes-véhicules"),
    "trips": Text("Trips", "Trajets"),
    "trips_per_hour": Text("Trips per hour", "Trajets par heure"),
    "km_per_hour": Text("Kilometres per hour", "Kilomètres par heure"),
    "periods": Text("Periods", "Périodes"),
    "per_100_vehicle_hours": Text("Per 100 vehicle-hours", "Par 100 heures-véhicules"),
    "per_100_trips": Text("Per 100 trips", "Par 100 trajets"),
}
RANKING_FLOOR_LABELS = {
    "classified": Text("recorded stop arrivals", "passages enregistrés"),
    "observed_trips": Text("observed trips", "trajets observés"),
    "observed_service_dates": Text("observed service dates", "dates de service observées"),
    "observed_trip_pairs": Text("distinct trip pairs", "paires de trajets distinctes"),
    "observed_headways": Text("observed intervals", "intervalles observés"),
    "occupancy_vehicle_hours": Text(
        "vehicle-hours with occupancy", "heures-véhicules avec occupation"
    ),
    "eligible": Text("eligible trips", "trajets admissibles"),
}
RANKING_FLOOR_KINDS = {
    "line": Text("Line rankings", "Les classements par ligne"),
    "stop": Text("Stop rankings", "Les classements par arrêt"),
    "departure": Text("Departure rankings", "Les classements par départ"),
}
COVERAGE_COLUMNS = {
    "low_coverage": Text("Low coverage", "Faible couverture"),
    "coverage_reason": Text("Coverage reason", "Motif lié à la couverture"),
}
ALERT_MESSAGE_COLUMN = {
    "alert_messages": Text("Agency messages", "Avis de la société de transport")
}
DEPARTURE_STOP_COLUMN = {
    "observed_delay_seconds": Text("Observed delay (s)", "Retard observé (s)")
}
DELAY_DISTRIBUTION_COLUMNS = {
    "min_seconds": Text("Minimum delay (s)", "Retard minimal (s)"),
    "max_seconds": Text("Maximum delay (s)", "Retard maximal (s)"),
    "stop_events": Text("Stop events", "Passages aux arrêts"),
}


def fr_pct(value: float) -> str:
    return f"{round(value * 100)}\u00a0%"


def histogram_text(seconds: int) -> Text:
    return Text(
        f"Percentiles come from {seconds}-s bins starting at multiples of {seconds} s "
        "(lower edge included). Cumulative counts locate the two ranks for the percentile, "
        f"then {PRODUCT_NAME} interpolates between their bin midpoints, within half a bin of the "
        "exact sample value.",
        f"Les centiles sont calculés à partir de classes de {seconds}\u00a0s commençant aux "
        f"multiples de {seconds}\u00a0s, borne inférieure incluse. Les effectifs cumulés "
        f"situent les deux rangs du centile, puis {PRODUCT_NAME} interpole entre les milieux des "
        "classes correspondantes, à au plus une demi-classe de la valeur exacte.",
    )


def csv_columns(family: Family) -> dict[str, Text]:
    coverage = COVERAGE_COLUMNS if family.coverage or family.id == VEHICLES_ID else {}
    if family.columns:
        common = {key: label for key, label in CSV_COLUMNS.items() if key != "share_observed"}
        return {**common, **family.columns, **family.evidence_columns, **coverage}
    if family.id == SERVICE_DELIVERED_ID:
        common = {key: label for key, label in CSV_COLUMNS.items() if key != "share_observed"}
        return {**common, **DELIVERY_COLUMNS, **DELIVERY_EVIDENCE, **coverage}
    return {
        **CSV_COLUMNS,
        **coverage,
        **{name: label for name, (_, label) in PUNCTUALITY_COUNTS.items()},
        **PUNCTUALITY_BASES,
        "observed_trips": Text("Observed trips", "Trajets observés"),
        "observed_service_dates": Text("Observed service dates", "Dates de service observées"),
        **{m.id: m.count_label for m in family.measures if m.count_label is not None},
    }


def info(
    family: Family, measure: Measure, extra_columns: dict[str, Text] | None = None
) -> dict[str, Any]:
    columns = {**csv_columns(family), **(extra_columns or {})}
    histogram = histogram_text(family.bin_seconds) if measure.percentile else None
    limits = measure.limits or family.limits
    coverage = PUNCTUALITY_COVERAGE if measure.id in VEHICLE_PUNCTUALITY_IDS else family.coverage
    if coverage:
        minimum, warning = coverage
        limits = Text(
            f"{limits.en} Below {minimum:.0%} coverage the result is not measured. "
            f"Below {warning:.0%} coverage the evidence flags low coverage.",
            f"{limits.fr} Sous {fr_pct(minimum)} de couverture, le résultat est non mesuré. "
            f"Sous {fr_pct(warning)}, les données signalent une faible couverture.",
        )
    if family.id == SCORECARD and measure.id != "prediction_error":
        limits = Text(
            f"{limits.en} At least {family.minimum_sample} samples are required.",
            f"{limits.fr} Il faut au moins {family.minimum_sample} observations.",
        )
    if family.id == SERVICE_DELIVERED_ID:
        limits = Text(
            f"{limits.en} Median cancellation lead time requires "
            f"{MIN_CANCELLATION_NOTICES} notices.",
            f"{limits.fr} Le préavis médian d’annulation exige au moins "
            f"{MIN_CANCELLATION_NOTICES} avis.",
        )
    ranking_floors = {
        kind: floors for kind, floors in family.ranking_floors.items()
        if measure.ranking_kinds is None or kind in measure.ranking_kinds
    }
    for kind, floors in ranking_floors.items():
        en, fr = (
            ", ".join(f"{floor} {getattr(RANKING_FLOOR_LABELS[key], lang)}"
                      for key, floor in floors.items())
            for lang in ("en", "fr")
        )
        label = RANKING_FLOOR_KINDS[kind]
        limits = Text(
            f"{limits.en} {label.en} require at least {en}.",
            f"{limits.fr} {label.fr} exigent au moins {fr}.",
        )
    if measure.minimum_sample is not None:
        per_hours = measure.unit in {"per_100_hours", "per_100_vehicle_hours"}
        limits = Text(
            f"{limits.en} This rate requires at least {measure.minimum_sample} "
            f"{'vehicle-hours' if per_hours else 'assessed trips'}.",
            f"{limits.fr} Ce taux exige au moins {measure.minimum_sample} "
            f"{'heures-véhicules' if per_hours else 'trajets évalués'}.",
        )
    return {
        "id": measure.id,
        "family": family.id,
        "unit": measure.unit,
        "method_version": family.method_version,
        "since": family.since,
        "tables": (*family.tables, *measure.extra_tables),
        "minimum_sample": (
            MIN_CLASSIFIED_STOP_EVENTS
            if family.id == VEHICLES_ID and measure.id in VEHICLE_PUNCTUALITY_IDS
            else MIN_PREDICTION_SAMPLES
            if measure.id == "prediction_error"
            else measure.minimum_sample
            if measure.minimum_sample is not None
            else family.minimum_sample
        ),
        **(
            {"ranking_minimum_sample": measure.ranking_minimum_sample}
            if measure.ranking_minimum_sample is not None
            else {}
        ),
        **({"ranking_floors": ranking_floors} if ranking_floors else {}),
        **(
            {"minimum_coverage": coverage[0], "low_coverage_below": coverage[1]}
            if coverage else {}
        ),
        **({"source": measure.source} if measure.source else {}),
        "evidence_fields": [
            *(key for key in EVIDENCE_COLUMNS if key in columns),
            "counts",
            "excluded",
            *(DELIVERY_EVIDENCE if family.id == SERVICE_DELIVERED_ID else ()),
            *(
                ("dimension_states", "capture_gap_days", "measure_days")
                if family.id == SCORECARD
                else ()
            ),
            *family.evidence_columns,
            *(key for key in COVERAGE_COLUMNS if key in columns),
        ],
        "csv_columns": {
            lang: [getattr(label, lang) for label in columns.values()] for lang in ("en", "fr")
        },
        "text": {
            lang: {
                "definition": getattr(measure.definition, lang),
                "unit": getattr(UNIT_LABELS[measure.unit], lang),
                "counts": getattr(measure.counts or family.counts, lang),
                "exclusions": getattr(measure.exclusions or family.exclusions, lang),
                "limits": getattr(limits, lang),
                **({"histogram": getattr(histogram, lang)} if histogram else {}),
            }
            for lang in ("en", "fr")
        },
    }


def coverage_evidence(family: Family, sample: int, total: int) -> dict[str, Any]:
    assert family.coverage is not None
    minimum, warning = family.coverage
    share = sample / total if total > 0 else None
    key = "share_eligible" if family.id == SERVICE_DELIVERED_ID else "share_observed"
    return {
        key: share,
        **({"low_coverage": True} if share is not None and share < warning else {}),
        **(
            {"coverage_reason": "insufficient_coverage"}
            if share is not None and share < minimum
            else {}
        ),
    }


def compute_state(
    family: Family,
    sample: int,
    scheduled_with_live: int,
    captures_missing: int,
    without_live: int,
    missing_days: bool,
    *,
    coverage_sample: int | None = None,
) -> str:
    if missing_days or (scheduled_with_live and captures_missing == scheduled_with_live):
        return "not_measured"
    if not scheduled_with_live and without_live:
        return "no_live_data"
    covered = sample if coverage_sample is None else coverage_sample
    if family.coverage and scheduled_with_live > 0:
        if covered / scheduled_with_live < family.coverage[0]:
            return "not_measured"
    if not sample:
        return "unknown"
    if sample < family.minimum_sample:
        return "too_few_to_judge"
    return "measured"


def single_day_departure(question: Question) -> bool:
    return (
        question.departure is not None and question.group is None and question.start == question.end
    )


def departure_stop_order(question: Question) -> bool:
    return (
        question.group == "stop"
        and question.departure is not None
        and question.start == question.end
    )


def canonical_alert_spans(
    spans: set[AlertSpan], reissues: dict[NoticeKey, NoticeKey]
) -> set[AlertSpan]:
    if not reissues:
        return spans
    return {
        AlertSpan(*reissues.get(span.publication, span.publication), span.start, span.end)
        for span in spans
    }


def format_gtfs_time(seconds: int) -> str:
    hours, remainder = divmod(seconds, 3600)
    minutes, secs = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def render_csv(
    columns: Mapping[str, Text],
    rows: Iterable[Mapping[str, Any]],
    language: Language,
) -> str:
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(getattr(label, language) for label in columns.values())
    for row in rows:
        writer.writerow(
            json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else value
            for value in (row.get(name) for name in columns)
        )
    return output.getvalue()


def evaluate(
    family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    assert family.evaluator is not None
    return family.evaluator(
        family, selected, totals, window, hour=hour, hour_range=hour_range
    )


def measure_answer(
    store: Store,
    question: Question,
    family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    started: float,
    *,
    clock: Callable[[], float] = perf_counter,
) -> dict[str, Any]:
    distribution = question.measure == DELAY_DISTRIBUTION_ID
    state, values, family_evidence, _ = evaluate(
        family,
        () if distribution else selected,
        totals,
        window,
        hour=question.hour,
        hour_range=question.hour_range(),
    )
    if family.id == SERVICE_DELIVERED_ID and single_day_departure(question):
        family_evidence["trip_ids"] = sorted(totals.trip_ids)
    if question.alert_details:
        messages = None
        if state == "measured":
            reissues = translation_reissues(totals.alert_variants)
            spans = canonical_alert_spans(totals.alert_spans, reissues)
            reissue_ids: dict[NoticeKey, set[str]] = {}
            for original, target in reissues.items():
                if original[1] != target[1]:
                    reissue_ids.setdefault(target, set()).add(original[1])
            periods: dict[NoticeKey, list[dict[str, str]]] = {}
            epoch = datetime(1970, 1, 1, tzinfo=UTC)
            for span in sorted(spans, key=lambda span: (span.start, span.end)):
                periods.setdefault(span.publication, []).append({
                    "start": (epoch + timedelta(microseconds=span.start)).isoformat(),
                    "end": (epoch + timedelta(microseconds=span.end)).isoformat(),
                })
            messages = [
                {
                    **totals.alert_messages[key],
                    "periods": periods[key],
                    **({"reissue_ids": sorted(reissue_ids[key])} if key in reissue_ids else {}),
                }
                for key in sorted(periods)
            ]
        family_evidence["alert_messages"] = messages
    if distribution:
        from transit_engine.measures.series import delay_distribution_cells

        payload: dict[str, Any] = {
            "group": "delay_minute",
            "cells": delay_distribution_cells(totals, state, window.included),
        }
    else:
        payload = {"value": values}
    vehicle_label: str | None = None
    if question.vehicle is not None:
        from transit_engine.vehicle_labels import load_vehicle_label

        vehicle_label = load_vehicle_label(
            store, question.city, window.included, question.vehicle
        )
    return {
        "measure": question.measure,
        **({"label": vehicle_label} if vehicle_label is not None else {}),
        **payload,
        "state": state,
        "state_text": STATES[state]._asdict(),
        "coverage_note": window.coverage_note,
        "evidence": window.evidence(
            store, question, family, started, clock=clock, extra=family_evidence
        ),
        "info": [
            info(
                family,
                measure,
                DELAY_DISTRIBUTION_COLUMNS if distribution
                else ALERT_MESSAGE_COLUMN if question.alert_details else None,
            )
            for measure in selected
        ],
    }
