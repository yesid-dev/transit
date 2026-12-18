"""Metrolinx GO Transit and UP Express: declared at capturing stage with query-param auth."""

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
METROLINX = ("gotransit", "upexpress")
LICENCE_EN = (
    "https://assets.metrolinx.com/image/upload/v1663237565/Documents/Metrolinx/"
    "Open-Government-Licence-Ontario-Metrolinx.pdf"
)
LICENCE_FR = (
    "https://assets.metrolinx.com/image/upload/v1663240408/Documents/Metrolinx/"
    "Open-Government-Licence-Ontario-Metrolinx-FR.pdf"
)


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


@pytest.mark.parametrize(
    (
        "city",
        "expected_name",
        "en_city",
        "fr_city",
        "fr_city_of",
        "operator",
        "source_en",
        "source_fr",
    ),
    [
        (
            "gotransit",
            "GO Transit",
            "Greater Toronto",
            "Grand Toronto",
            "du Grand Toronto",
            "GO Transit",
            "GO Transit (Metrolinx)",
            "de GO Transit (Metrolinx)",
        ),
        (
            "upexpress",
            "UP Express",
            "Toronto",
            "Toronto",
            "de Toronto",
            "UP Express",
            "UP Express (Metrolinx)",
            "d’UP Express (Metrolinx)",
        ),
    ],
)
def test_metrolinx_declarations_stage_licence_labels_and_nested_bounds(
    city: str,
    expected_name: str,
    en_city: str,
    fr_city: str,
    fr_city_of: str,
    operator: str,
    source_en: str,
    source_fr: str,
) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")

    assert declaration.id == city
    assert declaration.name == expected_name
    assert declaration.timezone == "America/Toronto"
    assert declaration.default_locale == "en"
    assert declaration.feed_languages == ["en"]
    assert declaration.currency == "CAD"
    assert declaration.stage == "capturing"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 19)
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.unpublished_vehicle_fields == ["occupancy"]
    assert declaration.vehicle_label_source is None
    assert declaration.lines_without_live_data == []

    assert declaration.labels["en"].city == en_city
    assert declaration.labels["en"].operator == operator
    assert declaration.labels["fr"].city == fr_city
    assert declaration.labels["fr"].operator == operator
    assert declaration.labels["fr"].city_of == fr_city_of

    assert declaration.licence.review == "accepted"
    assert declaration.licence.name == "Open Government Licence - Ontario - Metrolinx"
    assert str(declaration.licence.terms_url) == LICENCE_EN
    licence = declaration.download_licence
    assert licence is not None
    assert licence.checked_on == date(2026, 12, 18)
    assert licence.source.en == source_en
    assert licence.source.fr == source_fr
    assert "Open Government Licence - Ontario - Metrolinx" in licence.attribution.en
    assert "Licence du gouvernement ouvert - Ontario - Metrolinx" in licence.attribution.fr
    assert str(licence.url.en) == LICENCE_EN
    assert str(licence.url.fr) == LICENCE_FR

    assert declaration.alert_links is not None
    assert set(declaration.alert_links) == {"en", "fr"}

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


def test_metrolinx_feeds_use_shared_query_param_auth_and_disjoint_phases(
    registry: ProviderRegistry,
) -> None:
    providers = load_providers(config_dir=PROVIDERS, env={})
    schedule_phases: list[int] = []
    rt_phases: list[int] = []

    for city in METROLINX:
        manifest = registry.get_provider(city)
        provider = providers[city]

        assert city in registry.list_active_provider_ids()
        assert manifest.capture_enabled is True
        assert manifest.provider.is_active is True
        assert manifest.public.enabled is False
        assert {"provider": city, "private": True} in plan_entries(registry)
        assert set(manifest.feeds) == {
            "static_schedule",
            "trip_updates",
            "vehicle_positions",
            "service_alerts",
        }

        schedule_feed = manifest.feeds["static_schedule"]
        assert schedule_feed.auth.auth_type is AuthType.NONE
        assert schedule_feed.source_url is not None
        assert str(schedule_feed.source_url).startswith(
            "https://assets.metrolinx.com/raw/upload/Documents/Metrolinx/Open%20Data/"
        )

        schedule = provider.feed("schedule")
        assert schedule is not None and schedule.every_seconds == 86400
        assert schedule.phase_seconds is not None
        schedule_phases.append(schedule.phase_seconds)
        tz = ZoneInfo(provider.timezone)
        for sample_day in (date(2026, 12, 18), date(2026, 7, 15)):
            utc_dt = (
                datetime(sample_day.year, sample_day.month, sample_day.day, tzinfo=UTC).timestamp()
                + schedule.phase_seconds
            )
            local_dt = datetime.fromtimestamp(utc_dt, tz=tz)
            minutes = local_dt.hour * 60 + local_dt.minute
            assert 60 <= minutes <= 150, f"{city} local schedule time {local_dt.isoformat()}"

        for key in ("vehicle_positions", "trip_updates", "service_alerts"):
            feed = manifest.feeds[key]
            assert feed.source_url is not None
            assert str(feed.source_url).startswith(
                "https://api.openmetrolinx.com/OpenDataAPI/api/V1/"
            )
            assert feed.auth.auth_type is AuthType.API_KEY
            assert feed.auth.auth_query_param == "key"
            assert feed.auth.auth_header_name is None
            assert feed.auth.credential_env_var == "METROLINX_API_KEY"

        for family in ("vehicle_positions", "trip_updates"):
            rt_feed = provider.feed(family)
            assert rt_feed is not None
            assert rt_feed.every_seconds == 30
            assert rt_feed.phase_seconds is not None and 0 <= rt_feed.phase_seconds < 30
            rt_phases.append(rt_feed.phase_seconds)

        alerts = provider.feed("alerts")
        assert alerts is not None
        assert alerts.every_seconds == 300
        assert alerts.phase_seconds is not None and 0 <= alerts.phase_seconds < 300

    assert len(set(schedule_phases)) == len(schedule_phases)
    assert len(set(rt_phases)) == len(rt_phases)


@pytest.mark.parametrize("city", METROLINX)
def test_metrolinx_basemap_planning_is_private_by_default(
    registry: ProviderRegistry, city: str
) -> None:
    (job,) = basemap_plan(registry, city, plan_only=True)
    assert job["provider"] == city
    assert job["key"] == f"v1/{city}/static/basemap/{city}.pmtiles"
    planned_public = {entry["provider"] for entry in basemap_plan(registry)}
    assert city not in planned_public
