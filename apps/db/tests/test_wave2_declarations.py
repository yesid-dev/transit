"""Wave 2 Chrono SAEIV agencies: declared, captured privately, never public until promoted."""

from datetime import date
from pathlib import Path

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
WAVE2 = ("exo", "rtl")
CHRONO_SHARED = ("sts", "rtl", "exo")
PUBLIC = ("octranspo", "stm", "sto")


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


@pytest.mark.parametrize("city", WAVE2)
def test_wave2_city_is_capturing_with_accepted_licence_and_nested_bounds(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.stage == "capturing"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 5)
    assert declaration.licence.review == "accepted"
    assert declaration.download_licence is not None
    assert declaration.max_gap_seconds == 180
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.live_source_lag_seconds == 60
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


@pytest.mark.parametrize("city", WAVE2)
def test_wave2_city_is_active_but_private(registry: ProviderRegistry, city: str) -> None:
    manifest = registry.get_provider(city)
    assert city in registry.list_active_provider_ids()
    assert manifest.capture_enabled
    assert not manifest.public.enabled
    assert {"provider": city, "private": True} in plan_entries(registry)


@pytest.mark.parametrize("city", WAVE2)
def test_wave2_basemap_plans_only_when_named(registry: ProviderRegistry, city: str) -> None:
    (job,) = basemap_plan(registry, city, plan_only=True)
    assert job["provider"] == city
    assert job["key"].startswith(f"v1/{city}/static/basemap/")
    assert city not in {job["provider"] for job in basemap_plan(registry)}


def test_wave2_does_not_change_public_cities(registry: ProviderRegistry) -> None:
    public = [
        city for city in registry.list_provider_ids() if registry.get_public_config(city).enabled
    ]
    assert public == list(PUBLIC)


def test_rtl_and_exo_use_consistent_chrono_hosts_and_disjoint_phases_with_sts() -> None:
    providers = load_providers(config_dir=PROVIDERS, env={})
    expected_hosts = {
        "sts": "https://exo.chrono-saeiv.com/api/opendata/v1/STS/",
        "rtl": "https://rtl.chrono-saeiv.com/api/opendata/v1/RTL/",
        "exo": "https://exo.chrono-saeiv.com/api/opendata/v1/TRAINS/",
    }
    phases: list[int] = []
    for city in CHRONO_SHARED:
        realtime = [feed for feed in providers[city].feeds if feed.family != "schedule"]
        assert len(realtime) == 3
        for feed in realtime:
            assert feed.url is not None and feed.url.startswith(expected_hosts[city])
            assert feed.auth is not None
            assert feed.auth.header == "Ocp-Apim-Subscription-Key"
            assert feed.auth.secret_env == "CHRONO_SAEIV_API_KEY"
            assert feed.every_seconds >= 60
            assert feed.phase_seconds is not None
            phases.append(feed.phase_seconds)
    assert len(set(phases)) == len(phases)
    assert providers["rtl"].feed("schedule").phase_seconds == 20100
    assert providers["exo"].feed("schedule").phase_seconds == 20400
