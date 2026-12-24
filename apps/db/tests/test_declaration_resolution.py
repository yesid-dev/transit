"""Canonical declaration resolution: feed identity, URLs, auth, stages and the CLI view."""

from pathlib import Path

import pytest
import yaml

from transit_ops.core.models import FeedKind, SourceFormat
from transit_ops.providers.declaration import DeclarationError, load_declaration
from transit_ops.providers.display import provider_display
from transit_ops.settings import Settings

FIXTURES = Path(__file__).parent / "fixtures" / "providers"


def declaration(tmp_path, **changes):
    payload = yaml.safe_load((FIXTURES / "fixture_city.yaml").read_text(encoding="utf-8"))
    payload.update(changes)
    path = tmp_path / "fixture_city.yaml"
    path.write_text(yaml.safe_dump(payload), encoding="utf-8")
    return load_declaration(path)


def test_fixture_declaration_resolves_every_endpoint(tmp_path):
    actual = declaration(tmp_path)
    assert actual.id == "fixture_city"
    assert actual.is_active is False
    assert actual.is_public is False
    assert list(actual.endpoints) == [
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    ]
    shown = provider_display(actual, Settings(_env_file=None))
    assert shown["provider"]["provider_id"] == "fixture_city"
    assert list(shown["feeds"]) == list(actual.endpoints)


def test_capture_download_limits_resolve_per_feed(tmp_path):
    source = declaration(
        tmp_path,
        capture_download_limit={"requests": 120, "window_seconds": 600},
        rate_limit_groups={"shared": {"requests": 5, "window_seconds": 60}},
        feeds=[
            {"family": "schedule", "url": "https://example.org/feed"},
            {
                "family": "trip_updates",
                "url": "https://example.org/tu",
                "rate_limit_group": "shared",
            },
        ],
    )
    schedule, trips = source.feeds
    limit = source.download_limit_for(schedule)
    assert limit is not None and (limit.requests, limit.window_seconds) == (120, 600)
    grouped = source.download_limit_for(trips)
    assert grouped is not None and (grouped.requests, grouped.window_seconds) == (5, 60)
    assert declaration(tmp_path).rate_limit_groups == {}


def test_vehicle_tracking_can_be_disabled_independently_of_positions(tmp_path):
    assert declaration(tmp_path).stable_vehicle_ids is None
    source = declaration(tmp_path, overrides={"stable_vehicle_ids": False})
    assert source.stable_vehicle_ids is False
    public = provider_display(source, Settings(_env_file=None))["public"]
    assert public["stable_vehicle_ids"] is False


@pytest.mark.parametrize(
    "stage,flags",
    [("candidate", (False, False)), ("capturing", (True, False)), ("public", (True, True))],
)
def test_stage_controls_active_and_public_flags(tmp_path, stage, flags):
    source = declaration(
        tmp_path,
        stage=stage,
        **yaml.safe_load("""
overrides: {bounds: [-81, 41, -72, 49]}
licence: {name: Open, terms_url: 'https://example.org/licence', review: accepted}
map: {basemap_url: map.json, posters_url: posters.json, basemap_bounds: [-82, 40, -71, 50]}
"""),
        reading_population="vehicle_evidence" if stage == "public" else None,
    )
    assert (source.is_active, source.is_public) == flags


@pytest.mark.parametrize(
    "family,fmt,key,source_format,cadence",
    [
        ("schedule", None, "static_schedule", "gtfs_schedule_zip", 86400),
        ("geometry", "stm-gis-zip", "gis_static", "stm_gis_zip", 86400),
        ("trip_updates", None, "trip_updates", "gtfs_rt_trip_updates", 30),
        ("vehicle_positions", None, "vehicle_positions", "gtfs_rt_vehicle_positions", 30),
        ("alerts", None, "service_alerts", "gtfs_rt_service_alerts", 300),
        ("alerts", "stm-etatservice-json", "i3_alerts", "api_i3_json", 300),
    ],
)
def test_all_feed_formats_keep_endpoint_identity(
    tmp_path, family, fmt, key, source_format, cadence
):
    feeds = [
        {"family": f, "url": "https://example.org/feed"}
        for f in ["schedule", "geometry", "trip_updates", "vehicle_positions", "alerts"]
    ]
    feeds[1]["format"] = "stm-gis-zip"
    target = next(f for f in feeds if f["family"] == family)
    if fmt:
        target["format"] = fmt
    result = declaration(tmp_path, feeds=feeds[::-1])
    feed = result.endpoints[key]
    assert (feed.endpoint_key, feed.feed_kind) == (key, FeedKind(key))
    assert (feed.source_format, feed.interval_seconds) == (SourceFormat(source_format), cadence)
    alert = "i3_alerts" if fmt == "stm-etatservice-json" else "service_alerts"
    order = ["static_schedule", "gis_static", "trip_updates", "vehicle_positions", alert]
    assert list(result.endpoints) == order[::-1]
    assert list(result.feeds_of(FeedKind(key))) == [key]


def test_named_endpoints_suffix_the_family_key(tmp_path):
    result = declaration(
        tmp_path,
        feeds=[
            {"family": "schedule", "url": "https://example.org/a"},
            {"family": "schedule", "url": "https://example.org/b", "endpoint": "rail"},
        ],
    )
    assert list(result.endpoints) == ["static_schedule", "static_schedule_rail"]
    assert list(result.feeds_of(FeedKind.STATIC_SCHEDULE)) == list(result.endpoints)


@pytest.mark.parametrize("url", [None, "https://example.org/fallback"])
def test_url_override_is_retained_until_resolved(tmp_path, monkeypatch, url):
    monkeypatch.delenv("COMPAT_URL", raising=False)
    source = declaration(
        tmp_path, feeds=[{"family": "schedule", "url": url, "url_env": "COMPAT_URL"}]
    )
    feed = source.endpoints["static_schedule"]
    assert feed.url_env == "COMPAT_URL"
    settings = Settings(_env_file=None)
    assert feed.resolved_url() == url
    for value, expected in [
        (None, url),
        ("", url),
        ("https://example.org/override", "https://example.org/override"),
    ]:
        if value is None:
            monkeypatch.delenv("COMPAT_URL", raising=False)
        else:
            monkeypatch.setenv("COMPAT_URL", value)
        assert feed.resolved_url(settings) == expected


@pytest.mark.parametrize(
    "location,scheme",
    [
        (None, None),
        ("header", None),
        ("query", None),
        ("query", "sha256_utc_minute"),
        ("query", "sha256_utc_minute_upper"),
    ],
)
def test_cli_view_keeps_auth_variable_names(tmp_path, monkeypatch, location, scheme):
    monkeypatch.delenv("COMPAT_KEY", raising=False)
    monkeypatch.delenv("COMPAT_SIGNING", raising=False)
    auth = {location: "key-location", "secret_env": "COMPAT_KEY"} if location else None
    if scheme:
        auth["signature"] = {
            "query": "sig",
            "secret_env": "COMPAT_SIGNING",
            "scheme": scheme,
        }
    source = declaration(
        tmp_path, feeds=[{"family": "schedule", "url": "https://example.org/feed", "auth": auth}]
    )

    def shown() -> dict[str, object]:
        feeds = provider_display(source, Settings(_env_file=None))["feeds"]
        return feeds["static_schedule"]["auth"]

    result = shown()
    assert result == {
        "auth_type": "api_key_signed" if scheme else "api_key" if location else "none",
        "credential_env_var": "COMPAT_KEY" if location else None,
        "auth_header_name": "key-location" if location == "header" else None,
        "auth_query_param": "key-location" if location == "query" else None,
        "signing_secret_env_var": "COMPAT_SIGNING" if scheme else None,
        "signature_query_param": "sig" if scheme else None,
        "signature_scheme": scheme,
        "notes": None,
    }
    monkeypatch.setenv("COMPAT_KEY", "synthetic-credential")
    assert shown() == result


def test_signed_header_is_refused_without_echoing_values(tmp_path):
    with pytest.raises(DeclarationError) as error:
        declaration(
            tmp_path,
            feeds=yaml.safe_load("""
- {family: schedule, url: 'https://example.org/feed'}
- family: alerts
  url: https://example.org/private-url
  auth:
    header: private-header
    secret_env: PRIVATE_KEY
    signature: {query: private-signature, secret_env: PRIVATE_SIGNING, scheme: sha256_utc_minute}
"""),
        )
    assert str(error.value) == (
        "fixture_city.yaml: feeds[1].auth.signature: signed auth requires query"
    )
    assert "private" not in str(error.value).replace("fixture_city", "")


def test_explicit_overrides_and_policy_are_preserved(tmp_path):
    gaps = [
        {"gap_id": "rail", "route_ids": ["Z", "A"], "route_types": [2, 1]},
        {"gap_id": "bus", "route_ids": ["9"], "route_types": []},
    ]
    source = declaration(
        tmp_path,
        **yaml.safe_load("""
live_source_lag_seconds: 0
overrides:
  bounds: [-81, 41, -72, 49]
  fit_bounds: [-80, 42, -73, 48]
  max_bounds: [-82, 40, -71, 50]
  geocode_context: Example region
map: {basemap_url: map.json, posters_url: posters.json, basemap_bounds: [-83, 39, -70, 51]}
feeds: [{family: schedule, url: 'https://example.org/feed', every_seconds: 700, phase_seconds: 0}]
"""),
        alert_links={"en": "https://example.org/en", "fr": "https://example.org/fr"},
        lines_without_live_data=[
            {**g, "labels": {"en": {"short": "Rail"}, "fr": {"short": "Train"}}} for g in gaps
        ],
    )
    assert source.bounds == (-81, 41, -72, 49)
    assert source.live_source_lag_seconds == 0
    feed = source.endpoints["static_schedule"]
    assert (feed.interval_seconds, feed.phase_seconds) == (700, 0)
    assert source.excluded_route_ids() == {"Z", "A", "9"}
    assert source.excluded_route_ids({"M": 1, "B": 3, "T": 2}) == {"Z", "A", "9", "M", "T"}
    public = provider_display(source, Settings(_env_file=None))["public"]
    assert public["fit_bounds"] == dict(
        min_latitude=42, max_latitude=48, min_longitude=-80, max_longitude=-73
    )
    assert public["basemap_bounds"] == dict(
        min_latitude=39, max_latitude=51, min_longitude=-83, max_longitude=-70
    )
    assert (public["basemap_url"], public["posters_url"]) == ("map.json", "posters.json")
    assert public["geocode_context"] == "Example region"
    assert public["alert_links"] == {"en": "https://example.org/en", "fr": "https://example.org/fr"}
    with pytest.raises(Exception, match="frozen"):
        source.timezone = "UTC"


def test_locale_projection_and_absent_values(tmp_path):
    settings = Settings(_env_file=None)
    source = declaration(
        tmp_path,
        default_locale="fr",
        feed_languages=["es"],
        labels={
            "en": {"city": "English city", "operator": "EN"},
            "fr": {"city": "Ville", "operator": "FR"},
        },
        attribution={"en": "English credit", "fr": "Credit francais"},
        website="https://example.org/agency",
        currency="CAD",
        feeds=[{"family": "schedule", "url": "https://example.org/feed"}],
    )
    provider = provider_display(source, settings)["provider"]
    assert (provider["city"], provider["short_name"], provider["default_language"]) == (
        "Ville",
        "FR",
        "fr",
    )
    assert provider["attribution_text"] == "Credit francais"
    assert provider["website_url"] == "https://example.org/agency"
    assert provider["default_currency"] == "CAD"
    result = declaration(tmp_path, feeds=[{"family": "schedule", "url": "https://example.org/feed"}])
    shown = provider_display(result, settings)
    for field in ("bounds", "website_url", "default_currency"):
        assert shown["provider"][field] is None
    assert result.bounds is None and result.live_source_lag_seconds == 0
    assert result.endpoints["static_schedule"].phase_seconds is None
    public = {k: v for k, v in shown["public"].items() if k not in ("enabled", "labels")}
    assert public == dict(
        fit_bounds=None,
        max_bounds=None,
        basemap_bounds=None,
        geocode_context=None,
        basemap_url=None,
        posters_url=None,
        alert_links={},
    )
    assert shown["realtime"]["lines_without_live_data"] == []


SHOW_PROVIDER = Path(__file__).parent / "fixtures" / "show_provider"


def test_show_provider_document_keeps_its_long_standing_shape(monkeypatch):
    # rich_city.json was rendered by the projection this view replaced; the CLI prints
    # the same bytes, key order included.
    from typer.testing import CliRunner

    from transit_ops import cli
    from transit_ops.providers.registry import ProviderRegistry

    monkeypatch.setenv("RICH_SCHEDULE_URL", "https://override.example.org/gtfs.zip")
    settings = Settings(_env_file=None)
    monkeypatch.setattr(cli, "get_settings", lambda: settings)
    monkeypatch.setattr(
        cli, "_provider_registry", lambda _: ProviderRegistry(SHOW_PROVIDER, settings)
    )
    result = CliRunner().invoke(cli.app, ["show-provider", "rich_city"])
    assert result.exit_code == 0
    expected = (SHOW_PROVIDER / "rich_city.json").read_text(encoding="utf-8")
    assert result.stdout == expected
