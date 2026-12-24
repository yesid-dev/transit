"""Unit and end-to-end tests for vehicle display labels in the Engine."""

from __future__ import annotations

import asyncio
import csv
import hashlib
import io
import json
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import BinaryIO
from zoneinfo import ZoneInfo

import pytest
from conftest import FakeStoreIO
from test_engine import Trip, _build_store, http
from test_historical_measures import _write_table

from transit_engine.answer_contract import (
    BlockShiftsAnswer,
    GpsIntegrityAnswer,
    MeasureAnswer,
    RankingAnswer,
    SeriesAnswer,
    violations,
)
from transit_engine.blocks import block_shifts, block_shifts_csv
from transit_engine.clean_manifest import STOP_EVENTS, TRIP_DAYS, VEHICLE_POSITIONS
from transit_engine.declarations import provider_directory
from transit_engine.gps_integrity import gps_integrity
from transit_engine.measures import (
    VEHICLE_RANKING_DEFAULT,
    Language,
    Question,
    answer_csv,
    ask,
    methods,
)
from transit_engine.ranking import Ranking, rank, ranking_csv
from transit_engine.search import search_index
from transit_engine.server import Engine
from transit_engine.store import DEFAULT_CLEANING_VERSION, Store
from transit_engine.sync_clean import (
    R2,
    RCLONE_DIRECTORY_NOT_FOUND,
    REMOTE,
    RcloneFailed,
    sync,
)
from transit_engine.vehicle_labels import (
    VEHICLE_LABELS_PREFIX,
    city_uses_vehicle_labels,
    load_vehicle_label,
    load_vehicle_labels,
)


def _setup_declarations(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    declarations = tmp_path / "providers"
    declarations.mkdir(exist_ok=True)
    vp_feed = "feeds:\n  - family: vehicle_positions\n"
    (declarations / "demo.yaml").write_text(
        f"stage: public\ntimezone: America/Toronto\nvehicle_label_source: label\n{vp_feed}",
        encoding="utf8",
    )
    (declarations / "plain.yaml").write_text(
        f"stage: public\ntimezone: America/Toronto\n{vp_feed}",
        encoding="utf8",
    )
    (declarations / "unstable.yaml").write_text(
        "stage: public\ntimezone: America/Toronto\n"
        "vehicle_label_source: label\n"
        "overrides:\n  stable_vehicle_ids: false\n"
        f"{vp_feed}",
        encoding="utf8",
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(declarations))
    return declarations


def test_real_repo_provider_declarations_enable_labels_from_top_level_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import yaml  # type: ignore[import-untyped]

    monkeypatch.delenv("ENGINE_PROVIDER_DECLARATIONS", raising=False)
    labelled_cities: list[str] = []
    unlabelled_cities: list[str] = []
    for path in sorted(provider_directory().glob("*.yaml")):
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or raw.get("stage") != "public":
            continue
        raw_overrides = raw.get("overrides")
        overrides = raw_overrides if isinstance(raw_overrides, dict) else {}
        expected = (
            raw.get("vehicle_label_source") == "label"
            and overrides.get("stable_vehicle_ids") is not False
        )
        assert city_uses_vehicle_labels(path.stem) is expected, path.stem
        (labelled_cities if expected else unlabelled_cities).append(path.stem)
    assert len(labelled_cities) >= 7
    assert len(unlabelled_cities) >= 1


def _write_label_side_file(
    root: Path, city: str, day: date, payload: object, version: int = DEFAULT_CLEANING_VERSION
) -> Path:
    path = root / VEHICLE_LABELS_PREFIX / city / day.isoformat() / f"v{version}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(payload, bytes):
        path.write_bytes(payload)
    else:
        path.write_text(json.dumps(payload), encoding="utf8")
    return path


def test_unlabelled_and_unstable_cities_perform_zero_side_file_io(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup_declarations(tmp_path, monkeypatch)
    day = date(2026, 11, 20)
    _write_label_side_file(tmp_path, "plain", day, {"v1": "101"})
    _write_label_side_file(tmp_path, "unstable", day, {"v1": "101"})

    calls: list[str] = []
    original = Store.read_side_file

    def tracked(self: Store, relative_path: str, **kwargs: object) -> bytes | None:
        calls.append(relative_path)
        return original(self, relative_path, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Store, "read_side_file", tracked)
    store = Store(str(tmp_path))

    assert city_uses_vehicle_labels("demo") is True
    assert city_uses_vehicle_labels("plain") is False
    assert city_uses_vehicle_labels("unstable") is False
    assert load_vehicle_labels(store, "plain", [day]) == {}
    assert load_vehicle_labels(store, "unstable", [day]) == {}
    assert calls == []


def test_load_vehicle_labels_prefers_newest_day_filters_invalid_and_supports_remote(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup_declarations(tmp_path, monkeypatch)
    day1 = date(2026, 11, 18)
    day2 = date(2026, 11, 19)
    day3 = date(2026, 11, 20)
    _write_label_side_file(tmp_path, "demo", day1, {"v1": "old-1", "v2": "202", "v3": "v3"})
    _write_label_side_file(tmp_path, "demo", day2, b"not-json")
    _write_label_side_file(tmp_path, "demo", day3, {"v1": " 101 ", "v4": "   "})

    store = Store(str(tmp_path))
    assert load_vehicle_labels(store, "demo", [day1, day2, day3]) == {"v1": "101", "v2": "202"}
    assert load_vehicle_label(store, "demo", [day1, day2, day3], "v1") == "101"
    assert load_vehicle_label(store, "demo", [day1, day2, day3], "v3") is None

    # Cross-day uniqueness: a label held by two different vehicles across loaded days
    # is dropped from both vehicles in multi-day answers (even when only_ids is passed).
    _write_label_side_file(
        tmp_path, "demo", day1, {"v1": "old-1", "v2": "202", "v3": "v3", "v_old": "X1"}
    )
    _write_label_side_file(tmp_path, "demo", day3, {"v1": " 101 ", "v4": "   ", "v_new": "X1"})
    assert load_vehicle_labels(store, "demo", [day1, day2, day3]) == {"v1": "101", "v2": "202"}
    assert load_vehicle_labels(store, "demo", [day1, day2, day3], only_ids=("v_new",)) == {}
    assert load_vehicle_labels(store, "demo", [day1, day2, day3], only_ids=("v1",)) == {"v1": "101"}

    # Remote storage mode via FakeStoreIO reads the same side files over s3://.
    remote_root = "s3://transit-clean"
    remote_io = FakeStoreIO(
        dummy_connect=True,
        remote_prefix=remote_root,
        local_mirror=tmp_path,
    )
    remote_store = Store(remote_root, io=remote_io)
    assert load_vehicle_labels(remote_store, "demo", [day1, day2, day3]) == {
        "v1": "101",
        "v2": "202",
    }


def test_sync_clean_mirrors_vehicle_labels_and_tolerates_missing_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup_declarations(tmp_path, monkeypatch)
    day_prefix = "demo/2026-11-20/v3"
    manifest_key = f"{day_prefix}/manifest.json"
    tables = {"stop_events.parquet": b"stop events", "trip_days.parquet": b"trip days"}
    receipt = {
        "provider": "demo",
        "service_date": "2026-11-20",
        "cleaning_version": "3",
        "built_at_utc": "2026-11-21T07:00:00Z",
        "schedule_sha256": "a" * 64,
        "files": {
            name: {
                "sha256": hashlib.sha256(data).hexdigest(),
                "byte_size": len(data),
                "rows": 1,
            }
            for name, data in tables.items()
        },
        "row_counts_by_basis": {"stopped": 1},
        "row_counts_by_state": {"observed": 1},
    }

    class MissingLabelsPrefixR2(R2):
        def __init__(self) -> None:
            self.downloaded: list[str] = []
            self.objects: dict[str, bytes] = {
                **{f"{day_prefix}/{name}": data for name, data in tables.items()},
                manifest_key: json.dumps(receipt).encode(),
            }

        def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
            if args[0] == "lsjson":
                target = args[1]
                prefix = target.removeprefix(f"{REMOTE}/").strip("/")
                if prefix == VEHICLE_LABELS_PREFIX and not any(
                    k.startswith(f"{prefix}/") for k in self.objects
                ):
                    raise RcloneFailed("lsjson", RCLONE_DIRECTORY_NOT_FOUND)
                rows = [
                    {"Path": k.removeprefix(f"{prefix}/"), "Size": len(v)}
                    for k, v in self.objects.items()
                    if k.startswith(f"{prefix}/")
                ]
                return json.dumps(rows).encode()
            assert args == ("cat", f"{REMOTE}/{manifest_key}")
            return self.objects[manifest_key]

        def download(self, key: str, stream: BinaryIO) -> None:
            self.downloaded.append(key)
            stream.write(self.objects[key])

    remote = MissingLabelsPrefixR2()
    # Before any vehicle_labels/v1 file exists in R2, inventory tolerates exit 3.
    inv_before = remote.inventory(3, cities=("demo",))
    assert manifest_key in inv_before
    assert not any(k.startswith(f"{VEHICLE_LABELS_PREFIX}/") for k in inv_before)

    label_key = f"{VEHICLE_LABELS_PREFIX}/demo/2026-11-20/v3.json"
    remote.objects[label_key] = b'{"uuid-1":"2204"}'
    mirror = tmp_path / "mirror"
    mirror.mkdir()
    sync(remote, mirror, 3, reserve=0)
    assert (mirror / label_key).read_bytes() == b'{"uuid-1":"2204"}'
    assert label_key in remote.downloaded


def _csv_rows(text: str) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(text)))


def _prepare_vehicle_store(
    root: Path,
    city: str,
    day: date,
    *,
    include_blocks: bool = True,
    long_first_vehicle: bool = False,
) -> Store:
    trips = (
        Trip("t1", "L1", 0, "ran", None, True, (30, 60), 0, duration_minutes=30),
        Trip("t2", "L1", 0, "ran", None, True, (30, 60), 40, duration_minutes=30),
    )
    store = _build_store(root, 13, {day: trips}, city=city)
    day_dir = root / city / day.isoformat() / "v13"
    t0 = datetime(day.year, day.month, day.day, 12, 0, tzinfo=UTC)
    with store.connect() as conn:
        existing = conn.execute(
            "SELECT trip_id, route_id, direction_id, state, state_reason, "
            "route_has_live_data, epoch(scheduled_start_utc) FROM read_parquet(?)",
            [str(day_dir / TRIP_DAYS)],
        ).fetchall()
        trip_rows = [
            (
                str(r[0]),
                r[1],
                r[2],
                r[3],
                r[4],
                r[5],
                datetime.fromtimestamp(float(r[6]), UTC),
                "uuid-1" if str(r[0]) == "t1" else "uuid-2",
                "B1" if include_blocks else None,
            )
            for r in existing
        ]
        _write_table(
            conn,
            store,
            day,
            TRIP_DAYS,
            "trip_id VARCHAR, route_id VARCHAR, direction_id INTEGER, state VARCHAR, "
            "state_reason VARCHAR, route_has_live_data BOOLEAN, scheduled_start_utc TIMESTAMPTZ, "
            "vehicle_id VARCHAR, block_id VARCHAR",
            trip_rows,
            city=city,
        )
        v1_end = t0 + (timedelta(hours=11) if long_first_vehicle else timedelta(minutes=30))
        vp_rows = [
            ("uuid-1", "t1", "L1", t0, v1_end, 100 if long_first_vehicle else 10, t0, t0, 0.0, 0.0),
            (
                "uuid-2",
                "t2",
                "L1",
                t0 + timedelta(minutes=40),
                t0 + timedelta(minutes=70),
                10,
                t0 + timedelta(minutes=40),
                t0 + timedelta(minutes=40),
                45.5,
                -73.6,
            ),
        ]
        _write_table(
            conn,
            store,
            day,
            VEHICLE_POSITIONS,
            "vehicle_id VARCHAR, trip_id VARCHAR, route_id VARCHAR, "
            "captured_at_utc TIMESTAMPTZ, last_seen_at_utc TIMESTAMPTZ, readings BIGINT, "
            "feed_timestamp_utc TIMESTAMPTZ, observed_at_utc TIMESTAMPTZ, "
            "latitude DOUBLE, longitude DOUBLE",
            vp_rows,
            city=city,
        )
        se_path = str(day_dir / STOP_EVENTS)
        se_cols = [
            row[0]
            for row in conn.execute("DESCRIBE SELECT * FROM read_parquet(?)", [se_path]).fetchall()
        ]
        if "vehicle_id" not in se_cols:
            conn.execute(
                f"COPY (SELECT *, CASE WHEN trip_id = 't1' THEN 'uuid-1' ELSE 'uuid-2' END "
                f"AS vehicle_id FROM read_parquet(?)) TO '{se_path}' (FORMAT PARQUET)",
                [se_path],
            )
            # Refresh receipt digest for the updated stop_events.parquet
            manifest_path = day_dir / "manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf8"))
            se_bytes = (day_dir / STOP_EVENTS).read_bytes()
            manifest["files"][STOP_EVENTS]["sha256"] = hashlib.sha256(se_bytes).hexdigest()
            manifest["files"][STOP_EVENTS]["byte_size"] = len(se_bytes)
            manifest_path.write_text(json.dumps(manifest), encoding="utf8")
    return store


def test_engine_vehicle_answers_attach_labels_only_for_labelled_cities(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup_declarations(tmp_path, monkeypatch)
    day = datetime.now(UTC).astimezone(ZoneInfo("America/Toronto")).date() - timedelta(days=1)

    for city in ("demo", "plain"):
        root = tmp_path / city
        store = _prepare_vehicle_store(root, city, day)
        _write_label_side_file(
            root, city, day, {"uuid-1": "2204", "uuid-2": "2602"}, version=store.cleaning_version
        )

        # 1. /search-index
        idx = search_index(store, city)
        assert idx["vehicle_state"] == "ready"
        if city == "demo":
            assert idx["vehicles"] == [
                {"id": "uuid-1", "label": "2204"},
                {"id": "uuid-2", "label": "2602"},
            ]
        else:
            assert idx["vehicles"] == [{"id": "uuid-1"}, {"id": "uuid-2"}]

        # 2. /blocks (block mode and line mode)
        b_ans = block_shifts(store, city, day, block="B1")
        line_ans = block_shifts(store, city, day, line="L1")
        assert violations(BlockShiftsAnswer, b_ans) == []
        assert violations(BlockShiftsAnswer, line_ans) == []
        if city == "demo":
            assert [v.get("label") for v in b_ans["vehicles"]] == ["2204", "2602"]
            assert [t.get("vehicle_label") for t in b_ans["trips"]] == ["2204", "2602"]
            assert b_ans["trips"][1]["swapped_from_vehicle_label"] == "2204"
            assert line_ans["candidates"][0]["partner_labels"] == {
                "uuid-1": "2204",
                "uuid-2": "2602",
            }
        else:
            assert all("label" not in v for v in b_ans["vehicles"])
            assert all("vehicle_label" not in t for t in b_ans["trips"])
            assert all("swapped_from_vehicle_label" not in t for t in b_ans["trips"])
            assert all("partner_labels" not in c for c in line_ans["candidates"])

        # 3. /measure (single vehicle, grouped by day with overall, and group=vehicle)
        q_single = Question(city=city, start=day, end=day, measure="vehicles", vehicle="uuid-1")
        m_single = ask(store, q_single)
        q_series = Question(
            city=city,
            start=day,
            end=day,
            measure="vehicles",
            vehicle="uuid-1",
            group="day",
            include_overall=True,
        )
        m_series = ask(store, q_series)
        q_fleet = Question(
            city=city,
            start=day,
            end=day,
            measure="vehicle_days_in_service",
            group="vehicle",
        )
        m_fleet = ask(store, q_fleet)
        assert violations(MeasureAnswer, m_single, "vehicles") == []
        assert violations(SeriesAnswer, m_series, "vehicles") == []
        assert violations(SeriesAnswer, m_fleet, "vehicle_days_in_service") == []
        if city == "demo":
            assert m_single["label"] == "2204"
            assert m_series["label"] == "2204"
            assert m_series["overall"]["label"] == "2204"
            assert {c["key"]["vehicle"]: c.get("label") for c in m_fleet["cells"]} == {
                "uuid-1": "2204",
                "uuid-2": "2602",
            }
        else:
            assert "label" not in m_single
            assert "label" not in m_series
            assert "label" not in m_series["overall"]
            assert all("label" not in c for c in m_fleet["cells"])

        # 4. /ranking?kind=vehicle
        r_ans = rank(
            store,
            Ranking(
                question=Question(city=city, start=day, end=day, measure=VEHICLE_RANKING_DEFAULT),
                kind="vehicle",
            ),
        )
        all_entries = [*r_ans["rows"], *r_ans["excluded"]]
        assert violations(RankingAnswer, r_ans) == []
        assert {e["id"] for e in all_entries} == {"uuid-1", "uuid-2"}
        if city == "demo":
            assert {e["id"]: e.get("label") for e in all_entries} == {
                "uuid-1": "2204",
                "uuid-2": "2602",
            }
        else:
            assert all("label" not in e for e in all_entries)

        # 5. /gps-integrity examples
        gps = gps_integrity(store, city, day, day)
        assert violations(GpsIntegrityAnswer, gps) == []
        assert gps["examples"]
        if city == "demo":
            assert gps["examples"][0]["vehicle_id"] == "uuid-1"
            assert gps["examples"][0]["vehicle_label"] == "2204"
        else:
            assert gps["examples"][0]["vehicle_id"] == "uuid-1"
            assert "vehicle_label" not in gps["examples"][0]

        # 6. Every CSV naming a vehicle keeps its feed ID and adds the fleet number,
        # empty where Transit has none.
        expected_numbers = {"uuid-1": "2204", "uuid-2": "2602"} if city == "demo" else {}
        blocks_entry = next(entry for entry in methods() if entry["id"] == "blocks")
        headings: tuple[tuple[Language, str, str], ...] = (
            ("en", "Vehicle ID", "Vehicle number"),
            ("fr", "Identifiant du véhicule", "Numéro de véhicule"),
        )
        for language, vehicle_id, vehicle_number in headings:
            fleet_csv = _csv_rows(answer_csv(m_fleet, language))
            assert list(fleet_csv[0])[:2] == [vehicle_id, vehicle_number]
            assert {row[vehicle_id]: row[vehicle_number] for row in fleet_csv} == {
                vid: expected_numbers.get(vid, "") for vid in ("uuid-1", "uuid-2")
            }
            assert m_fleet["info"][0]["csv_columns"][language][:2] == [
                vehicle_id,
                vehicle_number,
            ]

            shifts_text = block_shifts_csv(b_ans, language)
            shifts_csv = _csv_rows(shifts_text)
            # The method catalogue lists exactly the columns the download writes.
            assert next(csv.reader(io.StringIO(shifts_text))) == blocks_entry["csv_columns"][
                language
            ]
            assert {row[vehicle_id]: row[vehicle_number] for row in shifts_csv} == {
                vid: expected_numbers.get(vid, "") for vid in ("uuid-1", "uuid-2")
            }

            # A line with published blocks lists blocks: no vehicle, so no number.
            block_candidates = _csv_rows(block_shifts_csv(line_ans, language))
            kind_column = "Kind" if language == "en" else "Type"
            assert {row[kind_column] for row in block_candidates} == {
                "Block" if language == "en" else "Bloc"
            }
            assert {row[vehicle_number] for row in block_candidates} == {""}

            ranked_csv = _csv_rows(ranking_csv(r_ans, language))
            id_column = "ID" if language == "en" else "Identifiant"
            assert list(ranked_csv[0])[2:4] == [id_column, vehicle_number]
            assert {row[id_column]: row[vehicle_number] for row in ranked_csv} == {
                vid: expected_numbers.get(vid, "") for vid in ("uuid-1", "uuid-2")
            }

        # A line without published blocks lists its vehicles, each with its number.
        unblocked_root = tmp_path / f"{city}-unblocked"
        unblocked = _prepare_vehicle_store(unblocked_root, city, day, include_blocks=False)
        _write_label_side_file(
            unblocked_root,
            city,
            day,
            {"uuid-1": "2204", "uuid-2": "2602"},
            version=unblocked.cleaning_version,
        )
        vehicle_line = block_shifts(unblocked, city, day, line="L1")
        assert {c["kind"] for c in vehicle_line["candidates"]} == {"vehicle"}
        candidates_csv = _csv_rows(block_shifts_csv(vehicle_line, "fr"))
        assert {row["Bloc ou véhicule"]: row["Numéro de véhicule"] for row in candidates_csv} == {
            vid: expected_numbers.get(vid, "") for vid in ("uuid-1", "uuid-2")
        }

        # 7. HTTP /search-index smoke
        app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=10)
        status, _, body = asyncio.run(http(app, "/search-index", f"city={city}"))
        assert status == 200
        assert json.loads(body)["vehicles"] == idx["vehicles"]


def test_fleet_number_with_a_comma_and_quotes_stays_one_cell(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup_declarations(tmp_path, monkeypatch)
    day = datetime.now(UTC).astimezone(ZoneInfo("America/Toronto")).date() - timedelta(days=1)
    store = _prepare_vehicle_store(tmp_path, "demo", day)
    _write_label_side_file(
        tmp_path, "demo", day, {"uuid-1": '12,"B"'}, version=store.cleaning_version
    )
    question = Question(
        city="demo", start=day, end=day, measure="vehicle_days_in_service", group="vehicle"
    )
    fleet = ask(store, question)
    rows = _csv_rows(answer_csv(fleet, "en"))
    assert {row["Vehicle ID"]: row["Vehicle number"] for row in rows} == {
        "uuid-1": '12,"B"',
        "uuid-2": "",
    }
