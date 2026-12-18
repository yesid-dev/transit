from __future__ import annotations

from collections.abc import Mapping
from datetime import date, time
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import AnyHttpUrl, BaseModel, ConfigDict, Field, PositiveInt, model_validator

from transit_ops.settings import Settings

VehicleField = Literal["trip", "route", "stop", "current_status", "occupancy", "position"]


class FeedKind(StrEnum):
    STATIC_SCHEDULE = "static_schedule"
    GIS_STATIC = "gis_static"
    TRIP_UPDATES = "trip_updates"
    VEHICLE_POSITIONS = "vehicle_positions"
    I3_ALERTS = "i3_alerts"
    SERVICE_ALERTS = "service_alerts"


class SourceFormat(StrEnum):
    GTFS_SCHEDULE_ZIP = "gtfs_schedule_zip"
    STM_GIS_ZIP = "stm_gis_zip"
    GTFS_RT_TRIP_UPDATES = "gtfs_rt_trip_updates"
    GTFS_RT_VEHICLE_POSITIONS = "gtfs_rt_vehicle_positions"
    API_I3_JSON = "api_i3_json"
    GTFS_RT_SERVICE_ALERTS = "gtfs_rt_service_alerts"


class StorageBackend(StrEnum):
    LOCAL = "local"
    S3 = "s3"


class AuthType(StrEnum):
    NONE = "none"
    API_KEY = "api_key"
    API_KEY_SIGNED = "api_key_signed"


class SignatureScheme(StrEnum):
    # SHA256(signing_secret + UTC yyyymmddTHHMMZ), recomputed per request.
    SHA256_UTC_MINUTE = "sha256_utc_minute"
    SHA256_UTC_MINUTE_UPPER = "sha256_utc_minute_upper"


class AuthConfig(BaseModel):
    auth_type: AuthType
    credential_env_var: str | None = None
    auth_header_name: str | None = None
    auth_query_param: str | None = None
    signing_secret_env_var: str | None = None
    signature_query_param: str | None = None
    signature_scheme: SignatureScheme | None = None
    notes: str | None = None

    @model_validator(mode="after")
    def validate_auth_shape(self) -> AuthConfig:
        if self.auth_type == AuthType.API_KEY:
            if not self.credential_env_var:
                raise ValueError("API-key auth requires credential_env_var.")
            if not self.auth_header_name and not self.auth_query_param:
                raise ValueError("API-key auth requires auth_header_name or auth_query_param.")
        if self.auth_type == AuthType.API_KEY_SIGNED:
            if not self.credential_env_var or not self.auth_query_param:
                raise ValueError(
                    "Signed API-key auth requires credential_env_var and "
                    "auth_query_param for the static key."
                )
            if not (
                self.signing_secret_env_var and self.signature_query_param and self.signature_scheme
            ):
                raise ValueError(
                    "Signed API-key auth requires signing_secret_env_var, "
                    "signature_query_param, and signature_scheme."
                )
        return self


class ProviderBoundsConfig(BaseModel):
    min_latitude: float
    max_latitude: float
    min_longitude: float
    max_longitude: float

    @model_validator(mode="after")
    def validate_bounds_shape(self) -> ProviderBoundsConfig:
        if not (-90 <= self.min_latitude <= self.max_latitude <= 90):
            raise ValueError("Provider latitude bounds must be valid WGS84 values.")
        if not (-180 <= self.min_longitude <= self.max_longitude <= 180):
            raise ValueError("Provider longitude bounds must be valid WGS84 values.")
        return self

    def bbox(self) -> list[float]:
        return [self.min_longitude, self.min_latitude, self.max_longitude, self.max_latitude]


class ProviderLabel(BaseModel):
    city: str = Field(min_length=1)
    operator: str = Field(min_length=1)


class BilingualText(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    en: Annotated[str, Field(pattern=r"\S")]
    fr: Annotated[str, Field(pattern=r"\S")]


class BilingualLinks(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    en: AnyHttpUrl
    fr: AnyHttpUrl


class DownloadLicence(BaseModel):
    """Reviewed public notice for redistributed clean tables."""

    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    checked_on: date
    name: BilingualText
    attribution: BilingualText
    url: BilingualLinks
    limits: BilingualText
    non_endorsement: BilingualText
    source: BilingualText
    source_date_required: bool = Field(default=False, exclude_if=lambda value: not value)

    @model_validator(mode="after")
    def validate_source_date(self) -> DownloadLicence:
        for text in (self.attribution.en, self.attribution.fr):
            if text.count("{source_date}") != int(self.source_date_required):
                raise ValueError("Each dated attribution must include one {source_date} token")
        return self


class NameSeparators(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    ends: Annotated[str, Field(pattern=r"^\S+$")]
    languages: Annotated[str, Field(pattern=r"^\S+$")] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    language_order: tuple[Literal["en", "fr"], Literal["en", "fr"]] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def validate_distinct(self) -> NameSeparators:
        if (self.languages is None) != (self.language_order is None):
            raise ValueError("languages and language_order must be declared together")
        if self.languages is not None and self.language_order is not None:
            if self.ends == self.languages or self.language_order[0] == self.language_order[1]:
                raise ValueError("Name separators and languages must be distinct")
        return self


class ProviderPublicConfig(BaseModel):
    enabled: bool = False
    labels: dict[Literal["en", "fr"], ProviderLabel] = Field(default_factory=dict)
    fit_bounds: ProviderBoundsConfig | None = None
    max_bounds: ProviderBoundsConfig | None = None
    basemap_bounds: ProviderBoundsConfig | None = None
    geocode_context: str | None = None
    stable_vehicle_ids: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    basemap_url: str | None = None
    posters_url: str | None = None
    alert_links: dict[Literal["en", "fr"], AnyHttpUrl] = Field(default_factory=dict)
    download_licence: DownloadLicence | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    occupancy: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    name_separators: NameSeparators | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def validate_camera_bounds(self) -> ProviderPublicConfig:
        for bounds in (self.fit_bounds, self.max_bounds, self.basemap_bounds):
            if bounds and (
                bounds.min_longitude >= bounds.max_longitude
                or bounds.min_latitude >= bounds.max_latitude
            ):
                raise ValueError("Public camera bounds must have positive width and height")
        return self


class ProviderConfig(BaseModel):
    provider_id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]*$")
    display_name: str
    short_name: str | None = None
    city: str | None = None
    timezone: str
    default_language: str | None = None
    default_currency: str | None = None
    bounds: ProviderBoundsConfig | None = None
    live_source_lag_seconds: int = Field(default=0, ge=0)
    attribution_text: str | None = None
    website_url: AnyHttpUrl | None = None
    is_active: bool = True


class FeedConfigBase(BaseModel):
    endpoint_key: str
    feed_kind: FeedKind
    source_format: SourceFormat
    source_url: AnyHttpUrl | None = None
    source_url_env_var: str | None = None
    documentation_url: AnyHttpUrl | None = None
    auth: AuthConfig
    refresh_phase_seconds: int | None = Field(default=None, ge=0)
    refresh_interval_seconds: PositiveInt
    is_enabled: bool = True
    # Feeds naming one group share its download budget and 429 pause; others use
    # the provider-wide capture_download_limit.
    rate_limit_group: str | None = Field(default=None, exclude=True)
    # Accept a plain http:// source; the declaration allows it only explicitly.
    allow_http: bool = Field(default=False, exclude=True)
    # The route types this endpoint publishes, when a family is split by mode.
    route_types: tuple[int, ...] | None = Field(default=None, exclude=True)

    @model_validator(mode="after")
    def validate_source_location(self) -> FeedConfigBase:
        if not self.source_url and not self.source_url_env_var:
            raise ValueError("Each feed requires source_url, source_url_env_var, or both.")
        return self

    def resolved_source_url(self, settings: Settings | None = None) -> str | None:
        if settings and self.source_url_env_var:
            override = settings.env_value(self.source_url_env_var)
            if override:
                return override
        return str(self.source_url) if self.source_url else None


class StaticFeedConfig(FeedConfigBase):
    feed_kind: Literal[FeedKind.STATIC_SCHEDULE]
    source_format: Literal[SourceFormat.GTFS_SCHEDULE_ZIP]


class GisStaticFeedConfig(FeedConfigBase):
    feed_kind: Literal[FeedKind.GIS_STATIC]
    source_format: Literal[SourceFormat.STM_GIS_ZIP]


class TripUpdatesFeedConfig(FeedConfigBase):
    feed_kind: Literal[FeedKind.TRIP_UPDATES]
    source_format: Literal[SourceFormat.GTFS_RT_TRIP_UPDATES]


class VehiclePositionsFeedConfig(FeedConfigBase):
    feed_kind: Literal[FeedKind.VEHICLE_POSITIONS]
    source_format: Literal[SourceFormat.GTFS_RT_VEHICLE_POSITIONS]


class I3AlertsFeedConfig(FeedConfigBase):
    feed_kind: Literal[FeedKind.I3_ALERTS]
    source_format: Literal[SourceFormat.API_I3_JSON]


class ServiceAlertsFeedConfig(FeedConfigBase):
    feed_kind: Literal[FeedKind.SERVICE_ALERTS]
    source_format: Literal[SourceFormat.GTFS_RT_SERVICE_ALERTS]


FeedConfig = Annotated[
    StaticFeedConfig
    | GisStaticFeedConfig
    | TripUpdatesFeedConfig
    | VehiclePositionsFeedConfig
    | I3AlertsFeedConfig
    | ServiceAlertsFeedConfig,
    Field(discriminator="feed_kind"),
]


class LinesWithoutLiveData(BaseModel):
    model_config = {"extra": "forbid"}

    gap_id: str = Field(pattern=r"^[a-z][a-z0-9_]*$")
    route_ids: list[Annotated[str, Field(strict=True, min_length=1, pattern=r"^\S+$")]] = Field(
        default_factory=list
    )
    route_types: list[Annotated[int, Field(strict=True, ge=0, le=1702)]] = Field(
        default_factory=list
    )

    @model_validator(mode="after")
    def validate_selectors(self) -> LinesWithoutLiveData:
        if not self.route_ids and not self.route_types:
            raise ValueError("A live-data gap requires route_ids or route_types")
        if len(set(self.route_ids)) != len(self.route_ids) or len(set(self.route_types)) != len(
            self.route_types
        ):
            raise ValueError("Live-data selectors must be unique")
        return self


class ProviderRealtimeConfig(BaseModel):
    unpublished_vehicle_fields: list[VehicleField] = Field(default_factory=list)
    vehicle_label_source: Literal["label"] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    model_config = {"extra": "forbid"}
    lines_without_live_data: list[LinesWithoutLiveData] = Field(default_factory=list)
    # Widest spacing between usable polls that still counts as continuous coverage;
    # None keeps the shared 120-second rule.
    max_gap_seconds: PositiveInt | None = Field(default=None, exclude=True)
    # "static" keeps only realtime entities naming this city's scheduled trips, for a
    # feed shared by several municipalities; "all" keeps every entity.
    realtime_scope: Literal["all", "static"] = Field(
        default="all", exclude_if=lambda value: value == "all"
    )

    def excluded_route_ids(self, route_types: Mapping[str, int] = ()) -> set[str]:
        """Route IDs excluded from live tracking by declared route_ids or route_types."""
        excluded_types = {kind for gap in self.lines_without_live_data for kind in gap.route_types}
        excluded = {route for gap in self.lines_without_live_data for route in gap.route_ids}
        if excluded_types and route_types:
            excluded.update(
                route for route, kind in route_types.items() if kind in excluded_types
            )
        return excluded


class CaptureDownloadLimit(BaseModel):
    model_config = {"extra": "forbid"}

    requests: PositiveInt
    window_seconds: PositiveInt


class CaptureQuietHours(BaseModel):
    """A daily local-time window in which realtime feeds slow down or pause."""

    model_config = {"extra": "forbid", "frozen": True}

    start_local: time
    end_local: time
    # None pauses realtime polling in the window; a value polls at that slower cadence.
    interval_seconds: PositiveInt | None = None

    @model_validator(mode="after")
    def validate_window(self) -> CaptureQuietHours:
        if self.start_local == self.end_local:
            raise ValueError("Quiet hours must start and end at different times")
        return self


class ProviderManifest(BaseModel):
    provider: ProviderConfig
    feeds: dict[str, FeedConfig]
    realtime: ProviderRealtimeConfig = Field(default_factory=ProviderRealtimeConfig)
    public: ProviderPublicConfig = Field(default_factory=ProviderPublicConfig)
    capture_enabled: bool = Field(default=False, exclude=True)
    capture_download_limit: CaptureDownloadLimit | None = Field(default=None, exclude=True)
    capture_rate_limit_groups: dict[str, CaptureDownloadLimit] = Field(
        default_factory=dict, exclude=True
    )
    capture_quiet_hours: CaptureQuietHours | None = Field(default=None, exclude=True)
    # First complete captured service day; clean days never cover earlier dates.
    clean_days_from: date | None = Field(default=None, exclude=True)
    # Leading booking-code regex stripped from static GTFS IDs to match realtime IDs.
    schedule_id_prefix_pattern: str | None = Field(default=None, exclude=True)

    @model_validator(mode="after")
    def validate_manifest_shape(self) -> ProviderManifest:
        # Only a static schedule is required; capture optional feeds when declared.
        # One family may have several endpoints, each under its own endpoint_key.
        if not any(feed.feed_kind == FeedKind.STATIC_SCHEDULE for feed in self.feeds.values()):
            raise ValueError("Missing required feed definitions: static_schedule")

        for feed_key, feed in self.feeds.items():
            if feed.endpoint_key != feed_key:
                raise ValueError(
                    f"Feed manifest key '{feed_key}' must match endpoint_key '{feed.endpoint_key}'."
                )
            group = feed.rate_limit_group
            if group is not None and group not in self.capture_rate_limit_groups:
                raise ValueError(f"Feed '{feed_key}' names an undeclared rate limit group.")
        return self

    def to_display_dict(self, settings: Settings) -> dict[str, object]:
        manifest_dict = self.model_dump(mode="json")
        for feed_key, feed in self.feeds.items():
            manifest_dict["feeds"][feed_key]["resolved_source_url"] = feed.resolved_source_url(
                settings
            )
        return manifest_dict
