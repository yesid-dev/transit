"""Keep a shared realtime feed to the services of one city's own static schedule.

Some agencies share one realtime feed across several municipalities, while each
city publishes its own static schedule. With ``realtime_scope: static`` a city
keeps only the realtime entities that its schedule names. Route IDs alone are
weak evidence there: short IDs such as "1" repeat across municipalities.
"""

from collections.abc import Callable
from typing import Literal

from transit_ops.providers.alert_record import AlertRecord, InformedEntity

type RealtimeScope = Literal["all", "static"]
type Known = Callable[[str], bool]


def _entity_in_scope(entity: InformedEntity, *, trip: Known, route: Known, stop: Known) -> bool:
    # Selectors of one informed entity narrow it together, so every trip, route
    # or stop it names must belong to the schedule. An entity naming none of them
    # (agency, mode or area only) is not attributable and stays in scope.
    checks = (
        (entity.trip_id, trip),
        (entity.route_id, route),
        (entity.stop_id, stop),
    )
    return all(known(value) for value, known in checks if value)


def alert_in_scope(record: AlertRecord, *, trip: Known, route: Known, stop: Known) -> bool:
    """Whether an alert concerns this city's static schedule.

    An alert without informed entities, or with one entity that does not name a
    trip, route or stop, is kept. Otherwise at least one entity must name only
    trips, routes and stops that the schedule knows.
    """
    entities = record.informed_entities
    return not entities or any(
        _entity_in_scope(entity, trip=trip, route=route, stop=stop) for entity in entities
    )
