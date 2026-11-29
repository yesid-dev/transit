"""Window state models and validation for the history archive ledger."""

from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Final, Literal

from transit_ops.history import datasets

EventKind = Literal[
    "seal",
    "verify",
    "reject",
    "current",
    "trim",
    "restore",
    "hold",
    "unhold",
    "changed",
    "close_runs",
    "fold_published",
    "processing_evidence",
    "rebuild",
]
WorkingState = Literal["present", "partial", "trimmed", "empty"]
CopyState = Literal["allocated", "sealed", "verified", "rejected"]
HOLD_NO_END: Final[datetime] = datetime.max.replace(tzinfo=UTC)


class WindowNotFound(LookupError):
    """A hold was requested for a window that does not exist."""


@dataclass(frozen=True)
class WindowState:
    dataset_id: str
    provider_id: str
    revision: int
    window_key: str
    window_start: date | None
    working_state: WorkingState
    working_changed_at_utc: datetime
    next_version: int
    current_version: int | None
    trimmed_at_utc: datetime | None
    hold_until_utc: datetime | None
    hold_reason: str | None
    remainder_fingerprint: str | None


@dataclass(frozen=True)
class ArchiveCopy:
    dataset_id: str
    provider_id: str
    revision: int
    window_key: str
    content_version: int
    schema_version: int
    storage_backend: str
    storage_path: str | None
    manifest_path: str | None
    byte_size: int | None
    sha256: str | None
    manifest_sha256: str | None
    record_count: int | None
    poll_count: int | None
    source_bytes: int | None
    content_sha256: str | None
    poll_record_sha256: str | None
    first_time_utc: datetime | None
    last_time_utc: datetime | None
    allocated_at_utc: datetime
    sealed_at_utc: datetime | None
    verified_at_utc: datetime | None
    rejected_at_utc: datetime | None
    reject_reason: str | None
    details: dict[str, object]
    window_start: date | None
    is_current: bool

    @property
    def state(self) -> CopyState:
        if self.rejected_at_utc is not None:
            return "rejected"
        if self.verified_at_utc is not None:
            return "verified"
        if self.sealed_at_utc is not None:
            return "sealed"
        return "allocated"


def _window_start(dataset: datasets.HistoryDataset, key: str, revision: int) -> date | None:
    start = datasets.window_start(dataset, key)
    _check_revision(dataset, revision)
    return start


def _check_revision(dataset: datasets.HistoryDataset, revision: int) -> None:
    source = dataset.source
    if isinstance(source, datasets.TableSource):
        valid = (
            revision >= 0
            if source.revision_column is not None
            else revision == source.fixed_revision
        )
    else:
        valid = revision == 0
    if not valid:
        raise ValueError("revision does not fit the dataset declaration")
