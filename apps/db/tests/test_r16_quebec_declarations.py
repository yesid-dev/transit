"""R16 remaining small Québec networks: declared at capturing stage with licence review pending."""

import re
from datetime import UTC, date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import Declaration, load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"

# Static stops [west, south, east, north] verified from each live static GTFS on 2026-12-18.
STOPS_BBOX: dict[str, tuple[float, float, float, float]] = {
    "sjsr": (-73.468087, 45.274707, -73.229914, 45.466423),
    "pierredesaurel": (-73.520843, 45.52362, -73.09252, 46.04632),
    "monttremblant": (-74.631041, 46.109018, -74.564186, 46.209583),
    "linter": (-74.582222, 45.773617, -74.00032, 46.123719),
    "montcalm": (-74.017769, 45.721729, -73.705711, 45.888416),
    "mrchsl": (-74.392035282454, 44.999108, -73.797843269941, 45.253320597968),
}
ZENBUS_DATASETS = {
    "sjsr": "saint-jean-sur-richelieu",
    "pierredesaurel": "pierre-de-saurel",
    "monttremblant": "tcmt6w8qbuxm",
    "linter": "linter",
    "montcalm": "mrc-montcalm",
}
HUBUP_REALTIME = "https://gtfs-rt.infra-hubup.fr/mrchsl/realtime"
CITY_OF = {
    "sjsr": "de Saint-Jean-sur-Richelieu",
    "pierredesaurel": "de Pierre-De Saurel",
    "monttremblant": "de Mont-Tremblant",
    "linter": "des Laurentides",
    "montcalm": "de Montcalm",
    "mrchsl": "du Haut-Saint-Laurent",
}
ACCEPTED_R16 = frozenset({"monttremblant", "montcalm"})
PUBLIC_R16 = frozenset({"monttremblant"})
R16 = tuple(sorted(STOPS_BBOX))
REALTIME = ("vehicle_positions", "trip_updates")


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


def _declaration(provider: str) -> Declaration:
    return load_declaration(PROVIDERS / f"{provider}.yaml")


def _others() -> list[Declaration]:
    return [
        load_declaration(path) for path in sorted(PROVIDERS.glob("*.yaml")) if path.stem not in R16
    ]


@pytest.mark.parametrize("provider", R16)
def test_declaration_stage_licence_labels_and_language(provider: str) -> None:
    declaration = _declaration(provider)

    assert declaration.stage == ("public" if provider in PUBLIC_R16 else "capturing")
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 19)
    assert declaration.timezone == "America/Toronto"
    assert declaration.default_locale == "fr"
    assert declaration.feed_languages == ["fr"]
    assert declaration.currency == "CAD"
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.max_gap_seconds == 180
    assert declaration.lines_without_live_data == []

    assert set(declaration.attribution) == {"en", "fr"}
    if provider in ACCEPTED_R16:
        assert declaration.licence.review == "accepted"
        assert declaration.download_licence is not None
        assert "pending licence review" not in declaration.attribution["en"]
        assert "en attente de vérification de licence" not in declaration.attribution["fr"]
    else:
        # No reuse terms covering the Zenbus or Hubup endpoints were found: stay private.
        assert declaration.licence.review == "pending"
        assert declaration.download_licence is None
        assert "pending licence review" in declaration.attribution["en"]
        assert "en attente de vérification de licence" in declaration.attribution["fr"]

    english, french = declaration.labels["en"], declaration.labels["fr"]
    assert english.city == french.city
    assert english.operator == french.operator
    assert english.city_of is None
    assert french.city_of == CITY_OF[provider]
    assert "'" not in (french.city_of or "")


@pytest.mark.parametrize("provider", R16)
def test_nested_bounds_contain_every_verified_stop(provider: str) -> None:
    declaration = _declaration(provider)
    assert declaration.map is not None and declaration.overrides is not None
    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and bounds is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]

    west, south, east, north = STOPS_BBOX[provider]
    assert bounds[0] <= west and bounds[1] <= south
    assert east <= bounds[2] and north <= bounds[3]
    assert declaration.map.basemap_url.startswith(f"/data/v1/{provider}/static/basemap/")
    assert declaration.map.posters_url.startswith("/map/basemap-")


@pytest.mark.parametrize("provider", sorted(ZENBUS_DATASETS))
def test_zenbus_feeds_use_the_dataset_keyless_over_https(provider: str) -> None:
    declaration = _declaration(provider)
    dataset = ZENBUS_DATASETS[provider]
    urls = {feed.family: str(feed.url) for feed in declaration.feeds}

    assert urls == {
        "schedule": f"https://zenbus.net/gtfs/static/download.zip?dataset={dataset}",
        "vehicle_positions": f"https://zenbus.net/gtfs/rt/poll.proto?dataset={dataset}&file=vp",
        "trip_updates": f"https://zenbus.net/gtfs/rt/poll.proto?dataset={dataset}&file=tu",
        "alerts": f"https://zenbus.net/gtfs/rt/poll.proto?dataset={dataset}&file=sa",
    }
    assert all(feed.auth is None and feed.allow_http is False for feed in declaration.feeds)
    for feed in declaration.feeds:
        if feed.family in REALTIME:
            assert feed.every_seconds == 60
        elif feed.family == "alerts":
            assert feed.every_seconds == 300
        else:
            assert feed.every_seconds == 86400


def test_hubup_combined_realtime_is_one_url_without_alerts() -> None:
    declaration = _declaration("mrchsl")
    urls = {feed.family: str(feed.url) for feed in declaration.feeds}

    assert urls == {
        "schedule": "https://gtfs-rt.infra-hubup.fr/mrchsl/current/revision/gtfs",
        "vehicle_positions": HUBUP_REALTIME,
        "trip_updates": HUBUP_REALTIME,
    }
    assert all(feed.auth is None and feed.allow_http is False for feed in declaration.feeds)
    assert all(feed.every_seconds == 60 for feed in declaration.feeds if feed.family in REALTIME)


def test_vehicle_field_declarations_match_the_live_protobufs() -> None:
    # Verified 2026-12-18: Zenbus reports occupancy_status EMPTY on every vehicle, Hubup reports
    # none; only L'inter des Laurentides sets a rider-facing vehicle.label (a fleet number).
    for provider in R16:
        declaration = _declaration(provider)
        assert declaration.unpublished_vehicle_fields == ["occupancy"], provider
        expected = "label" if provider == "linter" else None
        assert declaration.vehicle_label_source == expected, provider


def test_schedule_runs_overnight_local_and_realtime_phases_are_unique() -> None:
    providers = load_providers()
    schedule_phases: list[int] = []
    realtime_phases: list[int] = []
    alert_phases: list[int] = []
    for provider in R16:
        feed = providers[provider].feed("schedule")
        assert feed is not None and feed.phase_seconds is not None
        schedule_phases.append(feed.phase_seconds)
        zone = ZoneInfo("America/Toronto")
        for sample_day in (date(2026, 12, 19), date(2027, 7, 15)):
            midnight = datetime(sample_day.year, sample_day.month, sample_day.day, tzinfo=UTC)
            local = datetime.fromtimestamp(midnight.timestamp() + feed.phase_seconds, tz=zone)
            assert local.hour < 5, f"{provider} schedule local time {local.isoformat()}"
            assert local.hour >= 1, f"{provider} schedule local time {local.isoformat()}"
        for family in REALTIME:
            rt = providers[provider].feed(family)
            assert rt is not None and rt.phase_seconds is not None
            assert 0 <= rt.phase_seconds < rt.every_seconds
            realtime_phases.append(rt.phase_seconds)
        alerts = providers[provider].feed("alerts")
        if alerts is not None:
            assert alerts.phase_seconds is not None and 0 <= alerts.phase_seconds < 300
            alert_phases.append(alerts.phase_seconds)

    assert len(set(schedule_phases)) == len(R16)
    assert len(set(realtime_phases)) == len(R16) * 2
    assert len(set(alert_phases)) == len(R16) - 1  # mrchsl's realtime message has no alerts

    # Disjoint from every other declared provider, so no new slot repeats an existing one.
    other_schedule: set[int] = set()
    other_realtime: set[int] = set()
    other_alerts: set[int] = set()
    for other in _others():
        for feed in other.feeds:
            if feed.phase_seconds is None:
                continue
            target = {
                "schedule": other_schedule,
                "vehicle_positions": other_realtime,
                "trip_updates": other_realtime,
                "alerts": other_alerts,
            }.get(feed.family)
            if target is not None:
                target.add(feed.phase_seconds)
    assert not set(schedule_phases) & other_schedule
    assert not set(realtime_phases) & other_realtime
    assert not set(alert_phases) & other_alerts
    # Keep clear of the 22080..22680 slots other branches take for their schedule downloads.
    assert not [phase for phase in schedule_phases if 22080 <= phase <= 22680]


@pytest.mark.parametrize("provider", R16)
def test_provider_is_active_and_keyless(registry: ProviderRegistry, provider: str) -> None:
    manifest = registry.get_provider(provider)
    is_public = provider in PUBLIC_R16

    assert provider in registry.list_active_provider_ids()
    assert manifest.capture_enabled is True
    assert manifest.is_active is True
    assert manifest.is_public is is_public
    assert {"provider": provider, "private": not is_public} in plan_entries(registry)
    assert all(feed.auth is None for feed in manifest.feeds)
    assert {"static_schedule", "trip_updates", "vehicle_positions"} <= set(manifest.endpoints)


@pytest.mark.parametrize("provider", R16)
def test_basemap_planning_matches_public_stage(registry: ProviderRegistry, provider: str) -> None:
    (job,) = basemap_plan(registry, provider, plan_only=True)
    assert job["provider"] == provider
    assert re.fullmatch(rf"v1/{provider}/static/basemap/[a-z-]+\.pmtiles", job["key"])
    planned = {entry["provider"] for entry in basemap_plan(registry)}
    assert (provider in planned) is (provider in PUBLIC_R16)


def test_every_declared_network_publishes_vehicles_or_trip_updates() -> None:
    # An alerts-only network (such as REM) is never onboarded.
    for declaration in [*_others(), *(_declaration(provider) for provider in R16)]:
        families = {feed.family for feed in declaration.feeds}
        assert families & set(REALTIME), declaration.id
    assert "rem" not in {declaration.id for declaration in _others()}
