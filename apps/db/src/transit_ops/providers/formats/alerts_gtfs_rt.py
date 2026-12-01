"""GTFS-Realtime alert occurrences, without storage or caller activation."""

from typing import Any, cast

from google.transit import gtfs_realtime_pb2

from transit_ops.providers.alert_record import AlertIdentityInputs, AlertRecord, InformedEntity
from transit_ops.providers.formats import decode_gtfs_rt
from transit_ops.providers.formats.alerts_common import _text, _timestamp, _translated_texts


def _has_field(message: Any, field_name: str) -> bool:
    try:
        return bool(message.HasField(field_name))
    except ValueError:
        return False


def _enum_name(enum_type: Any, value: int) -> str:
    try:
        return str(enum_type.Name(value))
    except ValueError:
        return str(value)


def _translations(translated_string: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for translation in translated_string.translation:
        text = translation.text
        if not text:
            continue
        item: dict[str, str] = {"text": text}
        if translation.language:
            item["language"] = translation.language
        out.append(item)
    return out


def _informed_entity(selector: Any) -> dict[str, object]:
    out: dict[str, object] = {}
    if selector.agency_id:
        out["agencyId"] = selector.agency_id
    if selector.route_id:
        out["routeId"] = selector.route_id
    if selector.stop_id:
        out["stopId"] = selector.stop_id
    if _has_field(selector, "trip") and selector.trip.trip_id:
        out["tripId"] = selector.trip.trip_id
    if _has_field(selector, "route_type"):
        out["routeType"] = selector.route_type
    return out


def _active_period(alert: Any) -> list[dict[str, int]] | None:
    periods: list[dict[str, int]] = []
    for time_range in alert.active_period:
        period: dict[str, int] = {}
        if _has_field(time_range, "start"):
            period["start"] = int(time_range.start)
        if _has_field(time_range, "end"):
            period["end"] = int(time_range.end)
        if period:
            periods.append(period)
    return periods or None


def gtfs_rt_alerts(
    payload: bytes, message: gtfs_realtime_pb2.FeedMessage | None = None
) -> tuple[AlertRecord, ...]:
    source = decode_gtfs_rt(payload) if message is None else message
    records: list[AlertRecord] = []
    for entity in source.entity:
        if _has_field(entity, "alert"):
            records.append(_record(entity, len(records)))
    return tuple(records)


def _raw(entity: Any) -> dict[str, object]:
    alert = entity.alert
    raw: dict[str, object] = {"id": entity.id or None}
    for field, key in (("header_text", "header"), ("description_text", "description")):
        if _has_field(alert, field):
            raw[key] = _translations(getattr(alert, field))
    for field, key, enum in (
        ("cause", "cause", gtfs_realtime_pb2.Alert.Cause),
        ("effect", "effect", gtfs_realtime_pb2.Alert.Effect),
        ("severity_level", "severity", gtfs_realtime_pb2.Alert.SeverityLevel),
    ):
        if _has_field(alert, field):
            raw[key] = _enum_name(enum, getattr(alert, field))
    if _has_field(alert, "url") and (url := _translations(alert.url)):
        raw["url"] = url
    if (periods := _active_period(alert)) is not None:
        raw["activePeriod"] = periods
    raw["informedEntities"] = [
        item for selector in alert.informed_entity if (item := _informed_entity(selector))
    ]
    return raw


def _record(entity: Any, index: int) -> AlertRecord:
    raw = _raw(entity)
    periods = tuple(
        (_timestamp(p.get("start")), _timestamp(p.get("end")))
        for p in cast(list[dict[str, int]], raw.get("activePeriod", []))
    )
    selectors = tuple(
        InformedEntity(
            cast(str | None, s.get("agencyId")),
            cast(str | None, s.get("routeId")),
            cast(int | None, s.get("routeType")),
            cast(str | None, s.get("stopId")),
            None,
            cast(str | None, s.get("tripId")),
            s,
        )
        for s in cast(list[dict[str, object]], raw["informedEntities"])
    )
    cause, effect, severity = (_text(raw.get(key)) for key in ("cause", "effect", "severity"))
    identity = AlertIdentityInputs(
        _text(raw["id"]),
        _text(raw.get("header")),
        _text(raw.get("description")),
        severity,
        cause,
        effect,
        *(periods[0] if periods else (None, None)),
        None,
        None,
        periods[1:],
    )
    return AlertRecord(
        index,
        cast(str | None, raw["id"]),
        _translated_texts(raw.get("header")),
        _translated_texts(raw.get("description")),
        _translated_texts(raw.get("url")),
        cause,
        effect,
        severity,
        cause,
        effect,
        periods,
        selectors,
        None,
        None,
        identity,
        raw,
        selector_keys=tuple(
            selector.SerializePartialToString(deterministic=True).hex()
            for selector in entity.alert.informed_entity
        ),
    )
