from google.transit.gtfs_realtime_pb2 import FeedMessage

from transit_ops.gtfs.rt_identity import resolve_trip_ids

SCHEDULED = {"34194530", "41"}.__contains__


def _feed(*updates: tuple[str, str]) -> FeedMessage:
    feed = FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    for entity_id, trip_id in updates:
        entity = feed.entity.add(id=entity_id)
        entity.trip_update.trip.trip_id = trip_id
    return feed


def _trip_ids(feed: FeedMessage) -> list[str]:
    return [entity.trip_update.trip.trip_id for entity in feed.entity]


def test_entity_id_names_a_trip_update_that_leaves_trip_id_empty():
    feed = _feed(("41", ""))
    resolve_trip_ids(feed.entity, SCHEDULED)
    assert _trip_ids(feed) == ["41"]


def test_extra_updates_never_duplicate_a_trip_another_update_names():
    # One update names its trip; extra updates repeat its entity ID without a trip_id.
    feed = _feed(("34194530", "34194530"), ("34194530", ""), ("34194530", ""))
    resolve_trip_ids(feed.entity, SCHEDULED)
    assert _trip_ids(feed) == ["34194530", "", ""]


def test_an_update_named_under_another_entity_id_still_blocks_the_fill():
    feed = _feed(("first", "41"), ("41", ""))
    resolve_trip_ids(feed.entity, SCHEDULED)
    assert _trip_ids(feed) == ["41", ""]


def test_unnamed_updates_sharing_one_entity_id_name_no_trip():
    feed = _feed(("41", ""), ("41", ""))
    resolve_trip_ids(feed.entity, SCHEDULED)
    assert _trip_ids(feed) == ["", ""]


def test_unscheduled_entity_ids_and_deleted_entities_are_left_alone():
    feed = _feed(("unscheduled", ""), ("41", ""), ("41", ""))
    feed.entity[2].is_deleted = True
    resolve_trip_ids(feed.entity, SCHEDULED)
    assert _trip_ids(feed) == ["", "41", ""]
