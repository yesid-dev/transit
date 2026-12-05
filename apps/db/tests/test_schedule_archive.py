import struct
import zlib
from dataclasses import FrozenInstanceError
from datetime import date
from hashlib import sha256
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile, ZipInfo
from zoneinfo import ZoneInfo

import pytest

from transit_ops.providers.schedule import InvalidScheduleEdition, ScheduleMembersUnknown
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


def test_unstopped_stub_trips_are_skipped_unless_referenced_by_frequencies():
    ctx = context(archive(trips="r,s,t,,,,\nr,s,empty,,,,\n"))
    assert ctx.days[DAY].trip_ids == frozenset({"t"})
    assert ctx.trip(DAY, "empty") is None

    with pytest.raises(InvalidScheduleEdition) as error:
        context(
            archive(
                trips="r,s,t,,,,\nr,s,empty,,,,\n",
                frequencies="empty,25:00:00,26:00:00,600,0\n",
            )
        )
    assert error.value.reason == "missing_trip_endpoints"
