"""Deterministic, self-verifying descriptions of capture packs."""

import gzip
import hashlib
import json
import re
import zlib
from dataclasses import asdict, dataclass, replace
from datetime import UTC, date, datetime, time, timedelta

from transit_ops.history.pack import ZSTD_PARAMS, PackedCapture, PackResult, StreamEntry
from transit_ops.history.poll_record import (
    CaptureEntry,
    FeedDayKey,
    PollEntry,
    PollRecord,
    PollRecordInvalid,
    ProcessingEntry,
    canonical_json,
    ordered_record,
    poll_record_sha256,
    typed_value,
)

FORMAT = "transit-capture-pack"
FORMAT_VERSION = 1


@dataclass(frozen=True)
class PackReference:
    path: str
    byte_size: int
    sha256: str


@dataclass(frozen=True)
class Manifest(FeedDayKey):
    format: str
    format_version: int
    feed_endpoint_id: int
    feed_kind: str
    content_version: int
    supersedes: int | None
    codec: str
    codec_params: dict[str, str | int]
    pack: PackReference | None
    streams: tuple[StreamEntry, ...]
    capture_count: int
    poll_count: int
    source_bytes: int
    first_time_utc: datetime | None
    last_time_utc: datetime | None
    declared_interval_seconds: int | None
    observed_interval_ms: int | None
    poll_record_sha256: str
    content_sha256: str
    sealed_at_utc: datetime
    sealed_by: str
    polls: tuple[PollEntry, ...]
    captures: tuple[CaptureEntry, ...]
    processing: tuple[ProcessingEntry, ...]


class ManifestInvalid(PollRecordInvalid):
    pass


def content_sha256(manifest: Manifest) -> str:
    head = asdict(manifest)
    value = dict(
        format=head["format"],
        format_version=head["format_version"],
        codec=head["codec"],
        codec_params=head["codec_params"],
        poll_record_sha256=head["poll_record_sha256"],
        pack=head["pack"],
        streams=head["streams"],
    )
    value["capture_layout"] = [
        {k: c[k] for k in ("index_family", "capture_row_id", "packed", "stream", "offset")}
        for c in sorted(
            head["captures"],
            key=lambda c: (c["captured_at_utc"].astimezone(UTC), c["capture_row_id"]),
        )
    ]
    return hashlib.sha256(canonical_json(value)).hexdigest()


def _layout(record: PollRecord, pack: PackResult | None, path: str | None) -> None:
    captures = [c for c in record.captures if c.packed]
    if pack is not None and not re.fullmatch("[0-9a-f]{64}", pack.sha256):
        raise ManifestInvalid("invalid pack checksum")
    if (pack is None) != (path is None) or (pack is None) != (not captures):
        raise ManifestInvalid("pack presence differs")
    if any(c.stream is not None or c.offset is not None for c in record.captures if not c.packed):
        raise ManifestInvalid("unpacked capture has a layout")
    expected = tuple(
        PackedCapture(c.stream, c.offset, c.byte_size, c.sha256)
        for c in captures
        if c.stream is not None and c.offset is not None
    )
    if pack is not None and (len(expected) != len(captures) or expected != pack.captures):
        raise ManifestInvalid("pack captures differ")
    ids = {(c.index_family, c.capture_row_id) for c in record.captures}
    if any(
        p.status == "stored" and (p.index_family, p.capture_row_id) not in ids for p in record.polls
    ):
        raise ManifestInvalid("stored poll names absent capture")


def build_manifest(
    record: PollRecord,
    *,
    feed_endpoint_id: int,
    feed_kind: str,
    content_version: int,
    supersedes: int | None,
    pack_path: str | None,
    pack: PackResult | None,
    sealed_at_utc: datetime,
    sealed_by: str,
) -> Manifest:
    try:
        record = ordered_record(record)
        _layout(record, pack, pack_path)
        m = Manifest(
            **asdict(record.feed_day),
            format=FORMAT,
            format_version=FORMAT_VERSION,
            feed_endpoint_id=feed_endpoint_id,
            feed_kind=feed_kind,
            content_version=content_version,
            supersedes=supersedes,
            codec="xz",
            codec_params={"check": "crc64", "preset": 6},
            pack=PackReference(pack_path, pack.byte_size, pack.sha256)
            if pack and pack_path is not None
            else None,
            streams=pack.streams if pack else (),
            capture_count=len(record.captures),
            poll_count=len(record.polls),
            source_bytes=sum(c.byte_size for c in record.captures if c.packed),
            first_time_utc=record.polls[0].time_utc if record.polls else None,
            last_time_utc=record.polls[-1].time_utc if record.polls else None,
            declared_interval_seconds=record.declared_interval_seconds,
            observed_interval_ms=record.observed_interval_ms,
            poll_record_sha256=poll_record_sha256(record),
            content_sha256="0" * 64,
            sealed_at_utc=sealed_at_utc,
            sealed_by=sealed_by,
            polls=record.polls,
            captures=record.captures,
            processing=record.processing,
        )
        m = replace(m, content_sha256=content_sha256(m))
        typed_value(Manifest, asdict(m))
        return m
    except (TypeError, ValueError, KeyError) as exc:
        raise ManifestInvalid(str(exc)) from exc


def decode_manifest(data: bytes) -> Manifest:
    try:
        m: Manifest = typed_value(Manifest, json.loads(gzip.decompress(data)))
        if (m.format, m.format_version, m.codec, m.codec_params) != (
            FORMAT,
            FORMAT_VERSION,
            "xz",
            {"check": "crc64", "preset": 6},
        ):
            raise ManifestInvalid("unsupported format or codec")
        record = PollRecord(
            FeedDayKey(m.provider_id, m.endpoint_key, m.index_family, m.utc_date),
            m.polls,
            m.captures,
            m.processing,
            m.declared_interval_seconds,
            m.observed_interval_ms,
        )
        packed = tuple(
            PackedCapture(c.stream, c.offset, c.byte_size, c.sha256)
            for c in m.captures
            if c.packed and c.stream is not None and c.offset is not None
        )
        pack = (
            PackResult(m.pack.byte_size, m.pack.sha256, m.source_bytes, m.streams, packed)
            if m.pack
            else None
        )
        rebuilt = build_manifest(
            record,
            feed_endpoint_id=m.feed_endpoint_id,
            feed_kind=m.feed_kind,
            content_version=m.content_version,
            supersedes=m.supersedes,
            pack_path=m.pack.path if m.pack else None,
            pack=pack,
            sealed_at_utc=m.sealed_at_utc,
            sealed_by=m.sealed_by,
        )
        if m != rebuilt:
            raise ManifestInvalid("manifest digest or derived fields differ")
        return m
    except (ValueError, TypeError, KeyError, OSError, EOFError, zlib.error) as exc:
        raise ManifestInvalid(str(exc)) from exc


# Format 2: one zstd pack and one manifest per provider, archive feed and UTC hour.
# Ordinals are positions in time order, so no database sequence is needed and the
# same spool hour always gives the same manifest.
HOUR_FORMAT_VERSION = 2
HOUR_POLL_STATUSES = ("stored", "failed", "not_scheduled")
HOUR_PACK_ROOT = "packs/v2"
_HEX64 = re.compile("[0-9a-f]{64}")
_CAPTURE_NAME = re.compile(r"\d{8}T\d{12}Z__[0-9a-f]{12}__[A-Za-z0-9._-]+")


@dataclass(frozen=True)
class HourPoll:
    ordinal: int
    time_utc: datetime
    status: str
    http_status_code: int | None
    error: str | None
    capture_ordinal: int | None
    entity_count: int | None


@dataclass(frozen=True)
class HourCapture:
    ordinal: int
    captured_at_utc: datetime
    name: str
    offset: int
    byte_size: int
    sha256: str


@dataclass(frozen=True)
class HourManifest:
    format: str
    format_version: int
    provider_id: str
    endpoint_key: str
    feed_kind: str
    utc_date: date
    utc_hour: int
    codec: str
    codec_params: dict[str, str | int]
    pack: PackReference | None
    capture_count: int
    poll_count: int
    source_bytes: int
    first_time_utc: datetime | None
    last_time_utc: datetime | None
    sealed_by: str
    polls: tuple[HourPoll, ...]
    captures: tuple[HourCapture, ...]
    content_sha256: str


def hour_prefix(provider_id: str, endpoint_key: str, utc_date: date, utc_hour: int) -> str:
    return f"{HOUR_PACK_ROOT}/{provider_id}/{endpoint_key}/utc_date={utc_date}/hour={utc_hour:02d}/"


def hour_keys(
    provider_id: str, endpoint_key: str, utc_date: date, utc_hour: int
) -> tuple[str, str]:
    """The pack and manifest keys of one feed-hour, relative to the raw bucket."""
    base = hour_prefix(provider_id, endpoint_key, utc_date, utc_hour)
    stem = f"{utc_date}T{utc_hour:02d}"
    return f"{base}{stem}.pack.zst", f"{base}{stem}.manifest.json.gz"


def hour_content_sha256(manifest: HourManifest) -> str:
    value = asdict(manifest)
    del value["content_sha256"]
    return hashlib.sha256(canonical_json(value)).hexdigest()


def hour_layout(
    manifest: HourManifest,
) -> tuple[tuple[StreamEntry, ...], tuple[PackedCapture, ...]]:
    """The stream and capture layout a format 2 pack must have."""
    captures = tuple(PackedCapture(0, c.offset, c.byte_size, c.sha256) for c in manifest.captures)
    if manifest.pack is None:
        return (), captures
    stream = StreamEntry(0, 0, manifest.pack.byte_size, manifest.source_bytes, 0, len(captures))
    return (stream,), captures


def _check_hour(m: HourManifest) -> None:
    if (m.format, m.format_version, m.codec, m.codec_params) != (
        FORMAT,
        HOUR_FORMAT_VERSION,
        "zstd",
        ZSTD_PARAMS,
    ):
        raise ManifestInvalid("unsupported format or codec")
    if not 0 <= m.utc_hour <= 23:
        raise ManifestInvalid("invalid hour")
    start = datetime.combine(m.utc_date, time(m.utc_hour), UTC)
    end = start + timedelta(hours=1)
    times = [p.time_utc for p in m.polls] + [c.captured_at_utc for c in m.captures]
    if any(t.utcoffset() is None or not start <= t < end for t in times):
        raise ManifestInvalid("entry outside its hour")
    if [p.ordinal for p in m.polls] != list(range(1, len(m.polls) + 1)) or [
        c.ordinal for c in m.captures
    ] != list(range(1, len(m.captures) + 1)):
        raise ManifestInvalid("ordinals are not consecutive")
    poll_order = [(p.time_utc, p.ordinal) for p in m.polls]
    capture_order = [(c.captured_at_utc, c.name) for c in m.captures]
    if poll_order != sorted(poll_order) or capture_order != sorted(capture_order):
        raise ManifestInvalid("entries are not in time order")
    offset = 0
    for capture in m.captures:
        if (
            capture.offset != offset
            or capture.byte_size <= 0
            or not _HEX64.fullmatch(capture.sha256)
            or not _CAPTURE_NAME.fullmatch(capture.name)
            or f"__{capture.sha256[:12]}__" not in capture.name
        ):
            raise ManifestInvalid("invalid capture entry")
        offset += capture.byte_size
    if len({c.name for c in m.captures}) != len(m.captures):
        raise ManifestInvalid("duplicate capture")
    referenced = []
    for poll in m.polls:
        if poll.status not in HOUR_POLL_STATUSES:
            raise ManifestInvalid("invalid poll status")
        if (poll.status == "stored") != (poll.capture_ordinal is not None):
            raise ManifestInvalid("poll capture reference differs from its status")
        if poll.capture_ordinal is not None:
            if not 1 <= poll.capture_ordinal <= len(m.captures):
                raise ManifestInvalid("poll names absent capture")
            referenced.append(poll.capture_ordinal)
    if sorted(referenced) != list(range(1, len(m.captures) + 1)):
        raise ManifestInvalid("each capture needs exactly one stored poll")
    if (m.pack is None) != (not m.captures):
        raise ManifestInvalid("pack presence differs")
    if m.pack is not None and (
        not _HEX64.fullmatch(m.pack.sha256)
        or m.pack.byte_size <= 0
        or m.pack.path != hour_keys(m.provider_id, m.endpoint_key, m.utc_date, m.utc_hour)[0]
    ):
        raise ManifestInvalid("invalid pack reference")
    poll_times = [p.time_utc for p in m.polls]
    if (
        m.capture_count != len(m.captures)
        or m.poll_count != len(m.polls)
        or m.source_bytes != offset
        or m.first_time_utc != (min(poll_times) if poll_times else None)
        or m.last_time_utc != (max(poll_times) if poll_times else None)
    ):
        raise ManifestInvalid("derived fields differ")


def build_hour_manifest(
    *,
    provider_id: str,
    endpoint_key: str,
    feed_kind: str,
    utc_date: date,
    utc_hour: int,
    polls: tuple[HourPoll, ...],
    captures: tuple[HourCapture, ...],
    pack: PackResult | None,
    sealed_by: str,
) -> HourManifest:
    try:
        if pack is not None and (
            pack.captures
            != tuple(PackedCapture(0, c.offset, c.byte_size, c.sha256) for c in captures)
        ):
            raise ManifestInvalid("pack captures differ")
        poll_times = [p.time_utc for p in polls]
        m = HourManifest(
            format=FORMAT,
            format_version=HOUR_FORMAT_VERSION,
            provider_id=provider_id,
            endpoint_key=endpoint_key,
            feed_kind=feed_kind,
            utc_date=utc_date,
            utc_hour=utc_hour,
            codec="zstd",
            codec_params=dict(ZSTD_PARAMS),
            pack=PackReference(
                hour_keys(provider_id, endpoint_key, utc_date, utc_hour)[0],
                pack.byte_size,
                pack.sha256,
            )
            if pack is not None
            else None,
            capture_count=len(captures),
            poll_count=len(polls),
            source_bytes=sum(c.byte_size for c in captures),
            first_time_utc=min(poll_times) if poll_times else None,
            last_time_utc=max(poll_times) if poll_times else None,
            sealed_by=sealed_by,
            polls=polls,
            captures=captures,
            content_sha256="0" * 64,
        )
        _check_hour(m)
        m = replace(m, content_sha256=hour_content_sha256(m))
        typed_value(HourManifest, asdict(m))
        return m
    except (TypeError, ValueError, KeyError) as exc:
        raise ManifestInvalid(str(exc)) from exc


def encode_hour_manifest(manifest: HourManifest) -> bytes:
    """Gzipped canonical JSON; a fixed gzip header keeps the bytes deterministic."""
    return gzip.compress(canonical_json(asdict(manifest)), compresslevel=9, mtime=0)


def decode_hour_manifest(data: bytes) -> HourManifest:
    try:
        m: HourManifest = typed_value(HourManifest, json.loads(gzip.decompress(data)))
        _check_hour(m)
        if hour_content_sha256(m) != m.content_sha256:
            raise ManifestInvalid("manifest digest differs")
        return m
    except (ValueError, TypeError, KeyError, OSError, EOFError, zlib.error) as exc:
        raise ManifestInvalid(str(exc)) from exc
