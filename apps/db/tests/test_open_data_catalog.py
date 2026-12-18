from __future__ import annotations

import http.server
import json
import re
import threading
from datetime import UTC, date, datetime
from hashlib import file_digest
from pathlib import Path

import duckdb

from transit_ops.clean_day import CLEANING_VERSION
from transit_ops.open_data_catalog import (
    OPEN_DATA_PREFIX,
    OPEN_DATA_TABLES,
    STARTER_QUERIES,
    publish_open_data_catalog,
)


def _write_clean_day_fixture(
    root: Path,
    provider: str,
    day: date,
    *,
    alerts_tracked: bool = True,
    source_date: str | None = None,
) -> None:
    day_dir = root / provider / day.isoformat() / f"v{CLEANING_VERSION}"
    day_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime(day.year, day.month, day.day, 13, 0, tzinfo=UTC)
    conn = duckdb.connect()
    files_meta: dict[str, dict[str, int | str]] = {}
    try:
        for spec in OPEN_DATA_TABLES:
            if spec.name == "alerts" and not alerts_tracked:
                continue
            col_defs = ", ".join(f'"{c}" {t}' for c, t, _ in spec.columns)
            conn.execute(f'CREATE OR REPLACE TABLE "{spec.name}" ({col_defs})')
            if spec.name == "trip_days":
                conn.execute(
                    'INSERT INTO "trip_days" VALUES '
                    "(?, ?, 'T1', '80', 0, ?, ?, 'ran', NULL, 'V1', true, ?, ?, "
                    "NULL, 3, 1, NULL, NULL, 'B1')",
                    [provider, day, CLEANING_VERSION, ts, ts, ts],
                )
            elif spec.name == "stop_events":
                conn.execute(
                    'INSERT INTO "stop_events" VALUES '
                    "(?, ?, 'T1', '80', 0, ?, 'S1', 1, ?, ?, ?, 45, 'vehicle_stopped', "
                    "'arrival', 'V1', NULL, true, 28800, 8, 4)",
                    [provider, day, CLEANING_VERSION, ts, ts, ts],
                )
            elif spec.name == "vehicle_positions":
                conn.execute(
                    'INSERT INTO "vehicle_positions" VALUES '
                    "(?, ?, 'V1', ?, ?, 1, ?, ?, ?, 'T1', '80', 'S1', 1, 2, NULL, NULL, "
                    "45.5017, -73.5673)",
                    [provider, CLEANING_VERSION, ts, ts, ts, ts, day],
                )
            elif spec.name == "alerts":
                conn.execute(
                    'INSERT INTO "alerts" VALUES '
                    "(?, ?, ?, 'A1', '1', ?, ?, 'Detour', 'Détour', NULL, NULL, "
                    "[{'start_utc': ?::TIMESTAMPTZ, 'end_utc': ?::TIMESTAMPTZ}], "
                    "['80'], ['S1'], 'CONSTRUCTION', 'DETOUR', 'i3_alerts')",
                    [provider, day, CLEANING_VERSION, ts, ts, ts, ts],
                )
            target = day_dir / spec.file_name
            conn.execute(f"COPY \"{spec.name}\" TO '{target.as_posix()}' (FORMAT PARQUET)")
            row_count = int(conn.execute(f'SELECT count(*) FROM "{spec.name}"').fetchone()[0])  # type: ignore[index]
            with target.open("rb") as handle:
                digest = file_digest(handle, "sha256").hexdigest()
            files_meta[spec.file_name] = {
                "sha256": digest,
                "byte_size": target.stat().st_size,
                "rows": row_count,
            }
    finally:
        conn.close()

    manifest: dict[str, object] = {
        "provider": provider,
        "service_date": day.isoformat(),
        "cleaning_version": CLEANING_VERSION,
        "schedule_sha256": "a" * 64,
        "built_at_utc": ts.isoformat(),
        "builder_git_commit": None,
        "files": files_meta,
    }
    if not alerts_tracked:
        manifest["alerts"] = "not_tracked"
    if source_date is not None:
        manifest["source_date"] = source_date
    (day_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")


class _RangeHandler(http.server.BaseHTTPRequestHandler):
    files_by_url: dict[str, bytes] = {}

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _payload(self) -> bytes | None:
        return self.files_by_url.get(self.path.split("?", 1)[0])

    def do_HEAD(self) -> None:
        data = self._payload()
        if data is None:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()

    def do_GET(self) -> None:
        data = self._payload()
        if data is None:
            self.send_error(404)
            return
        rng = self.headers.get("Range")
        if rng and rng.startswith("bytes="):
            start_s, end_s = rng[6:].split("-", 1)
            start = int(start_s) if start_s else 0
            end = min(int(end_s) if end_s else len(data) - 1, len(data) - 1)
            chunk = data[start : end + 1]
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
            self.send_header("Content-Length", str(len(chunk)))
            self.send_header("Accept-Ranges", "bytes")
            self.end_headers()
            self.wfile.write(chunk)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        self.wfile.write(data)


def test_starter_queries_use_plain_words_and_say_vehicle() -> None:
    prose = [
        starter[field][language]
        for starter in STARTER_QUERIES
        for field in ("title", "description")
        for language in ("en", "fr")
    ]
    banned = re.compile(r"\bbus(es)?\b|captur", re.IGNORECASE)
    assert not [sentence for sentence in prose if banned.search(sentence)]
    # A result's column names are read too.
    columns = [
        column
        for starter in STARTER_QUERIES
        for column in re.findall(r"\bAS (\w+)", starter["sql"], re.IGNORECASE)
    ]
    assert "vehicle_silent_pct" in columns
    assert not [column for column in columns if "bus" in column.lower()]


def test_table_descriptions_name_data_interruptions_in_plain_words() -> None:
    prose = [
        sentence
        for spec in OPEN_DATA_TABLES
        for sentence in (spec.description_en, spec.description_fr)
    ]
    # A capture time is a fact about the data; a "capture gap" is internal wording.
    jargon = re.compile(r"capture[- ]gap|lacune de capture|hors capture", re.IGNORECASE)
    assert not [sentence for sentence in prose if jargon.search(sentence)]


def test_frozen_ducklake_publishes_public_providers_and_attaches_over_http(
    tmp_path: Path,
) -> None:
    day = date(2026, 11, 25)
    _write_clean_day_fixture(tmp_path, "stm", day, alerts_tracked=True)
    _write_clean_day_fixture(tmp_path, "octranspo", day, alerts_tracked=False)
    _write_clean_day_fixture(tmp_path, "sto", day, alerts_tracked=True, source_date="2026-11-25")
    # Non-public provider directory must never appear in Frozen DuckLake or catalog.json.
    _write_clean_day_fixture(tmp_path, "private_city", day, alerts_tracked=True)

    served: dict[str, bytes] = {}

    class _BoundHandler(_RangeHandler):
        files_by_url = served

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _BoundHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base_url = f"http://127.0.0.1:{port}/v2/open-data"
        summary = publish_open_data_catalog(
            str(tmp_path),
            public_base_url=base_url,
        )
        from transit_ops.providers.registry import ProviderRegistry

        registry = ProviderRegistry.from_project_root()
        expected_public = [
            pid for pid in registry.list_provider_ids() if registry.get_public_config(pid).enabled
        ]
        assert summary["providers"] == len(expected_public)
        assert summary["days"] == 3
        # stm (8) + octranspo (7, no alerts) + sto (8) = 23 files
        assert summary["files"] == 23

        catalog_path = tmp_path / OPEN_DATA_PREFIX / "catalog.json"
        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
        assert catalog["ducklake"]["duckdb_min_version"] == "2.0.0"
        meta = duckdb.connect(str(tmp_path / OPEN_DATA_PREFIX / "transit.ducklake"), read_only=True)
        try:
            meta_row = meta.execute(
                "SELECT value FROM ducklake_metadata WHERE key = 'version'"
            ).fetchone()
        finally:
            meta.close()
        assert meta_row == ("1.1",)
        provider_ids = [item["id"] for item in catalog["providers"]]
        assert provider_ids == expected_public
        assert "private_city" not in provider_ids

        sto_meta = next(item for item in catalog["providers"] if item["id"] == "sto")
        assert sto_meta["licence"]["source_date_required"] is True
        assert "2026-11-25" in sto_meta["licence"]["attribution"]["en"]
        assert "2026-11-25" in sto_meta["licence"]["attribution"]["fr"]

        served["/v2/open-data/catalog.ducklake"] = (
            tmp_path / OPEN_DATA_PREFIX / "transit.ducklake"
        ).read_bytes()
        for provider_meta in catalog["providers"]:
            for day_meta in provider_meta["days"]:
                for file_meta in day_meta["files"].values():
                    rel_path = str(file_meta["path"])
                    served[f"/v2/open-data/files/{rel_path}"] = (
                        tmp_path / rel_path
                    ).read_bytes()

        # Verify a brand-new DuckDB client can attach the Frozen DuckLake purely over HTTP.
        client = duckdb.connect()
        try:
            client.execute("LOAD ducklake")
            try:
                client.execute("LOAD httpfs")
            except duckdb.Error:
                client.execute("INSTALL httpfs")
                client.execute("LOAD httpfs")
            client.execute(
                f"ATTACH 'ducklake:{base_url}/catalog.ducklake' AS transit (READ_ONLY)"
            )
            client.execute("USE transit")

            providers_in_trips = client.execute(
                "SELECT DISTINCT provider FROM trip_days ORDER BY provider"
            ).fetchall()
            assert providers_in_trips == [("octranspo",), ("stm",), ("sto",)]

            alerts_providers = client.execute(
                "SELECT DISTINCT provider FROM alerts ORDER BY provider"
            ).fetchall()
            assert alerts_providers == [("stm",), ("sto",)]

            # Every published starter query executes cleanly against the Frozen DuckLake.
            for starter in catalog["starter_queries"]:
                client.execute(starter["sql"]).fetchall()
        finally:
            client.close()
    finally:
        server.shutdown()
        server.server_close()


def test_frozen_ducklake_excludes_public_no_redistribution_providers(tmp_path: Path) -> None:
    from transit_ops.ingestion.storage import LocalBronzeStorage
    from transit_ops.open_data_catalog import build_frozen_ducklake, discover_public_clean_days
    from transit_ops.providers.declaration import Declaration

    day = date(2026, 11, 25)
    _write_clean_day_fixture(tmp_path, "stm", day, alerts_tracked=True)
    _write_clean_day_fixture(tmp_path, "unlicensed_city", day, alerts_tracked=False)

    providers_dir = Path(__file__).parents[1] / "config" / "providers"
    from transit_ops.providers.declaration import load_declaration

    stm_decl = load_declaration(providers_dir / "stm.yaml")
    no_redist_decl = Declaration.model_validate(
        {
            "declaration": 2,
            "id": "unlicensed_city",
            "name": "Unlicensed City Transit",
            "labels": {
                "en": {"city": "Unlicensed City", "operator": "Unlicensed City Transit"},
                "fr": {
                    "city": "Ville sans licence",
                    "operator": "Transport sans licence",
                    "city_of": "de Ville sans licence",
                },
            },
            "timezone": "America/Toronto",
            "default_locale": "en",
            "feed_languages": ["en"],
            "stage": "public",
            "capture_enabled": True,
            "licence": {
                "name": "No published open-data licence",
                "terms_url": "https://example.org/transit",
                "review": "no_redistribution",
            },
            "attribution": {
                "en": "Public feed from Unlicensed City Transit.",
                "fr": "Flux public de Transport sans licence.",
            },
            "reading_population": "vehicle_evidence",
            "feeds": [{"family": "schedule", "url": "https://example.org/gtfs.zip"}],
            "map": {
                "basemap_url": "/data/v1/unlicensed_city/static/basemap/unlicensed_city.pmtiles",
                "basemap_bounds": [-80.0, 44.0, -79.0, 45.0],
                "posters_url": "/map/basemap-unlicensed_city-posters.json",
            },
            "overrides": {"bounds": [-79.9, 44.1, -79.1, 44.9]},
        }
    )

    storage = LocalBronzeStorage(storage_backend="local", root=tmp_path)
    discovered = discover_public_clean_days(
        storage,
        "",
        providers=[("stm", stm_decl), ("unlicensed_city", no_redist_decl)],
    )
    assert [item.provider_id for item in discovered] == ["stm"]

    built = build_frozen_ducklake(
        discovered,
        tmp_path / "out",
        clean_location=str(tmp_path),
    )
    assert [item["id"] for item in built.catalog_json["providers"]] == ["stm"]
