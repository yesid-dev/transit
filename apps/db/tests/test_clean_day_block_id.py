from datetime import date
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import duckdb

from transit_ops.clean_day import CLEANING_VERSION, build_clean_day
from transit_ops.clean_day_output import version_key, write_clean_day
from transit_ops.providers.schedule_archive import ArchiveScheduleContext

DAY = date(2026, 6, 1)


def _schedule_zip(*, with_block_column: bool) -> bytes:
    buf = BytesIO()
    with ZipFile(buf, "w") as archive:
        archive.writestr("routes.txt", "route_id,route_type\n88,3\n")
        if with_block_column:
            archive.writestr(
                "trips.txt",
                "route_id,service_id,trip_id,direction_id,block_id\n"
                "88,s,t1,0,BLK-101\n"
                "88,s,t2,1,BLK-101\n"
                "88,s,t3,0,\n",
            )
        else:
            archive.writestr(
                "trips.txt",
                "route_id,service_id,trip_id,direction_id\n88,s,t1,0\n88,s,t2,1\n",
            )
        archive.writestr(
            "stops.txt",
            "stop_id,stop_name,stop_lat,stop_lon\ns1,Stop 1,45.4,-75.7\ns2,Stop 2,45.41,-75.71\n",
        )
        archive.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            "t1,1,s1,07:00:00,07:00:00\nt1,2,s2,07:20:00,07:20:00\n"
            "t2,1,s2,07:30:00,07:30:00\nt2,2,s1,07:50:00,07:50:00\n"
            + (
                "t3,1,s1,08:00:00,08:00:00\nt3,2,s2,08:20:00,08:20:00\n"
                if with_block_column
                else ""
            ),
        )
        archive.writestr("calendar_dates.txt", "service_id,date,exception_type\ns,20260601,1\n")
    return buf.getvalue()


def test_clean_day_v13_persists_block_id_when_published(tmp_path: Path) -> None:
    assert int(CLEANING_VERSION) >= 13
    raw = _schedule_zip(with_block_column=True)
    schedule = ArchiveScheduleContext(
        provider_id="octranspo",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(DAY,),
        timezone=ZoneInfo("America/Toronto"),
    )
    clean = build_clean_day("octranspo", DAY, {DAY: schedule}, ())
    write_clean_day(clean, tmp_path)
    path = tmp_path / version_key("octranspo", DAY) / "trip_days.parquet"
    rows = dict(
        duckdb.execute("SELECT trip_id, block_id FROM read_parquet(?)", [str(path)]).fetchall()
    )
    assert rows == {"t1": "BLK-101", "t2": "BLK-101", "t3": None}


def test_clean_day_v13_writes_null_block_id_when_column_absent(tmp_path: Path) -> None:
    raw = _schedule_zip(with_block_column=False)
    schedule = ArchiveScheduleContext(
        provider_id="stm",
        dataset_version_id=1,
        edition_sha256=sha256(raw).hexdigest(),
        archive_bytes=raw,
        service_dates=(DAY,),
        timezone=ZoneInfo("America/Toronto"),
    )
    clean = build_clean_day("stm", DAY, {DAY: schedule}, ())
    write_clean_day(clean, tmp_path)
    path = tmp_path / version_key("stm", DAY) / "trip_days.parquet"
    rows = dict(
        duckdb.execute("SELECT trip_id, block_id FROM read_parquet(?)", [str(path)]).fetchall()
    )
    assert rows == {"t1": None, "t2": None}
