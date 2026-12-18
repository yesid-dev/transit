"""Tests crossing the public interface of ``transit_ops.edition_in_force``."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import pytest
import yaml

from transit_ops.edition_in_force import (
    CALENDAR_LOOKBACK_EDITIONS,
    Edition,
    archive_for_checksum,
    choose_edition,
    discover_editions,
    edition_bytes,
    merged_edition,
)
from transit_ops.ingestion.storage import LocalBronzeStorage
from transit_ops.providers.compat import manifest_from_declaration
from transit_ops.providers.declaration import load_declaration
from transit_ops.providers.schedule_merge import merged_schedule_archive
from transit_ops.s3 import ObjectStorageError

FIXTURE = Path(__file__).parent / "fixtures/providers/fixture_city.yaml"
DAY = date(2026, 6, 1)
CALENDAR_HEADER = (
    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
)


def _gtfs(
    *,
    calendar_from: str | None = "20260501",
    calendar_to: str | None = "20260731",
    route_id: str = "R1",
    trip_id: str = "t1",
) -> bytes:
    buffer = BytesIO()
    with ZipFile(buffer, "w") as archive:
        archive.writestr("routes.txt", f"route_id,route_type\n{route_id},3\n")
        archive.writestr("stops.txt", "stop_id,stop_name,stop_lat,stop_lon\na,A,45.5,-73.5\n")
        archive.writestr("trips.txt", f"route_id,service_id,trip_id\n{route_id},s,{trip_id}\n")
        archive.writestr(
            "stop_times.txt",
            f"trip_id,stop_sequence,stop_id,arrival_time,departure_time\n"
            f"{trip_id},1,a,09:00:00,09:00:00\n",
        )
        if calendar_from is not None and calendar_to is not None:
            archive.writestr(
                "calendar.txt",
                CALENDAR_HEADER + f"s,1,1,1,1,1,1,1,{calendar_from},{calendar_to}\n",
            )
        else:
            archive.writestr("calendar.txt", CALENDAR_HEADER)
    return buffer.getvalue()


RUNNING = _gtfs(calendar_from="20260501", calendar_to="20260731", trip_id="running")
RUNNING_ALT = _gtfs(calendar_from="20260501", calendar_to="20260731", trip_id="running_alt")
FUTURE = _gtfs(calendar_from="20260615", calendar_to="20260930", trip_id="future")
EXPIRED = _gtfs(calendar_from="20260101", calendar_to="20260520", trip_id="expired")
EMPTY_CALENDAR = _gtfs(calendar_from=None, calendar_to=None, trip_id="empty_cal")
CORRUPT = b"<!DOCTYPE html><title>Schedule unavailable</title>"
RAIL_RUNNING = _gtfs(
    calendar_from="20260501", calendar_to="20260731", route_id="L1", trip_id="rail"
)
RAIL_FUTURE = _gtfs(
    calendar_from="20260615", calendar_to="20260930", route_id="L1", trip_id="rail_future"
)


def _ed(name: str, payload: bytes, *, original: bool = False) -> Edition:
    digest = sha256(payload).hexdigest()
    return Edition(name, digest, f"orig/{name}" if original else None)


def _split_manifest(tmp_path: Path):
    payload = yaml.safe_load(FIXTURE.read_text(encoding="utf-8"))
    payload["feeds"] = [
        {"family": "schedule", "endpoint": "bus", "url": "https://example.org/bus.zip"},
        {"family": "schedule", "endpoint": "rail", "url": "https://example.org/rail.zip"},
        {"family": "vehicle_positions", "url": "https://example.org/vp.pb"},
    ]
    path = tmp_path / "fixture_city.yaml"
    path.write_text(yaml.safe_dump(payload), encoding="utf-8")
    return manifest_from_declaration(load_declaration(path))


def _write_original(root: Path, endpoint: str, observed: datetime, body: bytes) -> str:
    digest = sha256(body).hexdigest()[:12]
    folder = root / "fixture_city" / endpoint / f"ingested_at_utc={observed:%Y-%m-%d}"
    folder.mkdir(parents=True, exist_ok=True)
    name = f"{observed:%Y%m%dT%H%M%S%fZ}__{digest}__gtfs.zip"
    (folder / name).write_bytes(body)
    return f"fixture_city/{endpoint}/ingested_at_utc={observed:%Y-%m-%d}/{name}"


# Core edition-in-force decision table


type _CaseSetup = Callable[
    [],
    tuple[
        dict[date, tuple[Edition, ...]],
        dict[str, bytes],
        str | None,
        str | None,
        list[str] | None,
    ],
]


def _table_cases() -> list[tuple[str, _CaseSetup]]:
    """Build deterministic scenarios covering single, merged, lookback and rejection paths."""

    def newest_in_span():
        ed_old = _ed("old.zip", RUNNING_ALT)
        ed_new = _ed("new.zip", RUNNING)
        files = {"old.zip": RUNNING_ALT, "new.zip": RUNNING}
        editions = {
            DAY - timedelta(days=20): (ed_old,),
            DAY - timedelta(days=2): (ed_new,),
        }
        return editions, files, "new.zip", "in_span", ["selected_in_span"]

    def calendar_starting_later():
        ed_run = _ed("run.zip", RUNNING)
        ed_future = _ed("future.zip", FUTURE)
        files = {"run.zip": RUNNING, "future.zip": FUTURE}
        editions = {
            DAY - timedelta(days=20): (ed_run,),
            DAY - timedelta(days=2): (ed_future,),
        }
        return editions, files, "run.zip", "in_span", ["out_of_span", "selected_in_span"]

    def expired_between_future_and_running():
        ed_run = _ed("run.zip", RUNNING)
        ed_exp = _ed("exp.zip", EXPIRED)
        ed_future = _ed("future.zip", FUTURE)
        files = {"run.zip": RUNNING, "exp.zip": EXPIRED, "future.zip": FUTURE}
        editions = {
            DAY - timedelta(days=60): (ed_run,),
            DAY - timedelta(days=20): (ed_exp,),
            DAY - timedelta(days=2): (ed_future,),
        }
        return (
            editions,
            files,
            "run.zip",
            "in_span",
            ["out_of_span", "out_of_span", "selected_in_span"],
        )

    def lookback_exact_boundary_reaches_oldest_allowed():
        ed_run = _ed("run.zip", RUNNING)
        files = {"run.zip": RUNNING}
        editions: dict[date, tuple[Edition, ...]] = {
            DAY - timedelta(days=CALENDAR_LOOKBACK_EDITIONS + 5): (ed_run,),
        }
        for i in range(CALENDAR_LOOKBACK_EDITIONS):
            key = f"future_{i}.zip"
            files[key] = FUTURE
            editions[DAY - timedelta(days=CALENDAR_LOOKBACK_EDITIONS - i)] = (_ed(key, FUTURE),)
        return editions, files, "run.zip", "in_span", None

    def lookback_exhausted_falls_back_to_newest():
        ed_run = _ed("run.zip", RUNNING)
        files = {"run.zip": RUNNING}
        editions: dict[date, tuple[Edition, ...]] = {
            DAY - timedelta(days=CALENDAR_LOOKBACK_EDITIONS + 10): (ed_run,),
        }
        newest_key = f"future_{CALENDAR_LOOKBACK_EDITIONS}.zip"
        for i in range(CALENDAR_LOOKBACK_EDITIONS + 1):
            key = f"future_{i}.zip"
            files[key] = FUTURE
            editions[DAY - timedelta(days=CALENDAR_LOOKBACK_EDITIONS + 1 - i)] = (
                _ed(key, FUTURE),
            )
        return editions, files, newest_key, "fallback", None

    def none_covers_falls_back_to_newest():
        ed_exp = _ed("exp.zip", EXPIRED)
        ed_future = _ed("future.zip", FUTURE)
        files = {"exp.zip": EXPIRED, "future.zip": FUTURE}
        editions = {
            DAY - timedelta(days=20): (ed_exp,),
            DAY - timedelta(days=2): (ed_future,),
        }
        return (
            editions,
            files,
            "future.zip",
            "fallback",
            ["out_of_span", "out_of_span", "selected_fallback"],
        )

    def empty_calendar_skipped_for_running():
        ed_run = _ed("run.zip", RUNNING)
        ed_empty = _ed("empty.zip", EMPTY_CALENDAR)
        files = {"run.zip": RUNNING, "empty.zip": EMPTY_CALENDAR}
        editions = {
            DAY - timedelta(days=20): (ed_run,),
            DAY - timedelta(days=2): (ed_empty,),
        }
        return (
            editions,
            files,
            "run.zip",
            "in_span",
            ["no_calendar_span", "selected_in_span"],
        )

    def no_edition_on_or_before_day():
        ed_later = _ed("later.zip", RUNNING)
        files = {"later.zip": RUNNING}
        editions = {DAY + timedelta(days=1): (ed_later,)}
        return editions, files, None, None, None

    def merged_parts_choose_independently():
        bus_run = _ed("bus_run.zip", RUNNING)
        bus_future = _ed("bus_future.zip", FUTURE)
        rail_run = _ed("rail_run.zip", RAIL_RUNNING)
        files = {
            "bus_run.zip": RUNNING,
            "bus_future.zip": FUTURE,
            "rail_run.zip": RAIL_RUNNING,
        }
        listed = merged_edition(
            [bus_future, rail_run],
            history=((bus_future, bus_run), (rail_run,)),
        )
        editions = {DAY - timedelta(days=2): (listed,)}
        return (
            editions,
            files,
            "bus_run.zip+rail_run.zip",
            "merged",
            ["selected_merged"],
        )

    def merged_parts_fallback_per_endpoint():
        bus_future = _ed("bus_future.zip", FUTURE)
        bus_expired = _ed("bus_expired.zip", EXPIRED)
        rail_run = _ed("rail_run.zip", RAIL_RUNNING)
        rail_future = _ed("rail_future.zip", RAIL_FUTURE)
        files = {
            "bus_future.zip": FUTURE,
            "bus_expired.zip": EXPIRED,
            "rail_run.zip": RAIL_RUNNING,
            "rail_future.zip": RAIL_FUTURE,
        }
        listed = merged_edition(
            [bus_future, rail_future],
            history=((bus_future, bus_expired), (rail_future, rail_run)),
        )
        editions = {DAY - timedelta(days=2): (listed,)}
        return (
            editions,
            files,
            "bus_future.zip+rail_run.zip",
            "merged",
            ["selected_merged"],
        )

    return [
        ("newest_in_span", newest_in_span),
        ("calendar_starting_later", calendar_starting_later),
        ("expired_between_future_and_running", expired_between_future_and_running),
        ("lookback_exact_boundary", lookback_exact_boundary_reaches_oldest_allowed),
        ("lookback_exhausted", lookback_exhausted_falls_back_to_newest),
        ("none_covers_fallback", none_covers_falls_back_to_newest),
        ("empty_calendar_skipped", empty_calendar_skipped_for_running),
        ("no_edition_before_day", no_edition_on_or_before_day),
        ("merged_parts_independent", merged_parts_choose_independently),
        ("merged_parts_endpoint_fallback", merged_parts_fallback_per_endpoint),
    ]


@pytest.mark.parametrize(
    ("case_id", "setup"),
    _table_cases(),
    ids=lambda item: item if isinstance(item, str) else "",
)
def test_choose_edition_cases(case_id, setup):
    editions, files, expected_key, expected_reason, expected_outcomes = setup()
    choice = choose_edition(editions, DAY, read=files.__getitem__)
    if expected_key is None:
        assert choice is None
        return
    assert choice is not None
    assert choice.edition.key == expected_key
    assert choice.reason == expected_reason
    if expected_outcomes is not None:
        assert [entry.outcome for entry in choice.examined] == expected_outcomes


def test_invalid_original_ignored_and_recorded_via_accept():
    ed_run = _ed("run.zip", RUNNING, original=True)
    ed_exp = _ed("exp.zip", EXPIRED, original=True)
    ed_bad = _ed("bad.zip", CORRUPT, original=True)
    files = {"run.zip": RUNNING, "exp.zip": EXPIRED, "bad.zip": CORRUPT}

    # Corrupt newest skipped in favour of older running edition.
    rejected: list[str] = []

    def accept(_ident: int, edition: Edition) -> str | None:
        if files[edition.key] == CORRUPT:
            rejected.append(edition.key)
            return None
        return f"loaded:{edition.key}"

    choice = choose_edition(
        {DAY - timedelta(days=5): (ed_run,), DAY: (ed_bad,)},
        DAY,
        read=files.__getitem__,
        accept=accept,
        count_unreadable_in_lookback=False,
    )
    assert choice is not None
    assert choice.edition == ed_run
    assert choice.value == "loaded:run.zip"
    assert choice.reason == "in_span"
    assert rejected == ["bad.zip"]
    assert [e.outcome for e in choice.examined] == ["rejected", "selected_in_span"]

    # Corrupt newest with only expired older falls back to valid expired edition.
    rejected.clear()
    fallback = choose_edition(
        {DAY - timedelta(days=5): (ed_exp,), DAY: (ed_bad,)},
        DAY,
        read=files.__getitem__,
        accept=accept,
        count_unreadable_in_lookback=False,
    )
    assert fallback is not None
    assert fallback.edition == ed_exp
    assert fallback.reason == "fallback"
    assert rejected == ["bad.zip"]

    # When every candidate is rejected, no edition is chosen.
    rejected.clear()
    none_valid = choose_edition(
        {DAY: (ed_bad,)},
        DAY,
        read=files.__getitem__,
        accept=accept,
        count_unreadable_in_lookback=False,
    )
    assert none_valid is None
    assert rejected == ["bad.zip"]


def test_conflicting_merged_edition_falls_back_to_earlier_merged_edition():
    bus = _ed("bus.zip", RUNNING, original=True)
    rail_ok = _ed("rail_ok.zip", RAIL_RUNNING, original=True)
    rail_bad = _ed("rail_bad.zip", RUNNING, original=True)
    files = {"bus.zip": RUNNING, "rail_ok.zip": RAIL_RUNNING, "rail_bad.zip": RUNNING}
    earlier = merged_edition([bus, rail_ok], history=((bus,), (rail_ok,)))
    later = merged_edition([bus, rail_bad], history=((bus,), (rail_bad, rail_ok)))
    rejected: list[str] = []

    def accept(_ident: int, edition: Edition) -> Edition | None:
        if any(part.key == "rail_bad.zip" for part in edition.parts):
            rejected.append(edition.key)
            return None
        return edition

    choice = choose_edition(
        {DAY - timedelta(days=10): (earlier,), DAY - timedelta(days=2): (later,)},
        DAY,
        read=files.__getitem__,
        accept=accept,
        count_unreadable_in_lookback=False,
    )
    assert choice is not None
    assert choice.edition.key == "bus.zip+rail_ok.zip"
    assert choice.reason == "merged"
    assert rejected == ["bus.zip+rail_bad.zip"]
    assert [e.outcome for e in choice.examined] == ["rejected", "selected_merged"]


# Explicit caller-disagreement options


def test_disagreement_one_per_effective_date():
    same_day_future = _ed("future.zip", FUTURE)
    same_day_running = _ed("running_same_day.zip", RUNNING)
    older_running = _ed("running_older.zip", RUNNING_ALT)
    files = {
        "future.zip": FUTURE,
        "running_same_day.zip": RUNNING,
        "running_older.zip": RUNNING_ALT,
    }
    editions = {
        DAY - timedelta(days=10): (older_running,),
        DAY: (same_day_future, same_day_running),
    }

    all_same_day = choose_edition(
        editions, DAY, read=files.__getitem__, one_per_effective_date=False
    )
    only_first = choose_edition(
        editions, DAY, read=files.__getitem__, one_per_effective_date=True
    )
    assert all_same_day is not None and all_same_day.edition == same_day_running
    assert only_first is not None and only_first.edition == older_running


def test_disagreement_keep_unreadable_newest():
    ed_run = _ed("run.zip", RUNNING)
    ed_bad = _ed("bad.zip", CORRUPT)
    files = {"run.zip": RUNNING, "bad.zip": CORRUPT}
    editions = {DAY - timedelta(days=5): (ed_run,), DAY: (ed_bad,)}

    look_past = choose_edition(editions, DAY, read=files.__getitem__, keep_unreadable_newest=False)
    keep_newest = choose_edition(
        editions, DAY, read=files.__getitem__, keep_unreadable_newest=True
    )
    assert look_past is not None
    assert (look_past.edition, look_past.reason) == (ed_run, "in_span")
    assert keep_newest is not None
    assert (keep_newest.edition, keep_newest.reason) == (ed_bad, "unreadable_newest")


def test_disagreement_count_unreadable_in_lookback():
    ed_run = _ed("run.zip", RUNNING)
    ed_bad = _ed("bad.zip", CORRUPT, original=True)
    files: dict[str, bytes] = {"run.zip": RUNNING, "bad.zip": CORRUPT}
    editions: dict[date, tuple[Edition, ...]] = {
        DAY - timedelta(days=CALENDAR_LOOKBACK_EDITIONS + 10): (ed_run,),
        DAY: (ed_bad,),
    }
    for i in range(CALENDAR_LOOKBACK_EDITIONS):
        key = f"future_{i}.zip"
        files[key] = FUTURE
        editions[DAY - timedelta(days=CALENDAR_LOOKBACK_EDITIONS - i)] = (_ed(key, FUTURE),)

    counted = choose_edition(
        editions, DAY, read=files.__getitem__, count_unreadable_in_lookback=True
    )
    uncounted = choose_edition(
        editions, DAY, read=files.__getitem__, count_unreadable_in_lookback=False
    )
    assert counted is not None and (counted.edition, counted.reason) == (ed_bad, "fallback")
    assert uncounted is not None and (uncounted.edition, uncounted.reason) == (ed_run, "in_span")


# Storage errors, discovery and checksum-pinned archive lookup


def test_choose_edition_propagates_object_storage_error():
    def boom(_key: str) -> bytes:
        raise ObjectStorageError("transient R2 failure")

    single = Edition(key="k.zip", sha256="0" * 64)
    with pytest.raises(ObjectStorageError, match="transient R2 failure"):
        choose_edition({DAY: (single,)}, DAY, read=boom)

    part_a = Edition(key="a.zip", sha256="a" * 64)
    part_b = Edition(key="b.zip", sha256="b" * 64)
    merged = merged_edition([part_a, part_b], history=((part_a,), (part_b,)))
    with pytest.raises(ObjectStorageError, match="transient R2 failure"):
        choose_edition({DAY: (merged,)}, DAY, read=boom)


def test_storage_failure_never_hands_the_day_to_an_older_edition():
    """A caller's own span reader failing once must not pick the older edition in span."""
    newest = Edition(key="newest.zip", sha256="1" * 64)
    older = Edition(key="older.zip", sha256="2" * 64)
    editions = {DAY: (newest,), DAY - timedelta(days=7): (older,)}
    failures = iter([ObjectStorageError("transient R2 failure")])

    def span_of(edition: Edition) -> tuple[date, date] | None:
        if edition == newest and (failure := next(failures, None)) is not None:
            raise failure
        return (DAY - timedelta(days=30), DAY + timedelta(days=30))

    with pytest.raises(ObjectStorageError, match="transient R2 failure"):
        choose_edition(editions, DAY, span_of=span_of, accept=lambda _ident, edition: edition)

    # A caller that names storage failures among its span errors keeps looking back.
    failures = iter([ObjectStorageError("transient R2 failure")])
    choice = choose_edition(editions, DAY, span_of=span_of, span_errors=(ValueError,))
    assert choice is not None
    assert (choice.edition, choice.reason) == (older, "in_span")


def test_discover_editions_and_archive_for_checksum_resolve_split_endpoints(tmp_path: Path):
    manifest = _split_manifest(tmp_path)
    raw = tmp_path / "raw"
    _write_original(raw, "static_schedule_bus", datetime(2026, 5, 1, 8, tzinfo=UTC), RUNNING)
    _write_original(raw, "static_schedule_bus", datetime(2026, 5, 30, 8, tzinfo=UTC), FUTURE)
    _write_original(raw, "static_schedule_rail", datetime(2026, 5, 1, 9, tzinfo=UTC), RAIL_RUNNING)
    storage = LocalBronzeStorage("local", raw)

    editions = discover_editions(storage, "", manifest)
    choice = choose_edition(editions, DAY, read=storage.read_bytes)
    assert choice is not None and choice.reason == "merged"

    merged_bytes = edition_bytes(choice.edition, storage.read_bytes)
    expected_bytes = merged_schedule_archive([RUNNING, RAIL_RUNNING])
    assert merged_bytes == expected_bytes

    checksum = sha256(merged_bytes).hexdigest()
    archives: dict[str, bytes] = {}
    found = archive_for_checksum(editions, checksum, storage.read_bytes, archives, day=DAY)
    assert found == merged_bytes
    assert archives == {checksum: merged_bytes}


@pytest.mark.parametrize("live", [False, True], ids=["clean day", "live"])
def test_seeded_current_edition_serves_until_the_captured_next_edition_starts(
    tmp_path: Path, live: bool
):
    # A city whose official URL already serves next season's calendar: a seeded copy
    # of the current calendar, older by capture, serves every day the next one does
    # not reach, and the next one takes over on its own first day with no change.
    manifest = manifest_from_declaration(load_declaration(FIXTURE))
    raw = tmp_path / "raw"
    current = _gtfs(calendar_from="20261101", calendar_to="20270109", trip_id="current")
    following = _gtfs(calendar_from="20270110", calendar_to="20270306", trip_id="following")
    _write_original(raw, "static_schedule", datetime(2026, 12, 18, 20, tzinfo=UTC), current)
    for days in range(0, 30, 3):
        # Daily captures store an original only when the bytes change; a republished
        # file with a new checksum would add one, so cover that case too.
        body = following if days == 0 else following + bytes(days)
        observed = datetime(2026, 12, 19, 6, 22, tzinfo=UTC) + timedelta(days=days)
        _write_original(raw, "static_schedule", observed, body)
    storage = LocalBronzeStorage("local", raw)
    editions = discover_editions(storage, "", manifest)
    options = (
        {"one_per_effective_date": True, "keep_unreadable_newest": True}
        if live
        else {"count_unreadable_in_lookback": False}
    )

    def chosen(day: date) -> str:
        choice = choose_edition(
            editions, day, span_of=lambda e: _span(storage.read_bytes(e.key)), **options
        )
        assert choice is not None
        return "current" if storage.read_bytes(choice.edition.key) == current else "following"

    assert {chosen(date(2026, 12, 19) + timedelta(days=n)) for n in range(22)} == {"current"}
    assert chosen(date(2027, 1, 10)) == chosen(date(2027, 3, 6)) == "following"


def _span(payload: bytes) -> tuple[date, date] | None:
    from transit_ops.providers.schedule_archive import archive_service_span

    return archive_service_span(payload)
