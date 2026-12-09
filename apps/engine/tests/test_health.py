import asyncio
import json
from datetime import date, timedelta
from hashlib import sha256
from pathlib import Path
from typing import Any, Never, cast
from urllib.parse import urlencode

import pytest
from uvicorn._types import ASGISendEvent, HTTPScope

from transit_engine.answer_contract import DataHealthAnswer, violations
from transit_engine.clean_manifest import (
    ALERTS,
    FEED_POLLS,
    PREDICTION_SAMPLES,
    SCHEDULED_STOP_TIMES,
    SEGMENT_RUNS,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_engine.health import MAX_DAYS, data_health
from transit_engine.partials import (
    DEFAULT_PARTIALS_MAX_BYTES,
    DEFAULT_PARTIALS_MAX_ENTRIES,
    PartialResults,
)
from transit_engine.server import Engine
from transit_engine.store import Store

DAY = date(2026, 11, 19)
TABLE_NAMES = (
    "stop_events",
    "trip_days",
    "scheduled_stop_times",
    "vehicle_positions",
    "feed_polls",
    "alerts",
    "prediction_samples",
    "segment_runs",
)
ROWS = {
    STOP_EVENTS: 3,
    TRIP_DAYS: 2,
    SCHEDULED_STOP_TIMES: 5,
    VEHICLE_POSITIONS: 4,
    FEED_POLLS: 6,
    ALERTS: 0,
    PREDICTION_SAMPLES: 7,
    SEGMENT_RUNS: 4,
}


def clean_day(
    root: Path,
    day: date,
    *,
    version: int = 12,
    alerts: str = "tracked",
    rows: dict[str, int] | None = None,
) -> Path:
    directory = root / "stm" / day.isoformat() / f"v{version}"
    directory.mkdir(parents=True)
    table_rows = {**ROWS, **(rows or {})}
    tables = [STOP_EVENTS, TRIP_DAYS]
    if version >= 4:
        tables += [SCHEDULED_STOP_TIMES, VEHICLE_POSITIONS, FEED_POLLS]
    if version >= 7:
        tables.append(PREDICTION_SAMPLES)
    if version in (12, 13):
        tables.append(SEGMENT_RUNS)
    if alerts == "tracked":
        tables.append(ALERTS)
    files: dict[str, dict[str, int | str]] = {}
    for name in tables:
        payload = f"{name}:{day}".encode()
        (directory / name).write_bytes(payload)
        files[name] = {
            "rows": table_rows[name],
            "byte_size": len(payload),
            "sha256": sha256(payload).hexdigest(),
        }
    manifest: dict[str, Any] = {
        "provider": "stm",
        "service_date": day.isoformat(),
        "cleaning_version": str(version),
        "schedule_sha256": "a" * 64,
        "built_at_utc": f"{day}T06:30:00+00:00",
        "builder_git_commit": None,
        "files": files,
        "row_counts_by_basis": {"trip_update_reported": table_rows[STOP_EVENTS]},
        "row_counts_by_state": {"ran": table_rows[TRIP_DAYS]},
    }
    if alerts == "not_tracked":
        manifest["alerts"] = "not_tracked"
    (directory / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return directory


def unmeasured_receipt(root: Path, day: date, reason: str, *, version: int = 12) -> Path:
    directory = root / "stm" / day.isoformat() / f"v{version}"
    directory.mkdir(parents=True)
    (directory / "manifest.json").write_text(
        json.dumps(
            {
                "status": reason,
                "provider": "stm",
                "service_date": day.isoformat(),
                "cleaning_version": str(version),
                "built_at_utc": f"{day}T06:30:00+00:00",
                "builder_git_commit": None,
            }
        ),
        encoding="utf-8",
    )
    return directory


def test_source_date_comes_from_the_receipt_and_remains_optional(tmp_path: Path) -> None:
    directory = clean_day(tmp_path, DAY)
    store = Store(str(tmp_path))
    manifest_path = directory / "manifest.json"
    manifest = json.loads(manifest_path.read_bytes())
    assert "source_date" not in data_health(store, "stm", DAY, DAY)["days"][0]
    manifest["source_date"] = "2026-11-20"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    day = data_health(store, "stm", DAY, DAY)["days"][0]
    assert day["source_date"] == "2026-11-20"
    assert day["built_at_utc"].startswith("2026-11-19")
    with store.connect() as conn:
        checked = store.query_day(conn, "stm", DAY, (STOP_EVENTS,))
    assert checked.files is not None
    assert checked.source_date == "2026-11-20"


def test_present_day_reports_each_table_and_its_rows(tmp_path: Path) -> None:
    clean_day(tmp_path, DAY)
    result = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)
    assert violations(DataHealthAnswer, result) == []
    assert result["city"] == "stm"
    assert result["from"] == result["to"] == DAY.isoformat()
    assert result["cleaning_version"] == "12"
    [entry] = result["days"]
    assert entry["service_date"] == DAY.isoformat()
    assert entry["status"] == "present"
    assert "reason" not in entry
    assert entry["cleaning_version"] == "12"
    assert entry["built_at_utc"] == f"{DAY}T06:30:00+00:00"
    assert list(entry["tables"]) == list(TABLE_NAMES)
    assert entry["tables"]["stop_events"] == {"status": "present", "rows": 3}
    assert entry["tables"]["trip_days"] == {"status": "present", "rows": 2}
    assert entry["tables"]["alerts"] == {"status": "present", "rows": 0}
    assert entry["tables"]["prediction_samples"] == {"status": "present", "rows": 7}
    assert entry["tables"]["segment_runs"] == {"status": "present", "rows": 4}


@pytest.mark.parametrize("version", [12, 13])
def test_segment_runs_are_required_and_reported(tmp_path: Path, version: int) -> None:
    directory = clean_day(tmp_path, DAY, version=version, alerts="not_tracked")
    store = Store(tmp_path.as_posix(), cleaning_version=version)
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["status"] == "present"
    assert entry["tables"]["segment_runs"] == {"status": "present", "rows": 4}

    (directory / SEGMENT_RUNS).unlink()
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["status"] == "incomplete"
    assert entry["tables"]["segment_runs"] == {"status": "missing", "reason": "file_missing"}

    marker = directory / "manifest.json"
    manifest = json.loads(marker.read_bytes())
    del manifest["files"][SEGMENT_RUNS]
    marker.write_text(json.dumps(manifest), encoding="utf-8")
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["reason"] == "invalid_manifest"


def test_v6_override_reads_days_without_prediction_samples(tmp_path: Path) -> None:
    clean_day(tmp_path, DAY, version=6)
    store = Store(tmp_path.as_posix(), cleaning_version=6)
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["status"] == "present"
    assert entry["tables"]["prediction_samples"] == {"status": "missing"}


@pytest.mark.parametrize("version", [9, 10])
def test_prediction_samples_are_required_and_report_their_rows(
    tmp_path: Path, version: int
) -> None:
    directory = clean_day(tmp_path, DAY, version=version, alerts="tracked")
    store = Store(tmp_path.as_posix(), cleaning_version=version)
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["status"] == "present"
    assert entry["tables"]["prediction_samples"] == {"status": "present", "rows": 7}
    assert entry["tables"]["alerts"] == {"status": "present", "rows": ROWS[ALERTS]}

    (directory / PREDICTION_SAMPLES).unlink()
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["status"] == "incomplete"
    assert entry["tables"]["prediction_samples"] == {"status": "missing", "reason": "file_missing"}

    marker = directory / "manifest.json"
    manifest = json.loads(marker.read_bytes())
    del manifest["files"][PREDICTION_SAMPLES]
    marker.write_text(json.dumps(manifest), encoding="utf-8")
    [entry] = data_health(store, "stm", DAY, DAY)["days"]
    assert entry["status"] == "missing"
    assert entry["reason"] == "invalid_manifest"


@pytest.mark.parametrize(
    "reason", ["no_raw_captures", "no_schedule_edition", "schedule_archive_unreadable"]
)
def test_unmeasured_receipt_is_settled(tmp_path: Path, reason: str) -> None:
    unmeasured_receipt(tmp_path, DAY, reason)
    [entry] = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)["days"]
    assert entry["status"] == "not_measured"
    assert entry["reason"] == reason
    assert entry["cleaning_version"] == "12"
    assert entry["built_at_utc"] == f"{DAY}T06:30:00+00:00"
    assert set(entry["tables"]) == set(TABLE_NAMES)
    assert {table["status"] for table in entry["tables"].values()} == {"not_measured"}
    missing = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY + timedelta(days=1))["days"]
    assert [day["status"] for day in missing] == ["not_measured", "missing"]
    assert missing[1]["reason"] == "no_manifest"


@pytest.mark.parametrize("reason", ["no_raw_captures", "no_schedule_edition"])
def test_unmeasured_receipt_with_files_is_invalid(tmp_path: Path, reason: str) -> None:
    directory = unmeasured_receipt(tmp_path, DAY, reason)
    manifest = json.loads((directory / "manifest.json").read_bytes())
    manifest["files"] = {}
    (directory / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    [entry] = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)["days"]
    assert entry["status"] == "missing"
    assert entry["reason"] == "invalid_manifest"


def test_no_manifest_is_a_missing_day(tmp_path: Path) -> None:
    result = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)
    [entry] = result["days"]
    assert entry["status"] == "missing"
    assert entry["reason"] == "no_manifest"
    assert entry["cleaning_version"] == "12"
    assert entry["built_at_utc"] is None
    assert set(entry["tables"]) == set(TABLE_NAMES)
    assert {table["status"] for table in entry["tables"].values()} == {"missing"}


@pytest.mark.parametrize("damage", ["json", "service_date"])
def test_invalid_manifest_is_a_missing_day(tmp_path: Path, damage: str) -> None:
    directory = clean_day(tmp_path, DAY)
    marker = directory / "manifest.json"
    if damage == "json":
        marker.write_bytes(b"{")
    else:
        manifest = json.loads(marker.read_bytes())
        manifest["service_date"] = (DAY - timedelta(days=1)).isoformat()
        marker.write_text(json.dumps(manifest), encoding="utf-8")
    [entry] = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)["days"]
    assert entry["status"] == "missing"
    assert entry["reason"] == "invalid_manifest"
    assert {table["status"] for table in entry["tables"].values()} == {"missing"}


def test_untracked_alerts_are_reported_without_a_file(tmp_path: Path) -> None:
    clean_day(tmp_path, DAY, alerts="not_tracked")
    [entry] = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)["days"]
    assert entry["status"] == "present"
    assert entry["tables"]["alerts"] == {"status": "not_tracked"}
    assert entry["tables"]["stop_events"] == {"status": "present", "rows": 3}


@pytest.mark.parametrize("damage", ["deleted", "size"])
def test_a_damaged_listed_file_makes_the_day_incomplete(tmp_path: Path, damage: str) -> None:
    directory = clean_day(tmp_path, DAY)
    if damage == "deleted":
        (directory / TRIP_DAYS).unlink()
    else:
        (directory / STOP_EVENTS).write_bytes(b"x")
    [entry] = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY)["days"]
    assert entry["status"] == "incomplete"
    assert entry["tables"]["scheduled_stop_times"]["status"] == "present"
    if damage == "deleted":
        assert entry["tables"]["trip_days"] == {"status": "missing", "reason": "file_missing"}
        assert entry["tables"]["stop_events"]["status"] == "present"
    else:
        assert entry["tables"]["stop_events"] == {
            "status": "missing",
            "reason": "size_mismatch",
        }
        assert entry["tables"]["trip_days"]["status"] == "present"


def test_a_range_with_a_gap_lists_each_day(tmp_path: Path) -> None:
    clean_day(tmp_path, DAY)
    clean_day(tmp_path, DAY + timedelta(days=2))
    days = data_health(Store(tmp_path.as_posix()), "stm", DAY, DAY + timedelta(days=2))["days"]
    assert [entry["service_date"] for entry in days] == [
        (DAY + timedelta(days=offset)).isoformat() for offset in range(3)
    ]
    assert [entry["status"] for entry in days] == ["present", "missing", "present"]
    assert days[1]["reason"] == "no_manifest"
    assert days[2]["tables"]["stop_events"]["status"] == "present"


def test_the_range_is_limited_to_400_days(tmp_path: Path) -> None:
    clean_day(tmp_path, DAY)
    store = Store(tmp_path.as_posix())
    days = data_health(store, "stm", DAY, DAY + timedelta(days=MAX_DAYS - 1))["days"]
    assert len(days) == MAX_DAYS
    with pytest.raises(ValueError, match="at most 400 days"):
        data_health(store, "stm", DAY, DAY + timedelta(days=MAX_DAYS))
    with pytest.raises(ValueError, match="ordered service date range"):
        data_health(store, "stm", DAY + timedelta(days=1), DAY)


@pytest.mark.parametrize("city", ["", "STM", "../stm", "stm/east"])
def test_an_invalid_city_is_rejected(tmp_path: Path, city: str) -> None:
    with pytest.raises(ValueError, match="invalid city"):
        data_health(Store(tmp_path.as_posix()), city, DAY, DAY)


async def get(
    app: Engine, path: str, query_string: str = ""
) -> tuple[int, dict[bytes, bytes], bytes]:
    scope = cast(
        HTTPScope,
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "query_string": query_string.encode(),
            "headers": [],
        },
    )
    messages: list[ASGISendEvent] = []

    async def receive() -> Never:
        await asyncio.Event().wait()
        raise AssertionError("the test client does not disconnect")

    async def send(message: ASGISendEvent) -> None:
        messages.append(message)

    await app(scope, receive, send)
    start, body = messages
    assert start["type"] == "http.response.start" and body["type"] == "http.response.body"
    return start["status"], dict(start["headers"]), body.get("body", b"")


def test_route_returns_json_and_rejects_bad_parameters(tmp_path: Path) -> None:
    clean_day(tmp_path, DAY)
    app = Engine(Store(tmp_path.as_posix()), concurrency=1, queue_size=1, queue_wait_ms=50)
    params = urlencode({"city": "stm", "from": DAY, "to": DAY})

    async def run() -> None:
        status, headers, body = await get(app, "/data-health", params)
        assert status == 200
        assert headers[b"content-type"] == b"application/json"
        payload = json.loads(body)
        assert payload["cleaning_version"] == "12"
        assert payload["days"][0]["status"] == "present"
        for query in (
            params + "&format=csv",
            urlencode({"city": "STM", "from": DAY, "to": DAY}),
            urlencode({"city": "stm", "from": DAY}),
            urlencode({"city": "stm", "from": DAY, "to": DAY - timedelta(days=1)}),
            urlencode({"city": "stm", "from": DAY, "to": DAY + timedelta(days=MAX_DAYS)}),
            urlencode({"city": "stm", "from": "20261119", "to": DAY}),
        ):
            status, _, body = await get(app, "/data-health", query)
            assert status == 400
            assert json.loads(body)["message"]

    asyncio.run(run())


def test_partial_results_env_sizing_bounds_and_healthz_stats(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_CLEAN_ROOT", str(tmp_path))
    monkeypatch.delenv("ENGINE_PARTIALS_MAX_MIB", raising=False)
    monkeypatch.delenv("ENGINE_PARTIALS_MAX_ENTRIES", raising=False)

    default_store = Store.from_env().with_default_partial_results()
    assert default_store.partial_results is not None
    assert default_store.partial_results.stats() == {
        "hits": 0,
        "misses": 0,
        "evictions": 0,
        "entries": 0,
        "bytes": 0,
        "max_bytes": DEFAULT_PARTIALS_MAX_BYTES,
        "max_entries": DEFAULT_PARTIALS_MAX_ENTRIES,
    }

    # Setting either bound to 0 disables partial caching cleanly.
    for var in ("ENGINE_PARTIALS_MAX_MIB", "ENGINE_PARTIALS_MAX_ENTRIES"):
        monkeypatch.setenv("ENGINE_PARTIALS_MAX_MIB", "64")
        monkeypatch.setenv("ENGINE_PARTIALS_MAX_ENTRIES", "128")
        monkeypatch.setenv(var, "0")
        disabled = Store.from_env().with_default_partial_results()
        assert disabled.partial_results is None
        assert not disabled.can_cache_partials
        disabled_app = Engine(disabled, concurrency=1, queue_size=1, queue_wait_ms=50)
        status, _, body = asyncio.run(get(disabled_app, "/healthz"))
        assert status == 200
        health_payload = json.loads(body)
        assert isinstance(health_payload["boot_id"], str)
        assert health_payload["partials"] is None

    # Negative values fail closed.
    for var in ("ENGINE_PARTIALS_MAX_MIB", "ENGINE_PARTIALS_MAX_ENTRIES"):
        monkeypatch.setenv("ENGINE_PARTIALS_MAX_MIB", "64")
        monkeypatch.setenv("ENGINE_PARTIALS_MAX_ENTRIES", "128")
        monkeypatch.setenv(var, "-1")
        with pytest.raises(ValueError, match="at least 0"):
            Store.from_env()
    with pytest.raises(ValueError, match="nonnegative"):
        PartialResults(max_bytes=-1)
    with pytest.raises(ValueError, match="nonnegative"):
        PartialResults(max_entries=-1)

    # Configured bounds and hits/misses/evictions surface in /healthz.
    tick = 0.0
    cache = PartialResults(max_bytes=1024 * 1024, max_entries=2, ttl_s=10.0, clock=lambda: tick)
    monkeypatch.setenv("ENGINE_PARTIALS_MAX_MIB", "1")
    monkeypatch.setenv("ENGINE_PARTIALS_MAX_ENTRIES", "2")
    sized_store = Store.from_env().with_default_partial_results()
    assert sized_store.partial_results is not None
    assert sized_store.partial_results.stats()["max_bytes"] == 1024 * 1024
    assert sized_store.partial_results.stats()["max_entries"] == 2

    app = Engine(
        Store(tmp_path.as_posix(), partial_results=cache),
        concurrency=1,
        queue_size=1,
        queue_wait_ms=50,
    )
    assert cache.read_or_compute(("stm", "2026-11-19"), lambda: {"rows": 10}) == {"rows": 10}
    assert cache.read_or_compute(("stm", "2026-11-19"), lambda: {"rows": 99}) == {"rows": 10}
    assert cache.read_or_compute(("stm", "2026-11-20"), lambda: {"rows": 20}) == {"rows": 20}
    # Third distinct key evicts the LRU entry under max_entries=2.
    assert cache.read_or_compute(("stm", "2026-11-21"), lambda: {"rows": 30}) == {"rows": 30}
    assert cache.get(("stm", "2026-11-19")) is None
    # Advance past TTL so the remaining hit entry expires as a miss.
    tick = 11.0
    assert cache.get(("stm", "2026-11-21")) is None

    status, _, body = asyncio.run(get(app, "/healthz"))
    assert status == 200
    reported = json.loads(body)
    assert reported["boot_id"] == app.boot_id
    assert reported["partials"] == {
        "hits": 1,
        "misses": 5,
        "evictions": 1,
        "entries": 1,
        "bytes": cache.stats()["bytes"],
        "max_bytes": 1024 * 1024,
        "max_entries": 2,
    }
    assert reported["partials"]["bytes"] > 0
