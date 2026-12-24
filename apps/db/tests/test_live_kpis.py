import http.client
import json
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from transit_ops.live.kpis import LiveKpiAggregator, load_public_cities
from transit_ops.live.models import FeedStatus, ScheduleEvidence
from transit_ops.live.origin_server import LiveOriginServer

NOW = datetime(2026, 12, 8, 22, 0, 0, tzinfo=UTC)


def _feed(
    family: str,
    *,
    age_s: int = 10,
    fresh_for_s: int = 60,
    source_lag_s: int = 0,
    read_failed: bool = False,
    idle: bool = False,
    now: datetime = NOW,
) -> dict[str, object]:
    stamp = (now - timedelta(seconds=age_s)).isoformat()
    out: dict[str, object] = {
        "family": family,
        "captured_at": stamp,
        "source_at": stamp,
        "fresh_for_seconds": fresh_for_s,
        "source_lag_seconds": source_lag_s,
        "read_failed": read_failed,
    }
    if idle:
        out["idle"] = True
    return out


def _write_snapshot(
    root: Path,
    city: str,
    *,
    vehicles: list[dict[str, object]] | None,
    feeds: dict[str, dict[str, object]],
    routes_total: int | None = None,
    include_schedule: bool = True,
) -> Path:
    live_dir = root / "live" / "v2"
    live_dir.mkdir(parents=True, exist_ok=True)
    schedule: dict[str, object] | None = None
    if include_schedule:
        schedule = {
            "captured_at": NOW.isoformat(),
            "effective_date": "2026-12-08",
            "bytes": 1024,
        }
        if routes_total is not None:
            schedule["routes_total"] = routes_total
    doc: dict[str, object] = {
        "version": 2,
        "city": city,
        "feeds": feeds,
        "vehicle_positions": vehicles,
        "schedule": schedule,
    }
    path = live_dir / f"{city}.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    return path


def test_fresh_multi_city_aggregation_pools_weighted_delays_and_coverage(tmp_path: Path) -> None:
    # City A: 10 vehicles, 8 with delay 100s (city avg = 100s, city coverage = 0.80)
    # City B: 2 vehicles, 2 with delay 400s (city avg = 400s, city coverage = 1.00)
    # Pooled avgDelayS = (8*100 + 2*400) / 10 = 160 (NOT unweighted (100+400)/2 = 250).
    # Pooled coverage = 10 / 12 = 0.8333... (NOT unweighted (0.8+1.0)/2 = 0.90).
    # Route "10" exists in both cities -> must count as 2 distinct live routes (not merged).
    _write_snapshot(
        tmp_path,
        "stm",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=8),
            "trip_updates": _feed("trip_updates", age_s=12, fresh_for_s=90),
        },
        vehicles=[
            *[{"route_id": "80", "delay": 100} for _ in range(5)],
            *[{"route_id": "10", "delay": 100} for _ in range(3)],
            *[{"route_id": "24", "delay": None} for _ in range(2)],
        ],
        routes_total=220,
    )
    _write_snapshot(
        tmp_path,
        "ttc",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=5),
            "trip_updates": _feed("trip_updates", age_s=15, fresh_for_s=90),
        },
        vehicles=[
            {"route_id": "10", "delay": 400},
            {"route_id": "504", "delay": 400},
        ],
        routes_total=190,
    )

    aggregator = LiveKpiAggregator(tmp_path, public_cities=["stm", "ttc"])
    result = aggregator.summarize(NOW)

    assert result["version"] == 2
    assert result["cities_live"] == 2
    assert result["cities_total"] == 2
    assert result["vehicles"] == 12
    assert result["avg_delay_s"] == 160
    assert result["coverage"] == pytest.approx(10 / 12)
    assert result["routes_live"] == 5
    assert result["routes_total"] == 410
    assert result["snapshot_at"] == "2026-12-08T21:59:55Z"
    assert result["top_routes"] == [
        {"route": "80", "vehicles": 5, "avg_delay_s": 100},
        {"route": "10", "vehicles": 3, "avg_delay_s": 100},
        {"route": "24", "vehicles": 2, "avg_delay_s": None},
        {"route": "10", "vehicles": 1, "avg_delay_s": 400},
        {"route": "504", "vehicles": 1, "avg_delay_s": 400},
    ]
    assert len(json.dumps(result, separators=(",", ":")).encode("utf-8")) < 1024


def test_partial_stale_and_trip_stale_feeds_are_excluded_honestly(tmp_path: Path) -> None:
    _write_snapshot(
        tmp_path,
        "fresh_city",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=10),
            "trip_updates": _feed("trip_updates", age_s=10, fresh_for_s=90),
        },
        vehicles=[{"route_id": "1", "delay": 60}, {"route_id": "1", "delay": 120}],
        routes_total=50,
    )
    _write_snapshot(
        tmp_path,
        "stale_trip_city",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=10),
            "trip_updates": _feed("trip_updates", age_s=180, fresh_for_s=90),
        },
        vehicles=[
            {"route_id": "99", "delay": 999},
            {"route_id": "99", "delay": 999},
            {"route_id": "99", "delay": 999},
        ],
        routes_total=30,
    )
    _write_snapshot(
        tmp_path,
        "stale_vp_city",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=75, fresh_for_s=120),
            "trip_updates": _feed("trip_updates", age_s=10, fresh_for_s=90),
        },
        vehicles=[{"route_id": "77", "delay": 10} for _ in range(20)],
        routes_total=40,
    )
    _write_snapshot(
        tmp_path,
        "failed_vp_city",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=5, read_failed=True),
            "trip_updates": _feed("trip_updates", age_s=5, fresh_for_s=90),
        },
        vehicles=[{"route_id": "88", "delay": 10} for _ in range(10)],
        routes_total=20,
    )

    aggregator = LiveKpiAggregator(
        tmp_path,
        public_cities=["fresh_city", "stale_trip_city", "stale_vp_city", "failed_vp_city"],
    )
    result = aggregator.summarize(NOW)

    # Only fresh_city and stale_trip_city have live vehicles (2 of 4).
    assert result["cities_live"] == 2
    assert result["cities_total"] == 4
    assert result["vehicles"] == 5
    assert result["routes_live"] == 2
    # Scheduled route totals sum only over the counted live cities (50 + 30).
    assert result["routes_total"] == 80
    # Delays come only from fresh_city; coverage is 2 observed / 5 total live vehicles.
    assert result["avg_delay_s"] == 90
    assert result["coverage"] == pytest.approx(2 / 5)
    assert result["top_routes"] == [
        {"route": "99", "vehicles": 3, "avg_delay_s": None},
        {"route": "1", "vehicles": 2, "avg_delay_s": 90},
    ]


def test_all_stale_returns_honest_nulls(tmp_path: Path) -> None:
    _write_snapshot(
        tmp_path,
        "stm",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=90, fresh_for_s=120),
            "trip_updates": _feed("trip_updates", age_s=10, fresh_for_s=90),
        },
        vehicles=[{"route_id": "80", "delay": 60}],
        routes_total=220,
    )

    aggregator = LiveKpiAggregator(tmp_path, public_cities=["stm"])
    result = aggregator.summarize(NOW)

    assert result["cities_live"] == 0
    assert result["cities_total"] == 1
    assert result["snapshot_at"] is None
    assert result["expires_at"] is None
    assert result["vehicles"] is None
    assert result["avg_delay_s"] is None
    assert result["coverage"] is None
    assert result["routes_live"] is None
    assert result["routes_total"] is None
    assert result["top_routes"] == []


def test_partial_missing_routes_total_returns_null_instead_of_partial_sum(tmp_path: Path) -> None:
    _write_snapshot(
        tmp_path,
        "stm",
        feeds={"vehicle_positions": _feed("vehicle_positions", age_s=5)},
        vehicles=[{"route_id": str(i), "delay": 10} for i in range(50)],
        routes_total=None,
    )
    _write_snapshot(
        tmp_path,
        "small",
        feeds={"vehicle_positions": _feed("vehicle_positions", age_s=5)},
        vehicles=[{"route_id": "1", "delay": 10}, {"route_id": "2", "delay": 10}],
        routes_total=4,
    )

    aggregator = LiveKpiAggregator(tmp_path, public_cities=["stm", "small"])
    result = aggregator.summarize(NOW)

    assert result["cities_live"] == 2
    assert result["routes_live"] == 52
    assert result["routes_total"] is None


def test_multi_endpoint_city_skips_idle_endpoint_while_active_runs(tmp_path: Path) -> None:
    _write_snapshot(
        tmp_path,
        "grt",
        feeds={
            "vehicle_positions_bus": _feed("vehicle_positions", age_s=10),
            "vehicle_positions_ion": _feed("vehicle_positions", age_s=300, idle=True),
            "trip_updates_bus": _feed("trip_updates", age_s=10, fresh_for_s=90),
            "trip_updates_ion": _feed("trip_updates", age_s=300, fresh_for_s=90, idle=True),
        },
        vehicles=[{"route_id": "7", "delay": 45}],
        routes_total=60,
    )
    aggregator = LiveKpiAggregator(tmp_path, public_cities=["grt"])
    result = aggregator.summarize(NOW)
    assert result["cities_live"] == 1
    assert result["vehicles"] == 1
    assert result["avg_delay_s"] == 45
    assert result["routes_total"] == 60


def test_multi_endpoint_city_requires_all_family_endpoints_fresh(tmp_path: Path) -> None:
    _write_snapshot(
        tmp_path,
        "grt",
        feeds={
            "vehicle_positions_bus": _feed("vehicle_positions", age_s=10),
            "vehicle_positions_ion": _feed("vehicle_positions", age_s=75),
            "trip_updates_bus": _feed("trip_updates", age_s=10, fresh_for_s=90),
            "trip_updates_ion": _feed("trip_updates", age_s=10, fresh_for_s=90),
        },
        vehicles=[{"route_id": "7", "delay": 30}],
        routes_total=60,
    )
    aggregator = LiveKpiAggregator(tmp_path, public_cities=["grt"])
    assert aggregator.summarize(NOW)["cities_live"] == 0

    _write_snapshot(
        tmp_path,
        "grt",
        feeds={
            "vehicle_positions_bus": _feed("vehicle_positions", age_s=10),
            "vehicle_positions_ion": _feed("vehicle_positions", age_s=15),
            "trip_updates_bus": _feed("trip_updates", age_s=10, fresh_for_s=90),
            "trip_updates_ion": _feed("trip_updates", age_s=10, fresh_for_s=90),
        },
        vehicles=[{"route_id": "7", "delay": 30}],
        routes_total=60,
    )
    fresh = aggregator.summarize(NOW)
    assert fresh["cities_live"] == 1
    assert fresh["vehicles"] == 1
    assert fresh["avg_delay_s"] == 30


def test_stat_cache_avoids_reparsing_and_retains_last_known_routes_total(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_snapshot(
        tmp_path,
        "stm",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=5),
            "trip_updates": _feed("trip_updates", age_s=5, fresh_for_s=90),
        },
        vehicles=[{"route_id": "80", "delay": 45}],
        routes_total=215,
    )
    aggregator = LiveKpiAggregator(tmp_path, public_cities=["stm"])

    loads = 0
    real_loads = json.loads

    def counted_loads(data: bytes | str) -> object:
        nonlocal loads
        loads += 1
        return real_loads(data)

    monkeypatch.setattr("transit_ops.live.kpis.json.loads", counted_loads)
    first = aggregator.summarize(NOW)
    second = aggregator.summarize(NOW)
    assert loads == 1
    assert first["routes_total"] == 215
    assert second == first

    # Rewrite snapshot without schedule block (e.g., transient schedule reload): routes_total stays.
    _write_snapshot(
        tmp_path,
        "stm",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=4),
            "trip_updates": _feed("trip_updates", age_s=4, fresh_for_s=90),
        },
        vehicles=[{"route_id": "80", "delay": 50}, {"route_id": "24", "delay": 70}],
        include_schedule=False,
    )
    third = aggregator.summarize(NOW)
    assert loads == 2
    assert third["vehicles"] == 2
    assert third["routes_total"] == 215


def test_provider_dir_filters_to_public_providers_only(tmp_path: Path) -> None:
    provider_dir = tmp_path / "providers"
    provider_dir.mkdir()
    (provider_dir / "stm.yaml").write_text("id: stm\nstage: public\n", encoding="utf-8")
    (provider_dir / "stl.yaml").write_text("id: stl\nstage: capturing\n", encoding="utf-8")
    assert load_public_cities(provider_dir) == ("stm",)

    _write_snapshot(
        tmp_path / "public",
        "stm",
        feeds={"vehicle_positions": _feed("vehicle_positions", age_s=5)},
        vehicles=[{"route_id": "80", "delay": 30}],
        routes_total=200,
    )
    _write_snapshot(
        tmp_path / "public",
        "stl",
        feeds={"vehicle_positions": _feed("vehicle_positions", age_s=5)},
        vehicles=[{"route_id": "99", "delay": 10} for _ in range(50)],
        routes_total=80,
    )

    aggregator = LiveKpiAggregator(tmp_path / "public", provider_dir=provider_dir)
    result = aggregator.summarize(NOW)
    assert result["cities_total"] == 1
    assert result["cities_live"] == 1
    assert result["vehicles"] == 1
    assert result["routes_total"] == 200


def test_a_slowly_polled_city_stays_live_between_its_polls(tmp_path: Path) -> None:
    # A 150 s vehicle feed (fresh for 300 s) read 100 s after its last poll.
    provider_dir = tmp_path / "providers"
    provider_dir.mkdir()
    (provider_dir / "stm.yaml").write_text("id: stm\nstage: public\n", encoding="utf-8")
    (provider_dir / "slow.yaml").write_text(
        "id: slow\nstage: public\nmax_gap_seconds: 360\n", encoding="utf-8"
    )
    (provider_dir / "brisk.yaml").write_text(
        "id: brisk\nstage: public\nmax_gap_seconds: 45\n", encoding="utf-8"
    )
    for city in ("stm", "slow", "brisk"):
        _write_snapshot(
            tmp_path / "public",
            city,
            feeds={"vehicle_positions": _feed("vehicle_positions", age_s=100, fresh_for_s=300)},
            vehicles=[{"route_id": "1", "delay": 30}],
            routes_total=10,
        )

    result = LiveKpiAggregator(tmp_path / "public", provider_dir=provider_dir).summarize(NOW)
    # Cities at the default 60 s cap, or a shorter declared spacing, are not live.
    assert (result["cities_total"], result["cities_live"], result["vehicles"]) == (3, 1, 1)
    assert result["expires_at"] == (NOW + timedelta(seconds=200)).isoformat().replace(
        "+00:00", "Z"
    )


def test_origin_server_serves_kpis_behind_bearer_auth(tmp_path: Path) -> None:
    root = tmp_path / "public"
    _write_snapshot(
        root,
        "stm",
        feeds={
            "vehicle_positions": _feed("vehicle_positions", age_s=5),
            "trip_updates": _feed("trip_updates", age_s=5, fresh_for_s=90),
        },
        vehicles=[{"route_id": "80", "delay": 60}],
        routes_total=200,
    )
    server = LiveOriginServer(("127.0.0.1", 0), root, "s3cret", clock=lambda: NOW)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        conn = http.client.HTTPConnection(*server.server_address[:2], timeout=5)
        try:
            conn.request("GET", "/live/v2/kpis.json")
            unauth = conn.getresponse()
            unauth.read()
            assert unauth.status == 401
        finally:
            conn.close()

        conn = http.client.HTTPConnection(*server.server_address[:2], timeout=5)
        try:
            conn.request("GET", "/live/v2/kpis.json", headers={"Authorization": "Bearer s3cret"})
            resp = conn.getresponse()
            body = resp.read()
            assert resp.status == 200
            assert resp.getheader("Content-Type") == "application/json"
            assert resp.getheader("Cache-Control") == "no-store, no-transform"
            parsed = json.loads(body)
            assert parsed["cities_live"] == 1
            assert parsed["vehicles"] == 1
            assert parsed["avg_delay_s"] == 60
            assert parsed["routes_total"] == 200
        finally:
            conn.close()

        conn = http.client.HTTPConnection(*server.server_address[:2], timeout=5)
        try:
            conn.request("HEAD", "/live/v2/kpis.json", headers={"Authorization": "Bearer s3cret"})
            head = conn.getresponse()
            head_body = head.read()
            assert head.status == 200
            assert head_body == b""
            assert int(head.getheader("Content-Length") or "0") == len(body)
        finally:
            conn.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_schedule_evidence_omits_routes_total_when_none() -> None:
    legacy = ScheduleEvidence(captured_at=NOW.isoformat(), effective_date="2026-12-08", bytes=100)
    assert "routes_total" not in legacy.to_wire()

    with_routes = ScheduleEvidence(
        captured_at=NOW.isoformat(), effective_date="2026-12-08", bytes=100, routes_total=225
    )
    assert with_routes.to_wire()["routes_total"] == 225


def test_feed_status_omits_idle_when_false_and_emits_when_true() -> None:
    active = FeedStatus(
        family="vehicle_positions",
        captured_at=NOW.isoformat(),
        source_at=NOW.isoformat(),
        fresh_for_seconds=60,
        source_lag_seconds=0,
        read_failed=False,
    )
    assert "idle" not in active.to_wire()

    quiet = FeedStatus(
        family="vehicle_positions",
        captured_at=NOW.isoformat(),
        source_at=NOW.isoformat(),
        fresh_for_seconds=60,
        source_lag_seconds=0,
        read_failed=False,
        idle=True,
    )
    assert quiet.to_wire()["idle"] is True
