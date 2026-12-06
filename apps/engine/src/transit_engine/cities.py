"""Public city metadata from the same declaration: 2 files as the capture readers."""

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import duckdb

from transit_engine.cancellation import track_connection
from transit_engine.capture import provider_declaration, provider_directory
from transit_engine.revision import compute_answer_revision
from transit_engine.store import CITY, Store

ANSWER_REVISION = compute_answer_revision(Path(__file__).parent, provider_directory())

FEED_KINDS = (
    "static_schedule",
    "gis_static",
    "trip_updates",
    "vehicle_positions",
    "i3_alerts",
    "service_alerts",
)


class UnknownCity(ValueError):
    """The city has no active public declaration."""


def public_declaration(city: str) -> tuple[dict[str, Any], dict[str, Any]]:
    declaration = provider_declaration(city) if CITY.fullmatch(city) else {}
    if declaration.get("stage") == "public":
        overrides = declaration.get("overrides")
        return declaration, overrides if isinstance(overrides, dict) else {}
    raise UnknownCity("unknown city")


def service_zone(declaration: dict[str, Any]) -> ZoneInfo:
    zone = declaration.get("timezone")
    if not isinstance(zone, str):
        raise RuntimeError("missing service timezone")
    return ZoneInfo(zone)


@contextmanager
def service_query(store: Store, city: str) -> Iterator[duckdb.DuckDBPyConnection]:
    declaration, _ = public_declaration(city)
    with track_connection(store.connect()) as conn:
        conn.execute("SET VARIABLE service_timezone = ?", [service_zone(declaration).key])
        yield conn


def _bounds(value: Any) -> list[float] | None:
    return value if isinstance(value, list) else None


def _inputs(feeds: Any) -> dict[str, bool]:
    kinds = {"schedule": "static_schedule", "geometry": "gis_static"}
    enabled = set()
    for feed in feeds or ():
        family = feed["family"]
        if family == "alerts":
            enabled.add(
                "service_alerts"
                if feed.get("format", "gtfs-rt") == "gtfs-rt"
                else "i3_alerts"
            )
        else:
            enabled.add(kinds.get(family, family))
    return {kind: kind in enabled for kind in FEED_KINDS}


def city_catalog() -> dict[str, Any]:
    directory = provider_directory()
    default_city = (directory / "default-city.txt").read_text(encoding="utf-8").strip()
    providers = []
    for path in sorted(directory.glob("*.yaml")):
        city = path.stem
        try:
            declaration, overrides = public_declaration(city)
        except UnknownCity:
            continue
        labels = declaration.get("labels", {})
        fallback = {
            "city": next(iter(labels.values()))["city"],
            "operator": declaration.get("name"),
        }
        map_info = declaration.get("map") or {}
        name_separators = declaration.get("name_separators")
        inputs = _inputs(declaration.get("feeds"))
        # A vehicle field the feed declares unpublished is a gap of the agency, not of Transit.
        unpublished = sorted(
            {
                field
                for field in (declaration.get("unpublished_vehicle_fields") or [])
                if isinstance(field, str) and field
            }
        )
        if "occupancy" in unpublished:
            inputs["occupancy"] = False
        for capability in ("stable_vehicle_ids", "occupancy"):
            if isinstance(overrides.get(capability), bool):
                inputs[capability] = overrides[capability]
        gap = declaration.get("max_gap_seconds")
        attribution = declaration.get("attribution")
        default_locale = declaration.get("default_locale", "en")
        attribution_text = (
            attribution.get(default_locale)
            if isinstance(attribution, dict) and isinstance(attribution.get(default_locale), str)
            else None
        )
        providers.append(
            {
                "id": city,
                "timezone": service_zone(declaration).key,
                # Declared labels as written, with the French "city_of" form where declared.
                "labels": {lang: labels.get(lang, fallback) for lang in ("en", "fr")},
                "bounds": _bounds(overrides.get("bounds")),
                "fit_bounds": _bounds(overrides.get("fit_bounds")),
                "max_bounds": _bounds(overrides.get("max_bounds")),
                "geocode_context": overrides.get("geocode_context"),
                "posters_url": map_info.get("posters_url"),
                "basemap_url": map_info.get("basemap_url"),
                "attribution": attribution_text,
                "live_source_lag_seconds": declaration.get("live_source_lag_seconds", 0),
                # The declared capture spacing after which a missing reading counts as a gap.
                **(
                    {"max_gap_seconds": gap}
                    if isinstance(gap, int) and not isinstance(gap, bool) and gap > 0
                    else {}
                ),
                **({"unpublished_vehicle_fields": unpublished} if unpublished else {}),
                "alert_links": declaration.get("alert_links") or {},
                "inputs": inputs,
                "download_licence": declaration.get("download_licence"),
                **({"name_separators": name_separators} if name_separators is not None else {}),
                # The declared first complete day; earlier dates are outside the city's record.
                **(
                    {"record_from": str(declaration["clean_days_from"])}
                    if declaration.get("clean_days_from")
                    else {}
                ),
                # Labels say, in each language, why these lines have no live reading.
                "lines_without_live_data": [
                    {
                        **{key: gap.get(key, []) for key in ("route_types", "route_ids")},
                        **({"labels": gap["labels"]} if gap.get("labels") else {}),
                    }
                    for gap in declaration.get("lines_without_live_data") or []
                ],
            }
        )
    if default_city not in {provider["id"] for provider in providers}:
        raise RuntimeError("default city must be a public provider")
    return {
        "answer_revision": ANSWER_REVISION,
        "default_provider": default_city,
        "providers": providers,
    }
