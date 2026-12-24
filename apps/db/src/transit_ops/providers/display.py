"""The ``show-provider`` document: a declaration in the CLI's long-standing JSON shape."""

from typing import Any

from transit_ops.providers.declaration import Bounds, Declaration, FeedAuth, FeedDeclaration
from transit_ops.settings import Settings


def _bounds(box: Bounds | None) -> dict[str, float] | None:
    if box is None:
        return None
    west, south, east, north = box
    return {
        "min_latitude": south,
        "max_latitude": north,
        "min_longitude": west,
        "max_longitude": east,
    }


def _auth(auth: FeedAuth | None) -> dict[str, Any]:
    signature = auth.signature if auth is not None else None
    if auth is None:
        kind = "none"
    else:
        kind = "api_key_signed" if signature is not None else "api_key"
    return {
        "auth_type": kind,
        "credential_env_var": auth.secret_env if auth is not None else None,
        "auth_header_name": auth.header if auth is not None else None,
        "auth_query_param": auth.query if auth is not None else None,
        "signing_secret_env_var": signature.secret_env if signature is not None else None,
        "signature_query_param": signature.query if signature is not None else None,
        "signature_scheme": signature.scheme.value if signature is not None else None,
        "notes": None,
    }


def _feed(declaration: Declaration, feed: FeedDeclaration, settings: Settings) -> dict[str, Any]:
    return {
        "endpoint_key": feed.endpoint_key,
        "feed_kind": feed.feed_kind.value,
        "source_format": feed.source_format.value,
        "source_url": str(feed.url) if feed.url is not None else None,
        "source_url_env_var": feed.url_env,
        "documentation_url": str(declaration.licence.terms_url),
        "auth": _auth(feed.auth),
        "refresh_phase_seconds": feed.phase_seconds,
        "refresh_interval_seconds": feed.interval_seconds,
        "is_enabled": True,
        "resolved_source_url": feed.resolved_url(settings),
    }


def _public(declaration: Declaration) -> dict[str, Any]:
    overrides = declaration.overrides
    map_block = declaration.map
    public: dict[str, Any] = {
        "enabled": declaration.is_public,
        "labels": {
            locale: {"city": label.city, "operator": label.operator}
            for locale, label in declaration.labels.items()
        },
        "fit_bounds": _bounds(overrides.fit_bounds if overrides else None),
        "max_bounds": _bounds(overrides.max_bounds if overrides else None),
        "basemap_bounds": _bounds(map_block.basemap_bounds if map_block else None),
        "geocode_context": overrides.geocode_context if overrides else None,
    }
    if declaration.stable_vehicle_ids is not None:
        public["stable_vehicle_ids"] = declaration.stable_vehicle_ids
    public["basemap_url"] = map_block.basemap_url if map_block else None
    public["posters_url"] = map_block.posters_url if map_block else None
    public["alert_links"] = {
        locale: str(url) for locale, url in (declaration.alert_links or {}).items()
    }
    if declaration.download_licence is not None:
        public["download_licence"] = declaration.download_licence.model_dump(mode="json")
    if overrides is not None and overrides.occupancy is not None:
        public["occupancy"] = overrides.occupancy
    if declaration.name_separators is not None:
        public["name_separators"] = declaration.name_separators.model_dump(mode="json")
    return public


def provider_display(declaration: Declaration, settings: Settings) -> dict[str, Any]:
    """Describe a declaration with each feed's URL resolved against ``settings``."""
    label = declaration.labels[declaration.default_locale]
    realtime: dict[str, Any] = {
        "unpublished_vehicle_fields": list(declaration.unpublished_vehicle_fields)
    }
    if declaration.vehicle_label_source is not None:
        realtime["vehicle_label_source"] = declaration.vehicle_label_source
    realtime["lines_without_live_data"] = [
        {
            "gap_id": gap.gap_id,
            "route_ids": list(gap.route_ids),
            "route_types": list(gap.route_types),
        }
        for gap in declaration.lines_without_live_data or ()
    ]
    if declaration.realtime_scope != "all":
        realtime["realtime_scope"] = declaration.realtime_scope
    return {
        "provider": {
            "provider_id": declaration.id,
            "display_name": declaration.name,
            "short_name": label.operator,
            "city": label.city,
            "timezone": declaration.timezone,
            "default_language": declaration.default_locale,
            "default_currency": declaration.currency,
            "bounds": _bounds(declaration.bounds),
            "live_source_lag_seconds": declaration.live_source_lag_seconds,
            "attribution_text": declaration.attribution[declaration.default_locale],
            "website_url": str(declaration.website) if declaration.website is not None else None,
            "is_active": declaration.is_active,
        },
        "feeds": {
            feed.endpoint_key: _feed(declaration, feed, settings) for feed in declaration.feeds
        },
        "realtime": realtime,
        "public": _public(declaration),
    }
