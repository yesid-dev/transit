"""Wave 1 cities: declared, captured privately, and never public until promoted."""

from datetime import date
from pathlib import Path

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
WAVE1 = ("calgary", "edmonton", "grt", "sts", "ttc")
PUBLIC = ("octranspo", "stm", "sto")


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


@pytest.mark.parametrize("city", WAVE1)
def test_wave1_city_is_capturing_with_accepted_licence(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.stage == "capturing"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 5)
    assert declaration.licence.review == "accepted"
    assert declaration.download_licence is not None
    assert set(declaration.labels) == set(declaration.attribution) == {"en", "fr"}
    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.overrides.bounds is not None
    for gap in declaration.lines_without_live_data or ():
        assert set(gap.labels) == {"en", "fr"}


@pytest.mark.parametrize("city", WAVE1)
def test_wave1_city_is_active_but_private(registry: ProviderRegistry, city: str) -> None:
    manifest = registry.get_provider(city)
    assert city in registry.list_active_provider_ids()
    assert manifest.capture_enabled
    assert not manifest.public.enabled
    assert {"provider": city, "private": True} in plan_entries(registry)


@pytest.mark.parametrize("city", WAVE1)
def test_wave1_basemap_plans_only_when_named(registry: ProviderRegistry, city: str) -> None:
    (job,) = basemap_plan(registry, city, plan_only=True)
    assert job["provider"] == city
    assert job["key"].startswith(f"v1/{city}/static/basemap/")
    assert city not in {job["provider"] for job in basemap_plan(registry)}


def test_public_cities_are_unchanged(registry: ProviderRegistry) -> None:
    public = [
        city for city in registry.list_provider_ids() if registry.get_public_config(city).enabled
    ]
    assert public == list(PUBLIC)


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


def test_ttc_splits_surface_and_subway_trip_updates() -> None:
    feeds = {feed.endpoint_key: feed for feed in load_providers()["ttc"].feeds}
    assert set(feeds) == {
        "static_schedule",
        "trip_updates_surface",
        "trip_updates_subway",
        "vehicle_positions",
        "service_alerts",
    }
    declaration = load_declaration(PROVIDERS / "ttc.yaml")
    modes = {feed.endpoint: feed.route_types for feed in declaration.feeds if feed.endpoint}
    # The overnight subway closure must not leave Blue Night surface service uncovered.
    assert modes == {"surface": [0, 3], "subway": [1]}
    (gap,) = declaration.lines_without_live_data or ()
    assert gap.route_types == [1] and gap.route_ids == ["5", "6"]


@pytest.mark.parametrize("city", ("calgary", "edmonton"))
def test_alberta_cities_use_mountain_time(city: str) -> None:
    assert load_providers()[city].timezone == "America/Edmonton"


def test_sts_uses_the_shared_chrono_key_at_a_gentle_staggered_cadence() -> None:
    realtime = [feed for feed in load_providers(env={})["sts"].feeds if feed.family != "schedule"]
    assert {feed.auth.secret_env for feed in realtime if feed.auth} == {"CHRONO_SAEIV_API_KEY"}
    assert all(feed.auth is not None and feed.auth.header for feed in realtime)
    assert all(feed.every_seconds >= 60 for feed in realtime)
    phases = [feed.phase_seconds for feed in realtime]
    assert len(set(phases)) == len(phases)


def test_calgary_declares_the_vehicle_fields_it_does_not_publish() -> None:
    declaration = load_declaration(PROVIDERS / "calgary.yaml")
    assert set(declaration.unpublished_vehicle_fields) == {
        "occupancy",
        "route",
        "stop",
        "current_status",
    }
