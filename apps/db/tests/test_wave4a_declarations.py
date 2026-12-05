"""Wave 4A cities: 9 accepted-licence cities public; rouynnoranda kept capturing pending licence."""

from datetime import UTC, date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.core.models import AuthType
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
BC_TRANSIT_WAVE4A = (
    "comoxvalley",
    "fraservalley",
    "kamloops",
    "nanaimo",
    "princegeorge",
    "squamish",
    "whistler",
)
WAVE4A = tuple(sorted((*BC_TRANSIT_WAVE4A, "barrie", "rouynnoranda", "thunderbay")))
PENDING_LICENCE = frozenset({"rouynnoranda"})
WAVE4A_PUBLIC = frozenset(WAVE4A) - PENDING_LICENCE


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


@pytest.mark.parametrize("city", WAVE4A)
def test_wave4a_city_has_expected_stage_licence_and_nested_bounds(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.stage == ("capturing" if city in PENDING_LICENCE else "public")
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 5)
    assert declaration.currency == "CAD"
    if city in PENDING_LICENCE:
        assert declaration.licence.review == "pending"
        assert declaration.download_licence is None
    else:
        assert declaration.licence.review == "accepted"
        assert declaration.download_licence is not None
    assert declaration.reading_population == "vehicle_evidence"
    assert set(declaration.labels) == set(declaration.attribution) == {"en", "fr"}
    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.map.basemap_url == f"/data/v1/{city}/static/basemap/{city}.pmtiles"
    assert declaration.map.posters_url == f"/map/basemap-{city}-posters.json"

    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and bounds is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]


@pytest.mark.parametrize("city", WAVE4A)
def test_wave4a_city_is_active_and_keyless(registry: ProviderRegistry, city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    manifest = registry.get_provider(city)
    is_pending = city in PENDING_LICENCE

    assert city in registry.list_active_provider_ids()
    assert manifest.capture_enabled is True
    assert manifest.provider.is_active is True
    assert manifest.public.enabled is (not is_pending)
    assert {"provider": city, "private": is_pending} in plan_entries(registry)

    assert all(feed.auth is None for feed in declaration.feeds)
    assert all(feed.auth.auth_type is AuthType.NONE for feed in manifest.feeds.values())
    assert set(manifest.feeds) == {
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    }


@pytest.mark.parametrize("city", WAVE4A)
def test_wave4a_basemap_planning_matches_stage(registry: ProviderRegistry, city: str) -> None:
    (job,) = basemap_plan(registry, city, plan_only=True)
    assert job["provider"] == city
    assert job["key"].startswith(f"v1/{city}/static/basemap/")
    planned_public = {job["provider"] for job in basemap_plan(registry)}
    assert (city in planned_public) is (city in WAVE4A_PUBLIC)


def test_wave4a_public_and_pending_membership(registry: ProviderRegistry) -> None:
    public = {
        city for city in registry.list_provider_ids() if registry.get_public_config(city).enabled
    }
    assert WAVE4A_PUBLIC.issubset(public)
    assert PENDING_LICENCE.isdisjoint(public)


def test_wave4a_phases_are_staggered_and_schedule_runs_in_local_overnight_window() -> None:
    providers = load_providers()
    schedule_phases: list[int] = []
    rt_phases: list[int] = []
    alert_phases: list[int] = []

    for city in WAVE4A:
        provider = providers[city]
        schedule = provider.feed("schedule")
        assert schedule is not None and schedule.phase_seconds is not None
        assert schedule.every_seconds == 86400
        schedule_phases.append(schedule.phase_seconds)

        # Verify schedule phase falls in local 01:00-02:30 in both winter and summer.
        tz = ZoneInfo(provider.timezone)
        for sample_day in (date(2026, 12, 5), date(2026, 7, 15)):
            utc_dt = datetime(
                sample_day.year, sample_day.month, sample_day.day, tzinfo=UTC
            ).timestamp() + schedule.phase_seconds
            local_dt = datetime.fromtimestamp(utc_dt, tz=tz)
            minutes = local_dt.hour * 60 + local_dt.minute
            assert 60 <= minutes <= 150, f"{city} local schedule time {local_dt.isoformat()}"

        for family in ("trip_updates", "vehicle_positions"):
            feed = provider.feed(family)
            assert feed is not None
            assert feed.every_seconds == 30
            assert feed.phase_seconds is not None
            assert 0 <= feed.phase_seconds < 30
            rt_phases.append(feed.phase_seconds)

        alerts = provider.feed("alerts")
        assert alerts is not None
        assert alerts.every_seconds == 300
        assert alerts.phase_seconds is not None
        assert 0 <= alerts.phase_seconds < 300
        alert_phases.append(alerts.phase_seconds)

    assert len(set(schedule_phases)) == len(WAVE4A)
    assert len(set(rt_phases)) == len(WAVE4A) * 2
    assert len(set(alert_phases)) == len(WAVE4A)


def test_all_wave4a_feeds_use_https_and_thunderbay_excludes_origin(
    registry: ProviderRegistry,
) -> None:
    for city in WAVE4A:
        declaration = load_declaration(PROVIDERS / f"{city}.yaml")
        manifest = registry.get_provider(city)
        assert all(feed.allow_http is False for feed in declaration.feeds)
        assert all(str(feed.url).startswith("https://") for feed in declaration.feeds)
        assert all(feed.allow_http is False for feed in manifest.feeds.values())
        if city == "thunderbay":
            bounds = declaration.overrides.bounds if declaration.overrides else None
            assert bounds is not None
            # (0, 0) overnight garage coordinates must be excluded by bounds.
            assert not (bounds[0] <= 0.0 <= bounds[2] and bounds[1] <= 0.0 <= bounds[3])


@pytest.mark.parametrize(
    ("city", "operator_id"),
    [
        ("nanaimo", "41"),
        ("kamloops", "46"),
        ("princegeorge", "22"),
        ("fraservalley", "13"),
        ("whistler", "44"),
        ("comoxvalley", "45"),
        ("squamish", "43"),
    ],
)
def test_bc_transit_wave4a_settings(city: str, operator_id: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    provider = load_providers()[city]
    assert provider.timezone == "America/Vancouver"
    assert declaration.overrides is not None and declaration.overrides.occupancy is True
    assert declaration.licence.name == "BC Transit Open Data Terms of Use"
    assert str(declaration.licence.terms_url) == "https://www.bctransit.com/open-data/terms-of-use/"
    for feed in provider.feeds:
        assert feed.url is not None and f"operatorIds={operator_id}" in feed.url


def test_non_bc_transit_wave4a_agency_settings() -> None:
    providers = load_providers()

    assert providers["barrie"].timezone == "America/Toronto"
    assert providers["barrie"].default_locale == "en"
    assert providers["barrie"].feed_languages == ("en",)

    assert providers["thunderbay"].timezone == "America/Thunder_Bay"
    assert providers["thunderbay"].default_locale == "en"
    assert providers["thunderbay"].feed_languages == ("en",)
    assert (
        providers["thunderbay"].attribution["en"]
        == "Contains information licensed under the Open Data Licence - "
        "The Corporation of the City of Thunder Bay."
    )

    assert providers["rouynnoranda"].timezone == "America/Toronto"
    assert providers["rouynnoranda"].default_locale == "fr"
    assert providers["rouynnoranda"].feed_languages == ("fr",)
    alerts = providers["rouynnoranda"].feed("alerts")
    assert alerts is not None
    assert alerts.url == "https://zenbus.net/gtfs/rt/poll.proto?dataset=rouynnoranda&file=sa"
