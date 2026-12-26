"""Publish live snapshots and ranged trip bundles through a target seam."""

from __future__ import annotations

import logging
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime
from hashlib import md5, sha256
from typing import Protocol
from uuid import uuid4

from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.ingestion.storage import BronzeStorage, LocalBronzeStorage
from transit_ops.live.models import (
    FeedStatus,
    LiveSnapshot,
    LiveTripUpdate,
    LiveVehiclePosition,
    combined_feed,
)
from transit_ops.live.trip_delays import last_prediction_time
from transit_ops.live.trip_partitions import encode, trip_partitions
from transit_ops.s3 import format_storage_error

LOGGER = logging.getLogger(__name__)
MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
MAX_TRIP_BUNDLE_BYTES = 64 * 1024 * 1024
# A content-addressed bundle stays on disk for two publications after it is replaced,
# so a reader holding the previous index never meets a missing generation.
BUNDLE_GENERATIONS = 3
BUNDLE_NAME = re.compile(r"trips\.[a-f0-9]{12}\.bin")
_DELETABLE_BUNDLE_KEY = re.compile(
    r"^(?:[A-Za-z0-9._-]+/)*live/v2/bundles/[a-z0-9][a-z0-9_-]{0,63}/trips\.[a-f0-9]{12}\.bin$"
)
# Rewrite an unchanged bundle before a one-day storage expiry rule can remove it.
BUNDLE_REFRESH_SECONDS = 6 * 3600
# Refresh local origin published_at_utc before the proxy's 90 s stale check triggers R2 reads.
LOCAL_HEARTBEAT_SECONDS = 60
# How old the R2 backup may be when the tunnel origin is down while the server is up.
# Each remote publication is three Class A writes per city, so an hourly backup keeps
# 61 cities near 4,400 writes a day instead of about 17,600 at 15 minutes.
R2_FALLBACK_SECONDS = 3600

_STORAGE_ERRORS = (OSError, BotoCoreError, ClientError, ValueError)


def _iso(stamp: datetime | None) -> str | None:
    return stamp.isoformat() if stamp is not None else None


def public_trip_updates(
    updates: Sequence[LiveTripUpdate], feed: FeedStatus
) -> tuple[LiveTripUpdate, ...]:
    # Keep the complete capture through delay matching so expiry can be
    # distinguished from a missing prediction. Trim the packed answer only.
    assert feed.captured_at is not None
    captured = datetime.fromisoformat(feed.captured_at)
    tolerance = max(120, feed.fresh_for_seconds + feed.source_lag_seconds)
    cutoff = captured.timestamp() - tolerance
    return tuple(
        replace(
            row,
            published_at=None,
            stops=tuple(
                stop
                for stop in row.stops
                if (stamp := last_prediction_time(stop)) is None or stamp >= cutoff
            ),
        )
        for row in updates
    )


@dataclass(frozen=True)
class PublicLiveDirectory(LocalBronzeStorage):
    """The local live/v2 tree the live origin serves read-only.

    Each file appears whole through a same-directory rename, readable by the origin's
    separate account (files 0644, directories 0755 under the service umask).
    """

    def put_overwrite(
        self, storage_path: str, body: bytes, *, content_type: str = "application/json"
    ) -> str:
        del content_type
        self.root.mkdir(mode=0o755, parents=True, exist_ok=True)
        target, _ = self._validated_destination(storage_path)
        target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        # A leading dot keeps partial files out of the origin and out of bundle pruning.
        temporary = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
        try:
            with temporary.open("xb") as stream:
                stream.write(body)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(temporary, 0o644)
            os.replace(temporary, target)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
        return f'"{md5(body, usedforsecurity=False).hexdigest()}"'


class PublicationTarget(Protocol):
    """Seam between live publication logic and where published files are stored."""

    def put(self, key: str, body: bytes, *, content_type: str = "application/json") -> str:
        """Write ``body`` atomically at ``key`` and return its ETag."""
        ...

    def delete(self, key: str) -> None:
        """Delete a pruned bundle at ``key``; a missing key is not an error."""
        ...

    def bundle_present(self, key: str) -> bool:
        """Return whether a previously written bundle is still present on this target."""
        ...

    def prunable_bundles(
        self, bundle_dir: str, *, generations: Sequence[str], keep: int
    ) -> list[str]:
        """Return bundle file names under ``bundle_dir`` eligible for deletion."""
        ...

    def describe(self, key: str) -> str:
        """Safe target path or key for operational logs, never containing secrets."""
        ...


@dataclass(frozen=True)
class LocalOriginTarget:
    """Publication target adapter for the local live origin tree."""

    directory: PublicLiveDirectory

    def put(self, key: str, body: bytes, *, content_type: str = "application/json") -> str:
        return self.directory.put_overwrite(key, body, content_type=content_type)

    def delete(self, key: str) -> None:
        self.directory.delete_overwritable(key)

    def bundle_present(self, key: str) -> bool:
        return self.directory.exists(key)

    def prunable_bundles(
        self, bundle_dir: str, *, generations: Sequence[str], keep: int
    ) -> list[str]:
        # Scan the served directory so bundles left by an earlier process are pruned too.
        kept = set(generations[-keep:])
        folder = self.directory.root / bundle_dir
        others: list[tuple[int, str]] = []
        if folder.is_dir():
            for path in folder.iterdir():
                if path.name in kept or BUNDLE_NAME.fullmatch(path.name) is None:
                    continue
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    continue
                others.append((info.st_mtime_ns, path.name))
        # Bundles from an earlier process fill any free slots, newest first.
        others.sort(reverse=True)
        return [name for _, name in others[max(0, keep - len(kept)) :]]

    def describe(self, key: str) -> str:
        return self.directory.describe_location(key)


@dataclass(frozen=True)
class ObjectStorageTarget:
    """Publication target adapter over an existing BronzeStorage backend."""

    storage: BronzeStorage
    prefix: str = ""

    def put(self, key: str, body: bytes, *, content_type: str = "application/json") -> str:
        return self.storage.put_overwrite(
            f"{self.prefix}{key}", body, content_type=content_type
        )

    def delete(self, key: str) -> None:
        self.storage.delete_overwritable(f"{self.prefix}{key}")

    def bundle_present(self, key: str) -> bool:
        # No remote HEAD requests: BUNDLE_REFRESH_SECONDS rewrites before expiry. A
        # backend on this machine is cheap to check, so a removed bundle is rewritten.
        return self.storage.exists_cheaply(f"{self.prefix}{key}")

    def prunable_bundles(
        self, bundle_dir: str, *, generations: Sequence[str], keep: int
    ) -> list[str]:
        # Delete only generations this process replaced; storage expiry removes older orphans.
        del bundle_dir
        kept = set(generations[-keep:])
        return [name for name in generations[:-keep] if name not in kept]

    def describe(self, key: str) -> str:
        return self.storage.describe_location(f"{self.prefix}{key}")


@dataclass(frozen=True)
class PublishedObject:
    body: bytes
    content_type: str
    etag: str


@dataclass(frozen=True)
class PublishedWrite:
    key: str
    body: bytes
    content_type: str
    etag: str


@dataclass
class MemoryPublicationTarget:
    """In-memory publication target adapter for tests."""

    prefix: str = ""
    scan_bundles: bool = False
    objects: dict[str, PublishedObject] = field(default_factory=dict)
    writes: list[PublishedWrite] = field(default_factory=list)
    deletes: list[str] = field(default_factory=list)
    _order: dict[str, int] = field(default_factory=dict)
    _seq: int = 0

    def put(self, key: str, body: bytes, *, content_type: str = "application/json") -> str:
        full_key = f"{self.prefix}{key}"
        etag = f'"{md5(body, usedforsecurity=False).hexdigest()}"'
        self._seq += 1
        self.objects[full_key] = PublishedObject(body=body, content_type=content_type, etag=etag)
        self._order[full_key] = self._seq
        self.writes.append(
            PublishedWrite(key=full_key, body=body, content_type=content_type, etag=etag)
        )
        return etag

    def delete(self, key: str) -> None:
        full_key = f"{self.prefix}{key}"
        if (
            "\\" in full_key
            or not _DELETABLE_BUNDLE_KEY.fullmatch(full_key)
            or any(part in {".", ".."} for part in full_key.split("/"))
        ):
            raise ValueError(f"Refusing to delete protected storage path: {full_key!r}")
        self.objects.pop(full_key, None)
        self._order.pop(full_key, None)
        self.deletes.append(full_key)

    def bundle_present(self, key: str) -> bool:
        return f"{self.prefix}{key}" in self.objects

    def prunable_bundles(
        self, bundle_dir: str, *, generations: Sequence[str], keep: int
    ) -> list[str]:
        kept = set(generations[-keep:])
        if not self.scan_bundles:
            return [name for name in generations[:-keep] if name not in kept]
        full_prefix = f"{self.prefix}{bundle_dir}"
        others: list[tuple[int, str]] = []
        for full_key in self.objects:
            if not full_key.startswith(full_prefix):
                continue
            name = full_key.removeprefix(full_prefix)
            if "/" in name or name in kept or BUNDLE_NAME.fullmatch(name) is None:
                continue
            others.append((self._order.get(full_key, 0), name))
        others.sort(reverse=True)
        return [name for _, name in others[max(0, keep - len(kept)) :]]

    def describe(self, key: str) -> str:
        return f"memory://{self.prefix}{key}"


@dataclass(frozen=True)
class TargetSpec:
    """Publication policy attached to one target adapter."""

    target: PublicationTarget
    every_seconds: int | None = None
    heartbeat_seconds: int | None = None
    content_addressed_bundles: bool = False
    legacy_bundle: bool = True


def dual_target_specs(
    local: PublicationTarget, remote: PublicationTarget, *, fallback_seconds: int
) -> list[TargetSpec]:
    """Publish every tick to ``local`` and the current publication to ``remote`` periodically.

    Both targets hold content-addressed bundles and an index that names its bundle, the only
    form the proxy reads once ``bundle`` is set. Neither writes the legacy ``trips.bin``
    copy, so each remote publication is three objects (snapshot, bundle, index), not four.
    """
    return [
        TargetSpec(
            local,
            heartbeat_seconds=LOCAL_HEARTBEAT_SECONDS,
            content_addressed_bundles=True,
            legacy_bundle=False,
        ),
        TargetSpec(
            remote,
            every_seconds=fallback_seconds,
            content_addressed_bundles=True,
            legacy_bundle=False,
        ),
    ]


@dataclass(frozen=True)
class TargetFailure:
    target: PublicationTarget | None
    operation: str
    location: str
    detail: str


@dataclass(frozen=True)
class PublishOutcome:
    failures: tuple[TargetFailure, ...] = ()

    @property
    def ok(self) -> bool:
        return not self.failures


@dataclass
class _BundleState:
    """Content-addressed trip bundles one target holds, oldest generation first."""

    written: dict[str, datetime] = field(default_factory=dict)
    generations: list[str] = field(default_factory=list)
    active: str | None = None

    def use(self, name: str) -> None:
        self.active = name
        if name in self.generations:
            self.generations.remove(name)
        self.generations.append(name)


@dataclass
class _TargetState:
    spec: TargetSpec
    bundles: _BundleState | None = None
    published: dict[str, tuple[str, str]] = field(default_factory=dict)
    previous_trips: tuple[tuple[LiveTripUpdate, ...], FeedStatus] | None = None
    last_published: datetime | None = None
    snapshot_published_at: datetime | None = None
    trips_published_at: datetime | None = None

    def due(self, now: datetime) -> bool:
        every = self.spec.every_seconds
        return (
            not every
            or self.last_published is None
            or (now - self.last_published).total_seconds() >= every
        )

    def heartbeat_due(self, last: datetime | None, now: datetime) -> bool:
        heartbeat = self.spec.heartbeat_seconds
        return heartbeat is not None and (
            last is None or (now - last).total_seconds() >= heartbeat
        )


class _TargetOperationError(Exception):
    def __init__(self, operation: str, location: str, cause: Exception) -> None:
        super().__init__(operation, location)
        self.operation = operation
        self.location = location
        self.cause = cause


def _bundle_key(city: str, name: str) -> str:
    return f"live/v2/bundles/{city}/{name}"


def _put_checked(
    target: PublicationTarget,
    operation: str,
    key: str,
    body: bytes,
    *,
    content_type: str = "application/json",
) -> str:
    try:
        return target.put(key, body, content_type=content_type)
    except _STORAGE_ERRORS as error:
        raise _TargetOperationError(operation, target.describe(key), error) from error


def _put_if_changed(
    target: PublicationTarget,
    operation: str,
    key: str,
    body: bytes,
    published: dict[str, tuple[str, str]],
    *,
    content_type: str = "application/json",
    content_digest: str | None = None,
) -> tuple[str, bool]:
    digest = content_digest if content_digest is not None else sha256(body).hexdigest()
    cached = published.get(key)
    if cached is not None and cached[0] == digest:
        return cached[1], False
    etag = _put_checked(target, operation, key, body, content_type=content_type)
    published[key] = (digest, etag)
    return etag, True


class LivePublication:
    """Publish live snapshots and trip bundles to a sequence of targets.

    Owns change tracking, heartbeat refreshes, content-addressed bundle rotation
    and pruning, atomic write order (data before index), and detailed error logs.
    """

    def __init__(
        self,
        targets: Sequence[TargetSpec],
        *,
        max_snapshot_bytes: int = MAX_SNAPSHOT_BYTES,
        max_trip_bundle_bytes: int = MAX_TRIP_BUNDLE_BYTES,
        bundle_generations: int = BUNDLE_GENERATIONS,
        bundle_refresh_seconds: int = BUNDLE_REFRESH_SECONDS,
    ) -> None:
        self._targets = [
            _TargetState(
                spec=spec,
                bundles=_BundleState() if spec.content_addressed_bundles else None,
            )
            for spec in targets
        ]
        self._max_snapshot_bytes = max_snapshot_bytes
        self._max_trip_bundle_bytes = max_trip_bundle_bytes
        self._bundle_generations = bundle_generations
        self._bundle_refresh_seconds = bundle_refresh_seconds
        self._last_snapshot_digest: str | None = None
        self._snapshot_changed_at: datetime | None = None
        self._last_trips_signature: tuple[tuple[LiveTripUpdate, ...], FeedStatus] | None = None
        self._trips_changed_at: datetime | None = None

    def publish(
        self,
        snapshot: LiveSnapshot,
        now: datetime,
        *,
        trip_feed: FeedStatus | None = None,
    ) -> PublishOutcome:
        city = snapshot.city
        resolved_trip_feed = (
            trip_feed
            if trip_feed is not None
            else combined_feed(snapshot.feeds, "trip_updates", now)
        )
        updates = snapshot.trip_updates
        if (
            updates is None
            and resolved_trip_feed is not None
            and resolved_trip_feed.paused is not None
        ):
            updates = ()
        if (
            updates is not None
            and resolved_trip_feed is not None
            and resolved_trip_feed.captured_at
        ):
            updates = public_trip_updates(updates, resolved_trip_feed)
        try:
            encoded = encode(snapshot.to_public_wire())
        except ValueError as error:
            detail = format_storage_error(error)
            location = f"live/v2/{city}.json"
            LOGGER.error(
                "Live publication failed for %s during encode snapshot at %s (%s)",
                city,
                location,
                detail,
            )
            return PublishOutcome(
                failures=(TargetFailure(None, "encode snapshot", location, detail),)
            )

        content_digest = sha256(encoded).hexdigest()
        if content_digest != self._last_snapshot_digest or self._snapshot_changed_at is None:
            self._last_snapshot_digest = content_digest
            self._snapshot_changed_at = now

        trips_signature = (
            (updates, resolved_trip_feed)
            if updates is not None and resolved_trip_feed is not None
            else None
        )
        if trips_signature != self._last_trips_signature or self._trips_changed_at is None:
            self._last_trips_signature = trips_signature
            self._trips_changed_at = now

        failures: list[TargetFailure] = []
        for state in self._targets:
            if not state.due(now):
                continue
            try:
                self._publish_target(
                    state,
                    city,
                    now,
                    encoded,
                    content_digest,
                    self._snapshot_changed_at,
                    resolved_trip_feed,
                    updates,
                    self._trips_changed_at,
                    snapshot.vehicle_positions,
                )
            except _TargetOperationError as failure:
                detail = format_storage_error(failure.cause)
                LOGGER.error(
                    "Live publication failed for %s during %s at %s (%s)",
                    city,
                    failure.operation,
                    failure.location,
                    detail,
                )
                failures.append(
                    TargetFailure(state.spec.target, failure.operation, failure.location, detail)
                )
            except _STORAGE_ERRORS as error:
                # A failure outside a target call, such as packing the trips, still
                # fails this target only: the next target keeps its own publication.
                detail = format_storage_error(error)
                location = f"live/v2/{city}"
                LOGGER.error(
                    "Live publication failed for %s during prepare publication at %s (%s)",
                    city,
                    location,
                    detail,
                )
                failures.append(
                    TargetFailure(state.spec.target, "prepare publication", location, detail)
                )
            else:
                state.last_published = now
        return PublishOutcome(failures=tuple(failures))

    def _bundle_refresh_due(self, state: _TargetState, city: str, now: datetime) -> bool:
        if state.bundles is None or state.bundles.active is None:
            return False
        key = _bundle_key(city, state.bundles.active)
        written = state.bundles.written.get(key)
        if written is None or (now - written).total_seconds() >= self._bundle_refresh_seconds:
            return True
        try:
            return not state.spec.target.bundle_present(key)
        except _STORAGE_ERRORS as error:
            raise _TargetOperationError(
                "check trip bundle", state.spec.target.describe(key), error
            ) from error

    def _publish_target(
        self,
        state: _TargetState,
        city: str,
        now: datetime,
        encoded: bytes,
        content_digest: str,
        snapshot_changed_at: datetime,
        trip_feed: FeedStatus | None,
        updates: tuple[LiveTripUpdate, ...] | None,
        trips_changed_at: datetime,
        vehicles: Sequence[LiveVehiclePosition] | None,
    ) -> None:
        target = state.spec.target
        snapshot_key = f"live/v2/{city}.json"
        cached = state.published.get(snapshot_key)
        changed = cached is None or cached[0] != content_digest
        heartbeat = state.heartbeat_due(state.snapshot_published_at, now)
        if changed or heartbeat:
            data_stamp = encode(_iso(snapshot_changed_at))
            fresh_stamp = (
                encode(_iso(now)) if state.spec.heartbeat_seconds is not None else data_stamp
            )
            body = (
                encoded[:-1]
                + b',"published_at":'
                + data_stamp
                + b',"published_at_utc":'
                + fresh_stamp
                + b"}"
            )
            if len(body) > self._max_snapshot_bytes:
                raise _TargetOperationError(
                    "encode snapshot",
                    target.describe(snapshot_key),
                    ValueError("Live snapshot exceeds the publication size limit"),
                )
            if changed:
                _, wrote = _put_if_changed(
                    target,
                    "write snapshot",
                    snapshot_key,
                    body,
                    state.published,
                    content_digest=content_digest,
                )
                if wrote:
                    LOGGER.info("Published %s live snapshot (%s bytes)", city, len(body))
            else:
                etag = _put_checked(target, "write snapshot", snapshot_key, body)
                state.published[snapshot_key] = (content_digest, etag)
            state.snapshot_published_at = now

        if updates is None or trip_feed is None:
            return
        signature = (updates, trip_feed)
        trips_changed = signature != state.previous_trips
        trips_heartbeat = state.heartbeat_due(state.trips_published_at, now)
        bundle_due = self._bundle_refresh_due(state, city, now)
        if not trips_changed and not trips_heartbeat and not bundle_due:
            return

        index_stamp = now if state.spec.heartbeat_seconds is not None else trips_changed_at
        self._publish_trip_scopes(
            state,
            city,
            trip_feed,
            updates,
            vehicles,
            now=now,
            published_at_utc=index_stamp,
        )
        state.previous_trips = signature
        state.trips_published_at = now

        if not trips_changed or state.bundles is None:
            return
        # The new index is already in place, so older generations can go. A failed delete
        # is retried with the next publication and never withholds this one.
        self._prune_bundles(state, city)

    def _publish_trip_scopes(
        self,
        state: _TargetState,
        city: str,
        feed: FeedStatus,
        updates: Sequence[LiveTripUpdate],
        vehicles: Sequence[LiveVehiclePosition] | None,
        *,
        now: datetime,
        published_at_utc: datetime,
    ) -> None:
        target = state.spec.target
        scoped = trip_partitions(updates, vehicles)
        trip_prefix = f"live/v2/{city}/trips"
        if len(scoped.body) > self._max_trip_bundle_bytes:
            raise _TargetOperationError(
                "encode trip bundle",
                target.describe(f"{trip_prefix}.bin"),
                ValueError("Live trips exceed the publication size limit"),
            )
        etag: str | None = None
        bundle: str | None = None
        if state.bundles is not None:
            if scoped.body:
                bundle = f"trips.{sha256(scoped.body).hexdigest()[:12]}.bin"
                key = _bundle_key(city, bundle)
                written = state.bundles.written.get(key)
                needs_write = (
                    written is None
                    or (now - written).total_seconds() >= self._bundle_refresh_seconds
                )
                if not needs_write:
                    try:
                        needs_write = not target.bundle_present(key)
                    except _STORAGE_ERRORS as error:
                        raise _TargetOperationError(
                            "check trip bundle", target.describe(key), error
                        ) from error
                if needs_write:
                    _put_checked(
                        target,
                        "write trip bundle",
                        key,
                        scoped.body,
                        content_type="application/octet-stream",
                    )
                    state.bundles.written[key] = now
                state.bundles.use(bundle)
            else:
                state.bundles.active = None
        if scoped.body and state.spec.legacy_bundle:
            etag, _ = _put_if_changed(
                target,
                "write trip bundle",
                f"{trip_prefix}.bin",
                scoped.body,
                state.published,
                content_type="application/octet-stream",
            )
        document: dict[str, object] = {
            "version": 2,
            "city": city,
            "feed": feed.to_wire(),
            "etag": etag,
        }
        if state.bundles is not None:
            document["bundle"] = bundle
        document["ranges"] = scoped.ranges
        if state.bundles is not None:
            document["published_at_utc"] = _iso(published_at_utc)
        index_key = f"{trip_prefix}.json"
        index = encode(document)
        if len(index) > self._max_snapshot_bytes:
            raise _TargetOperationError(
                "encode trip index",
                target.describe(index_key),
                ValueError("Live trip index exceeds the publication size limit"),
            )
        _put_if_changed(target, "write trip index", index_key, index, state.published)

    def _prune_bundles(self, state: _TargetState, city: str) -> None:
        assert state.bundles is not None
        target = state.spec.target
        bundle_dir = _bundle_key(city, "")
        try:
            removed = target.prunable_bundles(
                bundle_dir,
                generations=state.bundles.generations,
                keep=self._bundle_generations,
            )
        except _STORAGE_ERRORS as error:
            LOGGER.warning(
                "Live bundle pruning failed for %s during scan trip bundles at %s (%s)",
                city,
                target.describe(bundle_dir),
                format_storage_error(error),
            )
            return
        for name in removed:
            key = _bundle_key(city, name)
            state.bundles.written.pop(key, None)
            try:
                target.delete(key)
            except _STORAGE_ERRORS as error:
                LOGGER.warning(
                    "Live bundle pruning failed for %s during prune trip bundle at %s (%s)",
                    city,
                    target.describe(key),
                    format_storage_error(error),
                )
                return
        del state.bundles.generations[: -self._bundle_generations]
