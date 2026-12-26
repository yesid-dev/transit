"""Multi-booking static schedule prefix normalization across all schedule readers."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import sqlite3
from concurrent.futures import Future
from contextlib import closing
from datetime import UTC, date, datetime
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

import pytest
from test_schedule_id_normalization import _load_manifest, _tu_pb, _vp_pb

from transit_ops.clean_day_inputs import clean_from_inputs, load_contexts
from transit_ops.clean_day_output import write_clean_day
from transit_ops.clean_day_realtime import DayCapture
from transit_ops.edition_in_force import Edition
from transit_ops.feed_validation import realtime_schedule
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.live.trip_schedule import SCHEDULE_ERRORS, LiveTripSchedule, build_days
from transit_ops.providers.schedule import InvalidScheduleEdition
from transit_ops.providers.schedule_archive import ArchiveScheduleContext
from transit_ops.stretch_day import build_from_clean_dir, day_paths

PATTERN = "^[A-Z]{3,6}[0-9]{2}"
ZONE = ZoneInfo("America/Toronto")
# Period 1 (OCTO26): 2026-12-01..2027-01-08. Period 2 (JANV27): 2027-01-09..2027-03-19.
OCTO_DAY = date(2027, 1, 8)  # Friday, last day of OCTO26
JANV_DAY = date(2027, 1, 11)  # Monday, weekday in JANV27
JANV_SAT = date(2027, 1, 9)  # Saturday, first day of JANV27
HOLIDAY_DAY = date(2026, 12, 25)  # Christmas (NOEL26 trips under OCTO26NOE)
SUNDAY_DAY = date(2026, 12, 27)  # Sunday (OCTO26DIM)


def _zip_from_tables(tables: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with ZipFile(buf, "w", ZIP_DEFLATED) as zf:
        for name, content in tables.items():
            zf.writestr(name, content)
    return buf.getvalue()


def _two_period_tables(
    *,
    octo_end: str = "20270108",
    janv_start: str = "20270109",
    routes: str | None = None,
    stops: str | None = None,
    calendar: str | None = None,
    calendar_dates: str | None = None,
    shapes: str | None = None,
    trips: str | None = None,
    stop_times: str | None = None,
) -> dict[str, str]:
    """Build a small two-booking GTFS archive with OCTO26 followed by JANV27."""
    return {
        "agency.txt": (
            "agency_id,agency_name,agency_url,agency_timezone,agency_lang\n"
            "EX,Example Transit,https://example.test,America/Toronto,fr\n"
        ),
        "routes.txt": routes
        if routes is not None
        else (
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "OCTO2612E,EX,12,Est Ancien,3\n"
            "JANV2712E,EX,12,Est Nouveau,3\n"
            "JANV2799N,EX,99,Nord,3\n"
        ),
        "stops.txt": stops
        if stops is not None
        else (
            "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
            "OCTO26ST1,1000,Station,45.550000,-73.700000,1,\n"
            "OCTO2641001,41001,Arret A,45.551000,-73.701000,0,OCTO26ST1\n"
            "OCTO2641002,41002,Arret B,45.560000,-73.710000,0,\n"
            "JANV27ST1,1000,Station,45.550009,-73.700002,1,\n"
            "JANV2741001,41001,Arret A,45.551009,-73.701002,0,JANV27ST1\n"
            "JANV2741002,41002,Arret B,45.560009,-73.710002,0,\n"
            "JANV2741003,41003,Arret C,45.570000,-73.720000,0,\n"
        ),
        "calendar.txt": calendar
        if calendar is not None
        else (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            f"OCTO26SEM,1,1,1,1,1,0,0,20261201,{octo_end}\n"
            f"OCTO26DIM,0,0,0,0,0,0,1,20261201,{octo_end}\n"
            f"JANV27SEM,1,1,1,1,1,0,0,{janv_start},20270319\n"
            f"JANV27SAM,0,0,0,0,0,1,0,{janv_start},20270319\n"
        ),
        "calendar_dates.txt": calendar_dates
        if calendar_dates is not None
        else (
            "service_id,date,exception_type\n"
            "OCTO26SEM,20261225,2\n"
            "OCTO26NOE,20261225,1\n"
        ),
        "shapes.txt": shapes
        if shapes is not None
        else (
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            "OCTO2612E1,45.551,-73.701,1\n"
            "OCTO2612E1,45.555,-73.705,2\n"
            "OCTO2612E1,45.560,-73.710,3\n"
            "JANV2712E1,45.551,-73.701,1\n"
            "JANV2712E1,45.560,-73.710,2\n"
            "JANV2799N1,45.551,-73.701,1\n"
            "JANV2799N1,45.570,-73.720,2\n"
        ),
        "trips.txt": trips
        if trips is not None
        else (
            "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
            "OCTO2612E,OCTO26SEM,OCTO2612E_T1,Est,0,OCTO2612E1\n"
            "OCTO2612E,OCTO26DIM,OCTO2612E_D1,Est,0,OCTO2612E1\n"
            "OCTO2612E,OCTO26NOE,NOEL2612E_D1,Est,0,OCTO2612E1\n"
            "JANV2712E,JANV27SEM,JANV2712E_T1,Est,0,JANV2712E1\n"
            "JANV2799N,JANV27SAM,JANV2799N_S1,Nord,0,JANV2799N1\n"
        ),
        "stop_times.txt": stop_times
        if stop_times is not None
        else (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "OCTO2612E_T1,08:00:00,08:00:00,OCTO2641001,1\n"
            "OCTO2612E_T1,08:10:00,08:10:00,OCTO2641002,2\n"
            "OCTO2612E_D1,09:00:00,09:00:00,OCTO2641001,1\n"
            "OCTO2612E_D1,09:15:00,09:15:00,OCTO2641002,2\n"
            "NOEL2612E_D1,09:05:00,09:05:00,OCTO2641001,1\n"
            "NOEL2612E_D1,09:20:00,09:20:00,OCTO2641002,2\n"
            "JANV2712E_T1,08:05:00,08:05:00,JANV2741001,1\n"
            "JANV2712E_T1,08:18:00,08:18:00,JANV2741002,2\n"
            "JANV2799N_S1,10:00:00,10:00:00,JANV2741001,1\n"
            "JANV2799N_S1,10:12:00,10:12:00,JANV2741003,2\n"
        ),
    }


def _context(raw_zip: bytes, days: list[date]) -> ArchiveScheduleContext:
    return ArchiveScheduleContext(
        provider_id="fixture_prefix",
        dataset_version_id=1,
        edition_sha256=hashlib.sha256(raw_zip).hexdigest(),
        archive_bytes=raw_zip,
        service_dates=days,
        timezone=ZONE,
        schedule_id_prefix_pattern=PATTERN,
    )


# 1. Two periods one after the other (and shared route/stop deduplication)


def test_two_consecutive_periods_are_accepted_and_isolated_by_date(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    raw_zip = _zip_from_tables(_two_period_tables())
    with caplog.at_level(logging.INFO):
        ctx = _context(raw_zip, [HOLIDAY_DAY, SUNDAY_DAY, OCTO_DAY, JANV_SAT, JANV_DAY])

    # Shared routes and stops collapse to one route/stop each.
    assert dict(ctx.route_types) == {"12E": 3, "99N": 3}
    assert [r["id"] for r in ctx.search_routes] == ["12E", "99N"]
    assert [s["id"] for s in ctx.search_stops] == ["41001", "41002", "41003"]
    stop_a = ctx.stop(OCTO_DAY, "41001")
    assert stop_a is not None
    assert stop_a.parent_station == "ST1"

    # Each date sees only the trips of the period/service active on that date.
    assert ctx.days[OCTO_DAY].trip_ids == frozenset({"12E_T1"})
    assert ctx.days[JANV_SAT].trip_ids == frozenset({"99N_S1"})
    assert ctx.days[JANV_DAY].trip_ids == frozenset({"12E_T1"})
    assert ctx.days[HOLIDAY_DAY].trip_ids == frozenset({"12E_D1"})
    assert ctx.days[SUNDAY_DAY].trip_ids == frozenset({"12E_D1"})

    # Search index lists only routes in force on the day (no future 99N in OCTO26).
    octo_index = ctx.search_index(OCTO_DAY)
    janv_index = ctx.search_index(JANV_DAY)
    assert [r["id"] for r in octo_index["routes"]] == ["12E"]
    assert [r["id"] for r in janv_index["routes"]] == ["12E", "99N"]

    # Prefix summary lists all distinct prefixes found.
    assert ctx.schedule_id_prefix is not None
    assert ctx.schedule_id_prefix["prefixes"] == ["JANV27", "NOEL26", "OCTO26"]
    assert isinstance(ctx.schedule_id_prefix["matched_ids"], int)
    assert ctx.schedule_id_prefix["matched_ids"] > 0

    # Live schedule reader handles consecutive days spanning holiday and period rollovers.
    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "two_periods.zip"
    zip_path.write_bytes(raw_zip)
    built = build_days(
        zip_path,
        tmp_path / "live.sqlite",
        manifest,
        [HOLIDAY_DAY, SUNDAY_DAY, OCTO_DAY, JANV_SAT, JANV_DAY],
    )
    try:
        assert set(built[OCTO_DAY].trips) == {"12E_T1"}  # type: ignore[union-attr]
        assert set(built[JANV_SAT].trips) == {"99N_S1"}  # type: ignore[union-attr]
        assert set(built[JANV_DAY].trips) == {"12E_T1"}  # type: ignore[union-attr]
        assert set(built[HOLIDAY_DAY].trips) == {"12E_D1"}  # type: ignore[union-attr]
        assert set(built[SUNDAY_DAY].trips) == {"12E_D1"}  # type: ignore[union-attr]
        assert dict(built[OCTO_DAY].route_types) == {"12E": 3}  # type: ignore[union-attr]
        assert dict(built[JANV_DAY].route_types) == {"12E": 3, "99N": 3}  # type: ignore[union-attr]
    finally:
        for ds in built.values():
            if ds is not None:
                ds.close()


# 2. A shared stop across periods (including small datum/pole shift within tolerance)


def test_shared_stop_within_tolerance_collapses_to_one_stop(tmp_path: Path) -> None:
    # ~48 m pole relocation (like real STL stop 46064) stays one stop; first row is kept.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            stops=(
                "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
                "OCTO26ST1,1000,Station,45.550000,-73.700000,1,\n"
                "OCTO2641001,41001,Arret A,45.551000,-73.701000,0,OCTO26ST1\n"
                "OCTO2641002,41002,Arret B,45.560000,-73.710000,0,\n"
                "JANV27ST1,1000,Station,45.550009,-73.700002,1,\n"
                "JANV2741001,41001,Arret A Quai 2,45.551250,-73.700500,0,JANV27ST1\n"
                "JANV2741002,41002,Arret B,45.560009,-73.710002,0,\n"
                "JANV2741003,41003,Arret C,45.570000,-73.720000,0,\n"
            )
        )
    )
    ctx = _context(raw_zip, [OCTO_DAY, JANV_DAY])
    stop = ctx.stop(OCTO_DAY, "41001")
    assert stop is not None
    assert (stop.lat, stop.lon) == (45.551, -73.701)
    assert [s["id"] for s in ctx.search_stops if s["id"] == "41001"] == ["41001"]

    # Realtime validator schedule copy keeps one stop row per stripped stop_id.
    src = tmp_path / "shared_stop.zip"
    src.write_bytes(raw_zip)
    rewritten = realtime_schedule(
        src, tmp_path, schedule_id_prefix_pattern=PATTERN, provider_id="fixture_prefix"
    )
    assert rewritten != src
    with ZipFile(rewritten) as zf:
        stops = list(csv.DictReader(io.TextIOWrapper(zf.open("stops.txt"), encoding="utf-8")))
    stop_ids = [s["stop_id"] for s in stops]
    assert len(stop_ids) == len(set(stop_ids))
    assert set(stop_ids) == {"ST1", "41001", "41002", "41003"}


# 3. Period in force wins for renamed line, changed wheelchair, and moved stop (> 100 m)


def test_period_in_force_wins_for_renamed_line_wheelchair_and_moved_stop(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    # Line 31S renames Henri-Bourassa -> Cartier, stop CP46753 flips wheelchair 2 -> 1 and
    # renames, and stop 41001 moves ~556 m between OCTO26 and JANV27 (logged, not refused).
    raw_zip = _zip_from_tables(
        _two_period_tables(
            routes=(
                "route_id,agency_id,route_short_name,route_long_name,route_type\n"
                "OCTO2631S,EX,31,Metro Henri-Bourassa,3\n"
                "JANV2731S,EX,31,Metro Cartier,3\n"
                "JANV27331S,EX,331,Metro Henri-Bourassa,3\n"
            ),
            stops=(
                "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station,"
                "wheelchair_boarding\n"
                "OCTO2641001,41001,Arret A,45.551000,-73.701000,0,,1\n"
                "OCTO26CP46753,46753,Station REM Ancien,45.560000,-73.710000,0,,2\n"
                "JANV2741001,41001,Arret A,45.556000,-73.701000,0,,1\n"
                "JANV27CP46753,46753,Station REM Quai 7,45.560140,-73.710200,0,,1\n"
            ),
            trips=(
                "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
                "OCTO2631S,OCTO26SEM,OCTO2631S_T1,Henri-Bourassa,0,OCTO2612E1\n"
                "JANV2731S,JANV27SEM,JANV2731S_T1,Cartier,0,JANV2712E1\n"
                "JANV27331S,JANV27SEM,JANV27331S_T1,Henri-Bourassa,0,JANV2799N1\n"
            ),
            stop_times=(
                "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                "OCTO2631S_T1,08:00:00,08:00:00,OCTO2641001,1\n"
                "OCTO2631S_T1,08:10:00,08:10:00,OCTO26CP46753,2\n"
                "JANV2731S_T1,08:05:00,08:05:00,JANV2741001,1\n"
                "JANV2731S_T1,08:15:00,08:15:00,JANV27CP46753,2\n"
                "JANV27331S_T1,08:20:00,08:20:00,JANV2741001,1\n"
                "JANV27331S_T1,08:30:00,08:30:00,JANV27CP46753,2\n"
            ),
        )
    )
    with caplog.at_level(logging.INFO):
        ctx = _context(raw_zip, [OCTO_DAY, JANV_DAY])
    assert any("moved" in rec.message and "41001" in rec.message for rec in caplog.records)

    # OCTO_DAY sees OCTO26 coordinates, name, wheelchair, and line long_name / headsign.
    octo_moved = ctx.stop(OCTO_DAY, "41001")
    janv_moved = ctx.stop(JANV_DAY, "41001")
    assert octo_moved is not None and janv_moved is not None
    assert (octo_moved.lat, octo_moved.lon) == (45.551, -73.701)
    assert (janv_moved.lat, janv_moved.lon) == (45.556, -73.701)

    octo_rem = ctx.stop(OCTO_DAY, "CP46753")
    janv_rem = ctx.stop(JANV_DAY, "CP46753")
    assert octo_rem is not None and janv_rem is not None
    assert octo_rem.wheelchair_boarding == 2
    assert janv_rem.wheelchair_boarding == 1

    octo_idx = ctx.search_index(OCTO_DAY)
    janv_idx = ctx.search_index(JANV_DAY)
    assert {r["id"]: r["long"] for r in octo_idx["routes"]} == {"31S": "Metro Henri-Bourassa"}
    assert {r["id"]: r["long"] for r in janv_idx["routes"]} == {
        "31S": "Metro Cartier",
        "331S": "Metro Henri-Bourassa",
    }
    assert [b["headsign"] for b in octo_idx["route_directions"]["31S"]] == ["Henri-Bourassa"]
    assert [b["headsign"] for b in janv_idx["route_directions"]["31S"]] == ["Cartier"]
    octo_stops = {s["id"]: s for s in octo_idx["stops"]}
    janv_stops = {s["id"]: s for s in janv_idx["stops"]}
    assert octo_stops["CP46753"]["name"] == "Station REM Ancien"
    assert octo_stops["CP46753"]["wheelchair_boarding"] == "no"
    assert janv_stops["CP46753"]["name"] == "Station REM Quai 7"
    assert janv_stops["CP46753"]["wheelchair_boarding"] == "yes"
    assert (octo_stops["41001"]["lat"], octo_stops["41001"]["lon"]) == (45.551, -73.701)
    assert (janv_stops["41001"]["lat"], janv_stops["41001"]["lon"]) == (45.556, -73.701)

    # Live side picks each day's period routes and accepts the > 100 m move.
    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "moved_stop.zip"
    zip_path.write_bytes(raw_zip)
    built = build_days(zip_path, tmp_path / "moved.sqlite", manifest, [OCTO_DAY, JANV_DAY])
    try:
        assert built[OCTO_DAY] is not None and built[JANV_DAY] is not None
        assert dict(built[OCTO_DAY].route_types) == {"31S": 3}
        assert dict(built[JANV_DAY].route_types) == {"31S": 3, "331S": 3}
        assert built[OCTO_DAY].trips["31S_T1"].headsign == "Henri-Bourassa"
        assert built[JANV_DAY].trips["31S_T1"].headsign == "Cartier"
    finally:
        for ds in built.values():
            if ds is not None:
                ds.close()

    # Stretch day_paths picks each day's own stop coordinates.
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    edition = Edition("schedule.zip", raw_sha)
    for service_day, expected_lat in ((OCTO_DAY, 45.551), (JANV_DAY, 45.556)):
        schedules, _ = load_contexts(
            manifest, service_day, {date(2026, 12, 1): (edition,)}, lambda _: raw_zip
        )
        t1 = datetime(service_day.year, service_day.month, service_day.day, 13, 6, tzinfo=UTC)
        vp = _vp_pb(int(t1.timestamp()), "31S_T1", "31S", "41001").replace(
            b"20261207", service_day.strftime("%Y%m%d").encode()
        )
        cleaned = clean_from_inputs(
            manifest,
            service_day,
            schedules,
            [DayCapture("vehicle_positions", "vehicle_positions", t1, "vp.pb", vp)],
        )
        staged = write_clean_day(cleaned, tmp_path / f"clean_move_{service_day}")
        stretch_tmp = tmp_path / f"stretch_move_{service_day}"
        stretch_tmp.mkdir()
        paths = day_paths(
            staged,
            raw_zip,
            "fixture_prefix",
            stretch_tmp,
            schedule_id_prefix_pattern=PATTERN,
            day=service_day,
        )
        assert paths["31S_T1"].stops[0].lat == expected_lat


def test_clash_inside_one_period_stays_refused(tmp_path: Path) -> None:
    # Duplicate raw stop_id inside OCTO26 must stay refused across all readers.
    dup_stop_zip = _zip_from_tables(
        _two_period_tables(
            stops=(
                "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
                "OCTO26ST1,1000,Station,45.550000,-73.700000,1,\n"
                "OCTO2641001,41001,Arret A,45.551000,-73.701000,0,OCTO26ST1\n"
                "OCTO2641001,41001,Arret A Bis,45.556000,-73.701000,0,OCTO26ST1\n"
                "OCTO2641002,41002,Arret B,45.560000,-73.710000,0,\n"
                "JANV27ST1,1000,Station,45.550009,-73.700002,1,\n"
                "JANV2741001,41001,Arret A,45.551009,-73.701002,0,JANV27ST1\n"
                "JANV2741002,41002,Arret B,45.560009,-73.710002,0,\n"
                "JANV2741003,41003,Arret C,45.570000,-73.720000,0,\n"
            )
        )
    )
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(dup_stop_zip, [OCTO_DAY, JANV_DAY])
    assert caught.value.reason == "duplicate_stop_ids"

    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "dup_stop.zip"
    zip_path.write_bytes(dup_stop_zip)
    with pytest.raises(SCHEDULE_ERRORS, match="Duplicate static stop ID"):
        build_days(zip_path, tmp_path / "dup_stop.sqlite", manifest, [OCTO_DAY])

    out_dir = tmp_path / "rt_dup_stop"
    out_dir.mkdir()
    assert (
        realtime_schedule(
            zip_path, out_dir, schedule_id_prefix_pattern=PATTERN, provider_id="fixture_prefix"
        )
        == zip_path
    )


@pytest.mark.parametrize(
    ("override_key", "override_value", "expected_reason"),
    [
        (
            "routes",
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "OCTO2612E,EX,12,Est,3\n"
            "JANV2712E,EX,12,Est Rail,2\n"
            "JANV2799N,EX,99,Nord,3\n",
            "route_id_prefix_conflict",
        ),
        (
            "routes",
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "OCTO2612E,EX,12,Est,3\n"
            "JANV2712E,EX,42,Autre,3\n"
            "JANV2799N,EX,99,Nord,3\n",
            "route_id_prefix_conflict",
        ),
        (
            "routes",
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "OCTO2612E,EX,12,Est,3\n"
            "OCTO2612E,EX,12,Est,3\n"
            "JANV2799N,EX,99,Nord,3\n",
            "duplicate_route_ids",
        ),
        (
            "stops",
            "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
            "OCTO26ST1,1000,Station,45.550000,-73.700000,1,\n"
            "OCTO2641001,41001,Arret A,45.551000,-73.701000,0,OCTO26ST1\n"
            "OCTO2641002,41002,Arret B,45.560000,-73.710000,0,\n"
            "JANV27ST1,1000,Station,45.550000,-73.700000,0,\n"
            "JANV2741001,41001,Arret A,45.551000,-73.701000,0,JANV27ST1\n"
            "JANV2741002,41002,Arret B,45.560000,-73.710000,0,\n"
            "JANV2741003,41003,Arret C,45.570000,-73.720000,0,\n",
            "stop_id_prefix_conflict",
        ),
    ],
)
def test_conflicting_routes_or_stops_stay_refused(
    override_key: str, override_value: str, expected_reason: str
) -> None:
    raw_zip = _zip_from_tables(_two_period_tables(**{override_key: override_value}))  # type: ignore[arg-type]
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(raw_zip, [OCTO_DAY, JANV_DAY])
    assert caught.value.reason == expected_reason


# 4. Same trip_id in both periods (different stop_times and shapes, non-overlapping dates)


def test_same_plain_trip_id_in_both_periods_keeps_each_periods_times_and_shape(
    tmp_path: Path,
) -> None:
    raw_zip = _zip_from_tables(_two_period_tables())
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    ctx = _context(raw_zip, [HOLIDAY_DAY, SUNDAY_DAY, OCTO_DAY, JANV_DAY])

    # OCTO2612E_T1 starts at 08:00 (28800 s), JANV2712E_T1 starts at 08:05 (29100 s).
    octo_trip = ctx.trip(OCTO_DAY, "12E_T1")
    janv_trip = ctx.trip(JANV_DAY, "12E_T1")
    assert octo_trip is not None and janv_trip is not None
    assert (octo_trip.first_departure_s, octo_trip.last_arrival_s) == (28800, 29400)
    assert (janv_trip.first_departure_s, janv_trip.last_arrival_s) == (29100, 29880)
    assert [st.departure_s for st in ctx.stop_times(OCTO_DAY, "12E_T1")] == [28800, 29400]
    assert [st.departure_s for st in ctx.stop_times(JANV_DAY, "12E_T1")] == [29100, 29880]

    # Holiday trip NOEL2612E_D1 (09:05) vs Sunday trip OCTO2612E_D1 (09:00) stay separate.
    hol_trip = ctx.trip(HOLIDAY_DAY, "12E_D1")
    sun_trip = ctx.trip(SUNDAY_DAY, "12E_D1")
    assert hol_trip is not None and sun_trip is not None
    assert hol_trip.first_departure_s == 9 * 3600 + 5 * 60
    assert sun_trip.first_departure_s == 9 * 3600

    # Live schedule built across BOTH periods in one call returns each day's own stop times.
    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "same_trip.zip"
    zip_path.write_bytes(raw_zip)
    built = build_days(
        zip_path,
        tmp_path / "live_both.sqlite",
        manifest,
        [HOLIDAY_DAY, SUNDAY_DAY, OCTO_DAY, JANV_DAY],
    )
    try:
        octo_live = built[OCTO_DAY]
        janv_live = built[JANV_DAY]
        hol_live = built[HOLIDAY_DAY]
        sun_live = built[SUNDAY_DAY]
        assert octo_live is not None and janv_live is not None
        assert hol_live is not None and sun_live is not None
        assert [s[3] for s in octo_live.stops(["12E_T1"])["12E_T1"]] == [28800, 29400]
        assert [s[3] for s in janv_live.stops(["12E_T1"])["12E_T1"]] == [29100, 29880]
        assert [s[3] for s in hol_live.stops(["12E_D1"])["12E_D1"]] == [
            9 * 3600 + 5 * 60,
            9 * 3600 + 20 * 60,
        ]
        assert [s[3] for s in sun_live.stops(["12E_D1"])["12E_D1"]] == [
            9 * 3600,
            9 * 3600 + 15 * 60,
        ]
    finally:
        for ds in built.values():
            if ds is not None:
                ds.close()

    # Clean day + stretch day join plain RT IDs on both periods and keep each period's shape.
    edition = Edition("schedule.zip", raw_sha)
    for service_day, expected_points in ((OCTO_DAY, 3), (JANV_DAY, 2)):
        schedules, ignored = load_contexts(
            manifest, service_day, {date(2026, 12, 1): (edition,)}, lambda _: raw_zip
        )
        assert ignored == []
        start_ymd = service_day.strftime("%Y%m%d")
        t1 = datetime(service_day.year, service_day.month, service_day.day, 13, 6, tzinfo=UTC)
        t2 = datetime(service_day.year, service_day.month, service_day.day, 13, 7, tzinfo=UTC)
        # Build VP/TU payloads referencing plain IDs with matching start_date.
        vp1 = _vp_pb(int(t1.timestamp()), "12E_T1", "12E", "41001").replace(
            b"20261207", start_ymd.encode()
        )
        vp2 = _vp_pb(int(t2.timestamp()), "12E_T1", "12E", "41001").replace(
            b"20261207", start_ymd.encode()
        )
        tu1 = _tu_pb(int(t1.timestamp()), "12E_T1", "12E", "41002").replace(
            b"20261207", start_ymd.encode()
        )
        captures = [
            DayCapture("vehicle_positions", "vehicle_positions", t1, "vp1.pb", vp1),
            DayCapture("trip_updates", "trip_updates", t1, "tu1.pb", tu1),
            DayCapture("vehicle_positions", "vehicle_positions", t2, "vp2.pb", vp2),
        ]
        cleaned = clean_from_inputs(manifest, service_day, schedules, captures)
        assert set(cleaned.trips) == {"12E_T1"}
        assert cleaned.trips["12E_T1"].first_capture is not None
        staged = write_clean_day(cleaned, tmp_path / f"clean_{start_ymd}")
        stretch_tmp = tmp_path / f"stretch_{start_ymd}"
        stretch_tmp.mkdir()
        stretch = build_from_clean_dir(
            "fixture_prefix",
            service_day,
            staged,
            raw_zip,
            stretch_tmp,
            schedule_id_prefix_pattern=PATTERN,
        )
        assert stretch.facts.unknown_trip == 0
        assert stretch.facts.trips_without_shape == 0
        assert stretch.facts.placed > 0
        # Verify day_paths picked the active booking's own shape (3 pts in OCTO26, 2 in JANV27).
        paths = day_paths(
            staged,
            raw_zip,
            "fixture_prefix",
            stretch_tmp,
            schedule_id_prefix_pattern=PATTERN,
            day=service_day,
        )
        assert paths["12E_T1"].shape_id == "12E1"
        assert len(paths["12E_T1"].shape) == expected_points


def test_after_midnight_stop_times_resolve_to_prior_period_on_changeover_night(
    tmp_path: Path,
) -> None:
    # OCTO26 runs an overnight trip on 2027-01-08 (24:30..25:10 = 00:30..01:10 on Jan 9).
    # JANV27 runs the same plain trip_id on 2027-01-09 at 06:00..06:15 with a moved stop.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            stops=(
                "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
                "OCTO2641001,41001,Arret A,45.551000,-73.701000,0,\n"
                "OCTO2641002,41002,Arret B,45.560000,-73.710000,0,\n"
                "JANV2741001,41001,Arret A,45.556000,-73.701000,0,\n"
                "JANV2741002,41002,Arret B,45.560000,-73.710000,0,\n"
            ),
            trips=(
                "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
                "OCTO2612E,OCTO26SEM,OCTO2612E_NIGHT,Est,0,OCTO2612E1\n"
                "JANV2712E,JANV27SAM,JANV2712E_NIGHT,Est,0,JANV2712E1\n"
            ),
            stop_times=(
                "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                "OCTO2612E_NIGHT,24:30:00,24:30:00,OCTO2641001,1\n"
                "OCTO2612E_NIGHT,25:10:00,25:10:00,OCTO2641002,2\n"
                "JANV2712E_NIGHT,06:00:00,06:00:00,JANV2741001,1\n"
                "JANV2712E_NIGHT,06:15:00,06:15:00,JANV2741002,2\n"
            ),
        )
    )
    ctx = _context(raw_zip, [OCTO_DAY, JANV_SAT])
    octo_t = ctx.trip(OCTO_DAY, "12E_NIGHT")
    janv_t = ctx.trip(JANV_SAT, "12E_NIGHT")
    assert octo_t is not None and janv_t is not None
    assert (octo_t.first_departure_s, octo_t.last_arrival_s) == (24 * 3600 + 1800, 25 * 3600 + 600)
    assert (janv_t.first_departure_s, janv_t.last_arrival_s) == (6 * 3600, 6 * 3600 + 900)

    # Clean day for 2027-01-08 attributes a 00:35 EST (05:35 UTC on Jan 9) reading to 2027-01-08.
    manifest = _load_manifest(tmp_path, PATTERN)
    raw_sha = hashlib.sha256(raw_zip).hexdigest()
    edition = Edition("schedule.zip", raw_sha)
    schedules, _ = load_contexts(
        manifest, OCTO_DAY, {date(2026, 12, 1): (edition,)}, lambda _: raw_zip
    )
    after_midnight = datetime(2027, 1, 9, 5, 35, tzinfo=UTC)  # 00:35 EST on Jan 9
    vp = _vp_pb(int(after_midnight.timestamp()), "12E_NIGHT", "12E", "41001").replace(
        b"20261207", b"20270108"
    )
    cleaned = clean_from_inputs(
        manifest,
        OCTO_DAY,
        schedules,
        [DayCapture("vehicle_positions", "vehicle_positions", after_midnight, "vp.pb", vp)],
    )
    assert cleaned.trips["12E_NIGHT"].first_capture == after_midnight
    expected_start = int(datetime(2027, 1, 9, 5, 30, tzinfo=UTC).timestamp())
    assert cleaned.trips["12E_NIGHT"].start == expected_start

    # Live schedule spanning the changeover night keeps each day's stop times separate.
    zip_path = tmp_path / "changeover.zip"
    zip_path.write_bytes(raw_zip)
    built = build_days(
        zip_path, tmp_path / "changeover.sqlite", manifest, [JANV_SAT, OCTO_DAY, date(2027, 1, 7)]
    )
    try:
        assert built[OCTO_DAY] is not None and built[JANV_SAT] is not None
        assert [s[3] for s in built[OCTO_DAY].stops(["12E_NIGHT"])["12E_NIGHT"]] == [
            24 * 3600 + 1800,
            25 * 3600 + 600,
        ]
        assert [s[3] for s in built[JANV_SAT].stops(["12E_NIGHT"])["12E_NIGHT"]] == [
            6 * 3600,
            6 * 3600 + 900,
        ]
    finally:
        for ds in built.values():
            if ds is not None:
                ds.close()


# 5. A date on which both periods run stays refused


def test_overlapping_date_with_same_plain_trip_id_refuses_edition(tmp_path: Path) -> None:
    # OCTO26SEM ends 2027-01-08 and JANV27SEM starts 2027-01-08 (both run on Friday 2027-01-08).
    raw_zip = _zip_from_tables(_two_period_tables(octo_end="20270108", janv_start="20270108"))

    # Refused even when caller asks for a non-overlapping date (edition-wide guard).
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(raw_zip, [date(2026, 12, 15)])
    assert caught.value.reason == "trip_id_prefix_conflict"

    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "overlap_trip.zip"
    zip_path.write_bytes(raw_zip)
    with pytest.raises(SCHEDULE_ERRORS, match="2027-01-08"):
        build_days(zip_path, tmp_path / "overlap.sqlite", manifest, [OCTO_DAY])

    out_dir = tmp_path / "rt_overlap"
    out_dir.mkdir()
    fallback = realtime_schedule(
        zip_path, out_dir, schedule_id_prefix_pattern=PATTERN, provider_id="fixture_prefix"
    )
    assert fallback == zip_path


def test_overlapping_date_with_same_plain_service_id_and_distinct_trips_refuses_edition(
    tmp_path: Path,
) -> None:
    # Two periods whose plain service_id matches (SEM) and both run on 2027-01-08 would
    # double-count service even when their trip_ids do not collide; fail closed.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            octo_end="20270108",
            janv_start="20270108",
            trips=(
                "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
                "OCTO2612E,OCTO26SEM,OCTO2612E_A,Est,0,OCTO2612E1\n"
                "JANV2712E,JANV27SEM,JANV2712E_B,Est,0,JANV2712E1\n"
            ),
            stop_times=(
                "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                "OCTO2612E_A,08:00:00,08:00:00,OCTO2641001,1\n"
                "OCTO2612E_A,08:10:00,08:10:00,OCTO2641002,2\n"
                "JANV2712E_B,08:05:00,08:05:00,JANV2741001,1\n"
                "JANV2712E_B,08:18:00,08:18:00,JANV2741002,2\n"
            ),
        )
    )
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(raw_zip, [OCTO_DAY])
    assert caught.value.reason == "service_id_prefix_conflict"

    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "double_service.zip"
    zip_path.write_bytes(raw_zip)
    with pytest.raises(SCHEDULE_ERRORS, match="2027-01-08"):
        build_days(zip_path, tmp_path / "double_service.sqlite", manifest, [OCTO_DAY])

    out_dir = tmp_path / "rt_double_service"
    out_dir.mkdir()
    assert (
        realtime_schedule(
            zip_path, out_dir, schedule_id_prefix_pattern=PATTERN, provider_id="fixture_prefix"
        )
        == zip_path
    )


def test_holiday_subprefixes_and_distinct_plain_services_on_same_date_are_accepted() -> None:
    # Different holiday trip prefixes (NOEL26, JRAN27) inside OCTO26 and distinct plain
    # service_ids (SEM + SPE) on the same date with distinct trip_ids stay accepted.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            calendar_dates=(
                "service_id,date,exception_type\n"
                "OCTO26SEM,20261225,2\n"
                "OCTO26NOE,20261225,1\n"
                "OCTO26SEM,20270101,2\n"
                "OCTO26JRA,20270101,1\n"
                "NOEL26SPE,20270108,1\n"
            ),
            trips=(
                "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
                "OCTO2612E,OCTO26SEM,OCTO2612E_A,Est,0,OCTO2612E1\n"
                "OCTO2612E,OCTO26NOE,NOEL2612E_HOL,Est,0,OCTO2612E1\n"
                "OCTO2612E,OCTO26JRA,JRAN2712E_HOL,Est,0,OCTO2612E1\n"
                "OCTO2612E,NOEL26SPE,NOEL2612E_SPE,Est,0,OCTO2612E1\n"
                "JANV2712E,JANV27SEM,JANV2712E_A,Est,0,JANV2712E1\n"
            ),
            stop_times=(
                "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                "OCTO2612E_A,08:00:00,08:00:00,OCTO2641001,1\n"
                "OCTO2612E_A,08:10:00,08:10:00,OCTO2641002,2\n"
                "NOEL2612E_HOL,09:00:00,09:00:00,OCTO2641001,1\n"
                "NOEL2612E_HOL,09:10:00,09:10:00,OCTO2641002,2\n"
                "JRAN2712E_HOL,09:00:00,09:00:00,OCTO2641001,1\n"
                "JRAN2712E_HOL,09:10:00,09:10:00,OCTO2641002,2\n"
                "NOEL2612E_SPE,10:00:00,10:00:00,OCTO2641001,1\n"
                "NOEL2612E_SPE,10:10:00,10:10:00,OCTO2641002,2\n"
                "JANV2712E_A,08:05:00,08:05:00,JANV2741001,1\n"
                "JANV2712E_A,08:18:00,08:18:00,JANV2741002,2\n"
            ),
        )
    )
    ctx = _context(raw_zip, [date(2026, 12, 25), date(2027, 1, 1), OCTO_DAY, JANV_DAY])
    assert ctx.days[date(2026, 12, 25)].trip_ids == frozenset({"12E_HOL"})
    assert ctx.days[date(2027, 1, 1)].trip_ids == frozenset({"12E_HOL"})
    assert ctx.days[OCTO_DAY].trip_ids == frozenset({"12E_A", "12E_SPE"})
    assert ctx.days[JANV_DAY].trip_ids == frozenset({"12E_A"})


def test_route_shapes_and_corridor_paths_follow_period_in_force() -> None:
    # Line 31N keeps the same route_id and headsign ("Auteuil") across bookings, but
    # moves its route shape ~1.2 km east in JANV27; OCTO26 has more trips (3 vs 1) so
    # an edition-wide view would draw the October geometry on January 9.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            routes=(
                "route_id,agency_id,route_short_name,route_long_name,route_type\n"
                "OCTO2631N,EX,31,Auteuil,3\n"
                "JANV2731N,EX,31,Auteuil,3\n"
                "JANV27717N,EX,717,Laval-Ouest,3\n"
            ),
            stops=(
                "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
                "OCTO2641001,41001,Arret A,45.550000,-73.700000,0,\n"
                "OCTO2641002,41002,Arret B,45.560000,-73.700000,0,\n"
                "JANV2741001,41001,Arret A,45.550000,-73.700000,0,\n"
                "JANV2741002,41002,Arret B,45.560000,-73.685000,0,\n"
            ),
            shapes=(
                "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                "OCTO2631N1,45.550000,-73.700000,1\n"
                "OCTO2631N1,45.555000,-73.700000,2\n"
                "OCTO2631N1,45.560000,-73.700000,3\n"
                "JANV2731N1,45.550000,-73.700000,1\n"
                "JANV2731N1,45.555000,-73.685000,2\n"
                "JANV2731N1,45.560000,-73.685000,3\n"
                "JANV27717N1,45.550000,-73.700000,1\n"
                "JANV27717N1,45.560000,-73.685000,2\n"
            ),
            trips=(
                "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
                "OCTO2631N,OCTO26SEM,OCTO2631N_T1,Auteuil,0,OCTO2631N1\n"
                "OCTO2631N,OCTO26SEM,OCTO2631N_T2,Auteuil,0,OCTO2631N1\n"
                "OCTO2631N,OCTO26SEM,OCTO2631N_T3,Auteuil,0,OCTO2631N1\n"
                "JANV2731N,JANV27SEM,JANV2731N_T1,Auteuil,0,JANV2731N1\n"
                "JANV27717N,JANV27SEM,JANV27717N_T1,Laval-Ouest,0,JANV27717N1\n"
            ),
            stop_times=(
                "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                "OCTO2631N_T1,08:00:00,08:00:00,OCTO2641001,1\n"
                "OCTO2631N_T1,08:10:00,08:10:00,OCTO2641002,2\n"
                "OCTO2631N_T2,08:20:00,08:20:00,OCTO2641001,1\n"
                "OCTO2631N_T2,08:30:00,08:30:00,OCTO2641002,2\n"
                "OCTO2631N_T3,08:40:00,08:40:00,OCTO2641001,1\n"
                "OCTO2631N_T3,08:50:00,08:50:00,OCTO2641002,2\n"
                "JANV2731N_T1,08:00:00,08:00:00,JANV2741001,1\n"
                "JANV2731N_T1,08:10:00,08:10:00,JANV2741002,2\n"
                "JANV27717N_T1,08:15:00,08:15:00,JANV2741001,1\n"
                "JANV27717N_T1,08:25:00,08:25:00,JANV2741002,2\n"
            ),
        )
    )
    ctx = _context(raw_zip, [OCTO_DAY, JANV_DAY])
    octo_shapes = ctx.route_shapes_for(OCTO_DAY)
    janv_shapes = ctx.route_shapes_for(JANV_DAY)
    assert set(octo_shapes) == {"31N"}
    assert set(janv_shapes) == {"31N", "717N"}
    assert octo_shapes["31N"][0]["shape"]["coordinates"][1] == (-73.7, 45.555)
    assert janv_shapes["31N"][0]["shape"]["coordinates"][1] == (-73.685, 45.555)

    octo_corridors = {
        (route, from_stop, to_stop): coords
        for route, _, from_stop, to_stop, coords in ctx.corridor_paths_for(OCTO_DAY)
    }
    janv_corridors = {
        (route, from_stop, to_stop): coords
        for route, _, from_stop, to_stop, coords in ctx.corridor_paths_for(JANV_DAY)
    }
    assert ("717N", "41001", "41002") not in octo_corridors
    assert ("717N", "41001", "41002") in janv_corridors
    assert octo_corridors["31N", "41001", "41002"][-1] == (-73.7, 45.56)
    assert janv_corridors["31N", "41001", "41002"][-1] == (-73.685, 45.56)
    assert (-73.685, 45.555) in janv_corridors["31N", "41001", "41002"]

    # for_dates() preserves dated shape and corridor selection.
    sliced = ctx.for_dates([JANV_DAY])
    assert sliced.route_shapes_for(JANV_DAY)["31N"][0]["shape"]["coordinates"][1] == (
        -73.685,
        45.555,
    )
    assert sliced.corridor_paths_for(JANV_DAY) == ctx.corridor_paths_for(JANV_DAY)

    # _publish_search_schedule writes maps/v1 and corridors/v1 for each day's active period.
    from tempfile import TemporaryDirectory

    from transit_ops.clean_days import _publish_search_schedule

    with TemporaryDirectory() as td:
        clean = LocalBronzeStorage("local", Path(td))
        _publish_search_schedule(clean, "", ctx, OCTO_DAY, "fixture_prefix")
        _publish_search_schedule(clean, "", ctx, JANV_DAY, "fixture_prefix")
        octo_map = json.loads(clean.read_bytes(f"maps/v1/fixture_prefix/{OCTO_DAY}/v14.json"))
        janv_map = json.loads(clean.read_bytes(f"maps/v1/fixture_prefix/{JANV_DAY}/v14.json"))
        assert set(octo_map["route_shapes"]) == {"31N"}
        assert set(janv_map["route_shapes"]) == {"31N", "717N"}
        assert octo_map["route_shapes"]["31N"][0]["shape"]["coordinates"][1] == [-73.7, 45.555]
        assert janv_map["route_shapes"]["31N"][0]["shape"]["coordinates"][1] == [-73.685, 45.555]
        octo_cor = json.loads(clean.read_bytes(f"corridors/v1/fixture_prefix/{OCTO_DAY}/v14.json"))
        janv_cor = json.loads(clean.read_bytes(f"corridors/v1/fixture_prefix/{JANV_DAY}/v14.json"))
        assert {p[0] for p in octo_cor["paths"]} == {"31N"}
        assert {p[0] for p in janv_cor["paths"]} == {"31N", "717N"}


def test_outside_every_period_chooses_nearest_period_by_date_not_by_name() -> None:
    # OCTO26 (2026-10-31..2027-01-08) and JANV27 (2027-01-12..2027-03-19) leave a
    # three-day gap; alphabetically "JANV27" precedes "OCTO26", so date distance must win.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            octo_end="20270108",
            janv_start="20270112",
            routes=(
                "route_id,agency_id,route_short_name,route_long_name,route_type\n"
                "OCTO2631S,EX,31,Metro Henri-Bourassa,3\n"
                "JANV2731S,EX,31,Metro Cartier,3\n"
            ),
            stops=(
                "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
                "OCTO2641001,41001,Arret A,45.550000,-73.700000,0,\n"
                "OCTO2641002,41002,Arret B,45.560000,-73.700000,0,\n"
                "JANV2741001,41001,Arret A,45.550000,-73.700000,0,\n"
                "JANV2741002,41002,Arret B,45.560000,-73.685000,0,\n"
            ),
            shapes=(
                "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                "OCTO2631S1,45.550000,-73.700000,1\n"
                "OCTO2631S1,45.560000,-73.700000,2\n"
                "JANV2731S1,45.550000,-73.700000,1\n"
                "JANV2731S1,45.560000,-73.685000,2\n"
            ),
            trips=(
                "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n"
                "OCTO2631S,OCTO26SEM,OCTO2631S_T1,Henri-Bourassa,0,OCTO2631S1\n"
                "JANV2731S,JANV27SEM,JANV2731S_T1,Cartier,0,JANV2731S1\n"
            ),
            stop_times=(
                "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                "OCTO2631S_T1,08:00:00,08:00:00,OCTO2641001,1\n"
                "OCTO2631S_T1,08:10:00,08:10:00,OCTO2641002,2\n"
                "JANV2731S_T1,08:00:00,08:00:00,JANV2741001,1\n"
                "JANV2731S_T1,08:10:00,08:10:00,JANV2741002,2\n"
            ),
        )
    )
    before_all = date(2026, 10, 15)  # 16 days before OCTO26 vs 89 before JANV27
    gap_near_octo = date(2027, 1, 9)  # 1 day after OCTO26 vs 3 before JANV27
    gap_near_janv = date(2027, 1, 11)  # 3 days after OCTO26 vs 1 before JANV27
    after_all = date(2027, 4, 1)  # 13 days after JANV27 vs 83 after OCTO26
    ctx = _context(raw_zip, [before_all, gap_near_octo, gap_near_janv, after_all])

    for day, expected_long, expected_lon in (
        (before_all, "Metro Henri-Bourassa", -73.7),
        (gap_near_octo, "Metro Henri-Bourassa", -73.7),
        (gap_near_janv, "Metro Cartier", -73.685),
        (after_all, "Metro Cartier", -73.685),
    ):
        idx = ctx.search_index(day)
        assert idx["routes"][0]["long"] == expected_long
        stop_b = ctx.stop(day, "41002")
        assert stop_b is not None and stop_b.lon == expected_lon
        assert ctx.route_shapes_for(day)["31S"][0]["shape"]["coordinates"][1][0] == expected_lon
        assert ctx.corridor_paths_for(day)[0][4][1][0] == expected_lon


class _ImmediateExecutor:
    def submit(self, fn, *args, **kwargs):
        fut: Future = Future()
        try:
            fut.set_result(fn(*args, **kwargs))
        except BaseException as exc:
            fut.set_exception(exc)
        return fut


def test_live_trip_schedule_returns_empty_when_newest_edition_is_refused(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    manifest = _load_manifest(tmp_path, PATTERN)
    good_zip = _zip_from_tables(_two_period_tables())
    bad_zip = _zip_from_tables(_two_period_tables(octo_end="20270108", janv_start="20270108"))
    raw_root = tmp_path / "raw"
    endpoint = next(
        ep for ep, feed in manifest.endpoints.items() if feed.feed_kind.value == "static_schedule"
    )
    for stamp_day, stamp_ts, payload in (
        ("2026-12-05", "20261205T061700000000Z", good_zip),
        ("2026-12-26", "20261226T061700000000Z", bad_zip),
    ):
        digest = hashlib.sha256(payload).hexdigest()[:12]
        dest = (
            raw_root
            / manifest.id
            / endpoint
            / f"ingested_at_utc={stamp_day}"
            / f"{stamp_ts}__{digest}__gtfs.zip"
        )
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(payload)

    workspace = tmp_path / "work"
    workspace.mkdir()
    live = LiveTripSchedule(
        manifest,
        LocalBronzeStorage("local", raw_root),
        "",
        _ImmediateExecutor(),  # type: ignore[arg-type]
        workspace,
    )
    try:
        with caplog.at_level(logging.WARNING):
            days = live.at(datetime(2026, 12, 26, 15, 0, tzinfo=UTC), wait=True)
        assert days[date(2026, 12, 26)] is None
        assert any(
            "Live trip schedule edition unavailable" in rec.message for rec in caplog.records
        )
    finally:
        live.close()


def test_unprefixed_live_schedule_uses_five_column_stops_and_no_active_services(
    tmp_path: Path,
) -> None:
    manifest = _load_manifest(tmp_path, None)
    raw_zip = _zip_from_tables(_two_period_tables())
    zip_path = tmp_path / "plain.zip"
    zip_path.write_bytes(raw_zip)
    db_path = tmp_path / "plain.sqlite"
    built = build_days(zip_path, db_path, manifest, [OCTO_DAY, JANV_DAY])
    try:
        assert built[OCTO_DAY] is not None
        assert built[OCTO_DAY].active_services is None
        with closing(sqlite3.connect(db_path)) as conn:
            cols = [row[1] for row in conn.execute("PRAGMA table_info(stops)").fetchall()]
        assert cols == ["trip", "seq", "stop", "arrival", "departure"]
    finally:
        for ds in built.values():
            if ds is not None:
                ds.close()


def test_overlapping_date_via_calendar_dates_addition_refuses_edition() -> None:
    # No calendar.txt overlap, but calendar_dates adds JANV27SEM onto 2027-01-08.
    raw_zip = _zip_from_tables(
        _two_period_tables(
            calendar_dates=(
                "service_id,date,exception_type\n"
                "OCTO26SEM,20261225,2\n"
                "OCTO26NOE,20261225,1\n"
                "JANV27SEM,20270108,1\n"
            )
        )
    )
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(raw_zip, [OCTO_DAY])
    assert caught.value.reason == "trip_id_prefix_conflict"


def test_partial_prefix_match_in_multi_booking_edition_stays_refused(tmp_path: Path) -> None:
    tables = _two_period_tables()
    tables["stops.txt"] += "99999,99999,Unprefixed,45.58,-73.73,0,\n"
    raw_zip = _zip_from_tables(tables)
    with pytest.raises(InvalidScheduleEdition) as caught:
        _context(raw_zip, [OCTO_DAY])
    assert caught.value.reason == "id_prefix_partial_match"

    manifest = _load_manifest(tmp_path, PATTERN)
    zip_path = tmp_path / "partial.zip"
    zip_path.write_bytes(raw_zip)
    with pytest.raises(SCHEDULE_ERRORS, match="matched only"):
        build_days(zip_path, tmp_path / "partial.sqlite", manifest, [OCTO_DAY])


def test_realtime_schedule_two_bookings_deduplicates_keys_and_strips_active_day_trips(
    tmp_path: Path,
) -> None:
    raw_zip = _zip_from_tables(_two_period_tables())
    src = tmp_path / "two_bookings.zip"
    src.write_bytes(raw_zip)

    out_janv = tmp_path / "out_janv"
    out_janv.mkdir()
    rewritten = realtime_schedule(
        src,
        out_janv,
        schedule_id_prefix_pattern=PATTERN,
        provider_id="fixture_prefix",
        service_date=JANV_DAY,
    )
    assert rewritten != src
    with ZipFile(rewritten) as zf:
        routes = list(csv.DictReader(io.TextIOWrapper(zf.open("routes.txt"), encoding="utf-8")))
        stops = list(csv.DictReader(io.TextIOWrapper(zf.open("stops.txt"), encoding="utf-8")))
        cal = list(csv.DictReader(io.TextIOWrapper(zf.open("calendar.txt"), encoding="utf-8")))
        trips = list(csv.DictReader(io.TextIOWrapper(zf.open("trips.txt"), encoding="utf-8")))
        st = list(csv.DictReader(io.TextIOWrapper(zf.open("stop_times.txt"), encoding="utf-8")))
        shapes = list(csv.DictReader(io.TextIOWrapper(zf.open("shapes.txt"), encoding="utf-8")))

    # Primary keys must be unique for the Java GTFS-RT validator.
    assert len(routes) == len({r["route_id"] for r in routes}) == 2
    assert len(stops) == len({s["stop_id"] for s in stops}) == 4
    assert len(cal) == len({c["service_id"] for c in cal}) == 4
    assert len(trips) == len({t["trip_id"] for t in trips}) == 5
    # On JANV_DAY, JANV27SEM's trip gets the plain trip_id "12E_T1" so RT joins it.
    by_trip = {t["trip_id"]: t for t in trips}
    assert by_trip["12E_T1"]["service_id"] == "JANV27SEM"
    assert by_trip["OCTO2612E_T1"]["service_id"] == "OCTO26SEM"
    # stop_times matches trips cleanly with no duplicate (trip_id, stop_sequence).
    st_keys = [(row["trip_id"], row["stop_sequence"]) for row in st]
    assert len(st_keys) == len(set(st_keys))
    assert {row["trip_id"] for row in st} == set(by_trip)
    # shapes stay distinct per booking without colliding (shape_id, shape_pt_sequence).
    shape_keys = [(row["shape_id"], row["shape_pt_sequence"]) for row in shapes]
    assert len(shape_keys) == len(set(shape_keys))
