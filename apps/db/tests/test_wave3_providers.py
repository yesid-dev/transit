"""Regression tests for Roadmap 8 Wave 3 public declarations."""

from datetime import date
from pathlib import Path

import pytest

from transit_ops.core.models import AuthType
from transit_ops.providers import load_providers
from transit_ops.providers.declaration import load_declaration
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS_DIR = Path(__file__).resolve().parents[1] / "config" / "providers"
WAVE3_IDS = (
    "brampton",
    "drt",
    "guelph",
    "halifax",
    "hsr",
    "kelowna",
    "kingston",
    "london",
    "miway",
    "victoria",
)


def test_wave3_declarations_load_and_validate_at_public_stage() -> None:
    providers = load_providers()
    registry = ProviderRegistry.from_project_root()
    public_ids = set(providers.at_stage("public"))
    capturing_ids = set(providers.at_stage("capturing"))

    for provider_id in WAVE3_IDS:
        assert provider_id in providers
        assert provider_id in public_ids
        assert provider_id not in capturing_ids

        provider = providers[provider_id]
        declaration = load_declaration(PROVIDERS_DIR / f"{provider_id}.yaml")
        manifest = registry.get_provider(provider_id)

        assert provider.stage == "public"
        assert declaration.stage == "public"
        assert declaration.capture_enabled is True
        assert declaration.clean_days_from == date(2026, 12, 5)
        assert declaration.licence.review == "accepted"
        assert declaration.download_licence is not None
        assert declaration.reading_population == "vehicle_evidence"
        assert declaration.currency == "CAD"

        assert manifest.capture_enabled is True
        assert manifest.provider.is_active is True
        assert manifest.public.enabled is True

        assert provider.feed("schedule") is not None
        assert provider.feed("trip_updates") is not None
        assert provider.feed("vehicle_positions") is not None
        for feed in declaration.feeds:
            assert feed.auth is None
        for feed_cfg in manifest.feeds.values():
            assert feed_cfg.auth.auth_type is AuthType.NONE


def test_wave3_phases_are_staggered_for_schedule_and_realtime() -> None:
    providers = load_providers()
    schedule_phases: list[int] = []
    rt_phases: list[int] = []

    for provider_id in WAVE3_IDS:
        provider = providers[provider_id]
        schedule = provider.feed("schedule")
        assert schedule is not None and schedule.phase_seconds is not None
        schedule_phases.append(schedule.phase_seconds)

        for family in ("trip_updates", "vehicle_positions"):
            feed = provider.feed(family)
            assert feed is not None
            assert feed.every_seconds == 30
            assert feed.phase_seconds is not None
            assert 0 <= feed.phase_seconds <= 27
            rt_phases.append(feed.phase_seconds)

        alerts = provider.feed("alerts")
        if alerts is not None:
            assert alerts.every_seconds == 300
            assert alerts.phase_seconds is not None

    assert len(set(schedule_phases)) == len(WAVE3_IDS)
    assert len(set(rt_phases)) == len(WAVE3_IDS) * 2


def test_london_rt_feeds_use_opt_in_allow_http_without_auth() -> None:
    declaration = load_declaration(PROVIDERS_DIR / "london.yaml")
    manifest = ProviderRegistry.from_project_root().get_provider("london")

    by_family = {feed.family: feed for feed in declaration.feeds}
    assert by_family["schedule"].allow_http is False
    assert str(by_family["schedule"].url).startswith("https://")

    for family, endpoint_key in (
        ("trip_updates", "trip_updates"),
        ("vehicle_positions", "vehicle_positions"),
        ("alerts", "service_alerts"),
    ):
        decl_feed = by_family[family]
        assert decl_feed.allow_http is True
        assert decl_feed.auth is None
        assert str(decl_feed.url).startswith("http://")

        manifest_feed = manifest.feeds[endpoint_key]
        assert manifest_feed.allow_http is True
        assert manifest_feed.auth.auth_type is AuthType.NONE

    assert declaration.overrides is not None
    assert declaration.overrides.occupancy is True


def test_drt_omits_stale_alerts_feed_and_links_alerts_page() -> None:
    providers = load_providers()
    drt = providers["drt"]
    manifest = ProviderRegistry.from_project_root().get_provider("drt")

    assert drt.feed("alerts") is None
    assert "service_alerts" not in manifest.feeds
    assert drt.alert_links is not None
    assert set(drt.alert_links) == {"en", "fr"}


@pytest.mark.parametrize(
    ("provider_id", "expected_tz", "expected_lag", "expected_occupancy"),
    [
        ("halifax", "America/Halifax", 0, True),
        ("brampton", "America/Toronto", 0, None),
        ("hsr", "America/Toronto", 90, True),
        ("miway", "America/Toronto", 0, True),
        ("victoria", "America/Vancouver", 0, True),
        ("kelowna", "America/Vancouver", 0, True),
    ],
)
def test_wave3_agency_specific_settings(
    provider_id: str,
    expected_tz: str,
    expected_lag: int,
    expected_occupancy: bool | None,
) -> None:
    provider = load_providers()[provider_id]
    assert provider.timezone == expected_tz
    assert provider.live_source_lag_seconds == expected_lag
    assert provider.overrides is not None
    assert provider.overrides.occupancy is expected_occupancy


def test_halifax_declares_ferry_realtime_gap() -> None:
    declaration = load_providers()["halifax"]
    assert declaration.lines_without_live_data is not None
    assert len(declaration.lines_without_live_data) == 1
    gap = declaration.lines_without_live_data[0]
    assert gap.gap_id == "ferry_realtime"
    assert gap.route_types == [4]
    assert gap.route_ids == []


def test_miway_alerts_uses_lowercase_gtfs_rt_path() -> None:
    alerts = load_providers()["miway"].feed("alerts")
    assert alerts is not None
    assert alerts.url == "https://www.miapp.ca/gtfs_rt/Alerts/Alerts.pb"
