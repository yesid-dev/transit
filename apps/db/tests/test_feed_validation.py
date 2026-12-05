"""The feed audit reduces real validator reports honestly and never invents a clean result."""

from __future__ import annotations

import json
import shutil
import subprocess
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


def test_the_archive_in_force_is_audited_not_one_published_ahead_of_its_service(tmp_path, java):
    declaration = _declaration(tmp_path)
    raw = _raw(tmp_path)
    running = _store_schedule(raw, _gtfs("NOW"))
    _store_schedule(
        raw, _gtfs("NEXT", "20260615", "20260831"), at=datetime(2026, 5, 30, 9, tzinfo=UTC)
    )

    edition = _audit(tmp_path, declaration, raw, spool=False)["schedule"]["edition"]

    assert (edition["sha256"], edition["effective_date"]) == (running, "2026-05-20")
    assert "NOW,1,3" in java.schedule_calls[0]["routes"]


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

    failed = run_feed_validation(
        ["missing_city", CITY],
        source=str(raw.root),
        dest=str(tmp_path / "clean"),
        day="2026-06-01",
        spool_root=tmp_path / "spool",
        timeout_seconds=30,
        max_heap_mb=512,
        echo=lines.append,
    )

    assert failed == ["missing_city"]
    assert lines[0].startswith("missing_city: audit failed")
    assert lines[1].startswith(f"{CITY} 2026-06-01: schedule ok (21 errors, 449 warnings)")
    published = tmp_path / "clean" / "validation" / "v1" / CITY
    assert json.loads((published / "latest.json").read_bytes())["schedule"]["status"] == "ok"
    assert (published / "2026-06-01.json").read_bytes() == (published / "latest.json").read_bytes()

    # A validator failure is published as failed and makes the run exit non-zero.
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
    ) == [CITY]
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
    assert feed_validation._failed(doc) is True


def test_archive_span_reader_propagates_object_storage_error():
    from transit_ops.clean_day_inputs import Edition, archive_span_reader
    from transit_ops.s3 import ObjectStorageError

    def boom(_key: str) -> bytes:
        raise ObjectStorageError("transient R2 failure")

    span_of = archive_span_reader(boom)
    edition = Edition(key="k.zip", sha256="0" * 64)
    with pytest.raises(ObjectStorageError, match="transient R2 failure"):
        span_of(edition)
