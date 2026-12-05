"""Wave 1 cities: declared, captured, and published with verified licences and basemaps."""

from datetime import date
from pathlib import Path

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
WAVE1 = ("calgary", "edmonton", "grt", "sts", "ttc")
PUBLIC = ("calgary", "edmonton", "grt", "octranspo", "stm", "sto", "sts", "ttc")


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


@pytest.mark.parametrize("city", WAVE1)
def test_wave1_city_is_public_with_accepted_licence(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.stage == "public"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 5)
    assert declaration.licence.review == "accepted"
    assert declaration.download_licence is not None
    assert set(declaration.labels) == set(declaration.attribution) == {"en", "fr"}
    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.overrides.bounds is not None
    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]
    for gap in declaration.lines_without_live_data or ():
        assert set(gap.labels) == {"en", "fr"}


@pytest.mark.parametrize("city", WAVE1)
def test_wave1_city_is_active_and_public(registry: ProviderRegistry, city: str) -> None:
    manifest = registry.get_provider(city)
    assert city in registry.list_active_provider_ids()
    assert manifest.capture_enabled
    assert manifest.public.enabled
    assert {"provider": city, "private": False} in plan_entries(registry)


@pytest.mark.parametrize("city", WAVE1)
def test_wave1_basemap_plans_in_default_public_plan(registry: ProviderRegistry, city: str) -> None:
    (job,) = basemap_plan(registry, city, plan_only=True)
    assert job["provider"] == city
    assert job["key"].startswith(f"v1/{city}/static/basemap/")
    assert city in {job["provider"] for job in basemap_plan(registry)}


def test_public_cities_include_wave1(registry: ProviderRegistry) -> None:
    public = {
        city for city in registry.list_provider_ids() if registry.get_public_config(city).enabled
    }
    assert set(PUBLIC).issubset(public)


def test_grt_splits_bus_and_ion_feeds() -> None:
    feeds = {feed.endpoint_key: feed for feed in load_providers()["grt"].feeds}
    assert set(feeds) == {
        "static_schedule_bus",
        "static_schedule_ion",
        "trip_updates_bus",
        "trip_updates_ion",
        "vehicle_positions_bus",
        "vehicle_positions_ion",
        "service_alerts",
    }
    assert all(feed.auth is None for feed in feeds.values())
    declaration = load_declaration(PROVIDERS / "grt.yaml")
    modes = {(feed.family, feed.endpoint): feed.route_types for feed in declaration.feeds}
    assert modes[("trip_updates", "bus")] == modes[("vehicle_positions", "bus")] == [3]
    assert modes[("trip_updates", "ion")] == modes[("vehicle_positions", "ion")] == [0]


def test_ttc_captures_surface_trip_updates_and_excludes_rapid_transit_gaps() -> None:
    feeds = {feed.endpoint_key: feed for feed in load_providers()["ttc"].feeds}
    assert set(feeds) == {
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    }
    assert feeds["trip_updates"].url == "https://gtfsrt.ttc.ca/trips/update?format=binary"
    declaration = load_declaration(PROVIDERS / "ttc.yaml")
    (gap,) = declaration.lines_without_live_data or ()
    assert gap.route_types == [1] and gap.route_ids == ["5", "6"]
    assert declaration.overrides is not None and declaration.overrides.occupancy is True


@pytest.mark.parametrize("city", ("calgary", "edmonton"))
def test_alberta_cities_use_mountain_time_and_exclude_rail_gaps(city: str) -> None:
    assert load_providers()[city].timezone == "America/Edmonton"
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    (gap,) = declaration.lines_without_live_data or ()
    assert gap.route_types == [0]
    if city == "edmonton":
        assert declaration.overrides is not None and declaration.overrides.occupancy is True


def test_sts_uses_the_shared_chrono_key_at_a_gentle_staggered_cadence() -> None:
    declaration = load_declaration(PROVIDERS / "sts.yaml")
    assert declaration.max_gap_seconds == 150
    assert declaration.unpublished_vehicle_fields == ["occupancy"]
    realtime = [feed for feed in load_providers(env={})["sts"].feeds if feed.family != "schedule"]
    assert {feed.auth.secret_env for feed in realtime if feed.auth} == {"CHRONO_SAEIV_API_KEY"}
    assert all(
        feed.auth is not None and feed.auth.header == "Ocp-Apim-Subscription-Key"
        for feed in realtime
    )
    assert all(feed.every_seconds >= 50 for feed in realtime)
    phases = [feed.phase_seconds for feed in realtime]
    assert all(phase is not None for phase in phases)
    assert len(set(phases)) == len(phases)


def test_calgary_declares_the_vehicle_fields_it_does_not_publish() -> None:
    declaration = load_declaration(PROVIDERS / "calgary.yaml")
    assert set(declaration.unpublished_vehicle_fields) == {
        "occupancy",
        "route",
        "stop",
        "current_status",
    }
