import asyncio
import json
from datetime import date
from pathlib import Path

from test_engine import FRIDAY, THURSDAY, Trip, _build_store, http

from transit_engine.schedule_diff import schedule_diff, schedule_diff_csv
from transit_engine.server import Engine


def _trip(
    trip_id: str,
    line: str,
    direction: int,
    minute: int,
    *,
    duration_minutes: int = 30,
) -> Trip:
    return Trip(
        trip_id,
        line,
        direction,
        "ran",
        None,
        True,
        (0,),
        minute,
        duration_minutes=duration_minutes,
    )


def _set_schedule_sha(root: Path, day: date, sha: str, *, version: int = 12) -> None:
    manifest_path = root / "stm" / day.isoformat() / f"v{version}" / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["schedule_sha256"] = sha
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")


def test_schedule_diff_network_summary_periods_and_lines(tmp_path: Path) -> None:
    before_trips = (
        _trip("A-1", "10", 0, 0, duration_minutes=30),  # 07:00 (morning)
        _trip("A-2", "10", 0, 30, duration_minutes=30),  # 07:30 (morning)
        _trip("B-1", "20", 0, 180, duration_minutes=60),  # 10:00 (midday)
        _trip("C-1", "30", 1, 600, duration_minutes=30),  # 17:00 (afternoon)
    )
    after_trips = (
        _trip("A-1", "10", 0, 0, duration_minutes=30),  # 07:00 (morning)
        _trip("A-2", "10", 0, 30, duration_minutes=30),  # 07:30 (morning)
        _trip("A-3", "10", 0, 60, duration_minutes=30),  # 08:00 (morning)
        _trip("D-1", "40", 0, 780, duration_minutes=45),  # 20:00 (evening)
    )
    store = _build_store(tmp_path, 12, {THURSDAY: before_trips, FRIDAY: after_trips})
    _set_schedule_sha(tmp_path, THURSDAY, "a" * 64)
    _set_schedule_sha(tmp_path, FRIDAY, "b" * 64)

    answer = schedule_diff(store, "stm", THURSDAY, FRIDAY)
    assert answer["state"] == "measured"
    assert answer["same_schedule_edition"] is False
    assert answer["evidence"]["days_pending"] == 0
    assert answer["summary"] == {
        "before_trips": 4,
        "after_trips": 4,
        "trips_delta": 0,
        "trips_delta_pct": 0.0,
        "before_hours": 2.5,
        "after_hours": 2.25,
        "hours_delta": -0.25,
        "before_lines": 3,
        "after_lines": 2,
        "lines_added": 1,
        "lines_removed": 2,
    }

    by_line = {row["route_id"]: row for row in answer["lines"]}
    assert by_line["10"]["status"] == "increased"
    assert by_line["10"]["trips_delta"] == 1
    assert by_line["20"]["status"] == "removed"
    assert by_line["20"]["trips_delta"] == -1
    assert by_line["30"]["status"] == "removed"
    assert by_line["40"]["status"] == "added"
    assert by_line["40"]["trips_delta"] == 1

    by_period = {row["period"]: row for row in answer["periods"]}
    assert by_period["morning"]["before_trips"] == 2
    assert by_period["morning"]["after_trips"] == 3
    assert by_period["morning"]["trips_delta"] == 1
    assert by_period["evening"]["before_trips"] == 0
    assert by_period["evening"]["after_trips"] == 1


def test_schedule_diff_line_departures_and_headway_gaps(tmp_path: Path) -> None:
    before_trips = (
        _trip("L-1", "10", 0, 0),  # 07:00
        _trip("L-2", "10", 0, 15),  # 07:15 (gap 900s)
        _trip("L-3", "10", 0, 30),  # 07:30 (gap 900s)
        _trip("L-4", "10", 1, 10),  # 07:10 dir 1
    )
    after_trips = (
        _trip("L-1", "10", 0, 0),  # 07:00
        # 07:15 removed -> 07:30 gap widens from 900s to 1800s
        _trip("L-3", "10", 0, 30),  # 07:30
        _trip("L-5", "10", 0, 45),  # 07:45 added (gap 900s)
    )
    store = _build_store(tmp_path, 12, {THURSDAY: before_trips, FRIDAY: after_trips})

    answer = schedule_diff(store, "stm", THURSDAY, FRIDAY, line="10", direction=0)
    assert answer["state"] == "measured"
    assert answer["same_schedule_edition"] is True
    assert answer["lines"] == []
    rows = [
        (row["departure"], row["status"], row["before_gap_seconds"], row["after_gap_seconds"])
        for row in answer["departures"]
    ]
    assert rows == [
        ("07:00:00", "unchanged", None, None),
        ("07:15:00", "removed", 900, None),
        ("07:30:00", "unchanged", 900, 1800),
        ("07:45:00", "added", None, 900),
    ]


def test_schedule_diff_returns_not_measured_when_either_date_missing(tmp_path: Path) -> None:
    store = _build_store(tmp_path, 12, {THURSDAY: (_trip("A-1", "10", 0, 0),)})
    answer = schedule_diff(store, "stm", THURSDAY, FRIDAY)
    assert answer["state"] == "not_measured"
    assert answer["summary"] is None
    assert answer["before_day"]["status"] == "present"
    assert answer["after_day"]["status"] == "missing"
    assert answer["after_day"]["reason"] == "no_manifest"
    assert answer["evidence"]["days_pending"] == 1


def test_schedule_diff_http_json_csv_and_validation(tmp_path: Path) -> None:
    store = _build_store(
        tmp_path,
        12,
        {
            THURSDAY: (_trip("A-1", "10", 0, 0),),
            FRIDAY: (_trip("A-1", "10", 0, 0), _trip("A-2", "10", 0, 20)),
        },
    )
    engine = Engine(store, concurrency=2, queue_size=4, queue_wait_ms=1000)

    status, headers, body = asyncio.run(
        http(engine, "/schedule-diff", f"city=stm&before={THURSDAY}&after={FRIDAY}")
    )
    assert status == 200
    assert headers[b"x-transit-days-pending"] == b"0"
    payload = json.loads(body)
    assert payload["state"] == "measured"
    assert payload["summary"]["trips_delta"] == 1

    csv_status, csv_headers, csv_body = asyncio.run(
        http(
            engine,
            "/schedule-diff",
            f"city=stm&before={THURSDAY}&after={FRIDAY}&line=10&format=csv&lang=fr",
        )
    )
    assert csv_status == 200
    assert csv_headers[b"content-type"].startswith(b"text/csv")
    assert "Départ prévu" in csv_body.decode("utf-8")
    assert "Ajouté" in csv_body.decode("utf-8")

    # Validation errors
    bad_status, _, _ = asyncio.run(
        http(engine, "/schedule-diff", f"city=stm&before={THURSDAY}&after={FRIDAY}&direction=0")
    )
    assert bad_status == 400
    missing_csv = schedule_diff_csv(
        schedule_diff(store, "stm", THURSDAY, date(2026, 1, 1)), "en"
    )
    assert "Not measured" in missing_csv
