import os
import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from datetime import date, time
from pathlib import Path
from types import MappingProxyType
from typing import Annotated, Literal, Self
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import yaml  # type: ignore[import-untyped]
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    HttpUrl,
    UrlConstraints,
    ValidationError,
    field_validator,
    model_validator,
)
from pydantic_core import InitErrorDetails

from transit_ops.core.models import (
    CaptureDownloadLimit,
    DownloadLicence,
    FeedKind,
    NameSeparators,
    SignatureScheme,
    SourceFormat,
    VehicleField,
)
from transit_ops.providers.schedule_ids import validate_prefix_pattern
from transit_ops.settings import Settings

ReadingPopulation = Literal["vehicle_evidence", "scheduled_window"]

SITE_LOCALES: tuple[str, ...] = ("en", "fr")


def validate_provider_id(provider_id: str) -> str:
    if provider_id == "schemas" or not re.fullmatch(r"[a-z0-9_-]+", provider_id):
        raise ValueError(f"Invalid provider_id: {provider_id}")
    return provider_id
KNOWN_FORMATS: Mapping[str, frozenset[str]] = {
    "gtfs": frozenset({"schedule"}),
    "gtfs-rt": frozenset({"trip_updates", "vehicle_positions", "alerts"}),
    "stm-etatservice-json": frozenset({"alerts"}),
    "stm-gis-zip": frozenset({"geometry"}),
}
_Text = Annotated[str, Field(min_length=1, pattern=r"\S")]
_Env = Annotated[str, Field(pattern=r"^[A-Z_][A-Z0-9_]*$")]
_Locale = Literal["en", "fr"]
_Https = Annotated[HttpUrl, UrlConstraints(allowed_schemes=["https"])]
_HttpOrHttps = Annotated[HttpUrl, UrlConstraints(allowed_schemes=["http", "https"])]
_Nonnegative = Annotated[int, Field(strict=True, ge=0)]
_Positive = Annotated[int, Field(strict=True, gt=0)]
_GroupName = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")]
_LocalTime = Annotated[str, Field(pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]
_Endpoint = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]*$", max_length=48)]
Bounds = tuple[float, float, float, float]
"""West, south, east, north in WGS84 degrees."""


@dataclass(frozen=True)
class _Adapter:
    kind: FeedKind
    source_format: SourceFormat
    interval_seconds: int


# The storage key, payload format and default polling interval of each family and format.
_ADAPTERS: Mapping[tuple[str, str], _Adapter] = {
    ("schedule", "gtfs"): _Adapter(FeedKind.STATIC_SCHEDULE, SourceFormat.GTFS_SCHEDULE_ZIP, 86400),
    ("geometry", "stm-gis-zip"): _Adapter(FeedKind.GIS_STATIC, SourceFormat.STM_GIS_ZIP, 86400),
    ("trip_updates", "gtfs-rt"): _Adapter(
        FeedKind.TRIP_UPDATES, SourceFormat.GTFS_RT_TRIP_UPDATES, 30
    ),
    ("vehicle_positions", "gtfs-rt"): _Adapter(
        FeedKind.VEHICLE_POSITIONS, SourceFormat.GTFS_RT_VEHICLE_POSITIONS, 30
    ),
    ("alerts", "stm-etatservice-json"): _Adapter(FeedKind.I3_ALERTS, SourceFormat.API_I3_JSON, 300),
    ("alerts", "gtfs-rt"): _Adapter(
        FeedKind.SERVICE_ALERTS, SourceFormat.GTFS_RT_SERVICE_ALERTS, 300
    ),
}


def _resolved_format(family: str, format_name: str | None) -> str:
    return format_name or ("gtfs" if family == "schedule" else "gtfs-rt")


def _bounds(value: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    west, south, east, north = value
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
        raise ValueError("must be west, south, east, north with valid ranges and positive area")
    return value


_Bounds = Annotated[tuple[float, float, float, float], AfterValidator(_bounds)]


def _require(problems: list[tuple[str, str]]) -> None:
    if problems:
        errors: list[InitErrorDetails] = [
            {
                "type": "value_error",
                "loc": tuple(int(part) if part.isdigit() else part for part in key.split(".")),
                "input": None,
                "ctx": {"error": ValueError(message)},
            }
            for key, message in problems
        ]
        raise ValidationError.from_exception_data("Declaration", errors)


class DeclarationError(ValueError):
    """A declaration refusal containing only safe, actionable messages."""


class _Block(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)


# French only: the city or network after a noun, with its preposition and article, as a French
# reader writes it ("de la Région de Durham", "du Grand Montréal", "d’Ottawa"). Screens read it
# instead of guessing an article. The elided "d’" takes the typographic apostrophe.
_FrenchOf = Annotated[str, Field(pattern=r"^(?:de la |de l’|de |du |des |d’)\S")]


class LocaleLabels(_Block):
    city: _Text
    operator: _Text
    city_of: _FrenchOf | None = None


class Licence(_Block):
    name: _Text
    terms_url: _Https
    review: Literal["pending", "accepted", "no_redistribution"]
    # The terms forbid showing the data in a way that discredits the agency, so the website
    # ranks this network in neutral words.
    neutral_wording_required: Annotated[bool, Field(strict=True)] = False


class FeedSignature(_Block):
    query: _Text
    secret_env: _Env
    scheme: SignatureScheme


class FeedAuth(_Block):
    header: _Text | None = None
    query: _Text | None = None
    secret_env: _Env
    signature: FeedSignature | None = None

    @model_validator(mode="after")
    def check_location(self) -> Self:
        problems = []
        if (self.header is None) == (self.query is None):
            problems.append(("header", "exactly one of header and query is required"))
        elif self.signature is not None and self.header is not None:
            # The signed scheme appends the key and the signature as query parameters.
            problems.append(("signature", "signed auth requires query"))
        _require(problems)
        return self


class FeedDeclaration(_Block):
    family: Literal["schedule", "trip_updates", "vehicle_positions", "alerts", "geometry"]
    format: _Text | None = None
    url: _HttpOrHttps | None = None
    url_env: _Env | None = None
    auth: FeedAuth | None = None
    every_seconds: Annotated[int, Field(strict=True, gt=0)] | None = None
    phase_seconds: _Nonnegative | None = None
    # Feeds sharing one credential or quota name the same group; see rate_limit_groups.
    rate_limit_group: _GroupName | None = None
    # Names one of several endpoints of the same family, such as one archive or
    # realtime URL per mode. Its storage key is the family key plus this suffix.
    endpoint: _Endpoint | None = None
    # Plain HTTP only for a public feed whose official host offers nothing else.
    allow_http: Annotated[bool, Field(strict=True)] = False
    # The GTFS route types a realtime endpoint publishes when a city splits a family
    # by mode. Outside those modes' scheduled service the endpoint may fall quiet
    # without leaving the family's other endpoints uncovered.
    route_types: list[Annotated[int, Field(strict=True, ge=0, le=1702)]] | None = None

    @model_validator(mode="after")
    def check_feed(self) -> Self:
        problems = []
        if self.url is not None and self.url.scheme != "https" and not self.allow_http:
            problems.append(("url", "must use https unless allow_http is true"))
        if self.allow_http and self.auth is not None:
            problems.append(("allow_http", "cannot be combined with auth"))
        if self.route_types is not None:
            if self.family not in ("trip_updates", "vehicle_positions"):
                problems.append(("route_types", "only realtime trip and vehicle feeds take it"))
            elif not self.route_types or len(set(self.route_types)) != len(self.route_types):
                problems.append(("route_types", "must list distinct route types"))
        if self.url is None and self.url_env is None:
            problems.append(("url", "url or url_env is required. There is no default."))
        if self.format is not None and self.family not in KNOWN_FORMATS.get(self.format, ()):
            problems.append(
                (
                    "format",
                    "format has no adapter for this family; known: " + ", ".join(KNOWN_FORMATS),
                )
            )
        if self.family == "geometry" and self.format is None:
            problems.append(("format", "geometry format is required. There is no default."))
        _require(problems)
        return self

    @property
    def _adapter(self) -> _Adapter:
        return _ADAPTERS[self.family, _resolved_format(self.family, self.format)]

    @property
    def feed_kind(self) -> FeedKind:
        return self._adapter.kind

    @property
    def source_format(self) -> SourceFormat:
        return self._adapter.source_format

    @property
    def endpoint_key(self) -> str:
        """The family key, suffixed with the declared endpoint name when there is one."""
        base = self._adapter.kind.value
        return base if self.endpoint is None else f"{base}_{self.endpoint}"

    @property
    def interval_seconds(self) -> int:
        """The declared polling interval, or the family's default."""
        if self.every_seconds is not None:
            return self.every_seconds
        return self._adapter.interval_seconds

    def resolved_url(self, settings: Settings | None = None) -> str | None:
        """The URL to poll: a set ``url_env`` override wins over the declared URL."""
        if settings is not None and self.url_env:
            override = settings.env_value(self.url_env)
            if override:
                return override
        return str(self.url) if self.url is not None else None


class QuietHours(_Block):
    """A daily window, in the provider's timezone, of slower or paused realtime polling.

    The window may wrap past midnight (01:30 to 04:30, or 23:00 to 05:00). Without
    interval_seconds, realtime feeds pause and record not_scheduled instead.
    """

    start_local: _LocalTime
    end_local: _LocalTime
    interval_seconds: _Positive | None = None

    @property
    def start_time(self) -> time:
        return time.fromisoformat(self.start_local)

    @property
    def end_time(self) -> time:
        return time.fromisoformat(self.end_local)

    @model_validator(mode="after")
    def check_window(self) -> Self:
        _require(
            [("end_local", "must differ from start_local")]
            if self.start_local == self.end_local
            else []
        )
        return self


class GapLabels(_Block):
    short: _Text
    long: _Text | None = None


class GapDeclaration(_Block):
    gap_id: Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]*$")]
    route_ids: list[Annotated[str, Field(min_length=1, pattern=r"^\S+$")]] = Field(
        default_factory=list
    )
    route_types: list[Annotated[int, Field(strict=True, ge=0, le=1702)]] = Field(
        default_factory=list
    )
    labels: dict[_Locale, GapLabels]

    @model_validator(mode="after")
    def check_selectors(self) -> Self:
        problems = [
            ("labels." + locale, "short label is required. There is no default.")
            for locale in SITE_LOCALES
            if locale not in self.labels
        ]
        if not self.route_ids and not self.route_types:
            problems.append(("route_ids", "route_ids or route_types is required"))
        for key, values in (("route_ids", self.route_ids), ("route_types", self.route_types)):
            if len(set(values)) != len(values):
                problems.append((key, "selectors must be unique"))
        _require(problems)
        return self


class MapBlock(_Block):
    basemap_url: _Text
    basemap_bounds: _Bounds
    posters_url: _Text


class Overrides(_Block):
    bounds: _Bounds | None = None
    fit_bounds: _Bounds | None = None
    max_bounds: _Bounds | None = None
    geocode_context: _Text | None = None
    search_examples: list[_Text] | None = None
    max_vehicle_speed_kmh: Annotated[float, Field(gt=0, allow_inf_nan=False)] | None = None
    stable_vehicle_ids: Annotated[bool, Field(strict=True)] | None = None
    strict_gtfs: Annotated[bool, Field(strict=True)] | None = None
    occupancy: Annotated[bool, Field(strict=True)] | None = None


class Declaration(_Block):
    declaration: Literal[2]
    id: Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]*$")]
    name: _Text
    labels: dict[_Locale, LocaleLabels]
    timezone: _Text
    default_locale: _Locale
    feed_languages: Annotated[
        list[Annotated[str, Field(pattern=r"^[a-z]{2,3}$")]], Field(min_length=1)
    ]
    website: _Https | None = None
    currency: Annotated[str, Field(pattern=r"^[A-Z]{3}$")] | None = None
    stage: Literal["candidate", "capturing", "public"]
    capture_enabled: bool = False
    clean_days_from: date | None = None
    capture_download_limit: CaptureDownloadLimit | None = None
    rate_limit_groups: dict[_GroupName, CaptureDownloadLimit] = Field(default_factory=dict)
    quiet_hours: QuietHours | None = None
    max_gap_seconds: _Positive | None = None
    licence: Licence
    download_licence: DownloadLicence | None = None
    name_separators: NameSeparators | None = None
    attribution: dict[_Locale, _Text]
    disclaimer: dict[_Locale, _Text] | None = None
    feeds: list[FeedDeclaration]
    unpublished_vehicle_fields: list[VehicleField] = Field(default_factory=list)
    vehicle_label_source: Literal["label"] | None = None
    # A realtime feed shared by several municipalities: keep only the entities that
    # name this city's scheduled trips. See transit_ops.gtfs.rt_scope.
    realtime_scope: Literal["all", "static"] = "all"
    schedule_id_prefix_pattern: _Text | None = None
    # A prefix that rotates with each timetable period on route_id alone, in static and
    # realtime feeds alike. See transit_ops.providers.schedule_ids.RouteIdPrefixTracker.
    route_id_prefix_pattern: _Text | None = None
    lines_without_live_data: list[GapDeclaration] | None = None
    reading_population: ReadingPopulation | None = None
    live_source_lag_seconds: _Nonnegative = 0
    alert_links: dict[_Locale, _Https] | None = None
    map: MapBlock | None = None
    overrides: Overrides | None = None

    @field_validator("timezone")
    @classmethod
    def check_timezone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValueError("must be an IANA timezone such as America/Winnipeg") from None
        return value

    @field_validator("schedule_id_prefix_pattern", "route_id_prefix_pattern")
    @classmethod
    def check_id_prefix_pattern(cls, value: str | None) -> str | None:
        if value is not None:
            validate_prefix_pattern(value)
        return value

    @model_validator(mode="after")
    def check_declaration(self) -> Self:
        problems = [
            ("labels." + locale, "is required. There is no default.")
            for locale in SITE_LOCALES
            if locale not in self.labels
        ]
        problems.extend(
            (f"labels.{locale}.city_of", "is French only")
            for locale, label in self.labels.items()
            if locale != "fr" and label.city_of is not None
        )
        if self.default_locale not in self.attribution:
            problems.append(
                ("attribution." + self.default_locale, "is required. There is no default.")
            )
        if len(set(self.feed_languages)) != len(self.feed_languages):
            problems.append(("feed_languages", "language tags must be distinct"))
        if not any(feed.family == "schedule" for feed in self.feeds):
            problems.append(("feeds", "a schedule entry is required. There is no default."))
        keys: list[str] = []
        for index, feed in enumerate(self.feeds):
            key = feed.endpoint_key
            if key in keys:
                problems.append(
                    (
                        f"feeds.{index}.endpoint",
                        f"endpoint key {key} is already used; give each feed of one family "
                        "a distinct endpoint",
                    )
                )
            keys.append(key)
        if self.stage in ("capturing", "public") and (
            self.overrides is None or self.overrides.bounds is None
        ):
            problems.append(("overrides.bounds", "is required for capturing or public"))
        if self.stage == "public":
            if self.licence.review not in ("accepted", "no_redistribution"):
                problems.append(
                    ("licence.review", "must be accepted or no_redistribution for public")
                )
            for key in ("map", "reading_population"):
                if getattr(self, key) is None:
                    problems.append((key, "is required for public. There is no default."))
        for index, feed in enumerate(self.feeds):
            if feed.rate_limit_group is not None and feed.rate_limit_group not in (
                self.rate_limit_groups
            ):
                problems.append(
                    (f"feeds.{index}.rate_limit_group", "must name a rate_limit_groups key")
                )
        if self.download_licence is not None and self.licence.review != "accepted":
            problems.append(("licence.review", "must be accepted to publish a download licence"))
        if self.schedule_id_prefix_pattern is not None and self.route_id_prefix_pattern is not None:
            problems.append(
                (
                    "route_id_prefix_pattern",
                    "cannot be combined with schedule_id_prefix_pattern, which already "
                    "strips route IDs",
                )
            )
        _require(problems)
        return self

    @property
    def is_active(self) -> bool:
        """Capturing or public: the city's feeds are collected."""
        return self.stage in ("capturing", "public")

    @property
    def is_public(self) -> bool:
        return self.stage == "public"

    @property
    def bounds(self) -> Bounds | None:
        """The service area, required once a city captures."""
        return self.overrides.bounds if self.overrides is not None else None

    @property
    def stable_vehicle_ids(self) -> bool | None:
        return self.overrides.stable_vehicle_ids if self.overrides is not None else None

    @property
    def endpoints(self) -> dict[str, FeedDeclaration]:
        """Every declared feed by its storage endpoint key, in declaration order."""
        return {feed.endpoint_key: feed for feed in self.feeds}

    def feeds_of(self, *kinds: FeedKind) -> dict[str, FeedDeclaration]:
        """The declared feeds of these kinds by endpoint key, in declaration order."""
        return {feed.endpoint_key: feed for feed in self.feeds if feed.feed_kind in kinds}

    def download_limit_for(self, feed: FeedDeclaration) -> CaptureDownloadLimit | None:
        """A feed's named group budget, or else the provider-wide budget."""
        if feed.rate_limit_group is not None:
            return self.rate_limit_groups[feed.rate_limit_group]
        return self.capture_download_limit

    def excluded_route_ids(self, route_types: Mapping[str, int] = MappingProxyType({})) -> set[str]:
        """Route IDs excluded from live tracking by declared route_ids or route_types."""
        gaps = self.lines_without_live_data or ()
        excluded_types = {kind for gap in gaps for kind in gap.route_types}
        excluded = {route for gap in gaps for route in gap.route_ids}
        if excluded_types and route_types:
            excluded.update(
                route for route, kind in route_types.items() if kind in excluded_types
            )
        return excluded


def _message(error: Mapping[str, object]) -> str:
    kind, location = error["type"], error["loc"]
    if kind == "missing":
        if location == ("timezone",):
            return (
                "timezone is required (an IANA name such as America/Winnipeg). There is no default."
            )
        return "is required. There is no default."
    if location == ("declaration",):
        return "declaration must be 2"
    if isinstance(location, tuple) and location[-1:] in (("secret_env",), ("url_env",)):
        return "must name an environment variable; never write a key here"
    if kind == "value_error":
        context = error.get("ctx")
        if isinstance(context, dict):
            return str(context["error"])
    if kind == "extra_forbidden":
        return "unknown key; remove it"
    return "invalid value; use the declared type, allowed values and constraints"


def load_declaration(path: Path) -> Declaration:
    try:
        payload = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, yaml.YAMLError):
        raise DeclarationError(f"{path.name}: file: must be readable UTF-8 YAML") from None
    if not isinstance(payload, dict):
        raise DeclarationError(f"{path.name}: file: must contain a YAML mapping")
    try:
        declaration = Declaration.model_validate(payload)
    except ValidationError as error:
        messages = []
        for issue in error.errors(include_url=False, include_input=False):
            key = ""
            location = issue["loc"]
            for index, part in enumerate(location):
                if location[index + 1 : index + 2] == ("[key]",):
                    part = "<locale>"
                key += f"[{part}]" if isinstance(part, int) else ("." if key else "") + part
            messages.append(f"{path.name}: {key}: {_message(issue)}")
        raise DeclarationError("\n".join(messages)) from None
    if declaration.id != path.stem:
        raise DeclarationError(f"{path.name}: id must equal the file name without .yaml")
    return declaration




@dataclass(frozen=True)
class Feed:
    family: str
    format: str
    endpoint_key: str
    url: str | None
    auth: FeedAuth | None
    every_seconds: int
    phase_seconds: int | None


@dataclass(frozen=True)
class Provider:
    id: str
    name: str
    labels: Mapping[str, LocaleLabels]
    timezone: str
    default_locale: str
    feed_languages: tuple[str, ...]
    stage: str
    licence: Licence
    attribution: Mapping[str, str]
    feeds: tuple[Feed, ...]
    lines_without_live_data: tuple[GapDeclaration, ...]
    reading_population: ReadingPopulation | None
    live_source_lag_seconds: int
    map: MapBlock | None
    overrides: Overrides | None
    website: str | None
    currency: str | None
    disclaimer: Mapping[str, str] | None
    alert_links: Mapping[str, str] | None
    schedule_id_prefix_pattern: str | None = None
    route_id_prefix_pattern: str | None = None

    def feed(self, family: str) -> Feed | None:
        return next((feed for feed in self.feeds if feed.family == family), None)

    @property
    def families(self) -> tuple[str, ...]:
        return tuple(feed.family for feed in self.feeds)


@dataclass(frozen=True)
class Providers(Mapping[str, Provider]):
    _providers: Mapping[str, Provider]

    def __post_init__(self) -> None:
        object.__setattr__(
            self, "_providers", MappingProxyType(dict(sorted(self._providers.items())))
        )

    def __getitem__(self, key: str) -> Provider:
        return self._providers[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._providers)

    def __len__(self) -> int:
        return len(self._providers)

    def at_stage(self, *stages: str) -> "Providers":
        if set(stages) - {"candidate", "capturing", "public"}:
            raise ValueError("stages must be candidate, capturing or public")
        return Providers({key: value for key, value in self.items() if value.stage in stages})


def _resolve_feed(feed: FeedDeclaration, env: Mapping[str, str]) -> Feed:
    override = env.get(feed.url_env) if feed.url_env else None
    return Feed(
        family=feed.family,
        format=_resolved_format(feed.family, feed.format),
        endpoint_key=feed.endpoint_key,
        url=override or (str(feed.url) if feed.url is not None else None),
        auth=feed.auth,
        every_seconds=feed.interval_seconds,
        phase_seconds=feed.phase_seconds,
    )


def _resolve_provider(declaration: Declaration, env: Mapping[str, str]) -> Provider:
    attribution: dict[str, str] = {key: value for key, value in declaration.attribution.items()}
    return Provider(
        id=declaration.id,
        name=declaration.name,
        labels=MappingProxyType({key: value for key, value in declaration.labels.items()}),
        timezone=declaration.timezone,
        default_locale=declaration.default_locale,
        feed_languages=tuple(declaration.feed_languages),
        stage=declaration.stage,
        licence=declaration.licence,
        attribution=MappingProxyType(
            {locale: attribution.get(locale, attribution[declaration.default_locale])
             for locale in SITE_LOCALES}
        ),
        feeds=tuple(_resolve_feed(feed, env) for feed in declaration.feeds),
        lines_without_live_data=tuple(declaration.lines_without_live_data or ()),
        reading_population=declaration.reading_population,
        live_source_lag_seconds=declaration.live_source_lag_seconds,
        map=declaration.map,
        overrides=declaration.overrides,
        website=str(declaration.website) if declaration.website is not None else None,
        currency=declaration.currency,
        disclaimer=(
            MappingProxyType({key: value for key, value in declaration.disclaimer.items()})
            if declaration.disclaimer is not None else None
        ),
        alert_links=(
            MappingProxyType({key: str(url) for key, url in declaration.alert_links.items()})
            if declaration.alert_links is not None else None
        ),
        schedule_id_prefix_pattern=declaration.schedule_id_prefix_pattern,
        route_id_prefix_pattern=declaration.route_id_prefix_pattern,
    )


def load_providers(
    config_dir: Path | None = None, *, env: Mapping[str, str] | None = None
) -> Providers:
    directory = (
        config_dir if config_dir is not None
        else Path(__file__).resolve().parents[3] / "config" / "providers"
    )
    if not directory.is_dir():
        raise DeclarationError(f"{directory}: directory: must be an existing declaration directory")
    environment = dict(os.environ) if env is None else env
    providers = {}
    for path in sorted(directory.glob("*.yaml")):
        declaration = load_declaration(path)
        providers[declaration.id] = _resolve_provider(declaration, environment)
    return Providers(providers)
