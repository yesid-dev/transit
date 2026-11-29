from __future__ import annotations

import hashlib
from datetime import UTC, datetime
from typing import Any

# Identity separator must match the persisted alert content hashes.
_HASH_FIELD_SEP = "\x1f"


def compute_alert_content_hash(
    *,
    alert_id: str | None,
    alert_header_text: str | None,
    description_text: str | None,
    severity: str | None,
    cause: str | None,
    effect: str | None,
    active_period_start_utc: datetime | None,
    active_period_end_utc: datetime | None,
    published_at_utc: datetime | None,
    updated_at_utc: datetime | None,
    extra_active_periods: list[tuple[datetime | None, datetime | None]] | None = None,
) -> str:
    def _ts(value: datetime | None) -> str:
        if value is None:
            return ""
        return str(int(value.timestamp()))

    parts = [
        alert_id or "",
        alert_header_text or "",
        description_text or "",
        severity or "",
        cause or "",
        effect or "",
        _ts(active_period_start_utc),
        _ts(active_period_end_utc),
        _ts(published_at_utc),
        _ts(updated_at_utc),
    ]
    # Append extra-window identity only for multi-period alerts to preserve single-period hashes.
    if extra_active_periods:
        parts.append(",".join(f"{_ts(start)}:{_ts(end)}" for start, end in extra_active_periods))
    canonical = _HASH_FIELD_SEP.join(parts)
    return hashlib.md5(canonical.encode("utf-8")).hexdigest()


def _payload_alerts(payload: object) -> list[object]:
    if isinstance(payload, list):
        return payload
    if not isinstance(payload, dict):
        return []
    for key in ("alerts", "messages", "data", "items", "results"):
        value = payload.get(key)
        if isinstance(value, list):
            return value
    return []


def _value(payload: dict[str, Any], *keys: str) -> object:
    for key in keys:
        if key in payload:
            return payload[key]
    return None


def _primary_language(value: object) -> str:
    if not isinstance(value, str):
        return ""
    language = value.strip().lower().replace("_", "-").split("-", 1)[0]
    return {"fra": "fr", "eng": "en"}.get(language, language)


def _translated_texts(payload: object, language: str = "") -> dict[str, str]:
    if isinstance(payload, str | int | float):
        value = str(payload).strip()
        return {language: value} if value else {}
    if isinstance(payload, dict):
        for key in ("text", "value"):
            if key in payload:
                texts = _translated_texts(
                    payload[key], _primary_language(payload.get("language")) or language
                )
                if texts:
                    return texts
        values = [
            _translated_texts(value, _primary_language(key))
            for key, value in payload.items()
            if 2 <= len(_primary_language(key)) <= 3 and _primary_language(key).isalpha()
        ]
    elif isinstance(payload, list):
        values = [_translated_texts(value, language) for value in payload]
    else:
        return {}
    texts: dict[str, str] = {}
    for variants in values:
        for tag, value in variants.items():
            texts.setdefault(tag, value)
    return texts


def _text(payload: object) -> str | None:
    texts = _translated_texts(payload)
    return texts.get("fr") or next(iter(texts.values()), None)


def _timestamp(value: object) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, int | float):
        return datetime.fromtimestamp(value, tz=UTC)
    if isinstance(value, str):
        normalized = value.strip()
        if not normalized:
            return None
        if normalized.isdigit():
            return datetime.fromtimestamp(int(normalized), tz=UTC)
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        return datetime.fromisoformat(normalized).astimezone(UTC)
    return None


def _period_bounds(period: object) -> tuple[datetime | None, datetime | None]:
    if not isinstance(period, dict):
        return None, None
    return (
        _timestamp(_value(period, "start", "startTime", "start_time")),
        _timestamp(_value(period, "end", "endTime", "end_time")),
    )


def _active_periods(alert: dict[str, Any]) -> list[tuple[datetime | None, datetime | None]]:
    period = _value(alert, "activePeriod", "active_period", "activePeriods", "active_periods")
    if isinstance(period, list):
        return [_period_bounds(item) for item in period]
    if isinstance(period, dict):
        return [_period_bounds(period)]
    return []


def _entity_value(entity: dict[str, Any], *keys: str) -> str | None:
    value = _value(entity, *keys)
    return _text(value)


def _informed_entities(
    alert: dict[str, Any], *, preserve_flat_targets: bool = False
) -> list[dict[str, object]]:
    explicit = _value(alert, "informedEntities", "informed_entities", "entities")
    if isinstance(explicit, list):
        return [entity for entity in explicit if isinstance(entity, dict)]

    routes = _value(alert, "routes", "routeIds", "route_ids")
    stops = _value(alert, "stops", "stopIds", "stop_ids")
    route_ids = [str(route) for route in routes] if isinstance(routes, list) else []
    stop_ids = [str(stop) for stop in stops] if isinstance(stops, list) else []
    if preserve_flat_targets:
        # Separate lists identify targets without specifying route-stop pairs.
        targets: list[dict[str, object]] = [{"routeId": route_id} for route_id in route_ids]
        targets.extend({"stopId": stop_id} for stop_id in stop_ids)
        return targets
    if route_ids and stop_ids:
        return [{"routeId": route_ids[0], "stopId": stop_id} for stop_id in stop_ids]
    if route_ids:
        return [{"routeId": route_id} for route_id in route_ids]
    if stop_ids:
        return [{"stopId": stop_id} for stop_id in stop_ids]
    return []
