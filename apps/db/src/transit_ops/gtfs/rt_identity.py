"""Resolve realtime trip and route identifiers against the static schedule."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from types import MappingProxyType

from google.transit.gtfs_realtime_pb2 import TripDescriptor


@dataclass(frozen=True)
class RouteIdentity:
    """Static route IDs and the short names that name exactly one of them."""

    route_ids: frozenset[str] = frozenset()
    aliases: Mapping[str, str] = field(default_factory=lambda: MappingProxyType({}))

    @classmethod
    def from_routes(cls, routes: Iterable[tuple[str, str | None]]) -> RouteIdentity:
        """Build from (route_id, route_short_name) pairs, one pair per scheduled route."""
        ids: set[str] = set()
        named: dict[str, set[str]] = {}
        for route_id, short_name in routes:
            ids.add(route_id)
            if short_name:
                named.setdefault(short_name, set()).add(route_id)
        aliases = {name: next(iter(found)) for name, found in named.items() if len(found) == 1}
        return cls(frozenset(ids), MappingProxyType(aliases))

    def resolve(self, route_id: str) -> str:
        """A direct route_id match first; else the one route with this short name."""
        if not route_id or route_id in self.route_ids:
            return route_id
        return self.aliases.get(route_id, route_id)


def resolve_descriptor(
    trip: TripDescriptor,
    entity_id: str | None,
    known_trip: Callable[[str], bool],
    routes: RouteIdentity,
) -> None:
    """Complete a realtime trip descriptor in place.

    A trip update that leaves trip_id empty takes its entity ID when that ID is a
    scheduled trip_id exactly. A route_id that no scheduled route has, but that is
    the short name of exactly one scheduled route, becomes that route's ID.
    """
    if entity_id and not trip.trip_id and known_trip(entity_id):
        trip.trip_id = entity_id
    if trip.route_id:
        resolved = routes.resolve(trip.route_id)
        if resolved != trip.route_id:
            trip.route_id = resolved
