"""TransLink (Metro Vancouver, BC): public stage, keyed feeds under a 1,000/day quota."""

from datetime import UTC, date, datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from transit_ops.clean_days_plan import plan_entries
from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.declaration import load_declaration, load_providers
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"
DAILY_QUOTA = 1000
BC_TRANSIT_AGENCIES = (
    "victoria",
    "kelowna",
    "fraservalley",
    "nanaimo",
    "kamloops",
    "princegeorge",
    "squamish",
    "whistler",
    "comoxvalley",
)


@pytest.fixture(scope="module")
def registry() -> ProviderRegistry:
    return ProviderRegistry.from_project_root()


def test_translink_declaration_stage_licence_and_bounds() -> None:
    declaration = load_declaration(PROVIDERS / "translink.yaml")

    assert declaration.id == "translink"
    assert declaration.name == "TransLink"
    assert declaration.timezone == "America/Vancouver"
    assert declaration.default_locale == "en"
    assert declaration.feed_languages == ["en"]
    assert declaration.currency == "CAD"
    assert declaration.stage == "public"
    assert declaration.capture_enabled is True
    assert declaration.clean_days_from == date(2026, 12, 19)
    assert declaration.reading_population == "vehicle_evidence"
    assert declaration.unpublished_vehicle_fields == ["current_status", "occupancy"]
    # vehicle.label equals vehicle.id, so there is no distinct rider-facing label.
    assert declaration.vehicle_label_source is None
    assert declaration.labels["en"].city == "Metro Vancouver"
    assert declaration.labels["fr"].city_of == "du Grand Vancouver"

    assert declaration.licence.review == "accepted"
    assert declaration.licence.name == "TransLink Open API and GTFS Static Data Terms of Use"
    assert str(declaration.licence.terms_url).endswith("/app-developer-resources/terms-of-use")
    licence = declaration.download_licence
    assert licence is not None
    assert licence.checked_on == date(2026, 12, 26)
    assert licence.source.en == "TransLink"
    assert "does not sponsor or endorse" in licence.non_endorsement.en
    # Both terms pages prescribe exact English wording wherever the data is shown.
    live_disclaimer = (
        "Some of the data used in this product or service is provided by permission of "
        "TransLink. TransLink assumes no responsibility for the accuracy or currency of "
        "the Data used in this product or service."
    )
    static_legend = (
        "Route and arrival data used in this product or service is provided by permission of "
        "TransLink. TransLink assumes no responsibility for the accuracy or currency of "
        "the Data used in this product or service."
    )
    expected_attribution = f"{live_disclaimer} {static_legend}"
    assert declaration.attribution["en"] == expected_attribution
    assert declaration.attribution["fr"] == expected_attribution
    assert licence.attribution.en == expected_attribution
    assert licence.attribution.fr == expected_attribution
    assert "indemnify, defend and hold harmless TransLink" in licence.limits.en
    assert "who will use the data, where it will be distributed" in licence.limits.en
    assert "indemniser, défendre et dégager de toute responsabilité TransLink" in licence.limits.fr
    assert "qui utilisera les données, où elles seront distribuées" in licence.limits.fr

    assert declaration.alert_links is not None
    assert str(declaration.alert_links["en"]) == "https://www.translink.ca/alerts"

    assert declaration.map is not None and declaration.overrides is not None
    assert declaration.map.basemap_url == "/data/v1/translink/static/basemap/vancouver.pmtiles"
    assert declaration.map.posters_url == "/map/basemap-vancouver-posters.json"
    fit = declaration.overrides.fit_bounds
    bounds = declaration.overrides.bounds
    max_b = declaration.overrides.max_bounds
    basemap = declaration.map.basemap_bounds
    assert fit is not None and bounds is not None and max_b is not None and basemap is not None
    for inner, outer in ((fit, bounds), (bounds, max_b), (max_b, basemap)):
        assert outer[0] <= inner[0] and outer[1] <= inner[1]
        assert inner[2] <= outer[2] and inner[3] <= outer[3]
    # Verified stops bounding box, 2026-12-18.
    stops = (-123.423063, 49.004383, -122.303997, 49.473887)
    assert bounds[0] <= stops[0] and bounds[1] <= stops[1]
    assert stops[2] <= bounds[2] and stops[3] <= bounds[3]


def test_translink_declares_the_modes_that_publish_no_live_data() -> None:
    declaration = load_declaration(PROVIDERS / "translink.yaml")
    gaps = {gap.gap_id: gap for gap in declaration.lines_without_live_data or []}

    assert set(gaps) == {
        "skytrain_realtime",
        "seabus_realtime",
        "west_coast_express_realtime",
        "handydart_realtime",
    }
    # Metro 1, rail 2 and ferry 4 are named by type; HandyDART reads as a bus type
    # (715), so it is named by route_id and never hides the fixed-route buses (3).
    assert gaps["skytrain_realtime"].route_types == [1]
    assert gaps["west_coast_express_realtime"].route_types == [2]
    assert gaps["seabus_realtime"].route_types == [4]
    assert gaps["handydart_realtime"].route_ids == ["HD"]
    assert all(3 not in gap.route_types for gap in gaps.values())
    for gap in gaps.values():
        assert set(gap.labels) == {"en", "fr"}


def test_translink_keyed_feeds_use_the_query_key_and_one_shared_budget(
    registry: ProviderRegistry,
) -> None:
    declaration = load_declaration(PROVIDERS / "translink.yaml")
    manifest = registry.get_provider("translink")

    assert "translink" in registry.list_active_provider_ids()
    assert manifest.capture_enabled is True
    assert manifest.is_active is True
    assert manifest.is_public is True
    assert {"provider": "translink", "private": False} in plan_entries(registry)
    assert set(manifest.endpoints) == {
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    }

    keyed = [feed for feed in declaration.feeds if feed.family != "schedule"]
    assert {feed.family for feed in keyed} == {"vehicle_positions", "trip_updates", "alerts"}
    for feed in keyed:
        assert feed.auth is not None
        assert feed.auth.query == "apikey"
        assert feed.auth.header is None
        assert feed.auth.secret_env == "TRANSLINK_API_KEY"
        assert feed.rate_limit_group == "translink_api"
        assert str(feed.url).startswith("https://gtfsapi.translink.ca/v3/")
        assert feed.allow_http is False
    for key in ("trip_updates", "vehicle_positions", "service_alerts"):
        assert manifest.endpoints[key].auth is not None
        assert manifest.endpoints[key].auth.signature is None
        assert manifest.endpoints[key].rate_limit_group == "translink_api"

    schedule = manifest.endpoints["static_schedule"]
    assert schedule.auth is None
    assert schedule.rate_limit_group is None
    assert str(next(f for f in declaration.feeds if f.family == "schedule").url) == (
        "https://gtfs-static.translink.ca/gtfs/google_transit.zip"
    )
    assert manifest.capture_download_limit is None


def test_translink_steady_state_daily_requests_stay_under_the_key_quota(
    registry: ProviderRegistry,
) -> None:
    declaration = load_declaration(PROVIDERS / "translink.yaml")
    manifest = registry.get_provider("translink")
    provider = load_providers()["translink"]

    quiet = manifest.quiet_hours
    assert quiet is not None
    assert (quiet.start_time, quiet.end_time) == (time(2, 0), time(4, 0))
    assert quiet.interval_seconds is None  # a pause: the keyed feeds are not polled at all
    paused = 2 * 3600
    active = 86400 - paused

    steady = {
        family: active // provider.feed(family).every_seconds
        for family in ("vehicle_positions", "trip_updates", "alerts")
    }
    assert steady == {"vehicle_positions": 528, "trip_updates": 264, "alerts": 66}
    assert sum(steady.values()) == 858
    assert sum(steady.values()) <= 900 < DAILY_QUOTA

    # Retries and restarts are counted too: the rolling window caps every attempt.
    limit = manifest.rate_limit_groups["translink_api"]
    assert limit.window_seconds == 86400
    assert sum(steady.values()) <= limit.requests < DAILY_QUOTA

    # The slowest keyed cadence must still join into continuous coverage, and a single
    # missed trip-updates poll must not.
    slowest = provider.feed("trip_updates").every_seconds
    assert declaration.max_gap_seconds is not None
    assert slowest < declaration.max_gap_seconds < 2 * slowest


def test_translink_schedule_download_is_disjoint_from_bc_transit_and_off_peak() -> None:
    provider = load_providers()["translink"]
    schedule = provider.feed("schedule")
    assert schedule is not None
    assert schedule.every_seconds == 86400
    assert schedule.phase_seconds is not None

    tz = ZoneInfo(provider.timezone)
    for sample_day in (date(2026, 12, 18), date(2026, 7, 15)):
        utc_dt = (
            datetime(sample_day.year, sample_day.month, sample_day.day, tzinfo=UTC).timestamp()
            + schedule.phase_seconds
        )
        local_dt = datetime.fromtimestamp(utc_dt, tz=tz)
        minutes = local_dt.hour * 60 + local_dt.minute
        assert 60 <= minutes <= 150, f"translink local schedule time {local_dt.isoformat()}"

    providers = load_providers()
    taken = {providers[agency].feed("schedule").phase_seconds for agency in BC_TRANSIT_AGENCIES}
    assert schedule.phase_seconds not in taken

    # Realtime polls keep distinct offsets within their own cadence.
    vp = provider.feed("vehicle_positions")
    tu = provider.feed("trip_updates")
    alerts = provider.feed("alerts")
    assert vp is not None and tu is not None and alerts is not None
    assert (vp.every_seconds, tu.every_seconds, alerts.every_seconds) == (150, 300, 1200)
    for feed in (vp, tu, alerts):
        assert feed.phase_seconds is not None
        assert 0 <= feed.phase_seconds < feed.every_seconds
    assert vp.phase_seconds != tu.phase_seconds % vp.every_seconds


def test_translink_basemap_planning_is_public(registry: ProviderRegistry) -> None:
    (job,) = basemap_plan(registry, "translink", plan_only=True)
    assert job["provider"] == "translink"
    assert job["key"] == "v1/translink/static/basemap/vancouver.pmtiles"
    planned_public = {entry["provider"] for entry in basemap_plan(registry)}
    assert "translink" in planned_public


def test_translink_live_decode_drops_null_island_vehicles(registry: ProviderRegistry) -> None:
    from google.transit import gtfs_realtime_pb2

    from transit_ops.realtime_decode import DecodePolicy, decode_vehicle_positions

    manifest = registry.get_provider("translink")
    now = datetime(2026, 12, 24, 16, 0, tzinfo=UTC)
    stamp = int(now.timestamp())
    feed = gtfs_realtime_pb2.FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    feed.header.timestamp = stamp

    bad = feed.entity.add()
    bad.id = "v-null-island"
    bad.vehicle.trip.trip_id = "14600001"
    bad.vehicle.trip.route_id = "10232"
    bad.vehicle.vehicle.id = "9001"
    bad.vehicle.position.latitude = 0.0
    bad.vehicle.position.longitude = 0.0
    bad.vehicle.timestamp = stamp

    good = feed.entity.add()
    good.id = "v-vancouver"
    good.vehicle.trip.trip_id = "14600002"
    good.vehicle.trip.route_id = "10232"
    good.vehicle.vehicle.id = "9002"
    good.vehicle.position.latitude = 49.2827
    good.vehicle.position.longitude = -123.1207
    good.vehicle.timestamp = stamp

    decoded = decode_vehicle_positions(feed, now, now, DecodePolicy.for_live(manifest))
    assert [v.vehicle_id for v in decoded] == ["9002"]
    assert decoded[0].occupancy_status is None
    assert decoded[0].current_status is None
