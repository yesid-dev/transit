"""STL (Laval, QC): declared at public stage with accepted open-data licence and 60 s cadence."""

from datetime import UTC, date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


def test_stl_declaration_stage_licence_french_forms_and_bounds() -> None:
    declaration = load_declaration(PROVIDERS / "stl.yaml")

    assert declaration.id == "stl"
    assert declaration.name == "Société de transport de Laval"
    assert declaration.timezone == "America/Toronto"
    assert declaration.default_locale == "fr"
    assert declaration.feed_languages == ["fr", "en"]
    assert declaration.currency == "CAD"
    assert declaration.stage == "public"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 8)
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.live_source_lag_seconds == 60
    assert declaration.max_gap_seconds == 180
    assert declaration.unpublished_vehicle_fields == ["occupancy"]
    assert declaration.vehicle_label_source is None
    assert declaration.schedule_id_prefix_pattern == "^[A-Z]{3,6}[0-9]{2}"
    assert declaration.lines_without_live_data == []

    assert declaration.labels["en"].city == "Laval"
    assert declaration.labels["en"].operator == "STL"
    assert declaration.labels["fr"].city == "Laval"
    assert declaration.labels["fr"].operator == "STL"
    assert declaration.labels["fr"].city_of == "de Laval"

    assert declaration.licence.review == "accepted"
    assert str(declaration.licence.terms_url) == "https://stlaval.ca/affaires/donnees-ouvertes"
    licence = declaration.download_licence
    assert licence is not None
    assert licence.checked_on == date(2026, 12, 26)
    assert licence.source.en == "Société de transport de Laval"
    assert licence.source.fr == "de la Société de transport de Laval"
    assert licence.attribution.en == "Contains open data from the Société de transport de Laval."
    assert (
        licence.attribution.fr
        == "Contient des données ouvertes provenant de la Société de transport de Laval."
    )
    assert declaration.attribution["en"] == licence.attribution.en
    assert declaration.attribution["fr"] == licence.attribution.fr
    assert "(STL)" not in licence.attribution.en
    assert "(STL)" not in licence.attribution.fr
    assert str(licence.url.en) == "https://stlaval.ca/affaires/donnees-ouvertes"
    assert str(licence.url.fr) == "https://stlaval.ca/affaires/donnees-ouvertes"

    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.map.basemap_url == "/data/v1/stl/static/basemap/laval.pmtiles"
    assert declaration.map.posters_url == "/map/basemap-laval-posters.json"
    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and bounds is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]


def test_stl_is_active_public_keyless_and_respects_one_minute_cadence(
    registry: ProviderRegistry,
) -> None:
    declaration = load_declaration(PROVIDERS / "stl.yaml")
    manifest = registry.get_provider("stl")
    provider = load_providers()["stl"]

    assert "stl" in registry.list_active_provider_ids()
    assert manifest.capture_enabled is True
    assert manifest.is_active is True
    assert manifest.is_public is True
    assert {"provider": "stl", "private": False} in plan_entries(registry)

    assert all(feed.auth is None for feed in declaration.feeds)
    assert all(feed.allow_http is False for feed in declaration.feeds)
    assert all(str(feed.url).startswith("https://") for feed in declaration.feeds)
    assert all(feed.auth is None for feed in manifest.feeds)
    assert set(manifest.endpoints) == {
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    }

    schedule = provider.feed("schedule")
    vp = provider.feed("vehicle_positions")
    tu = provider.feed("trip_updates")
    alerts = provider.feed("alerts")
    assert schedule is not None and vp is not None and tu is not None and alerts is not None

    assert schedule.every_seconds == 86400
    assert schedule.phase_seconds is not None
    tz = ZoneInfo(provider.timezone)
    for sample_day in (date(2026, 12, 7), date(2026, 7, 15)):
        utc_dt = (
            datetime(sample_day.year, sample_day.month, sample_day.day, tzinfo=UTC).timestamp()
            + schedule.phase_seconds
        )
        local_dt = datetime.fromtimestamp(utc_dt, tz=tz)
        minutes = local_dt.hour * 60 + local_dt.minute
        assert 60 <= minutes <= 150, f"stl local schedule time {local_dt.isoformat()}"

    assert vp.every_seconds == 60
    assert tu.every_seconds == 60
    assert vp.phase_seconds is not None and 0 <= vp.phase_seconds < 60
    assert tu.phase_seconds is not None and 0 <= tu.phase_seconds < 60
    assert vp.phase_seconds != tu.phase_seconds
    assert alerts.every_seconds == 300
    assert alerts.phase_seconds is not None and 0 <= alerts.phase_seconds < 300


def test_stl_basemap_planning_is_public(registry: ProviderRegistry) -> None:
    (job,) = basemap_plan(registry, "stl", plan_only=True)
    assert job["provider"] == "stl"
    assert job["key"] == "v1/stl/static/basemap/laval.pmtiles"
    planned_public = {entry["provider"] for entry in basemap_plan(registry)}
    assert "stl" in planned_public
