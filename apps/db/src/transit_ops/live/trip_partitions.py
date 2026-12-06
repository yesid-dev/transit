"""Pack route-scoped trip reports so publication takes one data PUT per city."""

from __future__ import annotations

import json
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, replace

from transit_ops.live.models import LiveTripUpdate, LiveVehiclePosition

type Range = tuple[int, int]


@dataclass(frozen=True)
class TripPartitions:
    body: bytes
    ranges: dict[str, Range]


def encode(value: object) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    ).encode()


def trip_partitions(
    rows: Sequence[LiveTripUpdate], vehicles: Sequence[LiveVehiclePosition] | None
) -> TripPartitions:
    groups: dict[str, list[LiveTripUpdate]] = defaultdict(list)
    by_trip: dict[str, list[Range]] = defaultdict(list)
    by_stop: dict[str, list[list[object]]] = defaultdict(list)
    vehicle_routes: dict[str, set[str]] = defaultdict(set)
    for vehicle in vehicles or ():
        if vehicle.trip_id is not None and vehicle.route_id is not None:
            vehicle_routes[vehicle.trip_id].add(vehicle.route_id)

    for row in rows:
        trip_id = row.trip_id
        route = row.route_id
        candidates = vehicle_routes.get(trip_id)
        if route is None and candidates and len(candidates) == 1:
            route = next(iter(candidates))
            row = replace(row, route_id=route)
        # A reported trip with no known route remains available by trip or stop.
        group = f"line:{route}" if route is not None else "unassigned"
        groups[group].append(row)
        for stop in row.stops:
            if stop.stop_id is not None:
                # Stop scopes include only their own stop updates. The ID is implied
                # by the range key and restored at the proxy boundary.
                # Positional order is pinned by STOP_REPORT_FIELDS in
                # apps/data-proxy/src/stop-report.ts; keep both sides in sync.
                by_stop[stop.stop_id].append(
                    [
                        trip_id,
                        route,
                        row.direction_id,
                        row.start_date,
                        row.start_time,
                        row.relationship,
                        row.delay,
                        stop.sequence,
                        stop.arrival,
                        stop.departure,
                        stop.arrival_delay,
                        stop.departure_delay,
                        stop.relationship,
                        stop.scheduled_arrival,
                        stop.scheduled_departure,
                        row.trip_headsign,
                    ]
                )

    payload = bytearray()
    ranges: dict[str, Range] = {}
    for key, updates in sorted(groups.items()):
        offset = len(payload)
        payload.extend(b"[")
        for i, row in enumerate(updates):
            if i:
                payload.extend(b",")
            document = encode(row.to_wire())
            by_trip[row.trip_id].append((len(payload), len(document)))
            payload.extend(document)
        payload.extend(b"]")
        if key.startswith("line:"):
            ranges[key] = (offset, len(payload) - offset)

    for trip, parts in sorted(by_trip.items()):
        key = f"trip:{trip}"
        if len(parts) == 1:
            ranges[key] = parts[0]
        else:
            offset = len(payload)
            payload.extend(b"[")
            payload.extend(b",".join(payload[start : start + size] for start, size in parts))
            payload.extend(b"]")
            ranges[key] = (offset, len(payload) - offset)

    for stop_id, calls in sorted(by_stop.items()):
        document = encode(calls)
        ranges[f"stop:{stop_id}"] = (len(payload), len(document))
        payload.extend(document)
    return TripPartitions(bytes(payload), ranges)
