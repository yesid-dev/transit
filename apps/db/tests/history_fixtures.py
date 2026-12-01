"""Scripted feed-days shared by offline history tests."""

import gzip
import hashlib
import io
import lzma
from collections.abc import Iterable
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta
from typing import Protocol

from transit_ops.history.manifest import Manifest
from transit_ops.history.pack import PackedCapture, PackResult, StreamEntry
from transit_ops.history.poll_record import (
    CaptureEntry,
    FeedDayKey,
    PollEntry,
    PollRecord,
    ProcessingEntry,
    canonical_json,
)

XZ_PRESET = 6
STREAM_MAX_SOURCE_BYTES = 1 << 30


class BinaryWriter(Protocol):
    def write(self, data: bytes) -> object: ...


def write_pack(
    captures: Iterable[bytes],
    out: BinaryWriter,
    *,
    stream_max_source_bytes: int = STREAM_MAX_SOURCE_BYTES,
) -> PackResult | None:
    if stream_max_source_bytes < 1:
        raise ValueError("stream limit must be positive")
    streams: list[StreamEntry] = []
    entries: list[PackedCapture] = []
    digest = hashlib.sha256()
    size = start = source_size = first = 0
    compressor: lzma.LZMACompressor | None = None

    def emit(data: bytes) -> None:
        nonlocal size
        out.write(data)
        digest.update(data)
        size += len(data)

    def finish() -> None:
        assert compressor is not None
        emit(compressor.flush())
        streams.append(
            StreamEntry(len(streams), start, size - start, source_size, first, len(entries) - first)
        )

    for capture in captures:
        if compressor is not None and source_size + len(capture) > stream_max_source_bytes:
            finish()
            compressor = None
        if compressor is None:
            start, source_size, first = size, 0, len(entries)
            compressor = lzma.LZMACompressor(
                format=lzma.FORMAT_XZ, check=lzma.CHECK_CRC64, preset=XZ_PRESET
            )
        entries.append(
            PackedCapture(
                len(streams), source_size, len(capture), hashlib.sha256(capture).hexdigest()
            )
        )
        emit(compressor.compress(capture))
        source_size += len(capture)
    if compressor is None:
        return None
    finish()
    return PackResult(
        size,
        digest.hexdigest(),
        sum(s.source_bytes for s in streams),
        tuple(streams),
        tuple(entries),
    )


def encode_manifest(manifest: Manifest) -> bytes:
    out = io.BytesIO()
    with gzip.GzipFile(fileobj=out, mode="wb", compresslevel=9, mtime=0) as stream:
        stream.write(canonical_json(asdict(manifest)))
    return out.getvalue()


def scripted_feed_day(
    *, index_family="realtime_snapshot", provider_id="network", endpoint_key="feed"
):
    start = datetime(2026, 1, 2, tzinfo=UTC)
    payloads = (b"first", b"second", b"second")
    captures, polls = [], []
    for i, status in enumerate(
        ("stored", "stored", "stored", "failed", "unfinished", "capture_missing")
    ):
        at = start + timedelta(seconds=30 * i)
        indexed = i in (0, 1, 2, 5)
        source = "header" if i == 0 else "capture_time" if indexed else None
        stamp = at - timedelta(seconds=2) if i == 0 else at if indexed else None
        polls.append(_poll(i, status, at, stamp, source, indexed, index_family))
        if indexed:
            data = payloads[i] if i < 3 else b"missing"
            captures.append(_capture(i, data, at, stamp, source, payloads, index_family))
    return PollRecord(
        FeedDayKey(provider_id, endpoint_key, index_family, date(2026, 1, 2)),
        tuple(polls),
        tuple(captures),
        _processing(index_family, start),
        30,
        30_000,
    ), payloads


def _poll(i, status, at, stamp, source, indexed, index_family):
    return PollEntry(
        i,
        "i3_alerts" if index_family == "alert_snapshot" else "trip_updates",
        status,
        "succeeded" if indexed else status,
        at,
        at,
        None if status == "unfinished" else at,
        at,
        200 if indexed else None,
        "failure" if status == "failed" else None,
        stamp,
        source,
        1 if indexed else None,
        index_family,
        i if indexed else None,
        None,
        "absent" if i == 5 else None,
    )


def _capture(i, data, at, stamp, source, payloads, index_family):
    return CaptureEntry(
        index_family,
        i,
        i,
        i,
        i < 3,
        0 if i < 3 else None,
        sum(map(len, payloads[:i])) if i < 3 else None,
        len(data),
        hashlib.sha256(data).hexdigest(),
        "s3",
        f"capture/{i}",
        "realtime",
        "https://example.invalid/feed",
        at,
        at,
        at,
        stamp,
        source,
        1,
        200,
        "v1" if index_family == "alert_snapshot" else None,
        1 if index_family == "alert_snapshot" else None,
    )


def _processing(index_family, start):
    processing = [
        ProcessingEntry(
            "silver_load",
            index_family,
            2,
            "by_time",
            "failed",
            start + timedelta(seconds=90),
            start + timedelta(seconds=90),
            "load failed",
            None,
            20,
        )
    ]
    processing.extend(
        ProcessingEntry(
            "gold_facts",
            index_family,
            (0, 1, 2, 5)[i],
            "recorded",
            status,
            None,
            start,
            None,
            rows,
            None,
        )
        for i, (status, rows) in enumerate(
            (("observed", 2), ("none_observed", 0), ("not_observed", None), ("failed", None))
        )
    )
    return tuple(processing)
