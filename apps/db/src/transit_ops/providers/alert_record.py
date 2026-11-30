"""Alert occurrences and normalized identity inputs."""

from dataclasses import asdict, dataclass
from datetime import datetime

from transit_ops.providers.formats.alerts_common import compute_alert_content_hash

type Period = tuple[datetime | None, datetime | None]


@dataclass(frozen=True)
class AlertIdentityInputs:
    alert_id: str | None
    alert_header_text: str | None
    description_text: str | None
    severity: str | None
    cause: str | None
    effect: str | None
    active_period_start_utc: datetime | None
    active_period_end_utc: datetime | None
    published_at_utc: datetime | None
    updated_at_utc: datetime | None
    extra_active_periods: tuple[Period, ...]

    def content_hash(self) -> str:
        inputs = asdict(self)
        inputs["extra_active_periods"] = list(self.extra_active_periods)
        return compute_alert_content_hash(**inputs)


@dataclass(frozen=True)
class InformedEntity:
    agency_id: str | None
    route_id: str | None
    route_type: int | None
    stop_id: str | None
    area_id: str | None
    trip_id: str | None
    raw: dict[str, object]


@dataclass(frozen=True)
class AlertRecord:
    occurrence_index: int
    id: str | None
    header: dict[str, str]
    description: dict[str, str]
    url: dict[str, str]
    cause: str | None
    effect: str | None
    severity_level: str | None
    cause_standard: str | None
    effect_standard: str | None
    active_periods: tuple[Period, ...]
    informed_entities: tuple[InformedEntity, ...]
    published_at: datetime | None
    updated_at: datetime | None
    identity: AlertIdentityInputs
    raw: dict[str, object]
    # A lossless selector identity when the compatibility projection omits fields.
    selector_keys: tuple[str, ...] | None = None
