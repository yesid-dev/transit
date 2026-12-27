import gc
import logging
import struct
import tracemalloc
import zlib
from dataclasses import FrozenInstanceError
from datetime import date
from hashlib import sha256
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile, ZipInfo
from zoneinfo import ZoneInfo

import pytest

from transit_ops.providers.schedule import (
    MAX_STUB_TRIP_RATIO,
    InvalidScheduleEdition,
    ScheduledStopTime,
    ScheduleMembersUnknown,
)
from transit_ops.providers.schedule_archive import ArchiveScheduleContext

DAY = date(2026, 3, 8)
FREQUENCY = "trip_id,start_time,end_time,headway_secs\nt,25:00:00,26:00:00,600\n"
HEADERS = {
    "routes": "route_id,route_type",
    "trips": "route_id,service_id,trip_id,direction_id,block_id,shape_id,wheelchair_accessible",
    "stops": "stop_id,stop_name,stop_lat,stop_lon,wheelchair_boarding,parent_station",
    "stop_times": "trip_id,stop_sequence,stop_id,arrival_time,departure_time,timepoint,"
    "shape_dist_traveled",
    "calendar": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,"
    "start_date,end_date",
    "calendar_dates": "service_id,date,exception_type",
    "frequencies": "trip_id,start_time,end_time,headway_secs,exact_times",
}
ROWS = {
    "routes": "r,3\n",
    "trips": "r,s,t,,,,\n",
    "stops": "a,A,,,,\nb,B,,,,\n",
    "stop_times": "t,5,a,25:00:00,25:01:00,,\nt,9,b,26:00:00,26:00:00,,\n",
    "calendar": "s,0,0,0,0,0,0,1,20260308,20260315\n",
    "calendar_dates": "s,20260309,1\ns,20260315,2\n",
}


def archive(*, extra=(), compression=ZIP_STORED, **changes):
    output = BytesIO()
    with ZipFile(output, "w") as zipfile:
        for name, rows in (ROWS | changes).items():
            if rows is not None:
                zipfile.writestr(
                    ZipInfo("nested/" + name.upper() + ".TXT"), HEADERS[name] + "\n" + rows
                )
        for name, data in extra:
            info = ZipInfo()
            info.filename = name
            zipfile.writestr(info, data, compress_type=compression)
    return output.getvalue()


def context(data=None, dates=(DAY,), **identity):
    data = archive() if data is None else data
    options = dict(
        provider_id="p",
        dataset_version_id=1,
        edition_sha256=sha256(data).hexdigest(),
        timezone=ZoneInfo("America/Toronto"),
    )
    options.update(identity)
    return ArchiveScheduleContext(archive_bytes=data, service_dates=dates, **options)


def test_calendar_membership_and_inclusive_bounds():
    dates = (DAY, date(2026, 3, 9), date(2026, 3, 15), date(2026, 3, 22))
    assert [context(dates=dates).days[d].trip_ids for d in dates] == [
        frozenset({"t"}),
        frozenset({"t"}),
        frozenset(),
        frozenset(),
    ]
    assert context(archive(calendar_dates=""), dates=dates).days[dates[2]].trip_ids == {"t"}
    only = context(archive(calendar=None), dates=dates)
    assert [only.days[d].trip_ids for d in dates] == [frozenset(), {"t"}, frozenset(), frozenset()]


def test_corridor_paths_include_the_less_common_stop_pattern():
    ctx = context(
        archive(
            trips="r,s,t,0,,main,\nr,s,u,0,,main,\nr,s,v,0,,branch,\n",
            stops="a,A,45.50,-73.60,,\nb,B,45.51,-73.59,,\nc,C,45.52,-73.58,,\n",
            stop_times=(
                "t,1,a,08:00:00,08:00:00,,\nt,2,b,08:10:00,08:10:00,,\n"
                "u,1,a,09:00:00,09:00:00,,\nu,2,b,09:10:00,09:10:00,,\n"
                "v,1,a,10:00:00,10:00:00,,\nv,2,c,10:10:00,10:10:00,,\n"
            ),
            extra=[
                (
                    "SHAPES.TXT",
                    "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                    "main,45.50,-73.60,1\nmain,45.51,-73.59,2\n"
                    "branch,45.50,-73.60,1\nbranch,45.52,-73.60,2\nbranch,45.52,-73.58,3\n",
                )
            ],
        )
    )
    assert len(ctx.route_shapes["r"]) == 1
    assert ctx.corridor_paths == (
        ("r", 0, "a", "b", ((-73.6, 45.5), (-73.59, 45.51))),
        ("r", 0, "a", "c", ((-73.6, 45.5), (-73.6, 45.52), (-73.58, 45.52))),
    )


@pytest.mark.parametrize(
    "interior,arrival", [("t,7,a,,,,\n", None), ("t,7,a,27:00:00,24:00:00,,\n", 97200)]
)
def test_ordered_geometry_and_endpoint_rows(interior, arrival):
    from transit_ops.providers.schedule import ScheduledStop, ScheduledStopTime, ScheduledTrip

    ctx = context(
        archive(
            trips="r,s,t,1,block,shape,2\n",
            stops="a,A,45,-75,1,parent\nb,B,,,,\n",
            stop_times="t,9,b,26:00:00,26:00:00,1,12.5\n"
            + interior
            + "t,5,a,25:00:00,25:01:00,0,0\n",
        )
    )
    assert ctx.trip(DAY, "t") == ScheduledTrip(
        "t", "r", 1, "s", 5, 90060, 93600, 3, False, "block", "shape", 2
    )
    times = ctx.stop_times(DAY, "t")
    assert times[0] == ScheduledStopTime(5, "a", 90000, 90060, 0, 0.0)
    assert (times[1].stop_sequence, times[1].arrival_s) == (7, arrival)
    assert times[1].departure_s == (None if arrival is None else 86400)
    assert times[2] == ScheduledStopTime(9, "b", 93600, 93600, 1, 12.5)
    assert ctx.stop(DAY, "a") == ScheduledStop("a", 45, -75, 1, "parent")
    assert ctx.stop(DAY, "b") == ScheduledStop("b", None, None, 0, None)
    zero = context(archive(stop_times="t,0,a,00:00:00,00:00:00,,\n"))
    assert zero.trip(DAY, "t").first_stop_sequence == 0


def test_wheelchair_values_are_declared():
    ctx = context(archive(trips="r,s,t,,,,1\n", stops="a,A,45,-75,2,parent\n"))
    assert ctx.trip(DAY, "t").wheelchair_accessible == 1
    assert ctx.stop(DAY, "a").wheelchair_boarding == 2


def test_wheelchair_boarding_inherits_the_parent_station():
    ctx = context(
        archive(
            stops="station,Station,45,-75,1,\n"
            "platform,Platform,45,-75,,station\n"
            "unknown,Unknown,45,-75,,missing\n"
        )
    )
    assert ctx.stop(DAY, "station").wheelchair_boarding == 1
    assert ctx.stop(DAY, "platform").wheelchair_boarding == 1
    assert ctx.stop(DAY, "unknown").wheelchair_boarding == 0


def test_absent_wheelchair_columns_are_null():
    headers = {
        **HEADERS,
        "trips": "route_id,service_id,trip_id,direction_id",
        "stops": "stop_id,stop_name,stop_lat,stop_lon",
    }
    rows = {
        **ROWS,
        "trips": "r,s,t,\n",
        "stops": "a,A,,\n",
    }
    output = BytesIO()
    with ZipFile(output, "w") as zipfile:
        for name, data in rows.items():
            if data is not None:
                zipfile.writestr(
                    ZipInfo("nested/" + name.upper() + ".TXT"), headers[name] + "\n" + data
                )
    ctx = context(output.getvalue())
    assert ctx.trip(DAY, "t").wheelchair_accessible is None
    assert ctx.stop(DAY, "a").wheelchair_boarding is None


@pytest.mark.parametrize(
    "day,expected",
    [(DAY, "2026-03-08T04:00:00+00:00"), (date(2026, 11, 1), "2026-11-01T05:00:00+00:00")],
)
def test_clock_change_anchor(day, expected):
    assert context(dates=(day,)).service_day_start(day).isoformat() == expected
    with pytest.raises(KeyError):
        context(dates=(day,)).service_day_start(date.min)


@pytest.mark.parametrize(
    "frequency,flags",
    [
        (None, (False, False)),
        ("", (False, False)),
        ("t,25:00:00,26:00:00,600,1\n", (True, False)),
        ("t,25:00:00,26:00:00,600,0\n", (True, False)),
        ("t,25:00:00,26:00:00,600,\n", (True, False)),
    ],
)
def test_complete_frequency_evidence(frequency, flags):
    ctx = context(
        archive(
            frequencies=frequency,
            trips=ROWS["trips"] + "r,s,other,,,,\n",
            stop_times=ROWS["stop_times"] + "other,0,a,01:00:00,02:00:00,,\n",
        )
    )
    assert tuple(ctx.trip(DAY, t).frequency_based for t in ("t", "other")) == flags


@pytest.mark.parametrize("data", [None, b"not a zip"])
def test_inventory_and_checksum_refusals(data):
    with pytest.raises(ScheduleMembersUnknown) as error:
        ArchiveScheduleContext(
            provider_id="p",
            dataset_version_id=1,
            edition_sha256="0" * 64,
            archive_bytes=data,
            service_dates=(DAY,),
            timezone=ZoneInfo("UTC"),
        )
    assert error.value.reason == "schedule_members_unknown"
    with pytest.raises(InvalidScheduleEdition, match="checksum_mismatch"):
        context(edition_sha256="0" * 64)


@pytest.mark.parametrize(
    "changes,reason",
    [
        ({"trips": "r,inactive,t,,,,\nr,inactive,t,,,,\n"}, "duplicate_trip_ids"),
        ({"stops": "a,A,,,,\na,Duplicate,,,,\n"}, "duplicate_stop_ids"),
        ({"stop_times": ROWS["stop_times"] * 2}, "duplicate_stop_sequence"),
        ({"stop_times": ""}, "missing_trip_endpoints"),
        ({"stop_times": "t,0,a,00:00:00,,,\n"}, "missing_trip_endpoints"),
        ({"stop_times": "t,0,a,,01:00:00,,\n"}, "missing_trip_endpoints"),
        (
            {"frequencies": "t,25:00:00,26:00:00,0,\nt,25:00:00,26:00:00,600,\n"},
            "invalid_member_row",
        ),
        ({"frequencies": "unknown,25:00:00,26:00:00,10,\n"}, "unknown_frequency_trip"),
        ({"stop_times": "t,bad,a,00:00:00,00:00:00,,\n"}, "invalid_member_row"),
        ({"trips": None}, "invalid_member"),
        ({"calendar": None, "calendar_dates": None}, "invalid_member"),
        ({"extra": [("other/TRIPS.txt", "unused")]}, "duplicate_member_basename"),
        ({"frequencies": None, "extra": [("FREQUENCIES.TXT", b"\xff")]}, "invalid_member"),
        ({"stop_times": None, "extra": [("stop_times.txt", "wrong\nvalue\n")]}, "invalid_member"),
        ({"extra": [("nested\\FREQUENCIES.TXT", "unused")]}, "invalid_member_path"),
        ({"extra": [("C:frequencies.txt", FREQUENCY)]}, "invalid_member_path"),
        ({"frequencies": "t," + "2" * 140000 + ",26:00:00,600,0\n"}, "invalid_member"),
    ],
)
def test_invalid_editions_are_never_partial(changes, reason):
    with pytest.raises(InvalidScheduleEdition) as error:
        context(archive(**changes))
    assert (error.value.reason, error.value.dataset_version_id) == (reason, 1)


@pytest.mark.parametrize(
    "name,compression,cause",
    [
        ("FREQUENCIES.TXT", ZIP_STORED, BadZipFile),
        ("notes.bin", ZIP_STORED, BadZipFile),
        ("frequencies.txt", ZIP_DEFLATED, zlib.error),
    ],
)
def test_unreadable_listed_member_is_not_absent(name, compression, cause):
    data = archive(extra=[(name, FREQUENCY)], compression=compression)
    if compression == ZIP_DEFLATED:
        damaged = bytearray(data)
        with ZipFile(BytesIO(data)) as zipfile:
            offset = zipfile.getinfo(name).header_offset
        name_len, extra_len = struct.unpack_from("<HH", data, offset + 26)
        damaged[offset + 30 + name_len + extra_len] = 7
    else:
        damaged = data.replace(b"25:00:00,26:00:00,600", b"25:00:00,26:00:00,601")
    with pytest.raises(InvalidScheduleEdition) as error:
        context(bytes(damaged))
    assert (error.value.dataset_version_id, error.value.reason) == (1, "invalid_member")
    assert isinstance(error.value.__cause__, cause)


def test_identity_isolation_and_immutable_outputs():
    dates = [DAY]
    ctx = context(dates=dates)
    dates.clear()
    assert ctx.days[DAY].edition_sha256 == sha256(archive()).hexdigest()
    other = context(archive(trips="other,s,t,,,,\n"))
    assert (ctx.trip(DAY, "t").route_id, other.trip(DAY, "t").route_id) == ("r", "other")
    rescoped = ctx.for_dates((DAY, date(2026, 3, 22)))
    assert set(rescoped.days) == {DAY, date(2026, 3, 22)}
    assert rescoped.trip(DAY, "t") == ctx.trip(DAY, "t")
    assert rescoped.trip(date(2026, 3, 22), "t") is None
    assert ctx.for_dates((DAY,)) is ctx
    with pytest.raises(TypeError):
        ctx.days[DAY] = "changed"
    with pytest.raises(FrozenInstanceError):
        ctx.trip(DAY, "t").route_id = "changed"


@pytest.mark.parametrize("name,missing", [("trip", None), ("stop_times", ()), ("stop", None)])
def test_lookup_distinctions(name, missing):
    ctx = context(dates=(DAY, date(2026, 3, 22)))
    lookup = getattr(ctx, name)
    assert lookup(DAY, "absent") == missing
    with pytest.raises(KeyError):
        lookup(date.min, "t")
    assert ctx.trip(date(2026, 3, 22), "t") is None
    assert ctx.stop_times(date(2026, 3, 22), "t") == ()
    assert ctx.stop(date(2026, 3, 22), "a") == ctx.stop(DAY, "a")


def test_search_index_preserves_schedule_names_and_stop_codes():
    payload = archive(
        routes=None,
        stop_times=ROWS["stop_times"] + "orphan,1,a,12:00:00,12:00:00,,\n",
        stops=None,
        extra=(
            (
                "routes.txt",
                "route_id,route_type,route_short_name,route_long_name,route_color\n"
                "r,3,24,Sherbrooke,880000\n",
            ),
            (
                "stops.txt",
                "stop_id,stop_name,stop_lat,stop_lon,stop_code\n"
                "a,Station Crémazie,45.5,-73.6,54321\nb,B,45.6,-73.5,\n",
            ),
        ),
    )
    index = context(payload).search_index(DAY)
    assert index["routes"] == (
        {"id": "r", "short": "24", "long": "Sherbrooke", "type": 3, "color": "880000"},
    )
    assert index["stops"][0] == {
        "id": "a",
        "name": "Station Crémazie",
        "code": "54321",
        "lat": 45.5,
        "lon": -73.6,
        "routes": ["r"],
        "mode": "bus",
    }


def test_map_geometry_uses_the_selected_schedule_branch_and_gtfs_point_order():
    shape = (
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
        "rail,45.51,-73.59,2\n"
        "other,45.4,-73.7,1\n"
        "rail,45.5,-73.6,1\n"
    )
    payload = archive(
        routes="r,0\n",
        trips="r,s,t,1,,rail,\n",
        extra=(("nested/SHAPES.TXT", shape),),
    )
    assert context(payload).route_shapes["r"][0]["shape"] == {
        "type": "LineString",
        "coordinates": [(-73.6, 45.5), (-73.59, 45.51)],
    }


def test_unstopped_stub_trips_are_skipped_unless_referenced_by_frequencies(caplog):
    with caplog.at_level(logging.WARNING, logger="transit_ops.providers.schedule_archive"):
        ctx = context(archive(trips="r,s,t,,,,\nr,s,empty,,,,\n"))
    assert ctx.days[DAY].trip_ids == frozenset({"t"})
    assert ctx.trip(DAY, "empty") is None
    assert any("1 of 2" in record.getMessage() for record in caplog.records)

    with pytest.raises(InvalidScheduleEdition) as error:
        context(
            archive(
                trips="r,s,t,,,,\nr,s,empty,,,,\n",
                frequencies="empty,25:00:00,26:00:00,600,0\n",
            )
        )
    assert error.value.reason == "missing_trip_endpoints"


def test_stub_trip_ratio_guard_warns_and_rejects_excessive_unstopped_trips(caplog):
    valid_count = 38
    stub_count = 2
    total = valid_count + stub_count
    assert stub_count / total <= MAX_STUB_TRIP_RATIO

    trips_ok = "".join(f"r,s,t{i},,,,\n" for i in range(valid_count)) + "".join(
        f"r,s,stub{i},,,,\n" for i in range(stub_count)
    )
    stop_times_ok = "".join(
        f"t{i},1,a,08:00:00,08:00:00,,\nt{i},2,b,08:10:00,08:10:00,,\n"
        for i in range(valid_count)
    )
    with caplog.at_level(logging.WARNING, logger="transit_ops.providers.schedule_archive"):
        ctx = context(archive(trips=trips_ok, stop_times=stop_times_ok))
    assert len(ctx.days[DAY].trip_ids) == valid_count
    assert any(f"{stub_count} of {total}" in record.getMessage() for record in caplog.records)

    caplog.clear()
    excess_stubs = 3
    trips_bad = "".join(f"r,s,t{i},,,,\n" for i in range(total - excess_stubs)) + "".join(
        f"r,s,stub{i},,,,\n" for i in range(excess_stubs)
    )
    stop_times_bad = "".join(
        f"t{i},1,a,08:00:00,08:00:00,,\nt{i},2,b,08:10:00,08:10:00,,\n"
        for i in range(total - excess_stubs)
    )
    assert excess_stubs / total > MAX_STUB_TRIP_RATIO
    with caplog.at_level(logging.WARNING, logger="transit_ops.providers.schedule_archive"):
        with pytest.raises(InvalidScheduleEdition) as error:
            context(archive(trips=trips_bad, stop_times=stop_times_bad))
    assert error.value.reason == "missing_trip_endpoints"
    assert any(f"{excess_stubs} of {total}" in record.getMessage() for record in caplog.records)


def test_interleaved_and_wide_stop_times_preserve_exact_values_and_reject_duplicates():
    wide_seq = (1 << 33) + 7
    payload = archive(
        trips="r,s,t1,,,,\nr,s,t2,,,,\n",
        stop_times=(
            f"t1,{wide_seq},b,08:10:00,08:10:00,1,12.375\n"
            "t2,2,b,09:20:00,09:20:00,,\n"
            "t1,1,a,08:00:00,08:00:00,0,0.0\n"
            "t2,1,a,09:00:00,09:01:00,1,1.25\n"
        ),
    )
    ctx = context(payload)
    assert ctx.stop_times(DAY, "t1") == (
        ScheduledStopTime(1, "a", 28800, 28800, 0, 0.0),
        ScheduledStopTime(wide_seq, "b", 29400, 29400, 1, 12.375),
    )
    assert ctx.stop_times(DAY, "t2") == (
        ScheduledStopTime(1, "a", 32400, 32460, 1, 1.25),
        ScheduledStopTime(2, "b", 33600, 33600, None, None),
    )

    dup_payload = archive(
        trips="r,s,t1,,,,\nr,s,t2,,,,\n",
        stop_times=(
            "t1,1,a,08:00:00,08:00:00,,\n"
            "t2,1,a,09:00:00,09:00:00,,\n"
            "t1,1,b,08:10:00,08:10:00,,\n"
        ),
    )
    with pytest.raises(InvalidScheduleEdition) as error:
        context(dup_payload)
    assert error.value.reason == "duplicate_stop_sequence"


def test_search_index_lists_only_routes_in_force_by_calendar_span():
    # DAY is Sunday 2026-03-08.
    payload = archive(
        routes=None,
        trips=(
            "r_cur,s_cur,t_cur,0,,,\n"
            "r_next,s_next,t_next,0,,,\n"
            "r_wd,s_wd,t_wd,0,,,\n"
            "r_exc,s_exc,t_exc,0,,,\n"
        ),
        stops=None,
        stop_times=(
            "t_cur,1,a,08:00:00,08:00:00,,\nt_cur,2,b,08:10:00,08:10:00,,\n"
            "t_next,1,a,08:00:00,08:00:00,,\nt_next,2,b,08:10:00,08:10:00,,\n"
            "t_wd,1,a,09:00:00,09:00:00,,\nt_wd,2,b,09:10:00,09:10:00,,\n"
            "t_exc,1,a,10:00:00,10:00:00,,\nt_exc,2,b,10:10:00,10:10:00,,\n"
        ),
        calendar=(
            "s_cur,1,1,1,1,1,1,1,20260301,20260331\n"
            "s_next,1,1,1,1,1,1,1,20260401,20260630\n"
            "s_wd,1,1,1,1,1,0,0,20260302,20260331\n"
        ),
        calendar_dates=(
            "s_exc,20260302,1\n"
            "s_exc,20260320,1\n"
            "s_exc,20260325,2\n"
        ),
        extra=(
            (
                "routes.txt",
                "route_id,route_type,route_short_name,route_long_name,route_color\n"
                "r_cur,3,745,Current Booking,\n"
                "r_next,3,745,Upcoming Booking,\n"
                "r_wd,3,10,Weekday Only,\n"
                "r_exc,3,99,Exception Span,\n"
                "r_empty,3,500,No Trips,\n",
            ),
            (
                "stops.txt",
                "stop_id,stop_name,stop_lat,stop_lon,stop_code\n"
                "a,Stop A,45.5,-73.6,1001\n"
                "b,Stop B,45.6,-73.5,1002\n",
            ),
        ),
    )
    ctx = context(payload)

    sunday_index = ctx.search_index(DAY)
    assert [route["id"] for route in sunday_index["routes"]] == ["r_cur", "r_exc", "r_wd"]
    assert [route["short"] for route in sunday_index["routes"]] == ["745", "99", "10"]
    assert sunday_index["stops"][0]["routes"] == ["r_cur", "r_exc", "r_wd"]
    assert set(sunday_index["route_directions"]) == {"r_cur", "r_exc", "r_wd"}

    # After the exception-only service's latest added date (2026-03-20), removal
    # on 2026-03-25 does not extend its span.
    later_march = ctx.search_index(date(2026, 3, 22))
    assert [route["id"] for route in later_march["routes"]] == ["r_cur", "r_wd"]
    assert later_march["stops"][0]["routes"] == ["r_cur", "r_wd"]

    # Once the upcoming booking takes effect, only its routes appear.
    april_index = ctx.search_index(date(2026, 4, 15))
    assert [route["id"] for route in april_index["routes"]] == ["r_next"]
    assert april_index["stops"][0]["routes"] == ["r_next"]
    assert set(april_index["route_directions"]) == {"r_next"}

    # A day outside every calendar has no service in force: the whole edition is
    # listed (every route that has trips) instead of an empty index.
    after_all = ctx.search_index(date(2026, 8, 1))
    assert [route["id"] for route in after_all["routes"]] == ["r_cur", "r_exc", "r_next", "r_wd"]
    assert after_all["stops"][0]["routes"] == ["r_cur", "r_exc", "r_next", "r_wd"]


def _synthetic_schedule_bytes(
    *, num_trips: int = 10_000, stops_per_trip: int = 30, num_stops: int = 500, num_routes: int = 30
) -> bytes:
    buf = BytesIO()
    with ZipFile(buf, "w", compression=ZIP_STORED) as zf:
        routes = ["route_id,route_short_name,route_long_name,route_type"]
        routes.extend(f"R{r},{r + 1},Route {r + 1},3" for r in range(num_routes))
        zf.writestr("routes.txt", "\n".join(routes) + "\n")

        stops = ["stop_id,stop_code,stop_name,stop_lat,stop_lon"]
        stops.extend(
            f"S{s},{10000 + s},Stop {s},{45.4 + s * 0.0005:.5f},{-73.7 + s * 0.0005:.5f}"
            for s in range(num_stops)
        )
        zf.writestr("stops.txt", "\n".join(stops) + "\n")

        zf.writestr(
            "calendar.txt",
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,"
            "start_date,end_date\n"
            "WD,1,1,1,1,1,0,0,20260301,20260630\n"
            "SAT,0,0,0,0,0,1,0,20260301,20260630\n"
            "SUN,0,0,0,0,0,0,1,20260301,20260630\n",
        )

        services = ("WD", "SAT", "SUN")
        trips = ["route_id,service_id,trip_id,trip_headsign,direction_id,block_id"]
        stop_times = [
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time,timepoint,shape_dist_traveled"
        ]
        for t in range(num_trips):
            rid = f"R{t % num_routes}"
            sid = services[t % 3]
            tid = f"T{t:06d}"
            direction = t % 2
            bid = f"B{t // 10}"
            trips.append(f"{rid},{sid},{tid},Terminal {direction},{direction},{bid}")
            base_min = 300 + (t % 900)
            stop_base = (t % 20) * 10
            for seq in range(1, stops_per_trip + 1):
                hh, mm = divmod(base_min + seq * 2, 60)
                stamp = f"{hh:02d}:{mm:02d}:00"
                stop_id = f"S{(stop_base + seq) % num_stops}"
                tp = "1" if seq in (1, stops_per_trip) else "0"
                dist = f"{(seq - 1) * 0.45:.2f}"
                stop_times.append(f"{tid},{seq},{stop_id},{stamp},{stamp},{tp},{dist}")
        zf.writestr("trips.txt", "\n".join(trips) + "\n")
        zf.writestr("stop_times.txt", "\n".join(stop_times) + "\n")
    return buf.getvalue()


def test_parsed_schedule_edition_retained_memory_stays_compact():
    num_trips = 10_000
    stops_per_trip = 30
    total_rows = num_trips * stops_per_trip
    data = _synthetic_schedule_bytes(num_trips=num_trips, stops_per_trip=stops_per_trip)
    digest = sha256(data).hexdigest()

    gc.collect()
    tracemalloc.start()
    try:
        before, _ = tracemalloc.get_traced_memory()
        ctx = ArchiveScheduleContext(
            provider_id="synthetic",
            dataset_version_id=1,
            edition_sha256=digest,
            archive_bytes=data,
            service_dates=(date(2026, 3, 9), date(2026, 3, 8), date(2026, 3, 10)),
            timezone=ZoneInfo("America/Toronto"),
        )
        gc.collect()
        after, _ = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    retained_per_row = (after - before) / total_rows
    # Flat typed arrays + slotted trip metadata retain ~39 B/row (down from ~282 B/row
    # with per-row unslotted dataclasses); 64 B/row keeps headroom across platforms while
    # catching any regression back toward per-row Python objects.
    assert retained_per_row < 64.0, f"retained {retained_per_row:.1f} B/row >= 64.0 B/row"

    sample = ctx.stop_times(date(2026, 3, 9), "T000000")
    assert len(sample) == stops_per_trip
    assert sample[0] == ScheduledStopTime(1, "S1", 18120, 18120, 1, 0.0)
    assert sample[-1] == ScheduledStopTime(30, "S30", 21600, 21600, 1, 13.05)


def test_search_index_carries_agency_only_for_multi_agency_timetables():
    import json

    from transit_ops.providers.schedule_merge import merged_schedule_archive

    routes_csv = (
        "route_id,agency_id,route_short_name,route_long_name,route_type,route_color\n"
        "610,1,610,North Loop,3,0055AA\n"
        "F610,2,610,Westpark,3,AA5500\n"
        "no_id,,10,Unassigned,3,\n"
        "unknown_id,99,11,Unknown Agency,3,\n"
        "unnamed_id,3,12,Unnamed Agency,3,\n"
    )
    trips_csv = (
        "610,s,t1,0,,,\n"
        "F610,s,t2,0,,,\n"
        "no_id,s,t3,0,,,\n"
        "unknown_id,s,t4,0,,,\n"
        "unnamed_id,s,t5,0,,,\n"
    )
    stop_times_csv = "".join(
        f"{tid},1,a,08:00:00,08:00:00,,\n{tid},2,b,08:10:00,08:10:00,,\n"
        for tid in ("t1", "t2", "t3", "t4", "t5")
    )

    two_agencies = archive(
        routes=None,
        trips=trips_csv,
        stop_times=stop_times_csv,
        extra=(
            ("routes.txt", routes_csv),
            (
                "agency.txt",
                "agency_id,agency_name,agency_url,agency_timezone\n"
                "1,Main Transit,https://main.example,America/Toronto\n"
                "2,Partner Transit,https://partner.example,America/Toronto\n"
                "3,,https://unnamed.example,America/Toronto\n",
            ),
        ),
    )
    by_id = {row["id"]: row for row in context(two_agencies).search_index(DAY)["routes"]}
    # Colliding short names ("610" vs "F610" both short "610") stay separated by route_id.
    assert by_id["610"]["agency"] == "Main Transit"
    assert by_id["F610"]["agency"] == "Partner Transit"
    assert by_id["610"]["short"] == by_id["F610"]["short"] == "610"
    for omitted in ("no_id", "unknown_id", "unnamed_id"):
        assert "agency" not in by_id[omitted]

    # Single-agency, duplicate-name, missing-column, empty, and absent agency.txt all stay
    # byte-for-byte identical in search_index output.
    baseline_payload = archive(
        routes=None,
        trips=trips_csv,
        stop_times=stop_times_csv,
        extra=(("routes.txt", routes_csv),),
    )
    baseline_bytes = json.dumps(
        context(baseline_payload).search_index(DAY), ensure_ascii=False, separators=(",", ":")
    )
    for agency_body in (
        "agency_id,agency_name\n1,Main Transit\n",
        "agency_id,agency_name\n1,Main Transit\n2,Main Transit\n",
        "agency_id,agency_name\n,Main Transit\n",
        "agency_id,agency_url\n1,https://main.example\n2,https://partner.example\n",
        "",
    ):
        single = archive(
            routes=None,
            trips=trips_csv,
            stop_times=stop_times_csv,
            extra=(("routes.txt", routes_csv), ("agency.txt", agency_body)),
        )
        encoded = json.dumps(
            context(single).search_index(DAY), ensure_ascii=False, separators=(",", ":")
        )
        assert encoded == baseline_bytes
        assert all("agency" not in row for row in context(single).search_index(DAY)["routes"])

    # Merged timetables (like Waterloo's bus + LRT archives) omit agency when one company runs
    # both, and carry each company when two companies are merged.
    part_a = archive(
        routes=None,
        trips="bus1,s,tb1,0,,,\n",
        stop_times="tb1,1,a,08:00:00,08:00:00,,\ntb1,2,b,08:10:00,08:10:00,,\n",
        extra=(
            ("routes.txt", "route_id,agency_id,route_short_name,route_type\nbus1,1,7,3\n"),
            ("agency.txt", "agency_id,agency_name\n1,Grand River Transit\n"),
        ),
    )
    part_b_same = archive(
        routes=None,
        trips="ion1,s,ti1,0,,,\n",
        stop_times="ti1,1,a,09:00:00,09:00:00,,\nti1,2,b,09:10:00,09:10:00,,\n",
        extra=(
            ("routes.txt", "route_id,agency_id,route_short_name,route_type\nion1,1,301,0\n"),
            ("agency.txt", "agency_id,agency_name\n1,Grand River Transit\n"),
        ),
    )
    merged_same = context(merged_schedule_archive([part_a, part_b_same])).search_index(DAY)
    assert all("agency" not in row for row in merged_same["routes"])

    part_b_other = archive(
        routes=None,
        trips="partner1,s,tp1,0,,,\n",
        stop_times="tp1,1,a,09:00:00,09:00:00,,\ntp1,2,b,09:10:00,09:10:00,,\n",
        extra=(
            ("routes.txt", "route_id,agency_id,route_short_name,route_type\npartner1,2,201,3\n"),
            ("agency.txt", "agency_id,agency_name\n2,Regional Partner\n"),
        ),
    )
    merged_two = {
        row["id"]: row
        for row in context(merged_schedule_archive([part_a, part_b_other])).search_index(DAY)[
            "routes"
        ]
    }
    assert merged_two["bus1"]["agency"] == "Grand River Transit"
    assert merged_two["partner1"]["agency"] == "Regional Partner"


def test_prefixed_multi_agency_schedules_preserve_agency_in_search_index():
    # schedule_id_prefix_pattern across two booking periods
    booking_archive = archive(
        routes=None,
        trips="OCT26_1,OCT26_S,OCT26_T1,0,,,\nJAN27_1,JAN27_S,JAN27_T1,0,,,\n",
        stops="OCT26_A,A,45.5,-73.6,,\nOCT26_B,B,45.6,-73.5,,\n"
        "JAN27_A,A,45.5,-73.6,,\nJAN27_B,B,45.6,-73.5,,\n",
        stop_times=(
            "OCT26_T1,1,OCT26_A,08:00:00,08:00:00,,\nOCT26_T1,2,OCT26_B,08:10:00,08:10:00,,\n"
            "JAN27_T1,1,JAN27_A,08:00:00,08:00:00,,\nJAN27_T1,2,JAN27_B,08:10:00,08:10:00,,\n"
        ),
        calendar=(
            "OCT26_S,1,1,1,1,1,1,1,20260301,20260310\n"
            "JAN27_S,1,1,1,1,1,1,1,20260311,20260320\n"
        ),
        calendar_dates="",
        extra=(
            (
                "routes.txt",
                "route_id,agency_id,route_short_name,route_long_name,route_type\n"
                "OCT26_1,A,1,Old Main,3\n"
                "JAN27_1,B,1,Partner Main,3\n",
            ),
            ("agency.txt", "agency_id,agency_name\nA,Main Transit\nB,Partner Transit\n"),
        ),
    )
    booking_ctx = context(
        booking_archive,
        dates=(date(2026, 3, 8), date(2026, 3, 15)),
        schedule_id_prefix_pattern="^[A-Z]{3}[0-9]{2}_",
    )
    assert booking_ctx.search_index(date(2026, 3, 8))["routes"][0]["agency"] == "Main Transit"
    assert booking_ctx.search_index(date(2026, 3, 15))["routes"][0]["agency"] == "Partner Transit"

    # route_id_prefix_pattern
    route_prefixed = archive(
        routes=None,
        trips="0126-201,s,t1,0,,,\n0126-610,s,t2,0,,,\n",
        stop_times=(
            "t1,1,a,08:00:00,08:00:00,,\nt1,2,b,08:10:00,08:10:00,,\n"
            "t2,1,a,09:00:00,09:00:00,,\nt2,2,b,09:10:00,09:10:00,,\n"
        ),
        extra=(
            (
                "routes.txt",
                "route_id,agency_id,route_short_name,route_type\n"
                "0126-201,2,201,3\n"
                "0126-610,1,610,3\n",
            ),
            ("agency.txt", "agency_id,agency_name\n1,Main Transit\n2,St. Albert Transit\n"),
        ),
    )
    prefixed_ctx = context(route_prefixed, route_id_prefix_pattern="^[0-9]{4}-")
    prefixed_by_id = {row["id"]: row for row in prefixed_ctx.search_index(DAY)["routes"]}
    assert prefixed_by_id["201"]["agency"] == "St. Albert Transit"
    assert prefixed_by_id["610"]["agency"] == "Main Transit"
