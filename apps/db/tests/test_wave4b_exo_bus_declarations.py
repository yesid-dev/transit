"""Wave 4B exo regional bus sectors: promoted to public with accepted CC BY 4.0 licence."""

from datetime import date
from pathlib import Path

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
EXO_BUS_SECTORS = (
    "citcrc",
    "citla",
    "citpi",
    "citso",
    "citsv",
    "citvr",
    "lrrs",
    "mrclasso",
    "mrclm",
    "omitsju",
)
EXO_BUS_PROVIDERS = tuple(f"exo_{sector}" for sector in EXO_BUS_SECTORS)
CHRONO_ALL = ("sts", "rtl", "exo", *EXO_BUS_PROVIDERS)


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


EXO_TAXIBUS_PROVIDERS = frozenset(
    {
        "exo_citcrc",
        "exo_citla",
        "exo_citso",
        "exo_citvr",
        "exo_lrrs",
        "exo_mrclm",
        "exo_omitsju",
    }
)


@pytest.mark.parametrize("city", EXO_BUS_PROVIDERS)
def test_exo_bus_sector_is_public_with_accepted_licence_and_nested_bounds(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.stage == "public"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 5)
    assert declaration.licence.review == "accepted"
    assert declaration.download_licence is not None
    assert declaration.max_gap_seconds == 300
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.live_source_lag_seconds == 120
    if city in EXO_TAXIBUS_PROVIDERS:
        assert declaration.lines_without_live_data is not None
        assert len(declaration.lines_without_live_data) == 1
        gap = declaration.lines_without_live_data[0]
        assert gap.gap_id == "taxibus_realtime"
        assert gap.route_types == [1501]
        assert gap.route_ids == []
    else:
        assert declaration.lines_without_live_data == []
    assert declaration.overrides is not None and declaration.overrides.occupancy is True
    assert set(declaration.labels) == set(declaration.attribution) == {"en", "fr"}
    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.map.basemap_url == f"/data/v1/{city}/static/basemap/{city}.pmtiles"
    slug = city.replace("_", "-")
    assert declaration.map.posters_url == f"/map/basemap-{slug}-posters.json"
    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and bounds is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]


@pytest.mark.parametrize("city", EXO_BUS_PROVIDERS)
def test_exo_bus_sector_is_active_and_public(registry: ProviderRegistry, city: str) -> None:
    manifest = registry.get_provider(city)
    assert city in registry.list_active_provider_ids()
    assert manifest.capture_enabled
    assert manifest.public.enabled
    assert {"provider": city, "private": False} in plan_entries(registry)


@pytest.mark.parametrize("city", EXO_BUS_PROVIDERS)
def test_exo_bus_basemap_plans_by_default_and_when_named(
    registry: ProviderRegistry, city: str
) -> None:
    (job,) = basemap_plan(registry, city, plan_only=True)
    assert job["provider"] == city
    assert job["key"] == f"v1/{city}/static/basemap/{city}.pmtiles"
    assert city in {job["provider"] for job in basemap_plan(registry)}


def test_exo_bus_sectors_are_in_public_catalog(registry: ProviderRegistry) -> None:
    public = {
        city for city in registry.list_provider_ids() if registry.get_public_config(city).enabled
    }
    assert set(EXO_BUS_PROVIDERS).issubset(public)


def test_exo_bus_feeds_use_chrono_saeiv_and_disjoint_phases() -> None:
    providers = load_providers(config_dir=PROVIDERS, env={})
    vp_tu_phases: list[int] = []
    alert_phases: list[int] = []
    schedule_phases: list[int] = []

    for sector in EXO_BUS_SECTORS:
        city = f"exo_{sector}"
        upper = sector.upper()
        provider = providers[city]
        schedule = provider.feed("schedule")
        assert schedule is not None
        assert schedule.url == (
            "https://exo.quebec/uploads/ressources-telechargeables/a-propos/donnees-ouvertes/"
            f"{sector}/google_transit.zip"
        )
        assert schedule.every_seconds == 86400
        assert schedule.phase_seconds is not None
        assert 21000 <= schedule.phase_seconds <= 23700
        schedule_phases.append(schedule.phase_seconds)

        expected_prefix = f"https://exo.chrono-saeiv.com/api/opendata/v1/{upper}/"
        for family, suffix in (
            ("vehicle_positions", "vehicleposition"),
            ("trip_updates", "tripupdate"),
        ):
            feed = provider.feed(family)
            assert feed is not None
            assert feed.url == expected_prefix + suffix
            assert feed.auth is not None
            assert feed.auth.header == "Ocp-Apim-Subscription-Key"
            assert feed.auth.secret_env == "CHRONO_SAEIV_API_KEY"
            assert feed.every_seconds == 100
            assert feed.phase_seconds is not None
            assert 0 <= feed.phase_seconds < 100
            vp_tu_phases.append(feed.phase_seconds)

        alerts = provider.feed("alerts")
        assert alerts is not None
        assert alerts.url == expected_prefix + "alert"
        assert alerts.auth is not None
        assert alerts.auth.header == "Ocp-Apim-Subscription-Key"
        assert alerts.auth.secret_env == "CHRONO_SAEIV_API_KEY"
        assert alerts.every_seconds == 500
        assert alerts.phase_seconds is not None
        assert 0 <= alerts.phase_seconds < 500
        alert_phases.append(alerts.phase_seconds)

    assert len(vp_tu_phases) == 20 and len(set(vp_tu_phases)) == 20
    assert len(alert_phases) == 10 and len(set(alert_phases)) == 10
    assert sorted(schedule_phases) == list(range(21000, 24000, 300))

    rtl_schedule = providers["rtl"].feed("schedule")
    exo_schedule = providers["exo"].feed("schedule")
    assert rtl_schedule is not None and rtl_schedule.phase_seconds not in schedule_phases
    assert exo_schedule is not None and exo_schedule.phase_seconds not in schedule_phases

    # Across the 500 s LCM cycle of all 13 Chrono SAEIV providers, no two realtime feeds collide
    # and every consecutive request (including circular wrap-around) keeps at least a 2 s gap.
    slots: dict[int, list[str]] = {}
    for city in CHRONO_ALL:
        for feed in providers[city].feeds:
            if feed.family == "schedule":
                continue
            assert feed.phase_seconds is not None
            for second in range(feed.phase_seconds, 500, feed.every_seconds):
                slots.setdefault(second, []).append(f"{city}:{feed.family}")
    collisions = {second: feeds for second, feeds in slots.items() if len(feeds) > 1}
    assert collisions == {}
    ordered = sorted(slots)
    circular_gaps = [
        (ordered[(i + 1) % len(ordered)] + (500 if i + 1 == len(ordered) else 0)) - ordered[i]
        for i in range(len(ordered))
    ]
    assert min(circular_gaps) >= 2
