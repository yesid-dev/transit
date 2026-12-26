import asyncio
import json
import shutil
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml  # type: ignore[import-untyped]
from conftest import FakeStoreIO
from test_engine import _build_store, http

from transit_engine.cities import city_catalog
from transit_engine.declarations import UnknownCity, provider_declaration, public_declaration
from transit_engine.health import data_health
from transit_engine.server import Engine
from transit_engine.store import Store

LICENCE_GOLDEN = (
    Path(__file__).resolve().parents[2] / "data-proxy/test/fixtures/download-licences.golden.json"
)
DECLARATIONS = Path(__file__).resolve().parents[2] / "db/config/providers"


def _declared_public_cities() -> set[str]:
    cities: set[str] = set()
    for path in DECLARATIONS.glob("*.yaml"):
        doc = yaml.safe_load(path.read_text(encoding="utf-8"))
        if isinstance(doc, dict) and doc.get("stage") == "public":
            cities.add(str(doc.get("id") or path.stem))
    return cities


def _declarations_with_private(city: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Copy the real declarations and keep one public city private."""
    target = tmp_path / "declarations"
    shutil.copytree(DECLARATIONS, target)
    declaration = target / f"{city}.yaml"
    text = declaration.read_text(encoding="utf-8")
    assert "stage: public" in text
    declaration.write_text(
        text.replace("stage: public", "stage: capturing", 1),
        encoding="utf-8",
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(target))


def test_public_cities_shape_declaration_v2(tmp_path: Path) -> None:
    app = Engine(Store(str(tmp_path)), concurrency=1, queue_size=0, queue_wait_ms=10)
    status, headers, body = asyncio.run(http(app, "/cities", ""))
    assert status == 200
    catalog = json.loads(body)
    revision = catalog["answer_revision"]
    assert len(revision) == 16
    assert headers[b"x-transit-answer-revision"] == revision.encode("ascii")
    assert catalog["cleaning_version"] == app.store.cleaning_version
    _, method_headers, _ = asyncio.run(http(app, "/how-we-measure"))
    assert method_headers[b"x-transit-answer-revision"] == revision.encode("ascii")
    assert method_headers[b"x-transit-cleaning-version"] == str(app.store.cleaning_version).encode()
    cities = {city["id"]: city for city in catalog["providers"]}
    assert catalog["default_provider"] == "stm"
    assert set(cities) == _declared_public_cities()
    assert all(city["record_through"] is None for city in cities.values())
    assert all(city["stretch_receipts"] == {"days": {}, "months": {}} for city in cities.values())
    assert cities["stm"]["labels"]["fr"]["city"] == "Montréal"
    # French screens read the declared form after a noun instead of guessing an article.
    assert cities["drt"]["labels"]["fr"]["city_of"] == "de la Région de Durham"
    assert cities["octranspo"]["labels"]["fr"]["city_of"] == "d’Ottawa"
    assert all("city_of" not in city["labels"]["en"] for city in cities.values())
    assert cities["stm"]["inputs"]["i3_alerts"] is True
    assert cities["stm"]["inputs"]["occupancy"] is True
    [metro] = cities["stm"]["lines_without_live_data"]
    assert (metro["route_types"], metro["route_ids"]) == ([1], [])
    assert metro["labels"]["en"]["short"] == "Métro: real-time not available"
    assert metro["labels"]["fr"]["long"].startswith("La STM ne publie pas")
    assert cities["sto"]["lines_without_live_data"] == []
    assert cities["octranspo"]["inputs"]["service_alerts"] is False
    # Declared, so every screen says OC Transpo does not publish room on board.
    assert cities["octranspo"]["inputs"]["occupancy"] is False
    assert cities["octranspo"]["fit_bounds"] == [-75.95, 45.2, -75.43, 45.55]
    assert cities["octranspo"]["timezone"] == "America/Toronto"
    assert cities["octranspo"]["name_separators"] == {
        "ends": "<>",
        "languages": "~",
        "language_order": ["en", "fr"],
    }
    assert cities["sts"]["name_separators"] == {"ends": "<>"}
    assert "name_separators" not in cities["stm"]
    # A declared capture spacing reaches the checklist; an undeclared one stays absent.
    assert cities["sts"]["max_gap_seconds"] == 150
    assert "max_gap_seconds" not in cities["stm"]
    assert cities["calgary"]["unpublished_vehicle_fields"] == [
        "current_status",
        "occupancy",
        "route",
        "stop",
    ]
    assert "unpublished_vehicle_fields" not in cities["stm"]
    assert "feeds" not in cities["stm"]
    assert asyncio.run(http(app, "/cities", "city=stm"))[0] == 400


def test_catalog_keeps_schedule_id_prefix_declarations_private(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "declarations"
    shutil.copytree(DECLARATIONS, target)
    declaration = target / "stm.yaml"
    declaration.write_text(
        declaration.read_text(encoding="utf-8")
        + 'route_id_prefix_pattern: "^[0-9]{8}-"\n'
        + 'schedule_id_prefix_pattern: "^[A-Z]{3,6}[0-9]{2}"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(target))
    catalog = json.dumps(city_catalog())
    assert '"stm"' in catalog
    assert "route_id_prefix_pattern" not in catalog
    assert "schedule_id_prefix_pattern" not in catalog
    assert "[0-9]{8}-" not in catalog


def test_city_catalog_supplies_the_approved_download_licences() -> None:
    golden = json.loads(LICENCE_GOLDEN.read_text(encoding="utf-8"))["licences"]
    cities = {city["id"]: city for city in city_catalog()["providers"]}
    for city, source in (
        ("stm", {"en": "STM", "fr": "de la STM"}),
        ("octranspo", {"en": "OC Transpo", "fr": "d’OC Transpo"}),
    ):
        expected = {
            key: value for key, value in golden[city].items() if key not in ("contact", "changes")
        }
        assert cities[city]["download_licence"] == {**expected, "source": source}


@pytest.mark.parametrize(
    ("route", "cut"),
    [("measure", "&measure=on_time"), ("ranking", "&kind=line"), ("data-health", "")],
)
def test_catalog_outage_check_rejects_unpublished_cities(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, cut: str
) -> None:
    _declarations_with_private("sto", tmp_path, monkeypatch)
    app = Engine(Store(str(tmp_path / "clean")), concurrency=1, queue_size=0, queue_wait_ms=10)
    status, headers, body = asyncio.run(
        http(
            app,
            f"/{route}",
            f"city=sto&from=2026-11-20&to=2026-11-20{cut}",
            headers=((b"x-transit-require-public-city", b"1"),),
        )
    )
    assert status == 400
    assert headers[b"x-transit-answer-revision"]
    assert json.loads(body) == {"message": "unknown city"}


def test_catalog_excludes_nonpublic_cities_and_requires_one_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(tmp_path))
    (tmp_path / "default-city.txt").write_text("example\n", encoding="utf8")
    (tmp_path / "hidden.yaml").write_text(
        "declaration: 2\nid: hidden\nstage: capturing\n",
        encoding="utf8",
    )
    (tmp_path / "candidate.yaml").write_text("stage: candidate\n", encoding="utf8")
    (tmp_path / "example.yaml").write_text(
        "stage: public\ntimezone: Europe/Paris\nname: Example\n"
        'name_separators: {ends: "<>", languages: "~", language_order: [fr, en]}\n'
        "labels:\n  en: {city: Example, operator: Rail}\n"
        "  fr: {city: Exemple, operator: Rail}\n"
        "clean_days_from: 2026-06-01\n",
        encoding="utf8",
    )
    for city in ("hidden", "candidate", "unknown"):
        with pytest.raises(UnknownCity, match="unknown city"):
            public_declaration(city)
    cities = city_catalog()
    assert cities["default_provider"] == "example"
    assert [provider["id"] for provider in cities["providers"]] == ["example"]
    assert cities["providers"][0]["record_from"] == "2026-06-01"
    assert cities["providers"][0]["name_separators"] == {
        "ends": "<>",
        "languages": "~",
        "language_order": ["fr", "en"],
    }
    (tmp_path / "default-city.txt").write_text("hidden\n", encoding="utf8")
    with pytest.raises(RuntimeError, match="default city must be a public provider"):
        city_catalog()


@pytest.mark.parametrize(
    "city",
    [
        "barrie",
        "brampton",
        "burlington",
        "calgary",
        "comoxvalley",
        "cornwall",
        "drt",
        "edmonton",
        "exo",
        "exo_citcrc",
        "exo_citla",
        "exo_citpi",
        "exo_citso",
        "exo_citsv",
        "exo_citvr",
        "exo_lrrs",
        "exo_mrclasso",
        "exo_mrclm",
        "exo_omitsju",
        "fraservalley",
        "gotransit",
        "grt",
        "guelph",
        "halifax",
        "hsr",
        "kamloops",
        "kelowna",
        "kingston",
        "london",
        "miway",
        "monttremblant",
        "nanaimo",
        "princegeorge",
        "roam",
        "rtl",
        "saskatoon",
        "squamish",
        "stl",
        "sts",
        "thunderbay",
        "translink",
        "ttc",
        "upexpress",
        "victoria",
        "whistler",
    ],
)
def test_promoted_cities_appear_in_the_catalog(city: str) -> None:
    assert "stage: public" in (DECLARATIONS / f"{city}.yaml").read_text(encoding="utf-8")
    assert public_declaration(city)[0]["id"] == city
    assert city in {provider["id"] for provider in city_catalog()["providers"]}


@pytest.mark.parametrize("city", ["montcalm"])
def test_unpromoted_licensed_cities_stay_out_of_the_catalog(city: str) -> None:
    assert "stage: capturing" in (DECLARATIONS / f"{city}.yaml").read_text(encoding="utf-8")
    with pytest.raises(UnknownCity, match="unknown city"):
        public_declaration(city)
    assert city not in {provider["id"] for provider in city_catalog()["providers"]}


def test_private_city_remains_hidden_with_a_complete_clean_day(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _declarations_with_private("sto", tmp_path, monkeypatch)
    day = date(2026, 11, 25)
    store = _build_store(tmp_path / "clean", cleaning_version=9, trips_by_day={day: ()}, city="sto")
    assert data_health(store, "sto", day, day)["days"][0]["status"] == "present"
    app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=10)
    status, _, body = asyncio.run(http(app, "/cities"))
    assert status == 200
    assert {city["id"] for city in json.loads(body)["providers"]} == _declared_public_cities() - {
        "sto"
    }
    for route, query in (
        ("search-index", "city=sto"),
        ("schedule-index", "city=sto"),
        ("schedule-map", "city=sto"),
        ("data-health", f"city=sto&from={day}&to={day}"),
        ("measure", f"city=sto&from={day}&to={day}&measure=on_time"),
        ("ranking", f"city=sto&from={day}&to={day}&measure=on_time&kind=line"),
    ):
        status, _, body = asyncio.run(
            http(app, f"/{route}", query, headers=((b"x-transit-require-public-city", b"1"),))
        )
        assert status == 400, route
        assert json.loads(body) == {"message": "unknown city"}


def test_data_health_refuses_a_private_city_even_without_the_proxy_header(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    day = date(2026, 6, 1)
    store = _build_store(
        tmp_path / "clean", cleaning_version=9, trips_by_day={day: ()}, city="gamma"
    )
    declarations = tmp_path / "declarations"
    declarations.mkdir()
    # A synthetic city shaped like a declared public one, kept private.
    template = (Path(__file__).parents[2] / "db/config/providers/octranspo.yaml").read_text(
        encoding="utf-8"
    )
    declaration = declarations / "gamma.yaml"
    declaration.write_text(
        template.replace("stage: public", "stage: capturing", 1),
        encoding="utf-8",
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(declarations))
    app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=10)
    query = f"city=gamma&from={day}&to={day}"
    for route, cut in (("data-health", ""), ("measure", "&measure=on_time")):
        status, _, body = asyncio.run(http(app, f"/{route}", query + cut))
        assert status == 400, route
        assert json.loads(body) == {"message": "unknown city"}

    declaration.write_text(template, encoding="utf-8")
    status, _, body = asyncio.run(http(app, "/data-health", query))
    assert status == 200
    assert json.loads(body)["days"][0]["status"] == "present"


def test_record_through_tracks_the_latest_complete_edition_after_a_mirror_copy(
    tmp_path: Path,
) -> None:
    store = _build_store(tmp_path, cleaning_version=9)
    app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=10)
    city = tmp_path / "stm"
    original = max(city.iterdir())
    for day, version, missing in (
        ("2026-11-25", 9, None),
        ("2026-11-27", 9, "feed_polls.parquet"),
        ("2026-11-28", 8, None),
    ):
        target = city / day / f"v{version}"
        shutil.copytree(original / "v9", target)
        receipt = target / "manifest.json"
        manifest = json.loads(receipt.read_bytes())
        manifest.update(service_date=day, cleaning_version=str(version))
        receipt.write_text(json.dumps(manifest), encoding="utf-8")
        if missing:
            (target / missing).unlink()

    def anchors() -> dict[str, str | None]:
        status, _, body = asyncio.run(http(app, "/cities"))
        assert status == 200
        return {row["id"]: row["record_through"] for row in json.loads(body)["providers"]}

    expected_null = {city: None for city in _declared_public_cities() - {"stm"}}
    assert anchors() == {"stm": "2026-11-25", **expected_null}
    shutil.copyfile(original / "v9/feed_polls.parquet", city / "2026-11-27/v9/feed_polls.parquet")
    (tmp_path / ".record-v9").touch()
    assert anchors() == {"stm": "2026-11-27", **expected_null}


def test_catalog_refreshes_a_republished_receipt_without_a_mirror_stamp_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = _build_store(tmp_path, cleaning_version=9)
    store.mirror_stamp().touch()
    app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=10)
    tick = 0.0
    monkeypatch.setattr("transit_engine.server.monotonic", lambda: tick)

    def receipts() -> dict[str, str]:
        status, _, body = asyncio.run(http(app, "/cities"))
        assert status == 200
        return next(row["record_receipts"] for row in json.loads(body)["providers"]
                    if row["id"] == "stm")

    initial = receipts()
    assert len(initial) > 1
    replaced = next(iter(initial))
    receipt = tmp_path / "stm" / replaced / "v9" / "manifest.json"
    manifest = json.loads(receipt.read_bytes())
    manifest["source_date"] = "2026-11-18"
    receipt.write_text(json.dumps(manifest), encoding="utf-8")
    assert receipts() == initial
    tick = 30.0
    updated = receipts()
    assert updated.keys() == initial.keys()
    assert [day for day, digest in updated.items() if digest != initial[day]] == [replaced]


def test_cities_exposes_stretch_receipts_and_local_record_through_skips_duckdb(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _build_store(tmp_path, cleaning_version=12)
    day_dir = tmp_path / "stretch" / "v13" / "stm" / "2026-11-20"
    day_dir.mkdir(parents=True)
    day_manifest = day_dir / "manifest.json"
    day_manifest.write_bytes(b'{"service_date":"2026-11-20","version":"13"}')
    month_dir = tmp_path / "stretch" / "v13" / "stm" / "months" / "2026-11-deadbeef"
    month_dir.mkdir(parents=True)
    month_manifest = month_dir / "manifest.json"
    month_manifest.write_bytes(b'{"month":"2026-11","version":"13"}')

    no_connect = replace(
        store, io=FakeStoreIO(forbid_connect="local record_through should not open DuckDB")
    )
    app = Engine(no_connect, concurrency=1, queue_size=0, queue_wait_ms=10)
    tick = 0.0
    monkeypatch.setattr("transit_engine.server.monotonic", lambda: tick)
    status, _, body = asyncio.run(http(app, "/cities"))
    assert status == 200
    payload = json.loads(body)
    stm = next(row for row in payload["providers"] if row["id"] == "stm")
    assert stm["record_through"] is not None
    assert list(stm["stretch_receipts"]["days"]) == ["2026-11-20"]
    assert list(stm["stretch_receipts"]["months"]) == ["2026-11"]
    first_revision = payload["record_receipts_revision"]
    first_day_digest = stm["stretch_receipts"]["days"]["2026-11-20"]

    day_manifest.write_bytes(b'{"service_date":"2026-11-20","version":"13","repaired":true}')
    tick = 30.0
    status, _, body = asyncio.run(http(app, "/cities"))
    assert status == 200
    refreshed = json.loads(body)
    stm_after = next(row for row in refreshed["providers"] if row["id"] == "stm")
    assert stm_after["stretch_receipts"]["days"]["2026-11-20"] != first_day_digest
    assert refreshed["record_receipts_revision"] != first_revision


def test_provider_declaration_caches_by_stat_isolates_mutations_and_invalidates_on_edit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    declarations = tmp_path / "declarations"
    declarations.mkdir()
    (declarations / "default-city.txt").write_text("alpha\n", encoding="utf-8")
    alpha_path = declarations / "alpha.yaml"
    alpha_path.write_text(
        "id: alpha\n"
        "stage: public\n"
        "timezone: America/Toronto\n"
        "labels:\n"
        "  en: {city: Alpha, operator: Alpha Transit}\n"
        "  fr: {city: Alpha, operator: Transport Alpha}\n"
        "overrides:\n"
        "  bounds: [-74.0, 45.0, -73.0, 46.0]\n"
        "feeds:\n"
        "  - family: vehicle_positions\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("ENGINE_PROVIDER_DECLARATIONS", str(declarations))

    real_load = yaml.load
    load_calls = 0

    def counting_load(*args: Any, **kwargs: Any) -> Any:
        nonlocal load_calls
        load_calls += 1
        return real_load(*args, **kwargs)

    monkeypatch.setattr(yaml, "load", counting_load)

    first, first_overrides = public_declaration("alpha")
    assert load_calls == 1
    assert first_overrides["bounds"] == [-74.0, 45.0, -73.0, 46.0]

    # Mutating returned dicts and nested lists never pollutes cached declarations.
    first["stage"] = "capturing"
    first_overrides["bounds"].append(99.0)
    first["feeds"].clear()

    second, second_overrides = public_declaration("alpha")
    assert load_calls == 1
    assert second["stage"] == "public"
    assert second_overrides["bounds"] == [-74.0, 45.0, -73.0, 46.0]
    assert len(second["feeds"]) == 1
    assert city_catalog()["providers"][0]["id"] == "alpha"
    assert load_calls == 1

    # Editing the YAML file changes (mtime_ns, size) and invalidates immediately.
    alpha_path.write_text(
        alpha_path.read_text(encoding="utf-8").replace("stage: public", "stage: capturing", 1),
        encoding="utf-8",
    )
    with pytest.raises(UnknownCity):
        public_declaration("alpha")
    assert load_calls == 2

    # Deleting the file returns empty / UnknownCity immediately.
    alpha_path.unlink()
    assert provider_declaration("alpha") == {}
    with pytest.raises(UnknownCity):
        public_declaration("alpha")


def test_declaration_files_are_parsed_only_by_the_declarations_seam() -> None:
    import re

    source = Path(__file__).resolve().parents[1] / "src" / "transit_engine"
    parsers = sorted(
        path.relative_to(source).as_posix()
        for path in source.rglob("*.py")
        if re.search(r"^\s*(?:import yaml|from yaml\b)", path.read_text(encoding="utf8"), re.M)
    )
    assert parsers == ["declarations.py"]


def test_declared_feed_helpers_skip_malformed_entries() -> None:
    from transit_engine.declarations import declared_families, declared_feeds

    declaration: dict[str, Any] = {
        "feeds": [
            {"family": "schedule"},
            "not a feed",
            {"family": "vehicle_positions", "endpoint": "rail"},
            {"family": 7},
        ]
    }
    assert [feed.get("family") for feed in declared_feeds(declaration)] == [
        "schedule",
        "vehicle_positions",
        7,
    ]
    assert declared_families(declaration) == {"schedule", "vehicle_positions"}
    assert declared_families({}) == frozenset()
    assert declared_feeds({"feeds": None}) == []
