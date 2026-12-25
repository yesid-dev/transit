import asyncio
import csv
import io
import json
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from typing import Any, NamedTuple
from urllib.parse import urlencode

import duckdb
import pytest
from test_engine import FRIDAY, SATURDAY, THURSDAY, Poll, Trip, _build_store, http

from transit_engine.clean_manifest import ALERTS, VEHICLE_POSITIONS
from transit_engine.partials import PartialResults
from transit_engine.server import Engine
from transit_engine.store import Store

_ALERT_SCHEMA = (
    "alert_id VARCHAR, version VARCHAR, first_seen_at_utc TIMESTAMPTZ,"
    " last_seen_at_utc TIMESTAMPTZ, active_periods STRUCT(start_utc TIMESTAMPTZ,"
    " end_utc TIMESTAMPTZ)[], route_ids VARCHAR[], stop_ids VARCHAR[],"
    " effect VARCHAR, cause VARCHAR, source VARCHAR,"
    " header_en VARCHAR, header_fr VARCHAR, description_en VARCHAR,"
    " description_fr VARCHAR"
)


class Reading(NamedTuple):
    line: str
    stop: str
    first: datetime
    seconds: int
    readings: int
    status: int | None
    percentage: int | None = None
    vehicle: str | None = None


class Notice(NamedTuple):
    id: str
    version: str
    periods: tuple[tuple[datetime | None, datetime | None], ...]
    lines: tuple[str, ...]
    stops: tuple[str, ...]
    effect: str = "DETOUR"
    cause: str = "CONSTRUCTION"


def utc(day: date, hour: int, minute: int = 0, second: int = 0) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=UTC)


def _write_table(
    conn: duckdb.DuckDBPyConnection,
    store: Store,
    day: date,
    name: str,
    schema: str,
    records: Sequence[tuple[object, ...]],
    *,
    city: str = "stm",
) -> None:
    version = str(store.cleaning_version)
    directory = Path(store.root) / city / str(day) / f"v{version}"
    marker = directory / "manifest.json"
    manifest = json.loads(marker.read_text(encoding="utf-8"))
    conn.execute(
        f"CREATE OR REPLACE TABLE fixture (provider VARCHAR, cleaning_version VARCHAR,"
        f" service_date DATE, {schema})"
    )
    if records:
        placeholders = ", ".join("?" for _ in range(len(records[0]) + 3))
        conn.executemany(
            f"INSERT INTO fixture VALUES ({placeholders})",
            [(city, version, day, *record) for record in records],
        )
    target = directory / name
    conn.execute("COPY fixture TO ? (FORMAT PARQUET)", [str(target)])
    payload = target.read_bytes()
    manifest["files"][name] = {
        "rows": len(records),
        "sha256": sha256(payload).hexdigest(),
        "byte_size": len(payload),
    }
    marker.write_text(json.dumps(manifest), encoding="utf-8")


def _not_tracked(store: Store, day: date) -> None:
    marker = Path(store.root) / "stm" / str(day) / "v6" / "manifest.json"
    manifest = json.loads(marker.read_text(encoding="utf-8"))
    del manifest["files"][ALERTS]
    manifest["alerts"] = "not_tracked"
    marker.write_text(json.dumps(manifest), encoding="utf-8")
    (marker.parent / ALERTS).unlink()


@pytest.fixture
def history(tmp_path: Path) -> tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]]:
    trips = {
        day: tuple(Trip(line, line, 0, "ran", None, True, (0, 0)) for line in lines)
        for day, lines in ((THURSDAY, "ABC"), (SATURDAY, "AD"))
    }
    # The vehicle feed publishes every 20 seconds, which sets the vehicle reporting interval.
    cadence = (Poll("vehicle_positions", 0), Poll("vehicle_positions", 20))
    store = _build_store(tmp_path, 6, trips, dict.fromkeys(trips, cadence))
    first = utc(THURSDAY, 12)
    readings = [
        *(Reading("A", "first", first, 600, 31, 5) for _ in range(8)),
        *(Reading("A", "first", first, 30, 3, 0, 15) for _ in range(40)),
        *(Reading("A", "first", utc(SATURDAY, 12), 30, 2, None, 75) for _ in range(20)),
        Reading("A", "first", utc(SATURDAY, 12), 40, 4, None, 105),
        Reading("A", "other", utc(THURSDAY, 12, 59, 40), 3670, 185, 2),
        Reading("A", "first", first, 0, 1, 5, vehicle="changes-line"),
        Reading("B", "first", first + timedelta(minutes=2), 0, 1, None, vehicle="changes-line"),
        Reading("A", "first", first, 10, 2, 0, vehicle="short-tail"),
        Reading("B", "first", first + timedelta(seconds=25), 0, 1, None, vehicle="short-tail"),
        Reading("A", "first", first, 60, 10, None),
        Reading("B", "first", first, 0, 1, 3),
        Reading("C", "first", first, 30, 5, 7),
        Reading("D", "first", utc(SATURDAY, 12), 30, 5, 8),
    ]
    original = Notice("a", "1", ((utc(THURSDAY, 4), utc(THURSDAY, 7)),), ("A",), ("first",))
    notices: dict[date, tuple[Notice, ...]] = {
        THURSDAY: (
            original,
            Notice("a", "2", ((utc(THURSDAY, 6), utc(THURSDAY, 8)),), ("A",), ("first",)),
            Notice("point", "1", (), (), (), "OTHER_EFFECT", "UNKNOWN_CAUSE"),
            Notice("expired", "1", ((utc(THURSDAY, 2), utc(THURSDAY, 5)),), ("B",), ()),
        ),
        SATURDAY: (
            original,
            Notice(
                "b",
                "1",
                (
                    (utc(SATURDAY, 6), utc(SATURDAY, 7)),
                    (utc(SATURDAY, 8), utc(SATURDAY, 10)),
                    (utc(SATURDAY, 9), utc(SATURDAY, 11)),
                ),
                ("A", "B"),
                ("first", "outside"),
            ),
            Notice(
                "c", "1", ((utc(SATURDAY, 14), None),), ("D",), ("first",), "NO_SERVICE", "WEATHER"
            ),
            Notice(
                "d",
                "1",
                ((utc(SATURDAY, 4) + timedelta(days=1), utc(SATURDAY, 7) + timedelta(days=1)),),
                (),
                (),
            ),
        ),
    }
    with duckdb.connect() as conn:
        # Match the clean-day writer's interpretation of nested naive UTC timestamps.
        conn.execute("SET TimeZone = 'UTC'")
        for day in trips:
            _write_table(
                conn,
                store,
                day,
                VEHICLE_POSITIONS,
                "vehicle_id VARCHAR, route_id VARCHAR, stop_id VARCHAR, trip_id VARCHAR,"
                " observed_at_utc TIMESTAMPTZ, captured_at_utc TIMESTAMPTZ,"
                " last_seen_at_utc TIMESTAMPTZ, readings BIGINT,"
                " occupancy_status INTEGER, occupancy_percentage BIGINT",
                [
                    (
                        row.vehicle or f"vehicle-{index}",
                        row.line,
                        row.stop,
                        row.line,
                        row.first,
                        row.first,
                        row.first + timedelta(seconds=row.seconds),
                        row.readings,
                        row.status,
                        row.percentage,
                    )
                    for index, row in enumerate(readings)
                    if row.first.date() == day
                ],
            )
            _write_table(
                conn,
                store,
                day,
                ALERTS,
                _ALERT_SCHEMA,
                [
                    (
                        item.id,
                        item.version,
                        utc(day, 14),
                        utc(day, 14 if not item.periods else 15),
                        [
                            {
                                "start_utc": start.replace(tzinfo=None) if start else None,
                                "end_utc": end.replace(tzinfo=None) if end else None,
                            }
                            for start, end in item.periods
                        ],
                        list(item.lines),
                        list(item.stops),
                        item.effect,
                        item.cause,
                        "fixture",
                        f"Notice {item.id}",
                        f"Avis {item.id}",
                        None,
                        None,
                    )
                    for item in notices[day]
                ],
            )
    return store, readings, notices


def _get(store: Store, path: str, measure: str, **cuts: object) -> dict[str, Any]:
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    params = {"city": "stm", "from": THURSDAY, "to": SATURDAY, "measure": measure, **cuts}
    status, _, body = asyncio.run(http(app, path, urlencode(params)))
    assert status == 200, body
    result: dict[str, Any] = json.loads(body)
    return result


def test_alert_count_merges_a_real_bilingual_reissue_and_keeps_its_publications(
    tmp_path: Path,
) -> None:
    day = date(2026, 11, 20)
    store = _build_store(tmp_path, 6, {day: ()})
    # The published French-only and bilingual versions of the same relocated stops.
    original = "25927876cbed78e020053a1cddbbad18d80dc31f142788a2972cdf1b0d2df5d5"
    translated = "028319ad293bacefd8505ff1d587824fffa994808a9138ee66574550dec35756"
    fr = (
        "Cet arrêt est relocalisé, en raison de travaux, à partir du 26 octobre 2026 à 00h00 "
        "jusqu'à la fin des travaux."
    )
    en = (
        "This stop is relocated, due to roadworks, from October 26 2026 at 00h00 "
        "until the end of the roadworks."
    )
    published = [{"start_utc": datetime(2026, 10, 26, 4), "end_utc": None}]
    rows = [
        (
            f"anonymous:{version}", version, utc(day, 12), utc(day, 14), published, [line],
            ["57463", "57499"], None, None, "api_i3_json", title, "Votre arrêt", body, fr,
        )
        for version, line, title, body in (
            (original, "204", None, None),
            (translated, "204", "Your stop", en),
            ("other-line", "205", None, None),
        )
    ]
    with store.connect() as conn:
        conn.execute("SET TimeZone = 'UTC'")
        _write_table(conn, store, day, ALERTS, _ALERT_SCHEMA, rows)

    window = {"from": day, "to": day}
    detailed = _get(store, "/measure", "alert_counts", alert_details=1, **window)
    # The other line's copy has French only, so its wording differs: two notices.
    assert detailed["value"] == {
        "notices": 2, "alerts": 2, "alert_versions": 3, "alert_hours": 18
    }  # fmt: skip
    messages = detailed["evidence"]["alert_messages"]
    assert len(messages) == 2
    bilingual = next(message for message in messages if message["routes"] == ["204"])
    assert bilingual["description"] == {"en": en, "fr": fr}
    assert bilingual["reissue_ids"] == [f"anonymous:{original}"]
    assert len(bilingual["periods"]) == 1
    cut = _get(store, "/measure", "alert_counts", line="204", **window)
    assert cut["value"] == {"notices": 1, "alerts": 1, "alert_versions": 2, "alert_hours": 9}


def test_a_notice_published_once_per_line_counts_once(tmp_path: Path) -> None:
    day = date(2026, 11, 20)
    store = _build_store(tmp_path, 6, {day: ()})
    fr, en = "Détour sur la rue Saint-Denis.", "Detour on Saint-Denis Street."
    periods = [{"start_utc": utc(day, 13), "end_utc": utc(day, 15)}]
    later = [{"start_utc": utc(day, 16), "end_utc": utc(day, 17)}]

    def row(
        alert_id: str, line: str, published: list[dict[str, datetime]], **text: str | None
    ) -> tuple[object, ...]:
        words = {"en": en, "fr": fr} | text
        return (
            alert_id, "1", utc(day, 12), utc(day, 18), published, [line], ["s1"], None, None,
            "api_i3_json", "Your line", "Votre ligne", words["en"], words["fr"],
        )  # fmt: skip

    rows = [
        # The agency's copies of one notice, one per line, under their own IDs.
        row("copy-10", "10", periods),
        row("copy-11", "11", periods),
        row("copy-12", "12", periods, en="Detour on Saint-Denis Street"),  # same, no full stop
        # The same words over other hours, and other words: separate notices.
        row("later", "10", later),
        row("other", "10", periods, en="Stop moved.", fr="Arrêt déplacé."),
        # Only a generic heading: no evidence it repeats anything, so it counts alone.
        row("blank-a", "10", periods, en=None, fr=None),
        row("blank-b", "11", periods, en=None, fr=None),
    ]
    with store.connect() as conn:
        conn.execute("SET TimeZone = 'UTC'")
        _write_table(conn, store, day, ALERTS, _ALERT_SCHEMA, rows)

    window = {"from": day, "to": day}
    answer = _get(store, "/measure", "alert_counts", alert_details=1, **window)
    assert answer["value"]["alerts"] == 7
    assert answer["value"]["notices"] == 5  # copies, later, other, blank-a, blank-b
    assert answer["evidence"]["counts"]["notices"] == 5
    assert len(answer["evidence"]["alert_messages"]) == 7
    # A line's view counts the notices tagged with that line.
    assert _get(store, "/measure", "alert_counts", line="10", **window)["value"]["notices"] == 4
    assert _get(store, "/measure", "alert_counts", line="12", **window)["value"]["notices"] == 1
    # Per effect, the copies stay one notice too.
    effects = _get(store, "/measure", "alert_counts", group="effect", **window)["cells"]
    assert [cell["value"]["notices"] for cell in effects] == [5]


def test_alert_details_follow_the_same_window_and_clipping(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    query = {"from": THURSDAY, "to": THURSDAY}
    counts = _get(store, "/measure", "alert_counts", **query)
    detailed = _get(store, "/measure", "alert_counts", alert_details=1, **query)
    assert detailed["value"] == counts["value"]
    assert "alert_messages" not in counts["evidence"]
    rows = detailed["evidence"]["alert_messages"]
    assert [(row["id"], row["version"]) for row in rows] == [
        ("a", "1"),
        ("a", "2"),
        ("point", "1"),
    ]
    assert rows[0]["header"] == {"en": "Notice a", "fr": "Avis a"}
    assert rows[0]["routes"] == ["A"]
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    args = urlencode({"city": "stm", "measure": "alert_counts", "alert_details": 1, **query})
    status, _, raw = asyncio.run(http(app, "/measure", args + "&format=csv&lang=fr"))
    assert status == 200
    exported = csv.DictReader(io.StringIO(raw.decode()))
    assert exported.fieldnames == detailed["info"][0]["csv_columns"]["fr"]
    assert json.loads(next(exported)["Avis de la société de transport"]) == rows
    status, _, _ = asyncio.run(http(app, "/measure", args + "&group=day"))
    assert status == 400


def test_alert_details_limits_inclusive_service_dates(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    short = {"from": THURSDAY - timedelta(days=6), "to": THURSDAY}
    accepted = _get(store, "/measure", "alert_counts", alert_details=1, **short)
    assert accepted["evidence"]["alert_messages"]

    long = {"from": THURSDAY - timedelta(days=7), "to": THURSDAY}
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    params = {"city": "stm", "measure": "alert_counts", "alert_details": 1, **long}
    status, _, body = asyncio.run(http(app, "/measure", urlencode(params)))
    assert status == 400
    assert json.loads(body)["message"] == "alert_details supports at most 7 service dates"
    counts = _get(store, "/measure", "alert_counts", **long)
    assert counts["value"]["alerts"] == accepted["value"]["alerts"]


def test_crowding_matches_independent_vehicle_time_and_reports_coverage(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, readings, _ = history
    answer = _get(store, "/measure", "crowding", line="A", direction=0, stop="first")
    seconds: defaultdict[str, int] = defaultdict(int)
    all_readings = occupied_readings = 0
    by_vehicle_day: defaultdict[tuple[str, date], list[datetime]] = defaultdict(list)
    for row in readings:
        if row.vehicle is not None:
            by_vehicle_day[row.vehicle, row.first.date()].append(row.first)
    for row in readings:
        if row.line != "A" or row.stop != "first":
            continue
        all_readings += row.readings
        if row.status is None and row.percentage is None:
            continue
        occupied_readings += row.readings
        level = (
            "full"
            if row.status == 5 or (row.percentage or 0) >= 100
            else "empty"
            if row.status == 0
            else "75%"
        )
        following = [
            stamp
            for stamp in by_vehicle_day[row.vehicle or "", row.first.date()]
            if stamp > row.first
        ]
        tail = 20
        if following:
            last = row.first + timedelta(seconds=row.seconds)
            tail = min(60, max(0, int((min(following) - last).total_seconds())))
        seconds[level] += row.seconds + tail
    assert seconds == {"full": 5080, "empty": 2025, "75%": 1000}
    total = sum(seconds.values())
    evidence = answer["evidence"]
    assert answer["state"] == "measured"
    assert answer["value"]["crowding_full"] == seconds["full"] / total
    assert answer["value"]["crowding_empty"] == seconds["empty"] / total
    assert evidence["percentage_levels"][0]["share"] == seconds["75%"] / total
    assert evidence["counts"]["occupancy_vehicle_seconds"] == total
    assert evidence["counts"]["occupancy_readings"] == occupied_readings
    assert evidence["counts"]["readings"] == all_readings
    assert evidence["share_occupancy_readings"] == occupied_readings / all_readings
    assert evidence["excluded"]["capped_intervals"] == 1
    assert evidence["days_not_measured"] == [str(FRIDAY)]

    standalone = _get(store, "/measure", "crowding", line="B")
    assert standalone["evidence"]["counts"]["occupancy_vehicle_seconds"] == 20
    assert _get(store, "/measure", "crowding", line="A", direction=1)["state"] == "unknown"
    missing = _get(store, "/measure", "crowding", **{"from": FRIDAY, "to": FRIDAY})
    assert missing["state"] == "not_measured"
    untracked = _get(store, "/measure", "crowding", line="C")
    assert untracked["state"] == "not_tracked"
    assert all(value is None for value in untracked["value"].values())
    assert untracked["evidence"]["share_occupancy_readings"] == 0
    ranked = _get(store, "/ranking", "crowding_full", kind="line", **{"class": "all"})
    assert ranked["rows"] == []
    assert {row["id"]: row["reason"] for row in ranked["excluded"]} == {
        "A": "too_few_to_judge",
        "B": "too_few_to_judge",
        "C": "not_tracked",
        "D": "not_tracked",
    }


def test_crowding_is_not_tracked_when_the_agency_never_fills_the_field(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, _, _ = history
    measured = _get(store, "/measure", "crowding", line="A")
    assert measured["state"] == "measured"
    # GO Transit reports every vehicle as empty at all times, so its file marks the field.
    (tmp_path / "stm.yaml").write_text(
        "stage: public\ntimezone: America/Toronto\nunpublished_vehicle_fields: [occupancy]\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))
    answer = _get(store, "/measure", "crowding", line="A")
    assert answer["state"] == "not_tracked"
    assert set(answer["value"].values()) == {None}
    counts = answer["evidence"]["counts"]
    assert counts["readings"] == measured["evidence"]["counts"]["readings"]
    assert counts["occupancy_readings"] == 0
    assert counts["occupancy_vehicle_seconds"] is None
    ranked = _get(store, "/ranking", "crowding_full", kind="line", **{"class": "all"})
    assert ranked["rows"] == []
    assert {row["reason"] for row in ranked["excluded"]} == {"not_tracked"}


def test_crowding_splits_a_long_interval_across_two_local_hour_boundaries(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    weights = {}
    coverage = {}
    for hour in (7, 8, 9):
        answer = _get(
            store, "/measure", "crowding", line="A", stop="other", hour=hour, day_type="weekday"
        )
        evidence = answer["evidence"]
        weights[hour] = evidence["counts"]["occupancy_vehicle_seconds"]
        coverage[hour] = evidence["share_occupancy_readings"]
    assert weights == {7: 20, 8: 3600, 9: 70}
    assert coverage == {7: 1, 8: None, 9: None}
    series = _get(
        store, "/measure", "crowding", line="A", stop="other", group="hour", day_type="weekday"
    )
    assert {
        hour: series["cells"][hour]["evidence"]["counts"]["occupancy_vehicle_seconds"]
        for hour in weights
    } == weights


def test_alert_series_splits_midnight_and_keeps_missing_dates(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    series = _get(store, "/measure", "alert_hours", line="A", group="day")
    thursday, friday, saturday = series["cells"]
    assert thursday["value"]["alert_hours"] == 3
    assert friday["state"] == "not_measured"
    assert saturday["value"]["alert_hours"] == 4
    grid = _get(store, "/measure", "alerts", line="A", group="weekday_hour")["cells"]
    assert grid[3 * 24]["value"]["alerts"] == 1
    assert grid[3 * 24]["evidence"]["counts"]["alert_seconds"] == 3600
    assert grid[4 * 24]["value"]["alerts"] is None


def test_alert_counts_and_hours_match_independent_hour_sets(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store, _, notices = history
    monkeypatch.setattr("transit_engine.measures.window.DAYS_PER_QUERY_BATCH", 1)
    first, end = utc(THURSDAY, 5), utc(SATURDAY, 5) + timedelta(days=1)
    occupied_hours: set[tuple[str, datetime]] = set()
    versions: set[tuple[str, str]] = set()
    for day, items in notices.items():
        for notice in items:
            for start, stop in notice.periods or ((None, None),):
                start = start or utc(day, 14)
                stop = stop or utc(day, 15 if notice.periods else 14)
                if start == stop and first <= start < end:
                    versions.add((notice.id, notice.version))
                for step in range((end - first) // timedelta(hours=1)):
                    tick = first + timedelta(hours=step)
                    if start <= tick < stop:
                        occupied_hours.add((notice.id, tick))
                        versions.add((notice.id, notice.version))
    assert len(occupied_hours) == 9
    answer = _get(store, "/measure", "alert_counts")
    assert answer["value"] == {
        # These notices carry no wording, so each alert ID is its own notice.
        "notices": len({id_ for id_, _ in versions}),
        "alerts": len({id_ for id_, _ in versions}),
        "alert_versions": len(versions),
        "alert_hours": len(occupied_hours),
    }
    assert answer["evidence"]["counts"]["alert_seconds"] == 9 * 3600
    cut = _get(
        store,
        "/measure",
        "alert_counts",
        line="A",
        stop="first",
        effect="DETOUR",
        cause="CONSTRUCTION",
        to=THURSDAY,
    )
    assert cut["value"] == {
        "notices": 1, "alerts": 1, "alert_versions": 2, "alert_hours": 3.0
    }  # fmt: skip
    assert _get(store, "/measure", "alert_counts", line="C")["value"]["alerts"] == 0
    assert _get(store, "/measure", "alert_counts", stop="other")["value"]["alert_hours"] == 0
    line_rows = _get(store, "/ranking", "alert_hours", kind="line")["rows"]
    assert [(row["id"], row["value"]) for row in line_rows] == [
        ("A", 7),
        ("B", 4),
        ("D", 1),
        ("C", 0),
    ]
    assert line_rows[-1]["counts"]["alerts"] == 0
    stop_rows = _get(store, "/ranking", "alert_hours", kind="stop")["rows"]
    assert [(row["id"], row["value"]) for row in stop_rows] == [("first", 8), ("other", 0)]


@pytest.mark.parametrize(
    ("group", "key", "expected"),
    [
        ("line", "line", {"A": (2, 3, 7), "B": (1, 1, 4), "D": (1, 1, 1)}),
        ("stop_id", "stop", {"first": (3, 4, 8), "outside": (1, 1, 4)}),
        (
            "effect",
            "effect",
            {"DETOUR": (3, 4, 8), "NO_SERVICE": (1, 1, 1), "OTHER_EFFECT": (1, 1, 0)},
        ),
        (
            "cause",
            "cause",
            {"CONSTRUCTION": (3, 4, 8), "WEATHER": (1, 1, 1), "UNKNOWN_CAUSE": (1, 1, 0)},
        ),
    ],
)
def test_grouped_alerts_pool_versions_and_keep_multi_entity_notices(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
    monkeypatch: pytest.MonkeyPatch,
    group: str,
    key: str,
    expected: dict[str, tuple[int, int, int]],
) -> None:
    store, _, _ = history
    monkeypatch.setattr("transit_engine.measures.window.DAYS_PER_QUERY_BATCH", 1)
    answer = _get(store, "/measure", "alert_counts", group=group)
    assert answer["state"] == "measured"
    assert answer["evidence"]["days_not_measured"] == [str(FRIDAY)]
    assert {
        cell["key"][key]: tuple(
            cell["value"][metric] for metric in ("alerts", "alert_versions", "alert_hours")
        )
        for cell in answer["cells"]
    } == expected
    assert all(
        cell["evidence"]["days_included"] == [str(THURSDAY), str(SATURDAY)]
        for cell in answer["cells"]
    )


def test_agency_messages_include_only_the_parts_of_periods_in_the_question(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    evidence = _get(store, "/measure", "alert_counts", alert_details=1)["evidence"]
    original = next(
        message
        for message in evidence["alert_messages"]
        if (message["id"], message["version"]) == ("a", "1")
    )
    assert original["periods"] == [
        {"start": utc(THURSDAY, 5).isoformat(), "end": utc(THURSDAY, 7).isoformat()},
    ]
    assert original["header"]["fr"] == "Avis a"


def test_untracked_alerts_are_excluded_and_missing_archive_is_not_zero(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    _not_tracked(store, SATURDAY)
    untracked = _get(store, "/measure", "alert_counts", **{"from": SATURDAY})
    assert untracked["state"] == "not_tracked"
    assert untracked["evidence"]["counts"]["alerts"] is None
    assert untracked["evidence"]["days_not_tracked"] == [str(SATURDAY)]
    grouped = _get(store, "/measure", "alert_counts", group="line", **{"from": SATURDAY})
    assert grouped["state"] == "not_tracked"
    assert grouped["cells"] == []
    all_untracked = _get(store, "/ranking", "alert_hours", kind="stop", **{"from": SATURDAY})
    assert all_untracked["state"] == "not_tracked"
    assert all_untracked["rows"] == []
    assert {row["reason"] for row in all_untracked["excluded"]} == {"not_tracked"}
    assert all(row["sample"] is None for row in all_untracked["excluded"])
    result = _get(store, "/ranking", "alert_hours", kind="line")
    assert [(row["id"], row["value"]) for row in result["rows"]] == [
        ("A", 3),
        ("B", 0),
        ("C", 0),
    ]
    assert [(row["id"], row["reason"]) for row in result["excluded"]] == [("D", "not_tracked")]
    missing = _get(store, "/measure", "alert_counts", **{"from": FRIDAY, "to": FRIDAY})
    assert missing["state"] == "not_measured"
    assert missing["value"]["alerts"] is None


def test_empty_alert_file_gives_zero_and_missing_tracked_file_does_not(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
) -> None:
    store, _, _ = history
    with duckdb.connect() as conn:
        path = Path(store.root) / "stm" / str(THURSDAY) / "v6" / ALERTS
        descriptions = conn.execute(
            "DESCRIBE SELECT * FROM read_parquet(?)", [str(path)]
        ).fetchall()
        schema = ", ".join(f"{name} {type_}" for name, type_, *_ in descriptions[3:])
        _write_table(conn, store, THURSDAY, ALERTS, schema, [])
    dates = {"from": THURSDAY, "to": THURSDAY}
    empty = _get(store, "/measure", "alert_counts", alert_details=1, **dates)
    assert empty["state"] == "measured"
    assert empty["value"] == {
        "notices": 0, "alerts": 0, "alert_versions": 0, "alert_hours": 0
    }  # fmt: skip
    assert empty["evidence"]["alert_messages"] == []
    path.unlink()
    missing = _get(store, "/measure", "alert_counts", alert_details=1, **dates)
    assert missing["state"] == "not_measured"
    assert missing["value"]["alerts"] is None
    assert missing["evidence"]["alert_messages"] is None


@pytest.mark.parametrize("family", ["crowding", "alert_counts"])
def test_historical_methods_and_french_csv_use_the_same_registry(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
    family: str,
) -> None:
    store, _, _ = history
    app = Engine(store, concurrency=1, queue_size=1, queue_wait_ms=50)
    params = urlencode({"city": "stm", "from": THURSDAY, "to": SATURDAY, "measure": family})
    status, _, definition = asyncio.run(http(app, "/how-we-measure"))
    assert status == 200
    info = [item for item in json.loads(definition) if item["family"] == family]
    assert all(item["family_text"]["en"] and item["family_text"]["fr"] for item in info)
    assert [
        {key: value for key, value in entry.items() if key != "family_text"} for entry in info
    ] == _get(store, "/measure", family)["info"]
    status, _, payload = asyncio.run(http(app, "/measure", params + "&format=csv&lang=fr"))
    assert status == 200
    rows = list(csv.reader(io.StringIO(payload.decode())))
    assert rows[0] == info[0]["csv_columns"]["fr"]
    assert [row[0] for row in rows[1:]] == [item["id"] for item in info]


@pytest.fixture
def pacific_city(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> str:
    city = "fixture-pacific"
    declarations = tmp_path / "declarations"
    declarations.mkdir()
    (declarations / f"{city}.yaml").write_text(
        "stage: public\ntimezone: America/Los_Angeles\n", encoding="utf-8"
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(declarations))
    return city


@pytest.mark.parametrize(
    (
        "day",
        "window_start_hour",
        "window_end_hour",
        "hours",
        "trip_minute",
        "local_hour",
        "departure",
    ),
    [
        (date(2026, 3, 8), 8, 7, 23, -90, 3, "03:30:00"),
        (date(2025, 11, 2), 7, 8, 25, -150, 1, "01:30:00"),
    ],
    ids=["spring-forward", "fall-back"],
)
def test_declared_city_time_controls_alert_days_hours_and_departure_anchor(
    tmp_path: Path,
    pacific_city: str,
    day: date,
    window_start_hour: int,
    window_end_hour: int,
    hours: int,
    trip_minute: int,
    local_hour: int,
    departure: str,
) -> None:
    # At 10:30 UTC in spring the clock reads 03:30. At 09:30 UTC in fall
    # it reads the second 01:30. GTFS measures elapsed time from local noon minus 12h.
    store = _build_store(
        tmp_path,
        6,
        {day: (Trip("run", "A", 0, "ran", None, True, (0,) * 30, trip_minute),)},
        city=pacific_city,
    )
    start = utc(day, window_start_hour)
    end = utc(day + timedelta(days=1), window_end_hour)
    with duckdb.connect(config={"TimeZone": "UTC"}) as conn:
        _write_table(
            conn,
            store,
            day,
            ALERTS,
            _ALERT_SCHEMA,
            [
                (
                    "day",
                    "1",
                    start,
                    end,
                    [
                        {
                            "start_utc": (start - timedelta(hours=2)).replace(tzinfo=None),
                            "end_utc": (end + timedelta(hours=2)).replace(tzinfo=None),
                        }
                    ],
                    ["A"],
                    [],
                    "DETOUR",
                    "CONSTRUCTION",
                    "fixture",
                    None,
                    None,
                    None,
                    None,
                )
            ],
            city=pacific_city,
        )
    scope = {"city": pacific_city, "from": day, "to": day}
    alert = _get(store, "/measure", "alert_counts", **scope, alert_details="1")
    assert alert["value"]["alert_hours"] == hours
    assert alert["evidence"]["alert_messages"][0]["periods"] == [
        {"start": start.isoformat(), "end": end.isoformat()}
    ]
    series = _get(store, "/measure", "alert_hours", **scope, group="day")
    assert series["cells"][0]["value"]["alert_hours"] == hours
    hourly = _get(store, "/measure", "alert_hours", **scope, group="hour")["cells"]
    assert sum(cell["value"]["alert_hours"] or 0 for cell in hourly) == hours
    assert hourly[1]["value"]["alert_hours"] == (2 if hours == 25 else 1)
    assert hourly[2]["value"]["alert_hours"] == (1 if hours == 25 else 0)

    # Both the timestamp-derived hour cut and the optimized hourly series use Los Angeles time.
    trip_scope = {**scope, "line": "A", "direction": 0}
    answer = _get(store, "/measure", "on_time", **trip_scope, departure=departure, hour=local_hour)
    assert answer["evidence"]["counts"]["classified"] == 30
    wrong_hour = _get(store, "/measure", "on_time", **trip_scope, hour=local_hour + 3)
    assert not wrong_hour["evidence"]["counts"]["classified"]
    hourly_trips = _get(store, "/measure", "on_time", **trip_scope, group="hour")["cells"]
    assert hourly_trips[local_hour]["evidence"]["counts"]["classified"] == 30


def test_line_crowding_reuses_each_day_for_its_own_line_and_direction(
    history: tuple[Store, list[Reading], dict[date, tuple[Notice, ...]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = history[0]
    cache = PartialResults()
    cached = replace(store, partial_results=cache)
    read_or_compute = cache.read_or_compute
    misses = 0

    def counted(key: tuple[str | None, ...], compute: Any) -> Any:
        def miss() -> Any:
            nonlocal misses
            misses += 1
            return compute()

        return read_or_compute(key, miss)

    monkeypatch.setattr(cache, "read_or_compute", counted)
    cuts: list[dict[str, object]] = [{"line": "A", "direction": 0}, {"line": "A"}, {"line": "B"}]
    for cut in cuts:
        reference = _get(store, "/measure", "crowding", **cut)
        reference["evidence"].pop("query_ms")
        for answer in (
            _get(cached, "/measure", "crowding", **cut),
            _get(cached, "/measure", "crowding", **cut),
        ):
            answer["evidence"].pop("query_ms")
            assert answer == reference
    # Thursday and Saturday are measured; each cut computes each once.
    assert misses == 2 * len(cuts)
