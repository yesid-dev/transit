"""Test-only projection helper for alert golden corpus comparisons."""

from datetime import datetime

from transit_ops.providers.alert_record import AlertRecord
from transit_ops.providers.formats.alerts_common import _text


def alert_rows(
    records: tuple[AlertRecord, ...],
    *,
    provider_id: str,
    i3_alert_snapshot_id: int,
    captured_at_utc: datetime,
) -> tuple[list[dict[str, object]], list[dict[str, object]], list[dict[str, object]]]:
    parents: list[dict[str, object]] = []
    entities: list[dict[str, object]] = []
    periods: list[dict[str, object]] = []
    seen: set[str] = set()
    for record in records:
        content_hash = record.identity.content_hash()
        if content_hash in seen:
            continue
        seen.add(content_hash)
        key: dict[str, object] = {
            "i3_alert_snapshot_id": i3_alert_snapshot_id,
            "alert_index": record.occurrence_index,
        }
        parents.append(
            {
                **key,
                **_parent(record),
                "provider_id": provider_id,
                "captured_at_utc": captured_at_utc,
            }
        )
        for index, (start, end) in enumerate(record.active_periods):
            periods.append({**key, "period_index": index, "start_utc": start, "end_utc": end})
        for index, entity in enumerate(record.informed_entities):
            entities.append(
                {
                    **key,
                    "entity_index": index,
                    "provider_id": provider_id,
                    "route_id": _text(entity.route_id),
                    "stop_id": _text(entity.stop_id),
                    "trip_id": _text(entity.trip_id),
                    "area_id": _text(entity.area_id),
                    "raw_entity_json": entity.raw,
                }
            )
    return parents, entities, periods


def _parent(record: AlertRecord) -> dict[str, object]:
    start, end = record.active_periods[0] if record.active_periods else (None, None)
    return {
        "alert_id": _text(record.id),
        "alert_header_text": record.header.get("fr") or next(iter(record.header.values()), None),
        "description_text": record.description.get("fr")
        or next(iter(record.description.values()), None),
        "alert_header_text_en": record.header.get("en"),
        "description_text_en": record.description.get("en"),
        "severity": _text(record.severity_level),
        "cause": _text(record.cause),
        "effect": _text(record.effect),
        "url": record.url.get("fr") or next(iter(record.url.values()), None),
        "url_en": record.url.get("en"),
        "active_period_start_utc": start,
        "active_period_end_utc": end,
        "published_at_utc": record.published_at,
        "updated_at_utc": record.updated_at,
        "raw_alert_json": record.raw,
        "content_hash": record.identity.content_hash(),
    }
