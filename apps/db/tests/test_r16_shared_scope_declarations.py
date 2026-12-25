"""R16.4: Belleville and Cornwall on a shared TMix feed, Burlington and Saskatoon."""

from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
SHARED_FEED = ("belleville", "cornwall")
OPEN_DATA = ("burlington", "saskatoon")
CITIES = (*SHARED_FEED, *OPEN_DATA)
PENDING_LICENCE = frozenset({"belleville"})
# Every stop of each city's verified static schedule (west, south, east, north),
# checked 2026-12-18 against the TMix ZIPs and both Burlington and Saskatoon editions.
STOPS = {
    "belleville": (-77.432884, 44.14053, -77.34183, 44.19931),
    "cornwall": (-74.77124, 45.010468, -74.67393, 45.062677),
    "burlington": (-79.892603, 43.256679, -79.725184, 43.411717),
    "saskatoon": (-106.760746, 52.078661, -106.532035, 52.202151),
}
# Daily schedule phases already taken by sibling R16 branches.
SIBLING_SCHEDULE_PHASES = {
    22080, 22440, 32520, 21660, 21840, 22260, 22380, 28860, 29220, 29520,
    *range(24120, 24721, 60),
}


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


def _contains(outer: tuple[float, ...], inner: tuple[float, ...]) -> bool:
    return outer[0] <= inner[0] and outer[1] <= inner[1] and inner[2] <= outer[2] and (
        inner[3] <= outer[3]
    )


@pytest.mark.parametrize("city", CITIES)
def test_city_stage_and_nested_bounds_around_every_stop(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    expected_stage = "capturing" if city in PENDING_LICENCE else "public"
    assert declaration.stage == expected_stage and declaration.capture_enabled
    assert declaration.clean_days_from == date(2026, 12, 19)
    assert declaration.max_gap_seconds == 180
    labels = declaration.labels
    assert (labels["en"].city, labels["en"].operator) == (labels["fr"].city, labels["fr"].operator)
    assert labels["fr"].city_of == f"de {labels['fr'].city}"
    assert set(declaration.attribution) == {"en", "fr"}
    overrides, map_block = declaration.overrides, declaration.map
    assert overrides is not None and map_block is not None
    fit, bounds, max_b = overrides.fit_bounds, overrides.bounds, overrides.max_bounds
    assert fit is not None and bounds is not None and max_b is not None
    chain = (STOPS[city], fit, bounds, max_b, map_block.basemap_bounds)
    assert all(_contains(outer, inner) for inner, outer in zip(chain, chain[1:], strict=False))


@pytest.mark.parametrize("city", SHARED_FEED)
def test_shared_tmix_city_keeps_realtime_to_its_schedule_and_records_its_licence(
    city: str,
) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.realtime_scope == "static"
    if city == "cornwall":
        assert declaration.licence.review == "accepted"
        assert declaration.download_licence is not None
        assert (
            str(declaration.licence.terms_url)
            == "https://www.cornwall.ca/media/5i0aznnd/city-of-cornwall-open-government-licence.pdf"
        )
    else:
        assert declaration.licence.review == "pending" and declaration.download_licence is None
    urls = {feed.family: str(feed.url) for feed in declaration.feeds}
    assert urls["schedule"] == f"https://metrolinx.tmix.se/gtfs/gtfs-{city}.zip"
    base = f"https://metrolinx.tmix.se/gtfs-realtime-{city}/"
    assert urls["vehicle_positions"] == base + "vehicleupdates.pb"
    assert urls["trip_updates"] == base + "tripupdates.pb"
    assert urls["alerts"] == base + "alerts.pb"


@pytest.mark.parametrize("city", OPEN_DATA)
def test_open_data_city_has_an_accepted_licence_and_reads_fleet_labels(city: str) -> None:
    declaration = load_declaration(PROVIDERS / f"{city}.yaml")
    assert declaration.realtime_scope == "all"
    assert declaration.licence.review == "accepted"
    assert declaration.download_licence is not None
    assert declaration.vehicle_label_source == "label"
    assert declaration.unpublished_vehicle_fields == ["occupancy"]


@pytest.mark.parametrize("city", CITIES)
def test_city_is_active_and_planned_according_to_stage(
    registry: ProviderRegistry, city: str
) -> None:
    manifest = registry.get_provider(city)
    is_pending = city in PENDING_LICENCE
    assert city in registry.list_active_provider_ids()
    assert manifest.capture_enabled and manifest.is_public is (not is_pending)
    assert {"provider": city, "private": is_pending} in plan_entries(registry)
    assert manifest.realtime_scope == ("static" if city in SHARED_FEED else "all")


def test_phases_are_distinct_and_schedules_run_in_the_local_small_hours() -> None:
    providers = load_providers(config_dir=PROVIDERS, env={})
    others = [provider for city, provider in providers.items() if city not in CITIES]
    taken_schedule = {
        feed.phase_seconds for p in others for feed in p.feeds if feed.family == "schedule"
    } | SIBLING_SCHEDULE_PHASES
    taken_minute = {
        feed.phase_seconds
        for p in others
        for feed in p.feeds
        if feed.family != "schedule" and feed.every_seconds == 60
    }
    realtime: list[int] = []
    alerts: list[int] = []
    for city in CITIES:
        provider = providers[city]
        zone = ZoneInfo(provider.timezone)
        for feed in provider.feeds:
            assert feed.phase_seconds is not None
            if feed.family == "schedule":
                assert feed.every_seconds == 86400
                assert feed.phase_seconds not in taken_schedule
                for day in (date(2027, 1, 15), date(2027, 7, 15)):
                    start = datetime.combine(day, time(), UTC)
                    local = (start + timedelta(seconds=feed.phase_seconds)).astimezone(zone)
                    assert local.hour < 5, (city, local)
            elif feed.family == "alerts":
                assert feed.every_seconds == 300
                alerts.append(feed.phase_seconds)
            else:
                assert feed.every_seconds == 60 and 51 <= feed.phase_seconds <= 59
                assert feed.phase_seconds not in taken_minute
                realtime.append(feed.phase_seconds)
    assert len(set(realtime)) == len(realtime) == 8
    assert len(set(alerts)) == len(alerts) == 4
