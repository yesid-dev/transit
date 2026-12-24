import hashlib
import json
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest

from transit_ops import host_health
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.raw_archive import (
    ArchiveError,
    DayKey,
    RestoreRefused,
    RunResult,
    StoredBundle,
    StoreError,
    raw_partitions,
    restore_day,
    run,
    status_document,
    survey,
    verify_day,
    write_status,
)
from transit_ops.raw_archive.archive import (
    RECHECK_BEFORE_SETTLED,
    SETTLE_AFTER,
    verified_day,
)
from transit_ops.raw_archive.bundle import BundleInvalid, verify_bundle, write_bundle
from transit_ops.raw_archive.store import MARKER_BUNDLE, MARKER_KEY
from transit_ops.vm_health_probe import Decision, raw_archive_decision

NOW = datetime(2026, 12, 16, 10, 0, tzinfo=UTC)
STM_PACKS = DayKey(date(2026, 12, 8), "stm")
OC_PACKS = DayKey(date(2026, 12, 8), "octranspo")
STM_RECENT = DayKey(date(2026, 12, 15), "stm")
STO_LOOSE = DayKey(date(2026, 11, 25), "sto")
ALL_DAYS = [STO_LOOSE, OC_PACKS, STM_PACKS, STM_RECENT]


def _pack_keys(city: str, feed: str, day: str, hour: int) -> list[str]:
    base = f"packs/v2/{city}/{feed}/utc_date={day}/hour={hour:02d}/{day}T{hour:02d}"
    return [f"{base}.manifest.json.gz", f"{base}.pack.zst"]


def _loose_key(city: str, feed: str, stamp: str, payload: bytes) -> str:
    checksum = hashlib.sha256(payload).hexdigest()[:12]
    day = f"{stamp[:4]}-{stamp[4:6]}-{stamp[6:8]}"
    return f"{city}/{feed}/captured_at_utc={day}/{stamp}__{checksum}__{feed}.pb"


def _put(root: Path, key: str, payload: bytes) -> None:
    path = root / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)


def _raw(root: Path) -> dict[str, bytes]:
    """A raw bucket with packs, legacy loose captures and objects the archive skips."""
    objects: dict[str, bytes] = {}
    for city, feed, day, hours in (
        ("stm", "trip_updates", "2026-12-08", (5, 6)),
        ("stm", "vehicle_positions", "2026-12-08", (5,)),
        ("octranspo", "trip_updates", "2026-12-08", (23,)),
        ("stm", "trip_updates", "2026-12-15", (0,)),
        # Today's day is not closed yet.
        ("stm", "trip_updates", "2026-12-16", (1,)),
    ):
        for hour in hours:
            for key in _pack_keys(city, feed, day, hour):
                objects[key] = f"{key}|".encode() * 50 + bytes(range(256))
    for second in range(3):
        payload = b"legacy sto trip update " * 40 + bytes([second])
        objects[_loose_key("sto", "trip_updates", f"20261125T01084{second}000000Z", payload)] = (
            payload
        )
    objects["stm/static_schedule/ingested_at_utc=2026-11-01/gtfs.zip"] = b"schedule kept forever"
    objects["heartbeats/v1/stm.json"] = b"{}"
    for key, payload in objects.items():
        _put(root, key, payload)
    return objects


@dataclass
class FakeStore:
    """An in-memory archive store with Drive's semantics: no file until upload ends."""

    root: Path
    interrupt_next_upload: bool = False
    corrupt_next_upload: bool = False
    uploads: int = 0

    def __post_init__(self) -> None:
        self.files: dict[str, tuple[StoredBundle, Path]] = {}

    def list_bundles(self) -> list[StoredBundle]:
        return [bundle for bundle, _ in self.files.values()]

    def upload(
        self, path: Path, *, city: str, name: str, properties: Mapping[str, str]
    ) -> StoredBundle:
        self.uploads += 1
        if self.interrupt_next_upload:
            self.interrupt_next_upload = False
            raise StoreError("upload", "network")
        data = path.read_bytes()
        if self.corrupt_next_upload:
            self.corrupt_next_upload = False
            data = data[:-1] + bytes([data[-1] ^ 1])
        file_id = f"file{len(self.files) + 1}"
        stored = self.root / file_id
        stored.write_bytes(data)
        bundle = StoredBundle(
            file_id,
            name,
            len(data),
            hashlib.md5(data, usedforsecurity=False).hexdigest(),
            hashlib.sha256(data).hexdigest(),
            {**properties, MARKER_KEY: MARKER_BUNDLE},
        )
        self.files[file_id] = (bundle, stored)
        return bundle

    def download(self, bundle: StoredBundle, destination: Path) -> None:
        with destination.open("xb") as handle:
            handle.write(self.files[bundle.file_id][1].read_bytes())


@dataclass(frozen=True)
class ExpiringRaw(LocalBronzeStorage):
    """Raw storage where some listed objects are gone by the time they are read."""

    expired: frozenset[str] = frozenset()

    def read_bytes(self, storage_path: str) -> bytes:
        if storage_path in self.expired:
            raise FileNotFoundError(storage_path)
        return super().read_bytes(storage_path)


def _storage(root: Path) -> LocalBronzeStorage:
    return LocalBronzeStorage(storage_backend="local", root=root)


def _store(tmp_path: Path) -> FakeStore:
    (tmp_path / "drive").mkdir()
    return FakeStore(tmp_path / "drive")


def _archive(
    raw: LocalBronzeStorage, store: FakeStore, tmp_path: Path, first_day: date | None = None
) -> RunResult:
    return run(
        raw, "", store, now=NOW, work_dir=tmp_path / "work", first_day=first_day, min_free_bytes=0
    )


def test_each_closed_day_is_archived_once_and_restores_byte_for_byte(tmp_path: Path) -> None:
    objects = _raw(tmp_path / "raw")
    raw = _storage(tmp_path / "raw")
    store = _store(tmp_path)

    first = _archive(raw, store, tmp_path)

    assert first.archived == ALL_DAYS
    assert first.failures == []
    names = sorted(bundle.name for bundle in store.list_bundles())
    assert names == [
        "octranspo_2026-12-08.tar",
        "stm_2026-12-08.tar",
        "stm_2026-12-15.tar",
        # Per-poll objects repeat from poll to poll, so their day is compressed.
        "sto_2026-11-25.tar.zst",
    ]
    status = status_document(first)
    assert (status["days_archived"], status["days_missing"], status["oldest_missing"]) == (
        4,
        0,
        None,
    )

    again = _archive(raw, store, tmp_path)
    assert (again.archived, again.failures, store.uploads) == ([], [], 4)
    assert again.survey.archived == ALL_DAYS

    restored = _storage(tmp_path / "restored")
    for day in ALL_DAYS:
        report = restore_day(store, day, restored, "", tmp_path / "work")
        assert report.already_present == 0
    files = {
        path.relative_to(tmp_path / "restored").as_posix(): path.read_bytes()
        for path in (tmp_path / "restored").rglob("*")
        if path.is_file()
    }
    expected = {
        key: payload
        for key, payload in objects.items()
        if key.startswith(("packs/v2/", "sto/trip_updates/")) and "2026-12-16" not in key
    }
    assert files == expected
    assert list((tmp_path / "work").iterdir()) == []


def test_days_before_the_first_day_wait_for_the_backfill(tmp_path: Path) -> None:
    _raw(tmp_path / "raw")
    raw = _storage(tmp_path / "raw")
    store = _store(tmp_path)

    result = _archive(raw, store, tmp_path, first_day=date(2026, 12, 8))

    assert result.archived == [OC_PACKS, STM_PACKS, STM_RECENT]
    status = status_document(result)
    assert status["days_before_first_day"] == 1
    assert status["oldest_before_first_day"] == STO_LOOSE.as_dict()


def test_an_interrupted_upload_leaves_the_day_missing_until_a_rerun(tmp_path: Path) -> None:
    _raw(tmp_path / "raw")
    raw = _storage(tmp_path / "raw")
    store = _store(tmp_path)
    store.interrupt_next_upload = True

    result = _archive(raw, store, tmp_path)

    assert result.failures == [(STO_LOOSE, "store_network")]
    assert STO_LOOSE not in result.archived
    assert all(not bundle.name.startswith("sto_") for bundle in store.list_bundles())
    status = status_document(result)
    assert (status["failed_day_count"], status["oldest_missing"]) == (1, STO_LOOSE.as_dict())
    assert list((tmp_path / "work").iterdir()) == []

    assert _archive(raw, store, tmp_path).archived == [STO_LOOSE]


def test_an_upload_whose_checksum_differs_is_never_counted_as_archived(tmp_path: Path) -> None:
    _raw(tmp_path / "raw")
    raw = _storage(tmp_path / "raw")
    store = _store(tmp_path)
    store.corrupt_next_upload = True

    result = _archive(raw, store, tmp_path)

    assert result.failures == [(STO_LOOSE, "upload_unverified")]
    found = survey(raw, "", store, now=NOW)
    assert (found.missing, found.unverified_copies) == ([STO_LOOSE], 1)

    # The damaged copy is left for a person to remove; a verified one joins it.
    assert _archive(raw, store, tmp_path).archived == [STO_LOOSE]
    found = survey(raw, "", store, now=NOW)
    assert (found.missing, found.unverified_copies, found.conflicts) == ([], 1, [])


def test_objects_added_after_archiving_are_a_conflict_never_a_replacement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _raw(tmp_path / "raw")
    raw = _storage(tmp_path / "raw")
    store = _store(tmp_path)
    _archive(raw, store, tmp_path)
    for key in _pack_keys("stm", "vehicle_positions", "2026-12-15", 23):
        _put(tmp_path / "raw", key, b"a late spool hour")

    # A verified day is not listed again on every run, only as it nears settling.
    listed: list[str] = []
    original = LocalBronzeStorage.list_keys

    def counting(self: LocalBronzeStorage, prefix: str) -> Iterator[str]:
        listed.append(prefix)
        return original(self, prefix)

    monkeypatch.setattr(LocalBronzeStorage, "list_keys", counting)
    assert survey(raw, "", store, now=NOW).conflicts == []
    assert listed == []

    recheck = STM_RECENT.end + SETTLE_AFTER - RECHECK_BEFORE_SETTLED
    result = run(raw, "", store, now=recheck, work_dir=tmp_path / "work", min_free_bytes=0)

    assert result.survey.conflicts == [(STM_RECENT, "changed_after_archive")]
    # Only the day that closed since then is archived; the conflicted one is never replaced.
    assert STM_RECENT not in result.archived and len(result.archived) == store.uploads - 4
    assert status_document(result)["conflict_count"] == 1
    assert any("2026-12-15" in prefix for prefix in listed)
    # Once settled, the day is trusted and no longer listed.
    listed.clear()
    assert survey(raw, "", store, now=STM_RECENT.end + SETTLE_AFTER).conflicts == []
    assert not any("2026-12-15" in prefix for prefix in listed)


def test_verify_reads_every_byte_and_finds_keys_the_archive_lacks(tmp_path: Path) -> None:
    _raw(tmp_path / "raw")
    raw = _storage(tmp_path / "raw")
    store = _store(tmp_path)
    _archive(raw, store, tmp_path)
    bundle = next(b for b in store.list_bundles() if verified_day(b) == STM_PACKS)

    report = verify_day(raw, "", store, bundle, raw_partitions(raw)[STM_PACKS], tmp_path / "work")
    assert (report.ok, report.members, report.raw_members) == (True, 6, 6)

    # A settled day is no longer listed on every run; verify still finds a newcomer.
    late = _pack_keys("stm", "trip_updates", "2026-12-08", 9)[1]
    _put(tmp_path / "raw", late, b"late")
    assert survey(raw, "", store, now=NOW).conflicts == []
    report = verify_day(raw, "", store, bundle, raw_partitions(raw)[STM_PACKS], tmp_path / "work")
    assert (report.ok, report.not_in_archive) == (False, (late,))
    # Once R2 has expired the day, the archive alone is checked.
    assert verify_day(raw, "", store, bundle, [], tmp_path / "work").ok


def test_an_hour_that_expires_while_archiving_fails_cleanly_then_the_rest_is_kept(
    tmp_path: Path,
) -> None:
    objects = _raw(tmp_path / "raw")
    gone = _pack_keys("stm", "trip_updates", "2026-12-08", 5)
    raw = ExpiringRaw(storage_backend="local", root=tmp_path / "raw", expired=frozenset(gone))
    store = _store(tmp_path)

    result = _archive(raw, store, tmp_path)

    assert result.failures == [(STM_PACKS, "FileNotFoundError")]
    assert list((tmp_path / "work").iterdir()) == []

    for key in gone:
        (tmp_path / "raw" / key).unlink()
    assert _archive(raw, store, tmp_path).archived == [STM_PACKS]
    restore_day(store, STM_PACKS, _storage(tmp_path / "restored"), "", tmp_path / "work")
    restored = {
        path.relative_to(tmp_path / "restored").as_posix()
        for path in (tmp_path / "restored").rglob("*")
        if path.is_file()
    }
    assert restored == {
        key for key in objects if key.startswith("packs/v2/stm/") and "=2026-12-08/" in key
    } - set(gone)


def test_restore_refuses_a_differing_object_before_writing_anything(tmp_path: Path) -> None:
    objects = _raw(tmp_path / "raw")
    store = _store(tmp_path)
    _archive(_storage(tmp_path / "raw"), store, tmp_path)
    dest = tmp_path / "dest"
    same, other = _pack_keys("octranspo", "trip_updates", "2026-12-08", 23)
    _put(dest, other, b"not the archived bytes")

    with pytest.raises(RestoreRefused):
        restore_day(store, OC_PACKS, _storage(dest), "", tmp_path / "work")
    assert not (dest / same).exists()
    assert (dest / other).read_bytes() == b"not the archived bytes"

    # Identical bytes already in place are fine and stay untouched.
    _put(dest, other, objects[other])
    report = restore_day(store, OC_PACKS, _storage(dest), "", tmp_path / "work")
    assert (report.written, report.already_present) == (1, 1)
    assert (dest / same).read_bytes() == objects[same]


def test_restore_refuses_a_bundle_that_differs_from_its_recorded_checksums(
    tmp_path: Path,
) -> None:
    _raw(tmp_path / "raw")
    store = _store(tmp_path)
    _archive(_storage(tmp_path / "raw"), store, tmp_path)
    bundle, stored = next(v for v in store.files.values() if v[0].name.startswith("octranspo"))
    data = bytearray(stored.read_bytes())
    data[600] ^= 1
    stored.write_bytes(bytes(data))

    with pytest.raises(ArchiveError, match="download_checksum"):
        restore_day(store, OC_PACKS, _storage(tmp_path / "dest"), "", tmp_path / "work")
    assert not (tmp_path / "dest").exists()


@pytest.mark.parametrize("compress", [False, True])
def test_bundles_are_deterministic(tmp_path: Path, compress: bool) -> None:
    payloads = [
        (f"stm/trip_updates/captured_at_utc=2026-11-01/{n}.pb", bytes([n]) * 900) for n in range(5)
    ]
    first = write_bundle(tmp_path / "a", "stm", date(2026, 11, 1), payloads, compress=compress)
    second = write_bundle(tmp_path / "b", "stm", date(2026, 11, 1), payloads, compress=compress)
    assert (tmp_path / "a").read_bytes() == (tmp_path / "b").read_bytes()
    assert (first.sha256, first.inventory) == (second.sha256, second.inventory)
    assert verify_bundle(tmp_path / "a") == first.inventory


def test_a_bundle_member_that_differs_from_the_inventory_is_rejected(tmp_path: Path) -> None:
    payloads = [
        (f"stm/trip_updates/captured_at_utc=2026-11-01/{n}.pb", bytes([n]) * 900) for n in (1, 2)
    ]
    write_bundle(tmp_path / "a", "stm", date(2026, 11, 1), payloads, compress=False)
    data = (tmp_path / "a").read_bytes()
    (tmp_path / "a").write_bytes(data.replace(b"\x02" * 900, b"x" * 900))

    with pytest.raises(BundleInvalid, match="differ from its inventory"):
        verify_bundle(tmp_path / "a")


def test_alert_fires_when_the_installed_job_never_ran_and_resolves_after_a_run(
    tmp_path: Path,
) -> None:
    timer = tmp_path / "transit-raw-archive.timer"
    status = tmp_path / "status.json"

    def decision() -> Decision:
        snapshot = host_health.host_snapshot(
            disk_path=tmp_path,
            spool_root=tmp_path / "spool",
            now=NOW,
            list_failed_units=lambda: "",
            archive_status=status,
            archive_timer=timer,
        )
        return raw_archive_decision({"host_snapshot": snapshot}, NOW)

    # Not installed: nothing to say.
    assert decision().action == "hold"
    timer.write_text("[Timer]\n", encoding="utf-8")
    never = decision()
    assert never.action == "fire"
    assert "no run has finished" in never.body

    _raw(tmp_path / "raw")
    result = _archive(_storage(tmp_path / "raw"), _store(tmp_path), tmp_path)
    write_status(status, status_document(result))
    assert decision().action == "resolve"

    # The same status two days later: the job has stopped running.
    stale = raw_archive_decision(
        {
            "host_snapshot": {
                "raw_archive": json.loads(status.read_text(encoding="utf-8")),
            }
        },
        NOW + timedelta(days=2),
    )
    assert stale.action == "fire"
    assert "no archive run has finished for 48 h" in stale.body
