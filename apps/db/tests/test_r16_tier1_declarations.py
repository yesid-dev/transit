"""R16 Slice 16.1: seven Tier 1 and Ontario networks (roam public; six pending licence).

Every audit constant below comes from the live static GTFS and GTFS-Realtime probe of 2026-12-18.
Belleville, Cornwall, Saskatoon and Burlington were later unblocked in Slice 16.4; York Region
remains held until an un-gated static GTFS URL exists.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import Provider, load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"


@dataclass(frozen=True)
class Network:
    provider_id: str
    timezone: str
    locale: str
    city_of: str
    static_url: str
    vehicle_url: str
    trip_url: str
    alerts_url: str | None
    # west, south, east, north of every stop in the audited static GTFS.
    stops_bbox: tuple[float, float, float, float]
    unpublished: tuple[str, ...]
    label_source: str | None
    occupancy_published: bool


NETWORKS = (
    Network(
        "sudbury",
        "America/Toronto",
        "en",
        "du Grand Sudbury",
        "https://sudbury.tmix.se/gtfs/gtfs.zip",
        "https://sudbury.tmix.se/gtfs-realtime/vehiclepositions.pb",
        "https://sudbury.tmix.se/gtfs-realtime/tripupdates.pb",
        "https://sudbury.tmix.se/gtfs-realtime/alerts.pb",
        (-81.20445, 46.39664, -80.84729, 46.71597),
        ("occupancy",),
        None,
        False,
    ),
    Network(
        "northbay",
        "America/Toronto",
        "en",
        "de North Bay",
        "https://northbay.tmix.se/gtfs/gtfs.zip",
        "https://northbay.tmix.se/gtfs-realtime/vehicleupdates.pb",
        "https://northbay.tmix.se/gtfs-realtime/tripupdates.pb",
        "https://northbay.tmix.se/gtfs-realtime/alerts.pb",
        (-79.506029, 46.244363, -79.383432, 46.360754),
        ("occupancy",),
        None,
        False,
    ),
    Network(
        "roam",
        "America/Edmonton",
        "en",
        "de la vallée de la Bow",
        "https://bowvalley.tmix.se/Tmix.Cap.TdExport.WebApi/gtfs/",
        "https://bowvalley.tmix.se/gtfs-realtime/vehicleupdates.pb",
        "https://bowvalley.tmix.se/gtfs-realtime/tripupdates.pb",
        "https://bowvalley.tmix.se/gtfs-realtime/alerts.pb",
        (-116.214154, 51.050576, -115.31394, 51.425289),
        (),
        None,
        True,
    ),
    Network(
        "saguenay",
        "America/Toronto",
        "fr",
        "de Saguenay",
        "https://saguenay.tmix.se/Tmix.Cap.TdExport.WebApi/gtfs/",
        "https://saguenay.tmix.se/gtfs-realtime/vehicleupdates.pb",
        "https://saguenay.tmix.se/gtfs-realtime/tripupdates.pb",
        "https://saguenay.tmix.se/gtfs-realtime/alerts.pb",
        (-71.32846, 48.29974, -70.83928, 48.60225),
        ("occupancy",),
        None,
        False,
    ),
    Network(
        "medicinehat",
        "America/Edmonton",
        "en",
        "de Medicine Hat",
        "https://medicinehat.tmix.se/Tmix.Cap.TdExport.WebApi/gtfs/",
        "https://medicinehat.tmix.se/gtfs-realtime/vehicleupdates.pb",
        "https://medicinehat.tmix.se/gtfs-realtime/tripupdates.pb",
        "https://medicinehat.tmix.se/gtfs-realtime/alerts.pb",
        (-110.728568, 49.994006, -110.625131, 50.06375),
        ("occupancy",),
        None,
        False,
    ),
    Network(
        "woodbuffalo",
        "America/Edmonton",
        "en",
        "de Wood Buffalo",
        "https://rmwb-gtfsrt.civilia.ca/gtfs",
        "https://rmwb-gtfsrt.civilia.ca/pb/vehiclePositions.pb",
        "https://rmwb-gtfsrt.civilia.ca/pb/tripUpdates.pb",
        None,
        (-111.484194, 56.653888, -111.326426, 56.788512),
        ("occupancy", "current_status"),
        "label",
        False,
    ),
    Network(
        "ontarionorthland",
        "America/Toronto",
        "en",
        "du Nord de l’Ontario",
        "https://ontarionorthland.tmix.se/gtfs/gtfs.zip",
        "https://ontarionorthland.tmix.se/gtfs-realtime/vehicleupdates.pb",
        "https://ontarionorthland.tmix.se/gtfs-realtime/tripupdates.pb",
        "https://ontarionorthland.tmix.se/gtfs-realtime/alerts.pb",
        (-97.154173, 43.643875, -75.64737, 51.27527),
        ("occupancy",),
        None,
        False,
    ),
)
IDS = tuple(network.provider_id for network in NETWORKS)
PUBLIC_IDS = frozenset({"roam"})
FRENCH_OF = re.compile(r"(?:de la |de l’|de |du |des |d’)\S")

# Audited and still held; Belleville, Cornwall, Saskatoon and Burlington were unblocked in 16.4.
HELD = {
    "yrt": "no keyless official static GTFS URL (form-gated); mirror calendar ends 2026-12-19",
}


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


@pytest.mark.parametrize("network", NETWORKS, ids=IDS)
def test_network_stage_licence_labels_and_feed_urls(network: Network) -> None:
    declaration = load_declaration(PROVIDERS / f"{network.provider_id}.yaml")

    assert declaration.id == network.provider_id
    assert declaration.stage == ("public" if network.provider_id in PUBLIC_IDS else "capturing")
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 19)
    assert declaration.currency == "CAD"
    assert declaration.timezone == network.timezone
    assert declaration.default_locale == network.locale
    assert declaration.feed_languages == [network.locale]
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.lines_without_live_data == []

    if network.provider_id == "roam":
        assert declaration.licence.review == "accepted"
        assert declaration.download_licence is not None
        assert (
            str(declaration.licence.terms_url)
            == "https://roamtransit.com/about-us/roam-transit-gtfs-feed/"
        )
        assert set(declaration.attribution) == {"en", "fr"}
    else:
        # Reuse terms for these vendor-hosted endpoints are unconfirmed: private until reviewed.
        assert declaration.licence.review == "pending"
        assert declaration.download_licence is None
        assert declaration.licence.name.startswith("Pending confirmation")
        assert set(declaration.attribution) == {"en", "fr"}
        assert all(
            "pending licence review" in text or "en attente" in text
            for text in (
                declaration.attribution["en"],
                declaration.attribution["fr"],
            )
        )

    assert set(declaration.labels) == {"en", "fr"}
    assert declaration.labels["en"].city_of is None
    french = declaration.labels["fr"]
    assert french.city_of == network.city_of
    assert FRENCH_OF.match(french.city_of)
    assert "'" not in french.city_of

    urls = {feed.family: str(feed.url) for feed in declaration.feeds}
    expected = {
        "schedule": network.static_url,
        "vehicle_positions": network.vehicle_url,
        "trip_updates": network.trip_url,
    }
    if network.alerts_url is not None:
        expected["alerts"] = network.alerts_url
    assert urls == expected


@pytest.mark.parametrize("network", NETWORKS, ids=IDS)
def test_network_bounds_nest_and_contain_every_verified_stop(network: Network) -> None:
    declaration = load_declaration(PROVIDERS / f"{network.provider_id}.yaml")
    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.map.basemap_url == (
        f"/data/v1/{network.provider_id}/static/basemap/{network.provider_id}.pmtiles"
    )
    assert declaration.map.posters_url == f"/map/basemap-{network.provider_id}-posters.json"

    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and bounds is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]

    west, south, east, north = network.stops_bbox
    assert bounds[0] <= west and bounds[1] <= south
    assert east <= bounds[2] and north <= bounds[3]
    assert declaration.overrides.geocode_context


@pytest.mark.parametrize("network", NETWORKS, ids=IDS)
def test_network_vehicle_fields_match_the_live_audit(network: Network) -> None:
    declaration = load_declaration(PROVIDERS / f"{network.provider_id}.yaml")
    assert tuple(declaration.unpublished_vehicle_fields) == network.unpublished
    assert declaration.vehicle_label_source == network.label_source
    assert declaration.overrides is not None
    assert bool(declaration.overrides.occupancy) is network.occupancy_published
    # Occupancy is either published or declared unpublished, never both.
    hidden = "occupancy" in declaration.unpublished_vehicle_fields
    assert network.occupancy_published is not hidden


@pytest.mark.parametrize("network", NETWORKS, ids=IDS)
def test_network_is_active_keyless_https_with_stage_planning(
    registry: ProviderRegistry, network: Network
) -> None:
    declaration = load_declaration(PROVIDERS / f"{network.provider_id}.yaml")
    manifest = registry.get_provider(network.provider_id)
    is_public = network.provider_id in PUBLIC_IDS

    assert network.provider_id in registry.list_active_provider_ids()
    assert manifest.capture_enabled is True
    assert manifest.is_active is True
    assert manifest.is_public is is_public
    assert {"provider": network.provider_id, "private": not is_public} in plan_entries(registry)

    assert all(feed.auth is None for feed in declaration.feeds)
    assert all(feed.allow_http is False for feed in declaration.feeds)
    assert all(str(feed.url).startswith("https://") for feed in declaration.feeds)
    assert all(feed.auth is None for feed in manifest.feeds)
    expected = {"static_schedule", "trip_updates", "vehicle_positions"}
    if network.alerts_url is not None:
        expected.add("service_alerts")
    assert set(manifest.endpoints) == expected


@pytest.mark.parametrize("network", NETWORKS, ids=IDS)
def test_network_basemap_planning_matches_stage(
    registry: ProviderRegistry, network: Network
) -> None:
    (job,) = basemap_plan(registry, network.provider_id, plan_only=True)
    assert job["provider"] == network.provider_id
    assert job["key"] == f"v1/{network.provider_id}/static/basemap/{network.provider_id}.pmtiles"
    planned_public = {entry["provider"] for entry in basemap_plan(registry)}
    assert (network.provider_id in planned_public) is (network.provider_id in PUBLIC_IDS)


def test_phases_are_unique_and_disjoint_from_every_other_declared_provider() -> None:
    providers = load_providers()
    new = {provider_id: providers[provider_id] for provider_id in IDS}
    others = {pid: provider for pid, provider in providers.items() if pid not in new}

    def slots(group: Mapping[str, Provider]) -> dict[tuple[str, int], dict[int, list[str]]]:
        found: dict[tuple[str, int], dict[int, list[str]]] = {}
        for pid, provider in group.items():
            for feed in provider.feeds:
                if feed.phase_seconds is None or feed.every_seconds is None:
                    continue
                key = (feed.family, feed.every_seconds)
                found.setdefault(key, {}).setdefault(feed.phase_seconds, []).append(pid)
        return found

    taken = slots(others)
    mine = slots(new)
    assert {("schedule", 86400), ("trip_updates", 30), ("vehicle_positions", 30)} <= set(mine)
    for key, by_phase in mine.items():
        for phase, owners in by_phase.items():
            assert len(owners) == 1, f"{key} phase {phase} shared by {owners}"
            assert phase not in taken.get(key, {}), (
                f"{key} phase {phase} of {owners} collides with {taken[key][phase]}"
            )

    for provider_id, provider in new.items():
        by_family = {feed.family: feed for feed in provider.feeds}
        vehicles, trips = by_family["vehicle_positions"], by_family["trip_updates"]
        assert vehicles.every_seconds == trips.every_seconds == 30
        assert vehicles.phase_seconds is not None and 0 <= vehicles.phase_seconds < 30
        assert trips.phase_seconds is not None and 0 <= trips.phase_seconds < 30
        assert vehicles.phase_seconds != trips.phase_seconds, provider_id
        if "alerts" in by_family:
            alerts = by_family["alerts"]
            assert alerts.every_seconds == 300
            assert alerts.phase_seconds is not None and 0 <= alerts.phase_seconds < 300


def test_schedule_downloads_run_in_the_local_overnight_window() -> None:
    providers = load_providers()
    for provider_id in IDS:
        provider = providers[provider_id]
        schedule = provider.feed("schedule")
        assert schedule is not None and schedule.phase_seconds is not None
        assert schedule.every_seconds == 86400
        zone = ZoneInfo(provider.timezone)
        for sample_day in (date(2026, 12, 19), date(2026, 7, 15)):
            utc_second = (
                datetime(sample_day.year, sample_day.month, sample_day.day, tzinfo=UTC).timestamp()
                + schedule.phase_seconds
            )
            local = datetime.fromtimestamp(utc_second, tz=zone)
            minutes = local.hour * 60 + local.minute
            assert 60 <= minutes <= 150, f"{provider_id} local schedule time {local.isoformat()}"


@pytest.mark.parametrize("held", sorted(HELD))
def test_held_networks_stay_undeclared_until_their_blocker_clears(
    registry: ProviderRegistry, held: str
) -> None:
    assert not (PROVIDERS / f"{held}.yaml").exists(), HELD[held]
    assert held not in registry.list_provider_ids()
