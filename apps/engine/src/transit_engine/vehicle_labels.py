"""Read daily vehicle display label side files for labelled networks."""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Collection, Sequence
from datetime import date

from transit_engine.cancellation import check_query
from transit_engine.declarations import UnknownCity, public_declaration
from transit_engine.store import CITY, ProbeSession, Store

VEHICLE_LABELS_PREFIX = "vehicle_labels/v1"
MAX_LABEL_LOOKBACK_DAYS = 30


def city_uses_vehicle_labels(city: str) -> bool:
    """Return whether ``city`` declares a separate vehicle display label source."""
    if not CITY.fullmatch(city):
        return False
    try:
        declaration, overrides = public_declaration(city)
    except UnknownCity:
        return False
    return (
        declaration.get("vehicle_label_source") == "label"
        and overrides.get("stable_vehicle_ids") is not False
    )


def _parse_label_file(raw: bytes) -> dict[str, str]:
    try:
        loaded = json.loads(raw)
    except (UnicodeDecodeError, ValueError):
        return {}
    if not isinstance(loaded, dict):
        return {}
    labels: dict[str, str] = {}
    for vehicle_id, label in loaded.items():
        if not isinstance(vehicle_id, str) or not isinstance(label, str):
            continue
        vid = vehicle_id.strip()
        cleaned = label.strip()
        if vid and cleaned and cleaned != vid:
            labels[vid] = cleaned
    return labels


def load_vehicle_labels(
    store: Store,
    city: str,
    days: Sequence[date | str],
    *,
    only_ids: Collection[str] | None = None,
    session: ProbeSession | None = None,
    max_days: int = MAX_LABEL_LOOKBACK_DAYS,
) -> dict[str, str]:
    """Load vehicle_id -> display label across ``days`` (newest first), zero I/O if unlabelled."""
    if not days or not city_uses_vehicle_labels(city):
        return {}
    wanted = {vid for vid in only_ids if vid} if only_ids is not None else None
    if wanted is not None and not wanted:
        return {}

    ordered = sorted(
        {day.isoformat() if isinstance(day, date) else day for day in days},
        reverse=True,
    )[:max_days]
    resolved: dict[str, str] = {}
    version = store.cleaning_version

    def _read_days(active_session: ProbeSession) -> None:
        for day_text in ordered:
            check_query()
            relative = f"{VEHICLE_LABELS_PREFIX}/{city}/{day_text}/v{version}.json"
            raw = store.read_side_file(relative, session=active_session)
            if raw is None:
                continue
            parsed = _parse_label_file(raw)
            for vid, label in parsed.items():
                resolved.setdefault(vid, label)

    if session is not None:
        _read_days(session)
    else:
        with store.probe_session() as owned_session:
            _read_days(owned_session)
    # Drop any label held by more than one vehicle across the loaded window so
    # multi-day answers preserve uniqueness.
    counts = Counter(resolved.values())
    unique = {
        vid: label
        for vid, label in resolved.items()
        if counts[label] == 1 and label not in resolved
    }
    if wanted is not None:
        return {vid: label for vid, label in unique.items() if vid in wanted}
    return unique


def load_vehicle_label(
    store: Store,
    city: str,
    days: Sequence[date | str],
    vehicle_id: str | None,
    *,
    session: ProbeSession | None = None,
) -> str | None:
    """Resolve one vehicle's display label across ``days``, or None."""
    if not vehicle_id:
        return None
    return load_vehicle_labels(store, city, days, only_ids=(vehicle_id,), session=session).get(
        vehicle_id
    )
