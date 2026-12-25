"""Resolve realtime trip and route identifiers against the static schedule."""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field, replace
from types import MappingProxyType

from google.transit.gtfs_realtime_pb2 import FeedEntity, TripDescriptor

from transit_ops.providers.alert_record import AlertRecord
from transit_ops.providers.schedule_ids import ScheduleIdNormalizer


@dataclass(frozen=True)
class RouteIdentity:
    """One service day's route IDs and the short names that name exactly one of them.

    Build one per service day: versioned route IDs can change between editions,
    and a short name that names two days' versions would otherwise look ambiguous.

    A provider that declares ``route_id_prefix_pattern`` publishes realtime route IDs
    with the same rotating edition prefix as its static routes. Its route IDs are
    stored stripped, so a prefixed realtime route ID resolves to the stripped ID,
    whichever edition's prefix it carries.
    """

    route_ids: frozenset[str] = frozenset()
    aliases: Mapping[str, str] = field(default_factory=lambda: MappingProxyType({}))
    route_prefix: ScheduleIdNormalizer | None = None

    @classmethod
    def from_routes(
        cls,
        routes: Iterable[tuple[str, str | None]],
        *,
        route_prefix: ScheduleIdNormalizer | None = None,
    ) -> RouteIdentity:
        """Build from (route_id, route_short_name) pairs, one pair per scheduled route."""
        ids: set[str] = set()
        named: dict[str, set[str]] = {}
        for route_id, short_name in routes:
            ids.add(route_id)
            if short_name:
                named.setdefault(short_name, set()).add(route_id)
        aliases = {name: next(iter(found)) for name, found in named.items() if len(found) == 1}
        return cls(frozenset(ids), MappingProxyType(aliases), route_prefix)

    def resolve(self, route_id: str) -> str:
        """A direct route_id match first; then the stripped prefixed ID; else the short name."""
        if not route_id or route_id in self.route_ids:
            return route_id
        if self.route_prefix is not None:
            stripped = self.route_prefix.strip(route_id)
            if stripped != route_id:
                return stripped
        return self.aliases.get(route_id, route_id)

    def resolve_descriptor(self, trip: TripDescriptor) -> None:
        """Replace a descriptor's route short name with its route ID, in place."""
        if trip.route_id:
            resolved = self.resolve(trip.route_id)
            if resolved != trip.route_id:
                trip.route_id = resolved

    def resolve_alerts(self, records: Iterable[AlertRecord]) -> tuple[AlertRecord, ...]:
        """Alert records whose informed route short names name their route IDs."""
        resolved = []
        for record in records:
            entities = tuple(
                replace(entity, route_id=self.resolve(entity.route_id))
                if entity.route_id and self.resolve(entity.route_id) != entity.route_id
                else entity
                for entity in record.informed_entities
            )
            changed = entities != record.informed_entities
            resolved.append(replace(record, informed_entities=entities) if changed else record)
        return tuple(resolved)


def resolve_trip_ids(entities: Iterable[FeedEntity], known_trip: Callable[[str], bool]) -> None:
    """Give trip updates that leave trip_id empty their entity ID, when that is a scheduled trip.

    Some feeds repeat a trip's entity ID on extra updates without a trip_id, next to the
    update that names the trip. The entity ID fills an empty trip_id only when no update
    in the feed names that trip and exactly one update leaves trip_id empty under that
    entity ID, so the fill never turns one dated trip into duplicate updates.
    """
    updates = [
        entity for entity in entities if not entity.is_deleted and entity.HasField("trip_update")
    ]
    named = {entity.trip_update.trip.trip_id for entity in updates}
    unnamed = Counter(entity.id for entity in updates if not entity.trip_update.trip.trip_id)
    for entity in updates:
        trip = entity.trip_update.trip
        if (
            entity.id
            and not trip.trip_id
            and entity.id not in named
            and unnamed[entity.id] == 1
            and known_trip(entity.id)
        ):
            trip.trip_id = entity.id
