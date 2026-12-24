from __future__ import annotations

from datetime import date
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import AnyHttpUrl, BaseModel, ConfigDict, Field, PositiveInt, model_validator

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


class SignatureScheme(StrEnum):
    # SHA256(signing_secret + UTC yyyymmddTHHMMZ), recomputed per request.
    SHA256_UTC_MINUTE = "sha256_utc_minute"
    SHA256_UTC_MINUTE_UPPER = "sha256_utc_minute_upper"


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


class CaptureDownloadLimit(BaseModel):
    model_config = {"extra": "forbid"}

    requests: PositiveInt
    window_seconds: PositiveInt
