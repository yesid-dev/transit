"""Shared sample-capture fixtures for raw capture and freshness tests."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

from google.transit.gtfs_realtime_pb2 import FeedMessage, VehiclePosition

NOW = datetime(2026, 11, 23, 18, tzinfo=UTC)
CONFIG = Path(__file__).resolve().parents[1] / "config" / "providers"


def write_samples(directory: Path, now: datetime, zone: str = "America/Toronto"):
    """Write standalone GTFS and GTFS-RT fixture files for capture tests."""
    static = directory / "schedule.zip"
    day = now.astimezone(ZoneInfo(zone)).strftime("%Y%m%d")
    with ZipFile(static, "w") as archive:
        for name, content in {
            "agency": f"agency_name,agency_url,agency_timezone\nExample,https://example.org,{zone}",
            "routes": "route_id,route_type,route_short_name\nR,3,1",
            "trips": "route_id,service_id,trip_id,shape_id\nR,weekday,T,SHP",
            "stops": "stop_id,stop_name,stop_lat,stop_lon\nS,Example,45,-75\nS2,Second,45.1,-75",
            "stop_times": "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n"
            "T,S,1,12:00:00,12:00:00\nT,S2,2,12:10:00,12:10:00",
            "calendar_dates": f"service_id,date,exception_type\nweekday,{day},1",
            "shapes": "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            "SHP,45,-75,1\nSHP,45.1,-75,2",
        }.items():
            archive.writestr(f"{name}.txt", content + "\n")

    samples = {}
    for endpoint in ("trip_updates", "vehicle_positions", "service_alerts"):
        message = FeedMessage()
        message.header.gtfs_realtime_version = "2.0"
        message.header.timestamp = int((now - timedelta(seconds=5)).timestamp())
        entity = message.entity.add(id="example")
        if endpoint == "trip_updates":
            entity.trip_update.trip.trip_id = "T"
            update = entity.trip_update.stop_time_update.add(stop_id="S", stop_sequence=1)
            update.arrival.delay = 0
            update.departure.delay = 10
        elif endpoint == "vehicle_positions":
            entity.vehicle.trip.trip_id = "T"
            entity.vehicle.stop_id = "S"
            entity.vehicle.current_status = VehiclePosition.IN_TRANSIT_TO
            entity.vehicle.position.latitude = 45
            entity.vehicle.position.longitude = -75
            entity.vehicle.occupancy_percentage = 0
        else:
            entity.alert.informed_entity.add(stop_id="S")
        path = directory / f"{endpoint}.pb"
        path.write_bytes(message.SerializeToString())
        samples[endpoint] = path
    alerts = directory / "i3_alerts.json"
    alerts.write_text(json.dumps([{"id": "example", "title": "Example"}]), encoding="utf-8")
    samples["i3_alerts"] = alerts
    return static, samples
