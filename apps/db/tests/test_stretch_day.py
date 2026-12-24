import json
import tempfile
from contextlib import AbstractContextManager
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from io import StringIO
from math import cos, pi, radians
from pathlib import Path
from zipfile import ZipFile

import duckdb
import pytest
from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops import clean_days, clean_days_plan, stretch_day, stretch_passes
from transit_ops.clean_day import CLEANING_VERSION
from transit_ops.clean_day_lock import claim_clean_day
from transit_ops.clean_day_output import version_key
from transit_ops.ingestion.common import build_realtime_object_storage_path
from transit_ops.ingestion.storage import (
    LeaseClaim,
    LocalBronzeStorage,
    ObjectLeaseHead,
    conditional_lease,
)
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.stretch_day import (
    CleanDayNotMeasured,
    fetch_clean_day,
    source_receipt,
    stretch_key_prefix,
)

DAY = date(2026, 6, 1)
NOON = datetime(2026, 6, 1, 16, tzinfo=UTC)  # 12:00 in Montréal
LAT, LON = 45.5, -73.6
_METRES_PER_DEGREE_LON = pi / 180 * 6_371_008.8 * cos(radians(LAT))


def _lon(metres: float) -> float:
    return round(LON - metres / _METRES_PER_DEGREE_LON, 6)


def _schedule(raw: Path) -> None:
    path = raw / "archive/v1/schedules/stm/schedule.zip"
    path.parent.mkdir(parents=True)
    with ZipFile(path, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\nr,3\n")
        archive.writestr(
            "trips.txt", "route_id,service_id,trip_id,direction_id,shape_id\nr,s,t1,0,sh\n"
        )
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\n"
            + "".join(f"s{i},Stop {i},{LAT},{_lon(x)}\n" for i, x in enumerate((0, 500, 1000), 1)),
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            "t1,1,s1,12:00:00,12:00:00\nt1,2,s2,12:01:00,12:01:00\nt1,3,s3,12:02:00,12:02:00\n",
        )
        archive.writestr(
            "shapes.txt",
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            + "".join(f"sh,{LAT},{_lon(x)},{i}\n" for i, x in enumerate(range(0, 1001, 50))),
        )
        archive.writestr(
            "calendar_dates.txt",
            "service_id,date,exception_type\n"
            + "".join(f"s,{DAY + timedelta(days=offset):%Y%m%d},1\n" for offset in range(-1, 3)),
        )
    checksum = sha256(path.read_bytes()).hexdigest()
    path.rename(path.with_name(f"{checksum}.zip"))
    edition = {"effective_date": "2026-05-01", "path": f"{checksum}.zip", "sha256": checksum}
    (path.parent / "editions.json").write_text(
        json.dumps({"provider": "stm", "editions": [edition]}), encoding="utf-8"
    )


def _drive(raw: Path) -> None:
    """One vehicle at 10 m/s along the 1 km street, a reading every 20 s."""
    for step in range(-3, 9):
        captured = NOON + timedelta(seconds=20 * step)
        feed = FeedMessage()
        feed.header.gtfs_realtime_version = "2.0"
        feed.header.timestamp = int(captured.timestamp())
        vehicle = feed.entity.add(id="v").vehicle
        vehicle.trip.trip_id, vehicle.trip.start_date = "t1", "20260601"
        vehicle.vehicle.id = "v1"
        vehicle.timestamp = int(captured.timestamp())
        vehicle.position.latitude = LAT
        vehicle.position.longitude = _lon(min(max(step, 0) * 200, 1000))
        payload = feed.SerializeToString()
        key = build_realtime_object_storage_path(
            "stm", "vehicle_positions", captured, sha256(payload).hexdigest()
        )
        (raw / key).parent.mkdir(parents=True, exist_ok=True)
        (raw / key).write_bytes(payload)


def _clean(raw: Path, dest: Path) -> str:
    summary = StringIO()
    clean_days.run_clean_days(
        "stm", str(raw), str(dest), selection=(DAY.isoformat(), DAY.isoformat()), summary=summary
    )
    return summary.getvalue()


@pytest.fixture
def raw(tmp_path: Path) -> Path:
    root = tmp_path / "raw"
    _schedule(root)
    _drive(root)
    return root


def test_nightly_cleaning_times_stretches_after_the_v12_day(raw: Path, tmp_path: Path) -> None:
    dest = tmp_path / "clean"
    report = _clean(raw, dest)
    assert f"- Built: {DAY}\n" in report
    assert f"- Stretch timing built: {DAY}\n" in report
    folder = dest / stretch_key_prefix("stm", DAY)
    receipt = json.loads((folder / "manifest.json").read_text("utf-8"))
    v12 = (dest / version_key("stm", DAY) / "manifest.json").read_bytes()
    assert receipt["source_manifest_sha256"] == sha256(v12).hexdigest()
    assert receipt["schedule_sha256"] == json.loads(v12)["schedule_sha256"]
    assert receipt["source_cleaning_version"] == CLEANING_VERSION
    assert receipt["cleaning_version"] == "13"
    tables = receipt["tables"]
    assert set(tables) == {"stretches", "stretch_passes", "stretch_summary"}
    assert set(tables.values()) == set(receipt["files"])
    for table, name in tables.items():
        entry = receipt["files"][name]
        assert name == f"{table}-{entry['sha256'][:16]}.parquet"
        data = (folder / name).read_bytes()
        assert (sha256(data).hexdigest(), len(data)) == (entry["sha256"], entry["byte_size"])
    with duckdb.connect() as connection:
        passes = connection.execute(
            "SELECT count(*), count(DISTINCT from_stop), min(route_id), max(route_id) "
            "FROM read_parquet(?)",
            [str(folder / tables["stretch_passes"])],
        ).fetchone()
        counted = connection.execute(
            "SELECT sum(passes), min(route_type), min(hour) FROM read_parquet(?)",
            [str(folder / tables["stretch_summary"])],
        ).fetchone()
    assert passes == (10, 2, "r", "r")
    assert counted == (receipt["facts"]["summary_passes"], 3, 12)
    # The v12 day folder keeps exactly the files its receipt lists.
    listed = set(json.loads(v12)["files"]) | {"manifest.json"}
    assert {path.name for path in (dest / version_key("stm", DAY)).iterdir()} == listed

    again = _clean(raw, dest)
    assert f"- Skipped as already built: {DAY}\n" in again
    assert "- Stretch timing built: none\n" in again


def test_a_stretch_failure_keeps_the_v12_day_and_is_retried(
    raw: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dest = tmp_path / "clean"

    def broken(*_: object) -> None:
        raise ValueError("boom")

    with monkeypatch.context() as patch:
        patch.setattr(clean_days, "_build_stretch_day", broken)
        report = _clean(raw, dest)
    assert f"- Built: {DAY}\n" in report
    assert f"- Stretch timing failed: {DAY}\n" in report
    assert not (dest / stretch_key_prefix("stm", DAY)).exists()
    assert f"- Stretch timing built: {DAY}\n" in _clean(raw, dest)


def _fail_on(name: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """Make the publish stop just before it writes the file whose name starts so."""
    real = stretch_day.put_create_only

    def put(storage: object, path: Path, key: str, **kwargs: object) -> object:
        if key.rsplit("/", 1)[-1].startswith(name):
            raise OSError("connection reset")
        return real(storage, path, key, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(stretch_day, "put_create_only", put)


def test_a_day_cut_off_half_way_is_retried_cleanly(
    raw: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dest = tmp_path / "clean"
    folder = dest / stretch_key_prefix("stm", DAY)
    # Run 1 stops after two of three tables, before any receipt.
    with monkeypatch.context() as patch:
        _fail_on("stretch_summary", patch)
        assert f"- Stretch timing failed: {DAY}\n" in _clean(raw, dest)
    left = {path.name for path in folder.iterdir()}
    assert len(left) == 2 and "manifest.json" not in left
    # Run 2 runs other code: its passes differ, so the same create-only key would
    # hold other bytes. Content names keep them apart.
    with monkeypatch.context() as patch:
        patch.setattr(stretch_passes, "STOP_RADIUS_METRES", 60.0)
        assert f"- Stretch timing built: {DAY}\n" in _clean(raw, dest)
    receipt = json.loads((folder / "manifest.json").read_text("utf-8"))
    listed = set(receipt["tables"].values())
    for name in listed:
        data = (folder / name).read_bytes()
        assert sha256(data).hexdigest() == receipt["files"][name]["sha256"]
    orphans = {path.name for path in folder.iterdir()} - listed - {"manifest.json"}
    # Nothing is deleted. The file left by run 1 is not in the receipt, so no
    # reader counts it: readers open only the files the receipt names.
    assert orphans <= left and len(orphans) == 1
    assert {name.split("-")[0] for name in listed} == {
        "stretches",
        "stretch_passes",
        "stretch_summary",
    }


def test_a_retry_with_the_same_code_reuses_what_was_written(
    raw: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dest = tmp_path / "clean"
    folder = dest / stretch_key_prefix("stm", DAY)
    with monkeypatch.context() as patch:
        _fail_on("manifest", patch)
        assert f"- Stretch timing failed: {DAY}\n" in _clean(raw, dest)
    assert len(list(folder.iterdir())) == 3
    assert f"- Stretch timing built: {DAY}\n" in _clean(raw, dest)
    receipt = json.loads((folder / "manifest.json").read_text("utf-8"))
    assert {path.name for path in folder.iterdir()} == {
        *receipt["tables"].values(),
        "manifest.json",
    }


def test_scheduled_modes_keep_stretch_timing_out_of_the_v12_run(raw: Path, tmp_path: Path) -> None:
    dest = tmp_path / "clean"
    summary = StringIO()
    clean_days.run_clean_days(
        "stm", str(raw), str(dest), selection=(DAY.isoformat(), DAY.isoformat()),
        summary=summary, stretch_tables=False,
    )  # fmt: skip
    assert f"- Built: {DAY}\n" in summary.getvalue()
    assert not (dest / stretch_key_prefix("stm", DAY)).exists()
    summary = StringIO()
    clean_days.run_clean_days(
        "stm", str(raw), str(dest), selection=(DAY.isoformat(), DAY.isoformat()),
        summary=summary, clean_tables=False,
    )  # fmt: skip
    assert f"- Stretch timing built: {DAY}\n" in summary.getvalue()
    # Without v12 tables to build, a stretch-only run builds no v12 day.
    other = tmp_path / "other"
    summary = StringIO()
    clean_days.run_clean_days(
        "stm", str(raw), str(other), selection=(DAY.isoformat(), DAY.isoformat()),
        summary=summary, clean_tables=False,
    )  # fmt: skip
    assert "- Built: none\n" in summary.getvalue()
    assert not (other / version_key("stm", DAY)).exists()


def test_the_scheduled_services_run_in_order(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, bool, bool]] = []

    def record(
        provider: str,
        command: list[str] | tuple[str, ...],
        *,
        deadline_seconds: float,
        **_kwargs: object,
    ) -> None:
        assert deadline_seconds > 0
        stretch = "--stretch" in command
        calls.append((provider, not stretch, stretch))
        return None

    monkeypatch.setattr(clean_days_plan, "_run_provider_child", record)
    clean_days_plan.run_scheduled()
    clean_days_plan.run_scheduled(stretch=True)
    # Public cities run before capturing ones, in the plan's order.
    providers = [
        str(entry["provider"])
        for entry in clean_days_plan.plan_entries(ProviderRegistry.from_project_root())
    ]
    assert calls == [
        *((provider, True, False) for provider in providers),
        *((provider, False, True) for provider in providers),
    ]
    ops = Path(__file__).parents[1] / "ops" / "linux"
    cleaner = (ops / "transit-clean-days.service").read_text("utf-8")
    stretch = (ops / "transit-stretch-days.service").read_text("utf-8")
    assert "OnSuccess=transit-engine-sync.service transit-stretch-days.service" in cleaner
    assert "OnFailure=transit-engine-sync.service transit-stretch-days.service" in cleaner
    assert "After=network-online.target transit-engine-sync.service" in stretch
    assert "run-clean-days.sh --run-stretch" in stretch
    assert "transit-stretch-days.service" in (ops / "update-live.sh").read_text("utf-8")


def test_nothing_stays_in_the_workspace_after_a_day(
    raw: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(workspace))
    assert f"- Stretch timing built: {DAY}\n" in _clean(raw, tmp_path / "clean")
    assert list(workspace.iterdir()) == []


def test_source_files_must_match_their_receipt(raw: Path, tmp_path: Path) -> None:
    dest = tmp_path / "clean"
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(clean_days, "_build_stretch_day", lambda *_: None)
        _clean(raw, dest)
    storage = LocalBronzeStorage(storage_backend="local", root=dest)
    target = dest / version_key("stm", DAY) / "trip_days.parquet"
    target.write_bytes(target.read_bytes() + b"x")
    folder = tmp_path / "copy"
    folder.mkdir()
    with pytest.raises(ValueError, match="differs from its receipt"):
        fetch_clean_day(storage, "", "stm", DAY, folder)


def test_a_day_settled_without_tables_has_no_stretch_timing(tmp_path: Path) -> None:
    dest = tmp_path / "clean"
    marker = dest / version_key("stm", DAY) / "manifest.json"
    marker.parent.mkdir(parents=True)
    marker.write_text(
        json.dumps({
            "status": "no_raw_captures", "provider": "stm", "service_date": DAY.isoformat(),
            "cleaning_version": "12",
        }),
        encoding="utf-8",
    )  # fmt: skip
    storage = LocalBronzeStorage(storage_backend="local", root=dest)
    folder = tmp_path / "copy"
    folder.mkdir()
    with pytest.raises(CleanDayNotMeasured):
        fetch_clean_day(storage, "", "stm", DAY, folder)


def test_a_closed_month_is_added_up_once_in_the_clean_store(raw: Path, tmp_path: Path) -> None:
    dest = tmp_path / "clean"
    report = _clean(raw, dest)  # June 2026 closed long before this run
    assert "- Stretch months built: 2026-06\n" in report
    months = sorted((dest / "stretch/v13/stm/months").iterdir())
    assert len(months) == 1 and months[0].name.startswith("2026-06-")
    receipt = json.loads((months[0] / "manifest.json").read_text("utf-8"))
    day_receipt = (dest / stretch_key_prefix("stm", DAY) / "manifest.json").read_bytes()
    assert receipt["days"] == {DAY.isoformat(): sha256(day_receipt).hexdigest()}
    assert set(receipt["tables"]) == {"stretch_summary", "stretches"}
    for name, entry in receipt["files"].items():
        data = (months[0] / name).read_bytes()
        assert (sha256(data).hexdigest(), len(data)) == (entry["sha256"], entry["byte_size"])
    day_summary = json.loads(day_receipt)["tables"]["stretch_summary"]
    with duckdb.connect() as connection:
        daily = connection.execute(
            "SELECT sum(passes), count(DISTINCT stretch_key) FROM read_parquet(?)",
            [str(dest / stretch_key_prefix("stm", DAY) / day_summary)],
        ).fetchone()
        rolled = connection.execute(
            "SELECT sum(passes), count(DISTINCT stretch_key), min(day_type) FROM read_parquet(?)",
            [str(months[0] / receipt["tables"]["stretch_summary"])],
        ).fetchone()
    assert rolled == (*daily, "weekday")  # 2026-06-01 is a Monday
    # The same days are not added up again.
    assert "- Stretch months built: none\n" in _clean(raw, dest)


def test_a_month_is_not_built_from_a_file_that_differs_from_its_receipt(
    raw: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dest = tmp_path / "clean"
    with monkeypatch.context() as patch:
        patch.setattr(clean_days, "publish_month_rollup", lambda *_: None)
        _clean(raw, dest)
    summary = next((dest / stretch_key_prefix("stm", DAY)).glob("stretch_summary-*"))
    summary.write_bytes(summary.read_bytes() + b"x")
    report = _clean(raw, dest)
    assert "- Stretch months failed: 2026-06\n" in report
    assert not (dest / "stretch/v13/stm/months").exists()


def test_month_rollup_aggregates_day_types_dedups_stretches_and_skips_unchanged_days(
    tmp_path: Path,
) -> None:
    from zoneinfo import ZoneInfo

    from transit_ops.stretch_day import publish_stretch_day
    from transit_ops.stretch_month import sync_month_rollup
    from transit_ops.stretch_passes import PathStop, TripPath, VehicleInterval, build_stretch_day

    class CountingStore(LocalBronzeStorage):
        def __init__(self, root: Path) -> None:
            super().__init__("local", root)
            object.__setattr__(self, "reads", [])

        def read_bytes(self, storage_path: str) -> bytes:
            self.reads.append(storage_path)  # type: ignore[attr-defined]
            return super().read_bytes(storage_path)

    zone = ZoneInfo("America/Toronto")
    store = CountingStore(tmp_path / "clean")
    store.root.mkdir()
    shape = [(_lon(x), LAT) for x in range(0, 1001, 50)]
    stops = [PathStop(i, f"s{i}", LAT, _lon(x)) for i, x in enumerate((0, 500, 1000), 1)]
    days = [
        (date(2026, 6, 1), "monday-path"),  # weekday
        (date(2026, 6, 6), "saturday-path"),  # saturday
        (date(2026, 6, 7), "sunday-path"),  # sunday
    ]
    for day, shape_id in days:
        start = datetime(day.year, day.month, day.day, 16, 0, tzinfo=UTC).timestamp()
        paths = {"t1": TripPath("10", 0, shape_id, shape, stops, 3)}
        intervals = [
            VehicleInterval(
                "t1",
                "v1",
                start + 20 * step,
                start + 20 * step,
                start + 20 * step,
                1,
                LAT,
                _lon(min(max(step, 0) * 200, 1000)),
            )
            for step in range(-2, 8)
        ]
        built = build_stretch_day("stm", day, paths, intervals)
        source_manifest = json.dumps(
            {
                "provider": "stm",
                "service_date": day.isoformat(),
                "cleaning_version": "12",
                "schedule_sha256": "0" * 64,
                "files": {
                    "vehicle_positions.parquet": {},
                    "scheduled_stop_times.parquet": {},
                    "trip_days.parquet": {},
                },
            }
        ).encode()
        publish_stretch_day(built, source_manifest, zone, store, "")

    folder = sync_month_rollup(store, "", "stm", "2026-06")
    assert folder is not None
    receipt = json.loads(store.read_bytes(f"{folder}/manifest.json"))
    assert set(receipt["days"]) == {"2026-06-01", "2026-06-06", "2026-06-07"}
    with duckdb.connect() as conn:
        day_types = conn.execute(
            "SELECT day_type, sum(passes) FROM read_parquet(?) GROUP BY day_type ORDER BY day_type",
            [str(store.root / folder / receipt["tables"]["stretch_summary"])],
        ).fetchall()
        stretches = conn.execute(
            "SELECT service_date, count(*) FROM read_parquet(?) GROUP BY service_date",
            [str(store.root / folder / receipt["tables"]["stretches"])],
        ).fetchall()
    assert day_types == [("saturday", 10), ("sunday", 10), ("weekday", 10)]
    assert stretches == [(date(2026, 6, 7), 10)]

    # Re-syncing an unchanged month reads only the existing month rollup manifest, not day receipts.
    store.reads.clear()  # type: ignore[attr-defined]
    assert sync_month_rollup(store, "", "stm", "2026-06") is None
    assert store.reads == [f"{folder}/manifest.json"]  # type: ignore[attr-defined]


class _LeaseLocalStorage(LocalBronzeStorage):
    """Local storage with in-memory leases so claim_clean_day runs end-to-end."""

    def __init__(self, root: Path) -> None:
        super().__init__("local", root)
        object.__setattr__(self, "_leases", {})
        object.__setattr__(self, "_counter", 0)

    def claim_lease(
        self, key: str, *, duration: timedelta
    ) -> AbstractContextManager[LeaseClaim]:
        return conditional_lease(self, key, duration=duration)

    def head_lease(self, key: str) -> ObjectLeaseHead | None:
        entry = self._leases.get(key)  # type: ignore[attr-defined]
        if entry is None:
            return None
        etag, state = entry
        return ObjectLeaseHead(etag=etag, state=state, age=timedelta(minutes=5))

    def put_lease(
        self,
        key: str,
        *,
        body: bytes,
        state: str,
        if_none_match: str | None = None,
        if_match: str | None = None,
    ) -> str | None:
        del body
        leases: dict[str, tuple[str, str]] = self._leases  # type: ignore[attr-defined]
        current = leases.get(key)
        if if_none_match == "*" and current is not None:
            return None
        if if_match is not None and (current is None or current[0] != if_match):
            return None
        counter = int(self._counter) + 1  # type: ignore[attr-defined]
        object.__setattr__(self, "_counter", counter)
        etag = f'"v{counter}"'
        leases[key] = (etag, state)
        return etag


def test_a_locked_stretch_day_is_reported_and_retried_once_released(
    raw: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    dest = tmp_path / "clean"
    clean_store = _LeaseLocalStorage(dest)
    raw_store = LocalBronzeStorage("local", raw)

    def _resolve(location: str, role: str, **_: object) -> tuple[LocalBronzeStorage, str]:
        if role == "DEST":
            return clean_store, ""
        assert location == str(raw)
        return raw_store, ""

    monkeypatch.setattr(clean_days, "storage_for_location", _resolve)

    # First build the v13 clean day without stretch timing.
    first_summary = StringIO()
    clean_days.run_clean_days(
        "stm",
        str(raw),
        str(dest),
        selection=(DAY.isoformat(), DAY.isoformat()),
        summary=first_summary,
        stretch_tables=False,
    )
    capsys.readouterr()
    assert f"- Built: {DAY}\n" in first_summary.getvalue()

    # Hold the stretch day lease, simulating a killed worker whose 3-hour claim remains active.
    with claim_clean_day(clean_store, stretch_key_prefix("stm", DAY)) as held:
        assert held
        locked_summary = StringIO()
        clean_days.run_clean_days(
            "stm",
            str(raw),
            str(dest),
            selection=(DAY.isoformat(), DAY.isoformat()),
            summary=locked_summary,
            clean_tables=False,
            stretch_tables=True,
        )
        locked_out = capsys.readouterr().out
        assert "Stretch timing built 0, failed 0\n" in locked_out
        assert f"Deferred 1 locked stretch days: {DAY}\n" in locked_out
        report = locked_summary.getvalue()
        assert "- Stretch timing built: none\n" in report
        assert f"- Stretch timing deferred while locked: {DAY}\n" in report
        assert "- Stretch timing failed: none\n" in report
        assert not (dest / stretch_key_prefix("stm", DAY)).exists()

    # Once the lease is released, the next run builds the stretch day normally.
    retry_summary = StringIO()
    clean_days.run_clean_days(
        "stm",
        str(raw),
        str(dest),
        selection=(DAY.isoformat(), DAY.isoformat()),
        summary=retry_summary,
        clean_tables=False,
        stretch_tables=True,
    )
    retry_out = capsys.readouterr().out
    assert "Stretch timing built 1, failed 0\n" in retry_out
    assert "Deferred" not in retry_out
    retry_report = retry_summary.getvalue()
    assert f"- Stretch timing built: {DAY}\n" in retry_report
    assert "- Stretch timing deferred while locked: none\n" in retry_report
    assert (dest / stretch_key_prefix("stm", DAY) / "manifest.json").exists()


@pytest.mark.parametrize("version", ["12", "13", "14"])
def test_source_receipt_accepts_supported_clean_day_versions(version: str) -> None:
    files = {name: {"sha256": "b" * 64, "byte_size": 10} for name in stretch_day.SOURCE_FILES}
    payload = json.dumps(
        {
            "provider": "stm",
            "service_date": DAY.isoformat(),
            "cleaning_version": version,
            "schedule_sha256": "a" * 64,
            "files": files,
        }
    ).encode()
    manifest = source_receipt(payload, "stm", DAY)
    assert manifest["cleaning_version"] == version


@pytest.mark.parametrize("version", ["11", "15", "", "v14"])
def test_source_receipt_rejects_unsupported_clean_day_versions(version: str) -> None:
    files = {name: {"sha256": "b" * 64, "byte_size": 10} for name in stretch_day.SOURCE_FILES}
    payload = json.dumps(
        {
            "provider": "stm",
            "service_date": DAY.isoformat(),
            "cleaning_version": version,
            "schedule_sha256": "a" * 64,
            "files": files,
        }
    ).encode()
    with pytest.raises(CleanDayNotMeasured, match="v12/v13/v14"):
        source_receipt(payload, "stm", DAY)
