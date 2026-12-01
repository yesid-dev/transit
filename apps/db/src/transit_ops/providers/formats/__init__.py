"""Decode GTFS-Realtime payloads without interpreting their fields."""

from google.transit.gtfs_realtime_pb2 import FeedMessage


def decode_gtfs_rt(payload: bytes) -> FeedMessage:
    message = FeedMessage()
    message.ParseFromString(payload)
    return message


__all__ = ["decode_gtfs_rt"]
