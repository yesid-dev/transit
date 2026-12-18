import hashlib
import json
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
import yaml
from capture_fixtures import CONFIG

from transit_ops.capture_freshness import (
    CaptureReading,
    check_capture_freshness,
    judge_freshness,
    outage_digest,
    whose_gap,
)
from transit_ops.ingestion.common import (
    build_bronze_object_storage_path,
    build_realtime_object_storage_path,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.raw_spool import RawSpool


def test_capture_freshness_lists_only_opted_in_cities_and_enabled_feeds(tmp_path):
    providers = tmp_path / "providers"
    providers.mkdir()
    template = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    for city in ("fixture_capture", "fixture_legacy"):
        decl = yaml.safe_load(yaml.safe_dump(template))
        decl["id"] = city
        decl["stage"] = "candidate"
        decl["capture_enabled"] = city == "fixture_capture"
        decl["feeds"] = [f for f in decl["feeds"] if f["family"] != "alerts"]
        (providers / f"{city}.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")

    storage = LocalBronzeStorage("local", tmp_path / "objects")
    storage.root.mkdir()
    now = datetime(2026, 11, 25, 0, 0, 10, tzinfo=UTC)
    for feed, age, partition in (
        ("static_schedule", 86_400, "ingested_at_utc"),
        ("trip_updates", 700, "captured_at_utc"),
        ("trip_updates", 10 * 60, "captured_at_utc"),
        ("trip_updates", -60, "captured_at_utc"),
        ("trip_updates", 5 * 86_400, "captured_at_utc"),
        ("vehicle_positions", 16 * 60, "captured_at_utc"),
    ):
        key = build_bronze_object_storage_path(
            provider_id="fixture_capture",
            endpoint_key=feed,
            partition_label=partition,
            observed_at_utc=now - timedelta(seconds=age),
            object_name="sample",
            checksum_sha256="0" * 64,
        )
        blob = tmp_path / "sample"
        blob.write_bytes(b"raw feed")
        storage.put_if_absent(blob, key)

    readings = check_capture_freshness(ProviderRegistry(providers), storage, now=now)

    assert {
        (reading.city, reading.feed): (reading.status, reading.age_seconds, reading.limit_seconds)
        for reading in readings
    } == {
        ("fixture_capture", "static_schedule"): ("fresh", 86_400, 36 * 3600),
        ("fixture_capture", "trip_updates"): ("fresh", 10 * 60, 15 * 60),
        ("fixture_capture", "vehicle_positions"): ("late", 16 * 60, 15 * 60),
    }

    storage = LocalBronzeStorage("local", tmp_path / "empty")
    missing = check_capture_freshness(ProviderRegistry(providers), storage, now=now)
    assert len(missing) == 3
    assert all(reading.status == "missing" for reading in missing)


def test_realtime_freshness_narrows_to_hour_prefix_and_falls_back_when_late(tmp_path):
    class SpyStorage(LocalBronzeStorage):
        def __init__(self, root):
            super().__init__("local", root)
            object.__setattr__(self, "prefix_calls", [])
            object.__setattr__(self, "key_calls", [])

        def list_prefixes(self, prefix: str):
            self.prefix_calls.append(prefix)  # type: ignore[attr-defined]
            return super().list_prefixes(prefix)

        def list_keys(self, prefix: str):
            self.key_calls.append(prefix)  # type: ignore[attr-defined]
            return super().list_keys(prefix)

    providers = tmp_path / "providers"
    providers.mkdir()
    decl = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    decl["id"] = "demo"
    decl["stage"] = "candidate"
    decl["capture_enabled"] = True
    decl["feeds"] = [f for f in decl["feeds"] if f["family"] != "alerts"]
    (providers / "demo.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")

    storage = SpyStorage(tmp_path / "objects")
    storage.root.mkdir()
    now = datetime(2026, 11, 25, 14, 15, 0, tzinfo=UTC)
    fresh_key = build_bronze_object_storage_path(
        provider_id="demo",
        endpoint_key="trip_updates",
        partition_label="captured_at_utc",
        observed_at_utc=now - timedelta(seconds=30),
        object_name="sample",
        checksum_sha256="0" * 64,
    )
    stale_key = build_bronze_object_storage_path(
        provider_id="demo",
        endpoint_key="vehicle_positions",
        partition_label="captured_at_utc",
        observed_at_utc=now - timedelta(hours=3),
        object_name="sample",
        checksum_sha256="1" * 64,
    )
    storage.put_bytes_if_absent(b"fresh", fresh_key)
    storage.put_bytes_if_absent(b"stale", stale_key)

    readings = {
        r.feed: r for r in check_capture_freshness(ProviderRegistry(providers), storage, now=now)
    }
    assert readings["trip_updates"].status == "fresh"
    assert readings["vehicle_positions"].status == "late"
    # Fresh realtime feed resolved in the current UTC hour without calling list_prefixes.
    assert not any("trip_updates" in p for p in storage.prefix_calls)  # type: ignore[attr-defined]
    assert "demo/trip_updates/captured_at_utc=2026-11-25/20261125T14" in storage.key_calls  # type: ignore[attr-defined]
    # 3-hour-old feed fell back to list_prefixes after probing current and previous hours.
    assert any("vehicle_positions" in p for p in storage.prefix_calls)  # type: ignore[attr-defined]


def _demo_city(tmp_path, quiet_hours=None):
    providers = tmp_path / "providers"
    providers.mkdir()
    decl = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    decl.update(id="demo", stage="candidate", capture_enabled=True)
    if quiet_hours is not None:
        decl["quiet_hours"] = quiet_hours
    decl["feeds"] = [f for f in decl["feeds"] if f["family"] in ("trip_updates", "schedule")]
    (providers / "demo.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")
    storage = LocalBronzeStorage("local", tmp_path / "objects")
    storage.root.mkdir()
    return ProviderRegistry(providers), storage


def _heartbeat(storage, now, updated_age, feed):
    storage.put_overwrite(
        "heartbeats/v1/demo.json",
        json.dumps(
            {
                "provider": "demo",
                "updated_at_utc": (now - timedelta(seconds=updated_age)).isoformat(),
                "heartbeat_seconds": 900,
                "feeds": {"trip_updates": feed},
            }
        ).encode(),
    )


def test_heartbeat_quiet_hours_and_hour_packs_count_as_capture_evidence(tmp_path):
    # 06:40 UTC is 01:40 in Toronto, inside the declared pause.
    registry, storage = _demo_city(tmp_path, {"start_local": "01:30", "end_local": "04:30"})
    now = datetime(2026, 11, 25, 6, 40, tzinfo=UTC)

    def reading():
        return {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}[
            "trip_updates"
        ]

    assert reading().status == "missing"
    # Inside declared quiet hours the worker reports not_scheduled: fresh, not late.
    _heartbeat(storage, now, 300, {"status": "not_scheduled", "last_capture_at_utc": None})
    assert (reading().status, reading().age_seconds) == ("fresh", 300)
    # A stopped worker's old heartbeat is not believed.
    _heartbeat(storage, now, 7200, {"status": "not_scheduled", "last_capture_at_utc": None})
    assert reading().status == "missing"
    # A capture the heartbeat reports may be one heartbeat interval older than the limit.
    last = (now - timedelta(seconds=1500)).isoformat()
    _heartbeat(storage, now, 600, {"status": "active", "last_capture_at_utc": last})
    assert (reading().status, reading().limit_seconds) == ("fresh", 1800)
    last = (now - timedelta(seconds=2000)).isoformat()
    _heartbeat(storage, now, 600, {"status": "error", "last_capture_at_utc": last})
    assert reading().status == "late"

    # An hour pack shipped by the spool is evidence on its own.
    storage.root.joinpath("heartbeats/v1/demo.json").unlink()
    spool = RawSpool(tmp_path / "spool", "demo", max_bytes=1 << 30)
    captured = now.replace(minute=0) - timedelta(minutes=2)
    payload = b"trip updates"
    key = build_realtime_object_storage_path(
        "demo", "trip_updates", captured, hashlib.sha256(payload).hexdigest()
    )
    spool.write_capture(key, payload)
    spool.flush(storage, {"trip_updates": "trip_updates"}, before=now)
    assert (reading().status, reading().age_seconds, reading().limit_seconds) == (
        "fresh",
        42 * 60,
        900 + 3600,
    )
    # Legacy per-poll objects still count, and the newest evidence wins.
    newer = now - timedelta(seconds=40)
    storage.put_bytes_if_absent(
        b"x", build_realtime_object_storage_path("demo", "trip_updates", newer, "a" * 64)
    )
    assert reading().age_seconds == 40


@pytest.mark.parametrize(
    ("quiet_hours", "now", "updated_age", "expected"),
    [
        # (a) No quiet hours declared: a not_scheduled claim proves nothing.
        (None, datetime(2026, 11, 25, 6, 40, tzinfo=UTC), 300, "missing"),
        # (b) The pause ended at 04:30 local (09:30 UTC) and the grace interval has passed.
        (
            {"start_local": "01:30", "end_local": "04:30"},
            datetime(2026, 11, 25, 10, 0, tzinfo=UTC),
            1200,
            "missing",
        ),
        # Within one heartbeat interval of the window end the claim still holds.
        (
            {"start_local": "01:30", "end_local": "04:30"},
            datetime(2026, 11, 25, 9, 40, tzinfo=UTC),
            900,
            "fresh",
        ),
        # (c) Inside a pausing window.
        (
            {"start_local": "01:30", "end_local": "04:30"},
            datetime(2026, 11, 25, 7, 0, tzinfo=UTC),
            300,
            "fresh",
        ),
        # (d) Slowed, not paused: the worker still polls, so it must show captures.
        (
            {"start_local": "01:30", "end_local": "04:30", "interval_seconds": 120},
            datetime(2026, 11, 25, 7, 0, tzinfo=UTC),
            300,
            "missing",
        ),
    ],
)
def test_not_scheduled_is_fresh_only_inside_a_declared_pause(
    tmp_path, quiet_hours, now, updated_age, expected
):
    registry, storage = _demo_city(tmp_path, quiet_hours)
    _heartbeat(storage, now, updated_age, {"status": "not_scheduled", "last_capture_at_utc": None})
    readings = {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}
    assert readings["trip_updates"].status == expected


def test_post_pause_heartbeat_before_slow_feed_resumes_stays_fresh(tmp_path):
    # Pause ends at 04:00 local; a slow phased feed (every 1200 s, phase 175 s) resumes
    # at 04:02:55 local. A heartbeat written at 04:01:30 local after faster feeds resumed
    # still reports not_scheduled for the slow feed until the next beat.
    providers = tmp_path / "providers"
    providers.mkdir()
    decl = yaml.safe_load((CONFIG / "translink.yaml").read_text(encoding="utf-8"))
    decl.update(id="demo", stage="candidate", capture_enabled=True)
    (providers / "demo.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")
    storage = LocalBronzeStorage("local", tmp_path / "objects")
    storage.root.mkdir()
    registry = ProviderRegistry(providers)

    tz = ZoneInfo("America/Vancouver")
    paused_at = datetime(2026, 12, 20, 3, 0, 0, tzinfo=tz).astimezone(UTC)
    last_capture = datetime(2026, 12, 20, 1, 42, 55, tzinfo=tz).astimezone(UTC)

    def reading_at(hb_local: datetime, check_local: datetime):
        storage.put_overwrite(
            "heartbeats/v1/demo.json",
            json.dumps(
                {
                    "provider": "demo",
                    "updated_at_utc": hb_local.astimezone(UTC).isoformat(),
                    "heartbeat_seconds": 900,
                    "feeds": {
                        "service_alerts": {
                            "status": "not_scheduled",
                            "last_poll_at_utc": paused_at.isoformat(),
                            "last_capture_at_utc": last_capture.isoformat(),
                            "failure": None,
                        }
                    },
                }
            ).encode(),
        )
        return {
            r.feed: r
            for r in check_capture_freshness(registry, storage, now=check_local.astimezone(UTC))
        }["service_alerts"]

    # Heartbeat written at 04:01:30 local (before 04:02:55 resume), checked at 04:11 local: fresh.
    assert (
        reading_at(
            datetime(2026, 12, 20, 4, 1, 30, tzinfo=tz),
            datetime(2026, 12, 20, 4, 11, 0, tzinfo=tz),
        ).status
        == "fresh"
    )
    # Heartbeat written at 04:05 local (after 04:02:55 resume + margin) still not_scheduled: late.
    assert (
        reading_at(
            datetime(2026, 12, 20, 4, 5, 0, tzinfo=tz),
            datetime(2026, 12, 20, 4, 11, 0, tzinfo=tz),
        ).status
        == "late"
    )
    # Checked at 04:20 local (more than one 900 s heartbeat past 04:02:55 resume): late.
    assert (
        reading_at(
            datetime(2026, 12, 20, 4, 1, 30, tzinfo=tz),
            datetime(2026, 12, 20, 4, 20, 0, tzinfo=tz),
        ).status
        == "late"
    )


def test_each_city_is_judged_when_read_so_a_heartbeat_rewritten_meanwhile_counts(tmp_path):
    # Unchanged schedules are known only from the workers' heartbeats: their last files are old.
    providers = tmp_path / "providers"
    providers.mkdir()
    template = yaml.safe_load((CONFIG / "sto.yaml").read_text(encoding="utf-8"))
    for city in ("alpha", "omega"):
        decl = yaml.safe_load(yaml.safe_dump(template))
        decl.update(id=city, stage="candidate", capture_enabled=True)
        decl["feeds"] = [f for f in decl["feeds"] if f["family"] == "schedule"]
        (providers / f"{city}.yaml").write_text(yaml.safe_dump(decl), encoding="utf-8")
    registry = ProviderRegistry(providers)
    first, second = registry.list_provider_ids()
    storage = LocalBronzeStorage("local", tmp_path / "objects")
    storage.root.mkdir()
    start = datetime(2026, 12, 17, 19, 58, 56, tzinfo=UTC)
    read_at = start + timedelta(seconds=115)
    checked = (start - timedelta(hours=19, minutes=30)).isoformat()
    blob = tmp_path / "sample"

    def heartbeat(city, updated_at):
        feed = {"status": "active", "last_capture_at_utc": checked}
        storage.put_overwrite(
            f"heartbeats/v1/{city}.json",
            json.dumps(
                {
                    "provider": city,
                    "updated_at_utc": updated_at.isoformat(),
                    "heartbeat_seconds": 900,
                    "feeds": {"static_schedule": feed},
                }
            ).encode(),
        )

    for city in (first, second):
        key = build_bronze_object_storage_path(
            provider_id=city,
            endpoint_key="static_schedule",
            partition_label="ingested_at_utc",
            observed_at_utc=start - timedelta(days=7),
            object_name="sample",
            checksum_sha256="0" * 64,
        )
        blob.write_bytes(b"gtfs")
        storage.put_if_absent(blob, key)
    heartbeat(first, start - timedelta(seconds=10))
    # The second city's worker rewrote its heartbeat 77 s into the run, before it was read.
    heartbeat(second, start + timedelta(seconds=77))

    def judge(clock=None):
        times = iter([start, read_at])
        readings = check_capture_freshness(
            registry, storage, now=start, clock=(lambda: next(times)) if clock else None
        )
        return {r.city: (r.status, r.age_seconds) for r in readings}

    # Judged against the start of the run, the rewritten heartbeat looks ahead of the check.
    assert judge()[second][0] == "late"
    judged = judge(clock=True)
    assert judged[first] == ("fresh", 70_200)
    assert judged[second] == ("fresh", 115 + 70_200)
    # A heartbeat ahead of the city's own read time is still not believed.
    heartbeat(second, read_at + timedelta(seconds=61))
    assert judge(clock=True)[second][0] == "late"


class _ListSpy(LocalBronzeStorage):
    def __init__(self, root):
        super().__init__("local", root)
        object.__setattr__(self, "listed", [])

    def list_prefixes(self, prefix: str):
        self.listed.append(prefix)  # type: ignore[attr-defined]
        return super().list_prefixes(prefix)

    def list_keys(self, prefix: str):
        self.listed.append(prefix)  # type: ignore[attr-defined]
        return super().list_keys(prefix)


def _beats(storage, now, updated_age, *, trip_updates, schedule):
    storage.put_overwrite(
        "heartbeats/v1/demo.json",
        json.dumps(
            {
                "provider": "demo",
                "updated_at_utc": (now - timedelta(seconds=updated_age)).isoformat(),
                "heartbeat_seconds": 900,
                "feeds": {"trip_updates": trip_updates, "static_schedule": schedule},
            }
        ).encode(),
    )


def _last(now, age):
    return {"status": "active", "last_capture_at_utc": (now - timedelta(seconds=age)).isoformat()}


def test_a_current_heartbeat_with_a_fresh_capture_lists_nothing_in_r2(tmp_path):
    registry, _ = _demo_city(tmp_path)
    storage = _ListSpy(tmp_path / "objects")
    now = datetime(2026, 11, 25, 15, 0, tzinfo=UTC)
    # Each feed is inside its limit plus one heartbeat interval; the schedule is hours old.
    _beats(storage, now, 300, trip_updates=_last(now, 1500), schedule=_last(now, 20 * 3600))

    readings = {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}

    assert storage.listed == []  # type: ignore[attr-defined]
    assert {feed: (r.status, r.age_seconds, r.limit_seconds) for feed, r in readings.items()} == {
        "trip_updates": ("fresh", 1500, 900 + 900),
        "static_schedule": ("fresh", 20 * 3600, 36 * 3600 + 900),
    }

    # A failure the worker reports beside a fresh capture is kept and blames no one.
    feed = {**_last(now, 600), "failure": "source_unreachable"}
    _beats(storage, now, 300, trip_updates=feed, schedule=_last(now, 3600))
    readings = {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}
    reading = readings["trip_updates"]
    assert (reading.status, reading.failure, whose_gap(reading)) == (
        "fresh",
        "source_unreachable",
        None,
    )
    assert storage.listed == []  # type: ignore[attr-defined]


@pytest.mark.parametrize(
    ("heartbeat_age", "trip_updates", "expected"),
    [
        # No heartbeat at all.
        (None, None, ("missing", None)),
        # A stopped worker's heartbeat is not believed, so its capture claim is not either.
        (7200, "fresh", ("missing", None)),
        # The reported capture is older than the limit plus one heartbeat interval: late.
        (300, "late", ("late", 2000)),
        # A capture reported in the future (even sub-second) proves nothing.
        (300, "future", ("missing", None)),
        (300, "subsecond_future", ("missing", None)),
        # No capture reported yet.
        (300, "none", ("missing", None)),
    ],
)
def test_without_a_fresh_heartbeat_capture_r2_is_still_listed(
    tmp_path, heartbeat_age, trip_updates, expected
):
    registry, _ = _demo_city(tmp_path)
    storage = _ListSpy(tmp_path / "objects")
    now = datetime(2026, 11, 25, 15, 0, tzinfo=UTC)
    claims = {
        "fresh": _last(now, 300),
        "late": _last(now, 2000),
        "future": _last(now, -120),
        "subsecond_future": _last(now, -0.5),
        "none": {"status": "active", "last_capture_at_utc": None},
    }
    if heartbeat_age is not None:
        _beats(
            storage, now, heartbeat_age, trip_updates=claims[trip_updates], schedule=claims["none"]
        )

    readings = {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}

    assert (readings["trip_updates"].status, readings["trip_updates"].age_seconds) == expected
    assert any("trip_updates" in prefix for prefix in storage.listed)  # type: ignore[attr-defined]
    assert any("static_schedule" in prefix for prefix in storage.listed)  # type: ignore[attr-defined]

    # The listings still decide: a newer object in R2 is found and read as fresh.
    storage.put_bytes_if_absent(
        b"x",
        build_realtime_object_storage_path(
            "demo", "trip_updates", now - timedelta(seconds=40), "a" * 64
        ),
    )
    after = {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}
    assert (after["trip_updates"].status, after["trip_updates"].age_seconds) == ("fresh", 40)


def _reading(city, status="late", age=1800, failure=None, realtime=True, feed="trip_updates"):
    return CaptureReading(city, feed, status, age, 900, realtime, failure)


def test_a_current_heartbeat_names_whose_gap_a_late_feed_is(tmp_path):
    registry, storage = _demo_city(tmp_path)
    now = datetime(2026, 11, 25, 15, 0, tzinfo=UTC)

    def reading(beat_age, failure, last_age=2000):
        last = (now - timedelta(seconds=last_age)).isoformat()
        feed = {"status": "error", "last_capture_at_utc": last, "failure": failure}
        _heartbeat(storage, now, beat_age, feed)
        return {r.feed: r for r in check_capture_freshness(registry, storage, now=now)}[
            "trip_updates"
        ]

    # The agency's feed did not answer: the gap is the agency's, and short.
    unreachable = reading(300, "source_unreachable")
    assert (unreachable.status, unreachable.failure) == ("late", "source_unreachable")
    assert whose_gap(unreachable) == "agency"
    verdict = judge_freshness([unreachable])
    assert not verdict.raw_capture_alert and verdict.source_outages == []
    # Past six hours it reaches the digest, still without the immediate alert.
    long = reading(300, "source_unreadable", last_age=6 * 3600)
    verdict = judge_freshness([long])
    assert not verdict.raw_capture_alert and verdict.source_outages == [long]
    # A failure on this side is Transit's gap.
    assert whose_gap(reading(300, "capture")) == "transit"
    # A stopped worker's heartbeat cannot blame the agency.
    stopped = reading(7200, "source_unreachable")
    assert stopped.failure is None and whose_gap(stopped) == "transit"
    assert judge_freshness([stopped]).raw_capture_alert


def test_unknown_or_unreadable_gaps_are_transit_side():
    assert whose_gap(_reading("a", status="fresh")) is None
    assert whose_gap(_reading("a", failure=None)) == "transit"
    assert whose_gap(_reading("a", status="missing", age=None)) == "transit"
    assert whose_gap(_reading("a", status="unavailable", failure="source_unreachable")) == (
        "transit"
    )


def test_source_failures_in_most_cities_at_once_are_systemic():
    blamed = [_reading(city, failure="source_unreachable") for city in ("a", "b", "c")]
    fresh = [_reading(city, status="fresh") for city in ("d", "e", "f")]
    # Three of four cities: systemic, so Transit's side.
    verdict = judge_freshness([*blamed, fresh[0]])
    assert verdict.systemic and verdict.raw_capture_alert
    assert verdict.source_outages == [] and len(verdict.transit_gaps) == 3
    # Three of six is not most cities; two of two is too few cities.
    assert not judge_freshness([*blamed, *fresh]).systemic
    assert not judge_freshness(blamed[:2]).systemic


def test_outage_digest_lists_only_prolonged_agency_gaps():
    now = datetime(2026, 12, 9, 12, 0, tzinfo=UTC)
    readings = [
        _reading("stm", age=6 * 3600, failure="source_unreachable"),
        _reading("sto", age=6 * 3600 - 1, failure="source_unreachable"),
        _reading(
            "sto",
            age=47 * 3600,
            failure="source_unreachable",
            realtime=False,
            feed="static_schedule",
        ),
        _reading("octranspo", age=None, status="missing", failure="source_unreadable"),
        _reading(
            "ttc",
            age=50 * 3600,
            failure="source_unreachable",
            realtime=False,
            feed="static_schedule",
        ),
    ]
    # Healthy cities keep four blamed cities from being most cities, which is systemic.
    healthy = [_reading(city, status="fresh") for city in ("a", "b", "c", "d", "e")]
    digest = outage_digest(judge_freshness([*readings, *healthy]), now)
    assert [(o["city"], o["feed"]) for o in digest["outages"]] == [
        ("stm", "trip_updates"),
        ("octranspo", "trip_updates"),
        ("ttc", "static_schedule"),
    ]
    assert digest["text"].splitlines() == [
        "stm/trip_updates: the agency's feed did not answer for 6.0 h",
        "octranspo/trip_updates: the agency's feed published a file that could not be read "
        "with no capture on record",
        "ttc/static_schedule: the agency's feed did not answer for 50.0 h",
    ]


def test_cli_exits_1_only_for_transit_side_gaps_and_writes_the_digest(
    tmp_path, monkeypatch, capsys
):
    import transit_ops.capture_freshness as freshness

    class Scope:
        def resolve(self, _backend):
            return None

        def close(self):
            pass

    readings: list[CaptureReading] = []
    monkeypatch.setattr(
        freshness, "Settings", lambda **_: type("S", (), {"BRONZE_STORAGE_BACKEND": "local"})()
    )
    monkeypatch.setattr(freshness, "ProviderRegistry", lambda *_a, **_k: None)
    monkeypatch.setattr(freshness, "BronzeStorageScope", lambda *_a, **_k: Scope())
    calls: list[dict[str, object]] = []

    def check(*_a, **kwargs):
        calls.append(kwargs)
        return readings

    monkeypatch.setattr(freshness, "check_capture_freshness", check)
    digest = tmp_path / "digest.json"

    readings[:] = [_reading("stm", age=7 * 3600, failure="source_unreachable")]
    assert freshness.main(["--digest", str(digest)]) == 0
    assert "stm/trip_updates: late (age 25200s, limit 900s) [agency gap: source_unreachable]" in (
        capsys.readouterr().out
    )
    assert json.loads(digest.read_text(encoding="utf-8"))["outages"][0]["city"] == "stm"
    # Each city is judged at the time it is read, on the wall clock.
    read_time = calls[-1]["clock"]()
    assert isinstance(read_time, datetime) and read_time.tzinfo is not None

    readings[:] = [_reading("stm", failure="capture"), _reading("sto", status="fresh")]
    assert freshness.main([]) == 1
    assert "[transit gap: capture]" in capsys.readouterr().out
