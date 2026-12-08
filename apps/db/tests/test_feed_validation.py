"""The feed audit reduces real validator reports honestly and never invents a clean result."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import pytest
import yaml
from google.transit.gtfs_realtime_pb2 import FeedMessage
from typer.testing import CliRunner

from transit_ops import feed_validation
from transit_ops.clean_day_inputs import declaration_for
from transit_ops.cli import app
from transit_ops.feed_validation import (
    FeedValidationError,
    ValidationRun,
    ValidatorTools,
    audit_city,
    country_for_timezone,
    publish_validation,
    resolve_tools,
    run_feed_validation,
    schedule_findings,
)
from transit_ops.ingestion.common import (
    build_realtime_object_storage_path,
    build_static_object_storage_path,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.raw_spool import RawSpool, feed_kinds
from transit_ops.s3 import ObjectStorageError

FIXTURES = Path(__file__).parent / "fixtures" / "feed_validation"
PROVIDER = Path(__file__).parent / "fixtures" / "providers" / "fixture_city.yaml"
CITY = "fixture_city"
DAY = date(2026, 6, 1)
NOW = datetime(2026, 6, 1, 13, 30, tzinfo=UTC)
REALTIME = ("trip_updates", "vehicle_positions", "service_alerts")
SCHEDULE_JAR = "gtfs-validator-9.0.1-cli.jar"
REALTIME_JAR = "gtfs-realtime-validator-lib-7041fa3f.jar"


def _declaration(tmp_path: Path, feeds: list[dict] | None = None, **every_seconds: int):
    payload = yaml.safe_load(PROVIDER.read_text(encoding="utf-8"))
    if feeds is not None:
        payload["feeds"] = feeds
    for feed in payload["feeds"]:
        if feed["family"] in every_seconds:
            feed["every_seconds"] = every_seconds[feed["family"]]
    folder = tmp_path / "providers"
    folder.mkdir(exist_ok=True)
    (folder / f"{CITY}.yaml").write_text(yaml.safe_dump(payload), encoding="utf-8")
    return declaration_for(CITY, directory=folder)


def _gtfs(route: str = "R1", start: str = "20260501", end: str = "20260731") -> bytes:
    data = BytesIO()
    with ZipFile(data, "w") as archive:
        archive.writestr("agency.txt", "agency_name,agency_url,agency_timezone\nX,https://x,UTC\n")
        archive.writestr("routes.txt", f"route_id,route_short_name,route_type\n{route},1,3\n")
        archive.writestr("trips.txt", f"route_id,service_id,trip_id\n{route},s{route},t{route}\n")
        archive.writestr(
            "stops.txt", f"stop_id,stop_name,stop_lat,stop_lon\na{route},A,49.9,-97.1\n"
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            f"t{route},1,a{route},09:00:00,09:00:00\n",
        )
        archive.writestr(
            "calendar.txt",
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,"
            f"start_date,end_date\ns{route},1,1,1,1,1,1,1,{start},{end}\n",
        )
    return data.getvalue()


def _raw(tmp_path: Path) -> LocalBronzeStorage:
    root = tmp_path / "raw"
    root.mkdir(exist_ok=True)
    return LocalBronzeStorage("local", root)


def _store_schedule(
    raw: LocalBronzeStorage,
    payload: bytes,
    *,
    endpoint: str = "static_schedule",
    at: datetime = datetime(2026, 5, 20, 9, tzinfo=UTC),
) -> str:
    digest = sha256(payload).hexdigest()
    key = build_static_object_storage_path(CITY, endpoint, at, "https://example.org/g.zip", digest)
    target = raw.root / key
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)
    return digest


def _feed(at: datetime) -> bytes:
    message = FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = int(at.timestamp())
    return message.SerializeToString()


def _poll_times(count: int = 3, spacing: int = 30, end: datetime = NOW) -> list[datetime]:
    return [end - timedelta(seconds=spacing * (count - index)) for index in range(count)]


def _spool(tmp_path: Path, endpoints=REALTIME, times: list[datetime] | None = None) -> RawSpool:
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    for endpoint in endpoints:
        for at in times or _poll_times():
            payload = _feed(at - timedelta(seconds=5))
            key = build_realtime_object_storage_path(
                CITY, endpoint, at, sha256(payload).hexdigest()
            )
            spool.write_capture(key, payload)
            spool.record_poll(endpoint, at, "stored", name=key.rsplit("/", 1)[-1], entity_count=0)
    return spool


def _tools(tmp_path: Path, *, schedule: bool = True, realtime: bool = True) -> ValidatorTools:
    folder = tmp_path / "validators"
    folder.mkdir(exist_ok=True)
    for name in ("java", SCHEDULE_JAR, REALTIME_JAR):
        (folder / name).write_bytes(b"")
    return ValidatorTools(
        str(folder / "java"),
        folder / SCHEDULE_JAR if schedule else None,
        folder / REALTIME_JAR if realtime else None,
        max_heap_mb=512,
        timeout_seconds=30,
    )


class FakeJava:
    """Stands in for the two validator JARs, writing the reports they would write."""

    def __init__(self, *, refresh_rule: tuple[str, ...] = REALTIME, fail: object = None) -> None:
        self.refresh_rule = refresh_rule
        self.fail = fail
        self.schedule_calls: list[dict] = []
        self.realtime_calls: list[dict] = []

    def __call__(self, command, **options):
        assert options["timeout"] == 30 and options["check"] is False
        assert command[1:3] == ["-Xmx512m", "-jar"]
        if isinstance(self.fail, Exception):
            raise self.fail
        arguments = command[4:]
        if Path(command[3]).name == SCHEDULE_JAR:
            output = Path(arguments[arguments.index("-o") + 1])
            with ZipFile(arguments[arguments.index("-i") + 1]) as archive:
                routes = archive.read("routes.txt").decode()
            self.schedule_calls.append({"arguments": arguments, "routes": routes})
            if self.fail != "no_report":
                output.mkdir(exist_ok=True)
                for name in ("report.json", "system_errors.json"):
                    shutil.copy(FIXTURES / name, output / name)
        else:
            assert arguments[0] == "-gtfs" and Path(arguments[1]).is_file()
            folder = Path(arguments[arguments.index("-gtfsRealtimePath") + 1])
            polls = sorted(folder.iterdir())
            self.realtime_calls.append(
                {
                    "endpoint": folder.name,
                    "files": [path.name for path in polls],
                    "modified": [
                        datetime.fromtimestamp(path.stat().st_mtime, UTC) for path in polls
                    ],
                }
            )
            for index, path in enumerate(polls):
                source = (
                    "first-poll.pb.results.json" if index == 0 else "later-poll.pb.results.json"
                )
                results = json.loads((FIXTURES / source).read_text(encoding="utf-8"))
                if folder.name not in self.refresh_rule:
                    results = [
                        entry
                        for entry in results
                        if entry["errorMessage"]["validationRule"]["errorId"] != "W007"
                    ]
                path.with_name(path.name + ".results.json").write_text(
                    json.dumps(results), encoding="utf-8"
                )
        code = self.fail if isinstance(self.fail, int) else 0
        return subprocess.CompletedProcess(command, code, b"", b"Exception in thread main")


@pytest.fixture
def java(monkeypatch) -> FakeJava:
    fake = FakeJava()
    monkeypatch.setattr(feed_validation.subprocess, "run", fake)
    return fake


def _audit(tmp_path: Path, declaration, raw, *, spool: bool = True, **options) -> dict:
    return audit_city(
        declaration,
        DAY,
        options.pop("tools", None) or _tools(tmp_path),
        raw,
        "",
        spool_root=tmp_path / "spool" if spool else None,
        now=NOW,
        **options,
    )


def test_schedule_report_is_sorted_counted_and_bounded():
    counts, notices = schedule_findings(json.loads((FIXTURES / "report.json").read_bytes()))

    assert [
        (notice["severity"], notice["code"], notice["total_notices"]) for notice in notices
    ] == [
        ("ERROR", "decreasing_or_equal_stop_time_distance", 18),
        ("ERROR", "foreign_key_violation", 3),
        ("WARNING", "missing_recommended_field", 412),
        ("WARNING", "stop_too_far_from_shape", 37),
        ("INFO", "unknown_column", 2),
    ]
    assert counts == {
        "error_types": 2,
        "errors": 21,
        "warning_types": 2,
        "warnings": 449,
        "info_types": 1,
        "infos": 2,
    }
    by_code = {notice["code"]: notice for notice in notices}
    assert len(by_code["missing_recommended_field"]["samples"]) == 3
    long_value = by_code["foreign_key_violation"]["samples"][0]["fieldValue"]
    assert len(long_value) == 160 and long_value.endswith("…")
    assert by_code["foreign_key_violation"]["samples"][0]["csvRowNumber"] == 90211
    assert by_code["stop_too_far_from_shape"]["samples"][0]["match"] == "[49.9, -97.1]"
    assert by_code["unknown_column"]["rules_url"] == (
        "https://gtfs-validator.mobilitydata.org/rules.html#unknown_column-rule"
    )
    with pytest.raises(ValueError):
        schedule_findings({"notices": [{"code": "x", "severity": "FATAL", "totalNotices": 1}]})


def test_each_endpoint_is_validated_alone_and_only_its_newest_poll_is_counted(tmp_path, java):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    digest = _store_schedule(raw, _gtfs())
    _spool(tmp_path)

    document = _audit(tmp_path, declaration, raw)

    assert (document["schema_version"], document["city"]) == (1, CITY)
    assert (document["service_date"], document["country_code"]) == ("2026-06-01", "CA")
    assert document["audited_at_utc"] == "2026-06-01T13:30:00Z"
    schedule = document["schedule"]
    assert schedule["status"] == "ok" and schedule["error"] is None
    assert schedule["validator"] == {
        "name": "MobilityData GTFS Schedule Validator",
        "version": "9.0.1",
        "source_url": "https://github.com/MobilityData/gtfs-validator",
    }
    assert schedule["edition"] == {
        "effective_date": "2026-05-20",
        "captured_at_utc": "2026-05-20T09:00:00Z",
        "sha256": digest,
        "merged_parts": 1,
    }
    assert schedule["counts"]["errors"] == 21 and schedule["system_error_count"] == 0
    (call,) = java.schedule_calls
    assert call["arguments"][-2:] == ["--skip_validator_update", "-q"]
    assert ["-d", "2026-06-01"] == call["arguments"][4:6]
    assert ["-c", "CA"] == call["arguments"][6:8]

    # One run per endpoint, each in a folder holding only that endpoint's polls, in order.
    assert [call["endpoint"] for call in java.realtime_calls] == list(REALTIME)
    for call in java.realtime_calls:
        assert call["files"] == [
            "01-2026-06-01T13-28-30Z.pb",
            "02-2026-06-01T13-29-00Z.pb",
            "03-2026-06-01T13-29-30Z.pb",
        ]
        assert call["modified"] == _poll_times()

    realtime = document["realtime"]
    assert realtime["status"] == "ok" and realtime["validator"]["version"] == "7041fa3f"
    assert [record["endpoint"] for record in realtime["endpoints"]] == list(REALTIME)
    assert realtime["endpoints"][0] == {
        "endpoint": "trip_updates",
        "family": "trip_updates",
        "poll_count": 3,
        "polling_interval_seconds": 30,
        "latest_captured_at_utc": "2026-06-01T13:29:30Z",
        "latest_header_timestamp": "2026-06-01T13:29:25Z",
        "status": "ok",
        "error": None,
    }
    # Two trips fail E041 in each of three polls of three endpoints: counted once per endpoint.
    assert [(notice["code"], notice["total_occurrences"]) for notice in realtime["notices"]] == [
        ("E041", 6),
        ("W007", 3),
    ]
    trips = realtime["notices"][0]
    assert trips["endpoints"] == sorted(REALTIME) and trips["families"] == sorted(REALTIME)
    assert trips["samples"] == [
        "trip_id 1001 does not have any stop_time_updates",
        "trip_id 1002 does not have any stop_time_updates",
    ]
    assert trips["severity"] == "ERROR" and trips["capture_interval_note"] is False
    assert trips["rules_url"].endswith("/gtfs-realtime-validator/blob/master/RULES.md#E041")
    assert realtime["counts"] == {
        "error_types": 1,
        "errors": 6,
        "warning_types": 1,
        "warnings": 3,
    }


@pytest.mark.parametrize(
    ("reporting", "note"),
    [
        (("trip_updates", "service_alerts"), True),
        (("trip_updates", "vehicle_positions", "service_alerts"), False),
    ],
)
def test_refresh_warning_is_marked_when_only_our_slow_polling_explains_it(
    tmp_path, monkeypatch, reporting, note
):
    declaration = _declaration(tmp_path, trip_updates=60, vehicle_positions=30, alerts=300)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path)
    monkeypatch.setattr(feed_validation.subprocess, "run", FakeJava(refresh_rule=reporting))

    realtime = _audit(tmp_path, declaration, raw)["realtime"]

    refresh = next(notice for notice in realtime["notices"] if notice["code"] == "W007")
    assert refresh["endpoints"] == sorted(reporting)
    assert refresh["capture_interval_note"] is note
    assert {r["endpoint"]: r["polling_interval_seconds"] for r in realtime["endpoints"]} == {
        "trip_updates": 60,
        "vehicle_positions": 30,
        "service_alerts": 300,
    }


def test_split_schedule_endpoints_are_validated_as_one_merged_archive(tmp_path, java):
    declaration = _declaration(
        tmp_path,
        [
            {"family": "schedule", "endpoint": "bus", "url": "https://example.org/bus.zip"},
            {"family": "schedule", "endpoint": "rail", "url": "https://example.org/rail.zip"},
            {"family": "vehicle_positions", "url": "https://example.org/vp.pb"},
        ],
    )
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs("BUS"), endpoint="static_schedule_bus")
    _store_schedule(raw, _gtfs("RAIL"), endpoint="static_schedule_rail")
    _spool(tmp_path, ("vehicle_positions",))

    document = _audit(tmp_path, declaration, raw)

    assert document["schedule"]["edition"]["merged_parts"] == 2
    assert "BUS,1,3" in java.schedule_calls[0]["routes"]
    assert "RAIL,1,3" in java.schedule_calls[0]["routes"]
    assert document["realtime"]["status"] == "ok"


def test_missing_java_or_validator_stops_the_run(tmp_path, monkeypatch):
    tools = _tools(tmp_path)
    present = {
        "TRANSIT_VALIDATOR_JAVA": tools.java,
        "TRANSIT_GTFS_VALIDATOR_JAR": str(tools.schedule_jar),
        "TRANSIT_GTFS_RT_VALIDATOR_JAR": str(tools.realtime_jar),
    }
    assert resolve_tools(environ=present).realtime_jar == tools.realtime_jar

    monkeypatch.setattr(feed_validation.shutil, "which", lambda name: None)
    with pytest.raises(FeedValidationError, match="Java runtime not found"):
        resolve_tools(environ={**present, "TRANSIT_VALIDATOR_JAVA": ""})
    with pytest.raises(FeedValidationError, match="Java runtime is not a readable file"):
        resolve_tools(environ={**present, "TRANSIT_VALIDATOR_JAVA": str(tmp_path / "absent")})
    without_realtime = {**present, "TRANSIT_GTFS_RT_VALIDATOR_JAR": ""}
    with pytest.raises(FeedValidationError, match="TRANSIT_GTFS_RT_VALIDATOR_JAR is not set"):
        resolve_tools(environ=without_realtime)
    with pytest.raises(FeedValidationError, match="TRANSIT_GTFS_VALIDATOR_JAR is not a readable"):
        resolve_tools(environ={**present, "TRANSIT_GTFS_VALIDATOR_JAR": str(tmp_path / "no.jar")})
    # Only an explicit skip lets a run go on without one of the validators.
    assert resolve_tools(skip_realtime=True, environ=without_realtime).realtime_jar is None
    with pytest.raises(FeedValidationError, match="Nothing to validate"):
        resolve_tools(skip_schedule=True, skip_realtime=True, environ=present)


def test_cli_without_java_fails_and_publishes_nothing(tmp_path, monkeypatch):
    for name in (
        "TRANSIT_VALIDATOR_JAVA",
        "TRANSIT_GTFS_VALIDATOR_JAR",
        "TRANSIT_GTFS_RT_VALIDATOR_JAR",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(feed_validation.shutil, "which", lambda name: None)
    monkeypatch.setattr(
        feed_validation.subprocess, "run", lambda *a, **k: pytest.fail("validator ran")
    )
    out = tmp_path / "clean"
    arguments = ["validate-feeds", "--source", str(_raw(tmp_path).root), "--dest", str(out)]

    result = CliRunner().invoke(app, [*arguments, "--city", "stm"])

    assert result.exit_code == 1
    assert "Java runtime not found" in result.output
    assert not out.exists()
    assert CliRunner().invoke(app, arguments).exit_code == 2
    assert CliRunner().invoke(app, [*arguments, "--city", "stm", "--dry-run"]).exit_code == 2


@pytest.mark.parametrize(
    ("fail", "error"),
    [
        (subprocess.TimeoutExpired("java", 30), "validator_timeout"),
        (1, "validator_exit_1"),
        (OSError("no exec"), "validator_not_started"),
    ],
)
def test_a_validator_that_does_not_finish_is_failed_without_counts(
    tmp_path, monkeypatch, fail, error
):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path)
    monkeypatch.setattr(feed_validation.subprocess, "run", FakeJava(fail=fail))

    document = _audit(tmp_path, declaration, raw)

    for section in (document["schedule"], document["realtime"]):
        assert section["status"] == "failed"
        assert section["counts"] is None and section["notices"] == []
    assert document["schedule"]["error"] == error
    assert document["schedule"]["system_error_count"] is None
    assert document["realtime"]["error"] == error
    assert {record["error"] for record in document["realtime"]["endpoints"]} == {error}
    assert {record["status"] for record in document["realtime"]["endpoints"]} == {"failed"}


def test_a_run_without_a_report_is_failed(tmp_path, monkeypatch):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    monkeypatch.setattr(feed_validation.subprocess, "run", FakeJava(fail="no_report"))

    schedule = _audit(tmp_path, declaration, raw, spool=False)["schedule"]

    assert (schedule["status"], schedule["error"], schedule["counts"]) == (
        "failed",
        "report_missing",
        None,
    )


def test_missing_inputs_are_unavailable_never_clean(tmp_path, java):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)

    without_schedule = _audit(tmp_path, declaration, raw)

    assert without_schedule["schedule"]["status"] == "unavailable"
    assert without_schedule["schedule"]["error"] == "no_schedule_edition"
    assert without_schedule["schedule"]["edition"] is None
    assert without_schedule["realtime"]["error"] == "no_schedule_edition"
    assert not java.schedule_calls and not java.realtime_calls

    _store_schedule(raw, _gtfs())
    # Polls from two days ago say nothing about today's feed.
    _spool(tmp_path, ("trip_updates",), _poll_times(end=NOW - timedelta(days=2)))
    stale = _audit(tmp_path, declaration, raw)["realtime"]

    assert (stale["status"], stale["counts"], stale["error"]) == (
        "unavailable",
        None,
        "no_recent_polls",
    )
    assert {record["status"] for record in stale["endpoints"]} == {"unavailable"}
    assert {record["poll_count"] for record in stale["endpoints"]} == {0}
    assert not java.realtime_calls

    skipped = _audit(tmp_path, declaration, raw, tools=_tools(tmp_path, realtime=False))
    assert (skipped["realtime"]["status"], skipped["realtime"]["error"]) == (
        "unavailable",
        "skipped",
    )
    assert skipped["schedule"]["status"] == "ok"


def test_polls_come_from_raw_storage_when_the_spool_has_none(tmp_path, java):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    packed = _poll_times(end=datetime(2026, 6, 1, 12, 59, tzinfo=UTC))
    spool = _spool(tmp_path, ("vehicle_positions",), packed)
    shipped, failed = spool.flush(raw, feed_kinds(declaration), before=NOW)
    assert shipped and not failed

    realtime = _audit(tmp_path, declaration, raw, spool=False)["realtime"]

    by_endpoint = {record["endpoint"]: record for record in realtime["endpoints"]}
    assert by_endpoint["vehicle_positions"]["status"] == "ok"
    assert by_endpoint["vehicle_positions"]["poll_count"] == 3
    assert by_endpoint["vehicle_positions"]["latest_captured_at_utc"] == "2026-06-01T12:58:30Z"
    assert by_endpoint["trip_updates"]["status"] == "unavailable"
    assert realtime["status"] == "ok"
    assert [call["endpoint"] for call in java.realtime_calls] == ["vehicle_positions"]


def test_a_reaudit_replaces_the_dated_document_and_latest(tmp_path):
    clean = LocalBronzeStorage("local", tmp_path / "clean")
    first = {"city": CITY, "service_date": "2026-06-01", "audited_at_utc": "2026-06-01T13:30:00Z"}
    second = {**first, "audited_at_utc": "2026-06-01T15:00:00Z"}
    next_day = {**first, "service_date": "2026-06-02"}

    for document in (first, second, next_day):
        publish_validation(clean, "p/", document)

    folder = clean.root / "p" / "validation" / "v1" / CITY
    assert sorted(path.name for path in folder.iterdir()) == [
        "2026-06-01.json",
        "2026-06-02.json",
        "latest.json",
    ]
    assert json.loads((folder / "2026-06-01.json").read_bytes()) == second
    assert json.loads((folder / "latest.json").read_bytes()) == next_day


def test_the_run_continues_past_a_failed_city_and_reports_it(tmp_path, monkeypatch, java):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path)
    tools = _tools(tmp_path)
    monkeypatch.setenv("TRANSIT_VALIDATOR_JAVA", tools.java)
    monkeypatch.setenv("TRANSIT_GTFS_VALIDATOR_JAR", str(tools.schedule_jar))
    monkeypatch.setenv("TRANSIT_GTFS_RT_VALIDATOR_JAR", str(tools.realtime_jar))

    def declared(city: str):
        if city != CITY:
            raise ValueError(f"Unknown provider: {city}")
        return declaration

    monkeypatch.setattr(feed_validation, "declaration_for", declared)
    lines: list[str] = []

    run = run_feed_validation(
        ["missing_city", CITY],
        source=str(raw.root),
        dest=str(tmp_path / "clean"),
        day="2026-06-01",
        spool_root=tmp_path / "spool",
        timeout_seconds=30,
        max_heap_mb=512,
        echo=lines.append,
    )

    assert run == ValidationRun(
        completed=(CITY,),
        partial=(),
        not_completed=(),
        run_errors=("missing_city",),
    )
    assert lines[0].startswith("missing_city: audit failed")
    assert lines[1].startswith(
        f"{CITY} 2026-06-01: completed; schedule ok (21 errors, 449 warnings)"
    )
    assert (
        lines[2]
        == f"Summary: 1 completed ({CITY}), 0 partly, 0 not completed, 1 run failed (missing_city)"
    )
    published = tmp_path / "clean" / "validation" / "v1" / CITY
    assert json.loads((published / "latest.json").read_bytes())["schedule"]["status"] == "ok"
    assert (published / "2026-06-01.json").read_bytes() == (published / "latest.json").read_bytes()

    # A validator failure is published as failed and recorded in not_completed, not run_errors.
    monkeypatch.setattr(feed_validation.subprocess, "run", FakeJava(fail=3))
    assert run_feed_validation(
        [CITY],
        source=str(raw.root),
        dest=str(tmp_path / "clean"),
        day="2026-06-01",
        spool_root=tmp_path / "spool",
        timeout_seconds=30,
        max_heap_mb=512,
        echo=lines.append,
    ) == ValidationRun(
        completed=(),
        partial=(),
        not_completed=(CITY,),
        run_errors=(),
    )
    assert json.loads((published / "latest.json").read_bytes())["schedule"] == {
        "status": "failed",
        "validator": {
            "name": "MobilityData GTFS Schedule Validator",
            "version": "9.0.1",
            "source_url": "https://github.com/MobilityData/gtfs-validator",
        },
        "counts": None,
        "notices": [],
        "error": "validator_exit_3",
        "edition": json.loads((published / "latest.json").read_bytes())["schedule"]["edition"],
        "system_error_count": None,
    }


def test_country_comes_from_the_declared_timezone():
    assert country_for_timezone("America/Toronto") == "CA"
    # An alias of another zone is resolved through the tz database links.
    assert country_for_timezone("America/Thunder_Bay") == "CA"
    assert country_for_timezone("Europe/Paris") == "FR"
    assert country_for_timezone("Nowhere/Unknown") is None


def test_notice_codes_reject_blank_and_escape_rules_url():
    with pytest.raises(ValueError, match="unreadable notice"):
        feed_validation.schedule_findings(
            {"notices": [{"code": "   ", "severity": "ERROR", "totalNotices": 1}]}
        )
    _, sched_notices = feed_validation.schedule_findings(
        {"notices": [{"code": "bad code/x#y", "severity": "WARNING", "totalNotices": 2}]}
    )
    assert sched_notices[0]["rules_url"].endswith("#bad%20code%2Fx%23y-rule")

    with pytest.raises(ValueError, match="unreadable rule"):
        feed_validation.realtime_findings(
            [
                {
                    "errorMessage": {
                        "validationRule": {"errorId": "", "severity": "ERROR", "title": "t"}
                    },
                    "occurrenceList": [{"prefix": "p"}],
                }
            ]
        )
    rt_findings = feed_validation.realtime_findings(
        [
            {
                "errorMessage": {
                    "validationRule": {
                        "errorId": "E001/foo?bar",
                        "severity": "ERROR",
                        "title": "t",
                    }
                },
                "occurrenceList": [{"prefix": "trip_id 1"}],
            }
        ]
    )
    merged = feed_validation.merge_findings(
        [(feed_validation.RealtimeEndpoint("trip_updates", "trip_updates", 30), rt_findings)]
    )
    assert merged[0]["rules_url"].endswith("#E001%2Ffoo%3Fbar")


def test_invalid_schedule_edition_marks_realtime_failed_even_when_schedule_skipped(
    tmp_path, monkeypatch, java
):
    from dataclasses import replace

    from transit_ops.providers.schedule import InvalidScheduleEdition

    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    rt_only = replace(_tools(tmp_path), schedule_jar=None)

    def broken(*_args, **_kwargs):
        raise InvalidScheduleEdition("bad archive", reason="checksum_mismatch")

    monkeypatch.setattr(feed_validation, "stage_schedule", broken)
    doc = feed_validation.audit_city(
        declaration,
        date(2026, 6, 1),
        rt_only,
        raw,
        "",
        now=NOW,
    )
    assert doc["schedule"]["status"] == "unavailable"
    assert doc["realtime"]["status"] == "failed"
    assert doc["realtime"]["error"] == "schedule_archive_checksum_mismatch"
    assert feed_validation._city_outcome(doc) == "not_completed"


_STANDIN_SCRIPT = """\
import json
import shutil
import sys
import time
from pathlib import Path
from zipfile import ZipFile

config = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
log_path = Path(sys.argv[2])
fixtures = Path(sys.argv[3])
args = sys.argv[4:]

heap_arg = args[0]
assert heap_arg.startswith("-Xmx") and heap_arg.endswith("m"), heap_arg
heap_mb = int(heap_arg[4:-1])
jar_path = Path(args[2])
val_args = args[3:]

if "-i" in val_args:
    target = "schedule"
    schedule_path = Path(val_args[val_args.index("-i") + 1])
    output_dir = Path(val_args[val_args.index("-o") + 1])
    workdir = schedule_path.parent
    rt_folder = None
else:
    schedule_path = Path(val_args[val_args.index("-gtfs") + 1])
    rt_folder = Path(val_args[val_args.index("-gtfsRealtimePath") + 1])
    target = rt_folder.name
    output_dir = None
    workdir = schedule_path.parent

with ZipFile(schedule_path) as archive:
    route_id = archive.read("routes.txt").decode("utf-8").splitlines()[1].split(",")[0]

with log_path.open("a", encoding="utf-8") as handle:
    handle.write(
        json.dumps(
            {
                "route": route_id,
                "target": target,
                "heap_mb": heap_mb,
                "jar": jar_path.name,
            }
        )
        + "\\n"
    )

rule = (
    config.get(f"{route_id}:{target}")
    or config.get(target)
    or config.get("default")
    or {"action": "ok"}
)
action = rule["action"]

if action == "sleep":
    time.sleep(rule.get("seconds", 2.5))
    sys.exit(0)

if action == "oom_below" and heap_mb < rule["min_heap_mb"]:
    if rule.get("write_partial"):
        if output_dir is not None:
            output_dir.mkdir(exist_ok=True)
            (output_dir / "report.json").write_text("{broken", encoding="utf-8")
        elif rt_folder is not None:
            for poll in sorted(rt_folder.glob("*.pb")):
                poll.with_name(poll.name + ".results.json").write_text(
                    "{broken", encoding="utf-8"
                )
    sys.stderr.write(
        'Exception in thread "main" java.lang.OutOfMemoryError: Java heap space\\n'
        "\\tat org.example.Validator.run(Validator.java:42)\\n"
    )
    sys.exit(1)

if action == "exit":
    message = rule.get("stderr", "").replace("{workdir}", str(workdir))
    sys.stderr.write(message)
    sys.exit(rule.get("code", 1))

if target == "schedule":
    assert output_dir is not None
    output_dir.mkdir(exist_ok=True)
    for name in ("report.json", "system_errors.json"):
        shutil.copy(fixtures / name, output_dir / name)
else:
    assert rt_folder is not None
    polls = sorted(rt_folder.glob("*.pb"))
    for index, poll in enumerate(polls):
        source = "first-poll.pb.results.json" if index == 0 else "later-poll.pb.results.json"
        shutil.copy(fixtures / source, poll.with_name(poll.name + ".results.json"))
sys.exit(0)
"""


def _standin_tools(
    tmp_path: Path,
    rules: dict[str, dict],
    *,
    max_heap_mb: int = 2048,
    timeout_seconds: int = 10,
    schedule: bool = True,
    realtime: bool = True,
) -> tuple[ValidatorTools, Path]:
    """Create a real stand-in executable driven through subprocess.run."""
    folder = tmp_path / "standin"
    folder.mkdir(parents=True, exist_ok=True)
    script = folder / "validator.py"
    script.write_text(_STANDIN_SCRIPT, encoding="utf-8")
    rules_path = folder / "rules.json"
    rules_path.write_text(json.dumps(rules), encoding="utf-8")
    log_path = folder / "calls.jsonl"
    log_path.write_text("", encoding="utf-8")
    if os.name == "nt":
        launcher = folder / "java.cmd"
        launcher.write_text(
            f'@echo off\r\n"{sys.executable}" "{script}" '
            f'"{rules_path}" "{log_path}" "{FIXTURES}" %*\r\n',
            encoding="utf-8",
        )
    else:
        launcher = folder / "java"
        launcher.write_text(
            f"#!{sys.executable}\n"
            "import subprocess, sys\n"
            f"raise SystemExit(subprocess.call([sys.executable, {str(script)!r}, "
            f"{str(rules_path)!r}, {str(log_path)!r}, {str(FIXTURES)!r}, *sys.argv[1:]]))\n",
            encoding="utf-8",
        )
        launcher.chmod(0o755)
    for name in (SCHEDULE_JAR, REALTIME_JAR):
        (folder / name).write_bytes(b"")
    tools = ValidatorTools(
        str(launcher),
        folder / SCHEDULE_JAR if schedule else None,
        folder / REALTIME_JAR if realtime else None,
        max_heap_mb=max_heap_mb,
        timeout_seconds=timeout_seconds,
    )
    return tools, log_path


def _read_calls(log_path: Path) -> list[dict]:
    return [
        json.loads(line)
        for line in log_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _city_declaration(tmp_path: Path, city: str) -> object:
    payload = yaml.safe_load(PROVIDER.read_text(encoding="utf-8"))
    payload["id"] = city
    folder = tmp_path / "providers"
    folder.mkdir(exist_ok=True)
    (folder / f"{city}.yaml").write_text(yaml.safe_dump(payload), encoding="utf-8")
    return declaration_for(city, directory=folder)


def _store_city_inputs(
    tmp_path: Path, raw: LocalBronzeStorage, city: str, route: str
) -> None:
    payload = _gtfs(route)
    digest = sha256(payload).hexdigest()
    key = build_static_object_storage_path(
        city,
        "static_schedule",
        datetime(2026, 5, 20, 9, tzinfo=UTC),
        "https://example.org/g.zip",
        digest,
    )
    target = raw.root / key
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)
    spool = RawSpool(tmp_path / "spool", city, max_bytes=1 << 30)
    recent_end = datetime.now(UTC) - timedelta(minutes=1)
    for endpoint in REALTIME:
        for at in _poll_times(end=recent_end):
            rt_payload = _feed(at - timedelta(seconds=5))
            rt_key = build_realtime_object_storage_path(
                city, endpoint, at, sha256(rt_payload).hexdigest()
            )
            spool.write_capture(rt_key, rt_payload)
            spool.record_poll(
                endpoint, at, "stored", name=rt_key.rsplit("/", 1)[-1], entity_count=0
            )


def test_standin_oom_retries_once_at_ceiling_and_clears_partial_output(tmp_path):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path, ("trip_updates",))
    tools, log_path = _standin_tools(
        tmp_path,
        {
            "schedule": {"action": "oom_below", "min_heap_mb": 6144, "write_partial": True},
            "trip_updates": {"action": "oom_below", "min_heap_mb": 6144, "write_partial": True},
        },
    )

    document = _audit(tmp_path, declaration, raw, tools=tools)

    assert document["schedule"]["status"] == "ok"
    assert document["schedule"]["counts"]["errors"] == 21
    assert document["realtime"]["status"] == "ok"
    assert document["realtime"]["counts"]["errors"] == 2
    calls = _read_calls(log_path)
    assert [(c["target"], c["heap_mb"]) for c in calls] == [
        ("schedule", 2048),
        ("schedule", 6144),
        ("trip_updates", 2048),
        ("trip_updates", 6144),
    ]


def test_standin_oom_at_ceiling_stops_after_second_attempt_with_ceiling_reason(tmp_path):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path, ("trip_updates",))
    tools, log_path = _standin_tools(
        tmp_path,
        {
            "schedule": {"action": "oom_below", "min_heap_mb": 9999},
            "trip_updates": {"action": "oom_below", "min_heap_mb": 9999},
        },
    )

    document = _audit(tmp_path, declaration, raw, tools=tools)

    assert document["schedule"]["status"] == "failed"
    assert document["schedule"]["error"] == "validator_out_of_memory_6144m"
    assert document["schedule"]["counts"] is None
    assert document["realtime"]["status"] == "failed"
    assert document["realtime"]["error"] == "validator_out_of_memory_6144m"
    by_endpoint = {r["endpoint"]: r for r in document["realtime"]["endpoints"]}
    assert by_endpoint["trip_updates"]["error"] == "validator_out_of_memory_6144m"
    calls = _read_calls(log_path)
    assert [(c["target"], c["heap_mb"]) for c in calls] == [
        ("schedule", 2048),
        ("schedule", 6144),
        ("trip_updates", 2048),
        ("trip_updates", 6144),
    ]

    # When already starting at the ceiling, OOM is not retried a second time.
    at_ceiling, ceiling_log = _standin_tools(
        tmp_path / "at-ceiling",
        {"default": {"action": "oom_below", "min_heap_mb": 9999}},
        max_heap_mb=6144,
        realtime=False,
    )
    ceiling_doc = _audit(tmp_path, declaration, raw, tools=at_ceiling)
    assert ceiling_doc["schedule"]["error"] == "validator_out_of_memory_6144m"
    assert [(c["target"], c["heap_mb"]) for c in _read_calls(ceiling_log)] == [("schedule", 6144)]


def test_standin_distinguishes_all_stop_reasons_and_redacts_outside_paths(tmp_path):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path)

    # Rejected input with wrapped root cause, outside paths, and workdir path; no retry.
    rejected_stderr = (
        'Exception in thread "main" org.onebusaway.csv_entities.exceptions.CsvEntityIOException: '
        "io error path={workdir}/schedule.zip\n"
        "\tat org.onebusaway.csv_entities.CsvEntityReader.readEntities(CsvEntityReader.java:162)\n"
        "Caused by: org.onebusaway.csv_entities.exceptions.MissingRequiredFieldException: "
        "missing required field: wkt while reading {workdir}/schedule.zip and "
        "/opt/secret/agency.zip and C:\\Users\\private\\dump.pb and ../outside.txt\n"
        "\tat org.onebusaway.csv_entities.schema.DefaultFieldMapping.translate("
        "DefaultFieldMapping.java:100)\n"
    )
    bare_stack = (
        "\tat org.onebusaway.gtfs.serialization.GtfsReader.readEntities(GtfsReader.java:210)\n"
        "\tat org.onebusaway.gtfs.serialization.GtfsReader.run(GtfsReader.java:150)\n"
    )
    tools, log_path = _standin_tools(
        tmp_path,
        {
            "schedule": {"action": "exit", "code": 1, "stderr": rejected_stderr},
            "trip_updates": {"action": "exit", "code": 137, "stderr": ""},
            "vehicle_positions": {"action": "exit", "code": 1, "stderr": bare_stack},
            "service_alerts": {"action": "sleep", "seconds": 2.5},
        },
        timeout_seconds=1,
    )

    document = _audit(tmp_path, declaration, raw, tools=tools)

    schedule_error = document["schedule"]["error"]
    assert schedule_error.startswith(
        "validator_rejected_input: MissingRequiredFieldException: missing required field: wkt"
    )
    assert "\n" not in schedule_error and "\r" not in schedule_error
    assert len(schedule_error) <= 160
    assert "schedule.zip" in schedule_error
    assert "/opt/secret" not in schedule_error
    assert "private" not in schedule_error
    assert "../outside.txt" not in schedule_error
    assert "<path>" in schedule_error

    # A very long rejected-input message is clipped cleanly at 160 characters.
    long_tools, _ = _standin_tools(
        tmp_path / "long-msg",
        {
            "schedule": {
                "action": "exit",
                "code": 1,
                "stderr": (
                    "InvalidProtocolBufferException: bad /etc/secret/path " + ("x" * 240) + "\n"
                ),
            }
        },
        realtime=False,
    )
    long_error = _audit(tmp_path, declaration, raw, tools=long_tools, spool=False)["schedule"][
        "error"
    ]
    assert len(long_error) == 160 and long_error.endswith("…")
    assert "/etc/secret" not in long_error
    assert "<path>" in long_error

    by_endpoint = {r["endpoint"]: r for r in document["realtime"]["endpoints"]}
    assert by_endpoint["trip_updates"]["error"] == "validator_out_of_memory_2048m"
    assert by_endpoint["vehicle_positions"]["error"] == "validator_exit_1"
    assert by_endpoint["service_alerts"]["error"] == "validator_timeout"
    # With no endpoint checked, the section carries the first stop's reason as one code.
    assert document["realtime"]["status"] == "failed"
    assert document["realtime"]["error"] == "validator_out_of_memory_2048m"

    # None of these non-Java-OOM failures are retried.
    calls = _read_calls(log_path)
    assert [c["target"] for c in calls] == [
        "schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    ]

    # Missing executable records validator_not_started without retrying.
    missing_java = ValidatorTools(
        str(tmp_path / "does-not-exist-java"),
        tools.schedule_jar,
        None,
        max_heap_mb=2048,
        timeout_seconds=5,
    )
    not_started = _audit(tmp_path, declaration, raw, tools=missing_java, spool=False)
    assert not_started["schedule"]["status"] == "failed"
    assert not_started["schedule"]["error"] == "validator_not_started"


def test_partly_failed_agency_keeps_good_results_and_names_the_rest(tmp_path):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path)
    tools, _ = _standin_tools(
        tmp_path,
        {
            "schedule": {"action": "ok"},
            "trip_updates": {"action": "oom_below", "min_heap_mb": 9999},
            "vehicle_positions": {
                "action": "exit",
                "code": 1,
                "stderr": "MissingRequiredFieldException: missing required field: wkt\n",
            },
            "service_alerts": {"action": "ok"},
        },
    )

    document = _audit(tmp_path, declaration, raw, tools=tools)

    assert document["schedule"]["status"] == "ok"
    # The one endpoint that was checked still reports; the other two carry their own stop.
    assert document["realtime"]["status"] == "ok"
    assert document["realtime"]["error"] is None
    assert document["realtime"]["counts"] is not None
    by_endpoint = {r["endpoint"]: r for r in document["realtime"]["endpoints"]}
    assert by_endpoint["service_alerts"]["status"] == "ok"
    assert by_endpoint["trip_updates"]["status"] == "failed"
    assert by_endpoint["trip_updates"]["error"] == "validator_out_of_memory_6144m"
    assert by_endpoint["vehicle_positions"]["status"] == "failed"
    assert (
        by_endpoint["vehicle_positions"]["error"]
        == "validator_rejected_input: MissingRequiredFieldException: missing required field: wkt"
    )
    assert feed_validation._city_outcome(document) == "partial"
    summary = feed_validation._summary(document)
    assert summary.startswith(f"{CITY} 2026-06-01: partly; schedule ok (21 errors, 449 warnings)")
    assert "; 1/3 endpoints ok; trip_updates: validator_out_of_memory_6144m, " in summary
    assert "vehicle_positions: validator_rejected_input: MissingRequiredFieldException" in summary
    assert "realtime failed" not in summary


def test_cli_mixed_run_exits_zero_writes_all_documents_and_prints_summary(tmp_path, monkeypatch):
    raw = _raw(tmp_path)
    cities = {
        "city_ok": _city_declaration(tmp_path, "city_ok"),
        "city_part": _city_declaration(tmp_path, "city_part"),
        "city_fail": _city_declaration(tmp_path, "city_fail"),
    }
    _store_city_inputs(tmp_path, raw, "city_ok", "OK")
    _store_city_inputs(tmp_path, raw, "city_part", "PART")
    _store_city_inputs(tmp_path, raw, "city_fail", "FAIL")

    tools, _ = _standin_tools(
        tmp_path,
        {
            "default": {"action": "ok"},
            "PART:trip_updates": {"action": "oom_below", "min_heap_mb": 9999},
            "FAIL:schedule": {
                "action": "exit",
                "code": 1,
                "stderr": "MissingRequiredFieldException: missing required field: wkt\n",
            },
            "FAIL:trip_updates": {"action": "oom_below", "min_heap_mb": 9999},
            "FAIL:vehicle_positions": {"action": "oom_below", "min_heap_mb": 9999},
            "FAIL:service_alerts": {"action": "oom_below", "min_heap_mb": 9999},
        },
    )
    monkeypatch.setenv("TRANSIT_VALIDATOR_JAVA", tools.java)
    monkeypatch.setenv("TRANSIT_GTFS_VALIDATOR_JAR", str(tools.schedule_jar))
    monkeypatch.setenv("TRANSIT_GTFS_RT_VALIDATOR_JAR", str(tools.realtime_jar))
    monkeypatch.setattr(feed_validation, "declaration_for", lambda city: cities[city])

    out = tmp_path / "clean"
    result = CliRunner().invoke(
        app,
        [
            "validate-feeds",
            "--source",
            str(raw.root),
            "--dest",
            str(out),
            "--spool-root",
            str(tmp_path / "spool"),
            "--date",
            "2026-06-01",
            "--city",
            "city_ok",
            "--city",
            "city_part",
            "--city",
            "city_fail",
        ],
    )

    assert result.exit_code == 0, result.output
    assert "Failed:" not in result.output
    assert (
        "Summary: 1 completed (city_ok), 1 partly (city_part), 1 not completed (city_fail)"
        in result.output
    )
    assert "city_part 2026-06-01: partly; schedule ok" in result.output
    part_line = next(line for line in result.output.splitlines() if line.startswith("city_part "))
    assert part_line.startswith(
        "city_part 2026-06-01: partly; schedule ok (21 errors, 449 warnings), realtime ok ("
    )
    assert "; 2/3 endpoints ok; " in part_line
    assert part_line.endswith(": validator_out_of_memory_6144m)")
    assert "city_fail 2026-06-01: not completed; schedule failed" in result.output

    for city in ("city_ok", "city_part", "city_fail"):
        folder = out / "validation" / "v1" / city
        assert (folder / "2026-06-01.json").is_file()
        assert (folder / "latest.json").is_file()

    part_doc = json.loads((out / "validation" / "v1" / "city_part" / "latest.json").read_bytes())
    assert part_doc["schedule"]["status"] == "ok"
    assert part_doc["realtime"]["status"] == "ok"
    stopped = [r for r in part_doc["realtime"]["endpoints"] if r["status"] == "failed"]
    assert [r["error"] for r in stopped] == ["validator_out_of_memory_6144m"]


def test_a_repeated_newest_capture_is_not_handed_to_the_validator():
    def poll(second: int, payload: bytes) -> feed_validation.Poll:
        return feed_validation.Poll(NOW + timedelta(seconds=second), payload)

    # Captured every 30 s from a feed that refreshes every 60 s: each payload comes twice.
    polls = [poll(0, b"a"), poll(30, b"a"), poll(60, b"b"), poll(90, b"b"), poll(120, b"c")]
    kept = feed_validation.distinct_polls([*polls, poll(150, b"c")], 3)

    assert [item.payload for item in kept] == [b"a", b"b", b"c"]
    # Each kept poll is the first capture of its payload, so its time is when it appeared.
    assert [item.captured_at_utc for item in kept] == [
        polls[0].captured_at_utc,
        polls[2].captured_at_utc,
        polls[4].captured_at_utc,
    ]
    # A feed that returns to an earlier payload is still a change.
    returned = feed_validation.distinct_polls([poll(0, b"a"), poll(30, b"b"), poll(60, b"a")], 3)
    assert [item.payload for item in returned] == [b"a", b"b", b"a"]
    assert feed_validation.distinct_polls([], 3) == []


def test_repeated_captures_in_the_spool_still_give_every_endpoint_a_result(tmp_path, java):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    # Six captures, 30 s apart, of a feed whose content changes every second capture.
    spool = RawSpool(tmp_path / "spool", CITY, max_bytes=1 << 30)
    times = _poll_times(count=6)
    for endpoint in REALTIME:
        for index, at in enumerate(times):
            payload = _feed(times[index - index % 2] - timedelta(seconds=5))
            key = build_realtime_object_storage_path(
                CITY, endpoint, at, sha256(payload).hexdigest()
            )
            spool.write_capture(key, payload)
            spool.record_poll(endpoint, at, "stored", name=key.rsplit("/", 1)[-1], entity_count=0)

    document = _audit(tmp_path, declaration, raw)

    assert document["realtime"]["status"] == "ok"
    for record in document["realtime"]["endpoints"]:
        assert (record["status"], record["error"], record["poll_count"]) == ("ok", None, 3)
    # Each endpoint was handed the first capture of each of its three contents.
    assert len(java.realtime_calls) == len(REALTIME)
    for call in java.realtime_calls:
        assert call["modified"] == [times[0], times[2], times[4]]


def test_realtime_validator_gets_a_schedule_copy_without_the_newer_areas_file(tmp_path):
    def archive(areas: str | None) -> Path:
        target = tmp_path / f"schedule-{len(list(tmp_path.glob('schedule-*')))}.zip"
        with ZipFile(BytesIO(_gtfs())) as source, ZipFile(target, "w") as copy:
            for info in source.infolist():
                copy.writestr(info, source.read(info))
            if areas is not None:
                copy.writestr("areas.txt", areas)
                copy.writestr("stop_areas.txt", "area_id,stop_id\nA,aR1\n")
        return target

    workdir = tmp_path / "work"
    workdir.mkdir()

    # Fare areas: the file the realtime validator's reader misreads is left out, nothing else.
    fares = archive("area_id,area_name\nA,Downtown\n")
    copy = feed_validation.realtime_schedule(fares, workdir)
    assert copy != fares and copy.parent == workdir
    with ZipFile(fares) as before, ZipFile(copy) as after:
        assert sorted(after.namelist()) == sorted(set(before.namelist()) - {"areas.txt"})
        for name in after.namelist():
            assert after.read(name) == before.read(name)

    # The older form of the file, and an archive without it, are used exactly as published.
    older = archive("area_id,wkt\nA,POLYGON EMPTY\n")
    assert feed_validation.realtime_schedule(older, workdir) == older
    plain = archive(None)
    assert feed_validation.realtime_schedule(plain, workdir) == plain
    # An unreadable archive is handed over as it is, for the validator to name.
    broken = tmp_path / "schedule-broken.zip"
    broken.write_bytes(b"not a zip")
    assert feed_validation.realtime_schedule(broken, workdir) == broken


def test_once_memory_ran_out_the_rest_of_the_agency_starts_at_the_larger_heap(tmp_path):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    _store_schedule(raw, _gtfs())
    _spool(tmp_path)
    tools, log_path = _standin_tools(
        tmp_path,
        {
            "schedule": {"action": "ok"},
            "default": {"action": "oom_below", "min_heap_mb": 2500},
        },
    )

    document = _audit(tmp_path, declaration, raw, tools=tools)

    assert document["realtime"]["status"] == "ok"
    assert all(r["status"] == "ok" for r in document["realtime"]["endpoints"])
    realtime_heaps = [c["heap_mb"] for c in _read_calls(log_path) if c["target"] != "schedule"]
    # The first endpoint pays for the discovery once; the others load the same schedule.
    assert realtime_heaps == [2048, 6144, 6144, 6144]


def test_cli_run_level_failures_still_exit_nonzero(tmp_path, monkeypatch):
    raw = _raw(tmp_path)
    declaration = _city_declaration(tmp_path, "city_ok")
    _store_city_inputs(tmp_path, raw, "city_ok", "OK")
    tools, _ = _standin_tools(tmp_path, {"default": {"action": "ok"}})
    monkeypatch.setenv("TRANSIT_VALIDATOR_JAVA", tools.java)
    monkeypatch.setenv("TRANSIT_GTFS_VALIDATOR_JAR", str(tools.schedule_jar))
    monkeypatch.setenv("TRANSIT_GTFS_RT_VALIDATOR_JAR", str(tools.realtime_jar))
    monkeypatch.setattr(feed_validation, "declaration_for", lambda _city: declaration)

    # Destination write failure exits non-zero.
    def broken_publish(*_args, **_kwargs):
        raise ObjectStorageError("dest unreachable")

    monkeypatch.setattr(feed_validation, "publish_validation", broken_publish)
    result = CliRunner().invoke(
        app,
        [
            "validate-feeds",
            "--source",
            str(raw.root),
            "--dest",
            str(tmp_path / "clean"),
            "--spool-root",
            str(tmp_path / "spool"),
            "--date",
            "2026-06-01",
            "--city",
            "city_ok",
        ],
    )
    assert result.exit_code == 1
    assert "city_ok: audit failed" in result.output
    assert "Failed: city_ok" in result.output

    # Source storage unreachable also exits non-zero.
    monkeypatch.undo()
    monkeypatch.setenv("TRANSIT_VALIDATOR_JAVA", tools.java)
    monkeypatch.setenv("TRANSIT_GTFS_VALIDATOR_JAR", str(tools.schedule_jar))
    monkeypatch.setenv("TRANSIT_GTFS_RT_VALIDATOR_JAR", str(tools.realtime_jar))
    monkeypatch.setattr(feed_validation, "declaration_for", lambda _city: declaration)

    def unreachable_source(*_args, **_kwargs):
        raise ObjectStorageError("source unreachable")

    monkeypatch.setattr(feed_validation, "discover_editions", unreachable_source)
    source_result = CliRunner().invoke(
        app,
        [
            "validate-feeds",
            "--source",
            str(raw.root),
            "--dest",
            str(tmp_path / "clean-source-err"),
            "--spool-root",
            str(tmp_path / "spool"),
            "--date",
            "2026-06-01",
            "--city",
            "city_ok",
        ],
    )
    assert source_result.exit_code == 1
    assert "city_ok: audit failed" in source_result.output
    assert "Failed: city_ok" in source_result.output


def test_feed_validation_systemd_unit_stops_cleanly_without_throttling():
    unit = (
        Path(__file__).parents[1] / "ops" / "linux" / "transit-feed-validation.service"
    ).read_text(encoding="utf-8")
    for line in (
        "OnSuccess=transit-engine-sync.service",
        "TimeoutStartSec=2h30min",
        "OOMPolicy=continue",
        "OOMScoreAdjust=500",
        "MemoryAccounting=yes",
        "MemoryMax=8G",
        "NoNewPrivileges=yes",
        "PrivateTmp=yes",
        "ProtectSystem=strict",
        "ProtectHome=yes",
    ):
        assert line in unit
    assert "MemoryHigh=" not in unit
    assert "RuntimeMaxSec=" not in unit
