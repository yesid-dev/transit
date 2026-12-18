"""Build and publish Transit's read-only Frozen DuckLake catalog and open-data metadata."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import duckdb

from transit_ops.clean_day import CLEANING_VERSION
from transit_ops.clean_day_output import (
    FEED_POLLS,
    PREDICTION_SAMPLES,
    SCHEDULED_STOP_TIMES,
    SEGMENT_RUNS,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_ops.ingestion.storage import BronzeStorage, LocalBronzeStorage, storage_for_location
from transit_ops.lake.objects import builder_git_commit, file_sha256_and_size, put_create_only
from transit_ops.lake.table_schema import TableSchema
from transit_ops.providers.declaration import Declaration, load_declaration
from transit_ops.providers.registry import ProviderRegistry

OPEN_DATA_FORMAT_VERSION = 1
OPEN_DATA_PREFIX = "open-data/v1"
DEFAULT_PUBLIC_BASE_URL = "https://data.yesid.dev/v2/open-data"
DUCKDB_MIN_VERSION = "2.0.0"

_DAY_MANIFEST_RE = re.compile(r"^([0-9]{4}-[0-9]{2}-[0-9]{2})/v([1-9][0-9]*)/manifest\.json$")

_ALERTS_COLUMNS: tuple[tuple[str, str, bool], ...] = (
    ("provider", "VARCHAR", True),
    ("service_date", "DATE", True),
    ("cleaning_version", "VARCHAR", True),
    ("alert_id", "VARCHAR", True),
    ("version", "VARCHAR", True),
    ("first_seen_at_utc", "TIMESTAMPTZ", True),
    ("last_seen_at_utc", "TIMESTAMPTZ", True),
    ("header_en", "VARCHAR", False),
    ("header_fr", "VARCHAR", False),
    ("description_en", "VARCHAR", False),
    ("description_fr", "VARCHAR", False),
    ("active_periods", "STRUCT(start_utc TIMESTAMPTZ, end_utc TIMESTAMPTZ)[]", True),
    ("route_ids", "VARCHAR[]", True),
    ("stop_ids", "VARCHAR[]", True),
    ("cause", "VARCHAR", False),
    ("effect", "VARCHAR", False),
    ("source", "VARCHAR", True),
)
_ALERTS_PRIMARY_KEY: tuple[str, ...] = (
    "provider",
    "service_date",
    "alert_id",
    "version",
    "source",
)


@dataclass(frozen=True)
class TableCatalogSpec:
    name: str
    file_name: str
    description_en: str
    description_fr: str
    primary_key: tuple[str, ...]
    columns: tuple[tuple[str, str, bool], ...]

    def create_table_sql(self, catalog_alias: str) -> str:
        col_defs = ", ".join(
            f'"{col}" {dtype}' for col, dtype, _not_null in self.columns
        )
        return f'CREATE TABLE "{catalog_alias}"."{self.name}" ({col_defs})'

    def metadata_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "file": self.file_name,
            "primary_key": list(self.primary_key),
            "description": {"en": self.description_en, "fr": self.description_fr},
            "columns": [
                {"name": name, "type": dtype, "nullable": not not_null}
                for name, dtype, not_null in self.columns
            ],
        }


def _spec_from_schema(
    name: str, schema: TableSchema, description_en: str, description_fr: str
) -> TableCatalogSpec:
    duck_types = schema.duckdb_types()
    columns = tuple((col.name, duck_types[col.name], col.not_null) for col in schema.columns)
    return TableCatalogSpec(
        name=name,
        file_name=f"{name}.parquet",
        description_en=description_en,
        description_fr=description_fr,
        primary_key=schema.primary_key,
        columns=columns,
    )


OPEN_DATA_TABLES: tuple[TableCatalogSpec, ...] = (
    _spec_from_schema(
        "stop_events",
        STOP_EVENTS,
        "One row per scheduled stop arrival or departure with observed time, delay, "
        "timing basis, and exclusions for data interruptions.",
        "Une ligne par passage prévu à un arrêt avec l'heure observée, le retard, "
        "la source de mesure et les exclusions pour interruption de la réception.",
    ),
    _spec_from_schema(
        "trip_days",
        TRIP_DAYS,
        "One row per scheduled or added trip on a service date with delivery state, "
        "assigned vehicle, block ID, and cancellation notice time.",
        "Une ligne par trajet prévu ou ajouté pour une date de service avec l'état "
        "de réalisation, le véhicule, le bloc et l'heure d'avis d'annulation.",
    ),
    _spec_from_schema(
        "scheduled_stop_times",
        SCHEDULED_STOP_TIMES,
        "Published GTFS timetable stop times for each service date and schedule edition.",
        "Horaires GTFS publiés aux arrêts pour chaque date de service et édition d'horaire.",
    ),
    _spec_from_schema(
        "vehicle_positions",
        VEHICLE_POSITIONS,
        "Compressed vehicle GPS intervals with coordinates, trip/route assignment, "
        "occupancy fields, and observation timestamps.",
        "Intervalles compressés de positions GPS des véhicules avec coordonnées, "
        "affectation de trajet et ligne, occupation et horodatages.",
    ),
    _spec_from_schema(
        "feed_polls",
        FEED_POLLS,
        "Realtime feed poll attempts with capture time, feed publication timestamp, "
        "result status, payload size, and entity count.",
        "Collectes des flux temps réel avec heure de capture, horodatage de publication, "
        "statut du résultat, taille et nombre d'entités.",
    ),
    TableCatalogSpec(
        name="alerts",
        file_name="alerts.parquet",
        description_en=(
            "Service alert versions with active periods, affected routes and stops, "
            "cause, effect, and bilingual agency text."
        ),
        description_fr=(
            "Versions des avis de service avec périodes actives, lignes et arrêts touchés, "
            "cause, effet et texte bilingue de la société de transport."
        ),
        primary_key=_ALERTS_PRIMARY_KEY,
        columns=_ALERTS_COLUMNS,
    ),
    _spec_from_schema(
        "prediction_samples",
        PREDICTION_SAMPLES,
        "Arrival prediction accuracy samples at fixed lead horizons (1 to 30 minutes) "
        "compared against observed stop times.",
        "Échantillons d'erreur de prévision d'arrivée à horizons fixes (1 à 30 minutes) "
        "comparés aux passages observés.",
    ),
    _spec_from_schema(
        "segment_runs",
        SEGMENT_RUNS,
        "Observed vs. scheduled running times between consecutive stops along a trip.",
        "Temps de parcours observés et prévus entre arrêts consécutifs d'un trajet.",
    ),
)

_TABLE_BY_FILE: dict[str, TableCatalogSpec] = {
    spec.file_name: spec for spec in OPEN_DATA_TABLES
}

STARTER_QUERIES: tuple[dict[str, Any], ...] = (
    {
        "id": "daily_on_time_and_missing",
        "title": {
            "en": "Daily on-time share vs. silent vehicles and feed gaps",
            "fr": "Part à l'heure quotidienne, véhicules silencieux et pannes de flux",
        },
        "description": {
            "en": (
                "Compare observed on-time arrivals (-1 to +5 min) against stops where "
                "the vehicle reported nothing or no usable feed was received."
            ),
            "fr": (
                "Comparer les passages à l'heure (-1 à +5 min) aux arrêts sans signal "
                "du véhicule ou sans flux utilisable."
            ),
        },
        "sql": (
            "SELECT\n"
            "  provider,\n"
            "  service_date,\n"
            "  count(*) FILTER (\n"
            "    trip_exclusion_reason IS NULL OR trip_exclusion_reason = 'capture_gap'\n"
            "  ) AS scheduled_stops,\n"
            "  round(100.0 * count(*) FILTER (\n"
            "    delay_seconds BETWEEN -60 AND 300 AND trip_exclusion_reason IS NULL\n"
            "  ) / nullif(count(*) FILTER (\n"
            "    delay_seconds IS NOT NULL AND trip_exclusion_reason IS NULL\n"
            "  ), 0), 1) AS on_time_pct,\n"
            "  round(100.0 * count(*) FILTER (\n"
            "    delay_seconds IS NULL AND trip_exclusion_reason IS NULL\n"
            "  ) / nullif(count(*) FILTER (\n"
            "    trip_exclusion_reason IS NULL OR trip_exclusion_reason = 'capture_gap'\n"
            "  ), 0), 1) AS vehicle_silent_pct,\n"
            "  round(100.0 * count(*) FILTER (\n"
            "    trip_exclusion_reason = 'capture_gap'\n"
            "  ) / nullif(count(*) FILTER (\n"
            "    trip_exclusion_reason IS NULL OR trip_exclusion_reason = 'capture_gap'\n"
            "  ), 0), 1) AS feed_down_pct\n"
            "FROM stop_events\n"
            "GROUP BY provider, service_date\n"
            "ORDER BY service_date DESC, provider\n"
            "LIMIT 30;"
        ),
    },
    {
        "id": "worst_lines_by_late_share",
        "title": {
            "en": "Lines with the highest late-arrival share",
            "fr": "Lignes avec la plus forte part de retards",
        },
        "description": {
            "en": "Rank routes with at least 500 observed stop arrivals by share > 5 min late.",
            "fr": (
                "Classer les lignes ayant au moins 500 passages observés selon la part "
                "en retard (> 5 min)."
            ),
        },
        "sql": (
            "SELECT\n"
            "  provider,\n"
            "  route_id,\n"
            "  count(*) FILTER (delay_seconds IS NOT NULL) AS observed_stops,\n"
            "  round(100.0 * count(*) FILTER (delay_seconds > 300)\n"
            "    / nullif(count(*) FILTER (delay_seconds IS NOT NULL), 0), 1) AS late_pct,\n"
            "  round(median(delay_seconds) / 60.0, 1) AS median_delay_min\n"
            "FROM stop_events\n"
            "WHERE trip_exclusion_reason IS NULL\n"
            "GROUP BY provider, route_id\n"
            "HAVING observed_stops >= 500\n"
            "ORDER BY late_pct DESC\n"
            "LIMIT 25;"
        ),
    },
    {
        "id": "trip_delivery_states",
        "title": {
            "en": "Scheduled trip outcomes by agency",
            "fr": "État des trajets prévus par société de transport",
        },
        "description": {
            "en": (
                "Break down ran, cancelled, missing and unconfirmed trips, and trips "
                "affected by data interruptions."
            ),
            "fr": (
                "Ventiler les trajets effectués, annulés, manquants, non confirmés "
                "et ceux touchés par une interruption de la réception."
            ),
        },
        "sql": (
            "SELECT\n"
            "  provider,\n"
            "  state,\n"
            "  coalesce(state_reason, '') AS reason,\n"
            "  count(*) AS trips\n"
            "FROM trip_days\n"
            "WHERE scheduled_start_utc IS NOT NULL AND route_has_live_data\n"
            "GROUP BY provider, state, reason\n"
            "ORDER BY provider, trips DESC;"
        ),
    },
    {
        "id": "gps_null_island_check",
        "title": {
            "en": "Check vehicle GPS anomalies near (0, 0)",
            "fr": "Vérifier les positions GPS près de (0, 0)",
        },
        "description": {
            "en": "Inspect null-island GPS coordinates published in live vehicle feeds.",
            "fr": "Repérer les coordonnées (0, 0) publiées dans les flux de positions en direct.",
        },
        "sql": (
            "SELECT\n"
            "  provider,\n"
            "  service_date,\n"
            "  count(*) AS total_positions,\n"
            "  count(*) FILTER (\n"
            "    abs(latitude) < 0.01 AND abs(longitude) < 0.01\n"
            "  ) AS null_island_positions\n"
            "FROM vehicle_positions\n"
            "GROUP BY provider, service_date\n"
            "HAVING null_island_positions > 0\n"
            "ORDER BY service_date DESC\n"
            "LIMIT 30;"
        ),
    },
)


@dataclass(frozen=True)
class DiscoveredFile:
    provider: str
    service_date: str
    cleaning_version: str
    table: str
    file_name: str
    relative_key: str
    sha256: str
    byte_size: int
    rows: int


@dataclass(frozen=True)
class DiscoveredDay:
    provider: str
    service_date: str
    cleaning_version: str
    source_date: str | None
    alerts_tracked: bool
    files: dict[str, DiscoveredFile]


@dataclass(frozen=True)
class DiscoveredProvider:
    provider_id: str
    declaration: Declaration
    days: tuple[DiscoveredDay, ...]


@dataclass(frozen=True)
class CatalogBuildResult:
    ducklake_path: Path
    ducklake_sha256: str
    ducklake_bytes: int
    catalog_json: dict[str, Any]
    total_files: int
    total_days: int


def _redistributable(declaration: Declaration) -> bool:
    return (
        declaration.stage == "public"
        and declaration.licence.review == "accepted"
        and declaration.download_licence is not None
    )


def _public_declarations(project_root: Path) -> list[tuple[str, Declaration]]:
    registry = ProviderRegistry.from_project_root(project_root=project_root)
    providers_dir = project_root / "config" / "providers"
    result: list[tuple[str, Declaration]] = []
    for provider_id in sorted(registry.list_active_provider_ids()):
        if not registry.get_public_config(provider_id).enabled:
            continue
        yaml_path = providers_dir / f"{provider_id}.yaml"
        if not yaml_path.is_file():
            continue
        declaration = load_declaration(yaml_path)
        if not _redistributable(declaration):
            continue
        result.append((provider_id, declaration))
    return result


def discover_public_clean_days(
    storage: BronzeStorage,
    prefix: str,
    *,
    cleaning_version: str = CLEANING_VERSION,
    project_root: Path | None = None,
    providers: Sequence[tuple[str, Declaration]] | None = None,
) -> list[DiscoveredProvider]:
    """Discover all complete measured clean days for redistributable public providers only."""
    root = project_root or Path(__file__).resolve().parents[2]
    candidates = list(providers) if providers is not None else _public_declarations(root)
    public = [
        (provider_id, declaration)
        for provider_id, declaration in candidates
        if _redistributable(declaration)
    ]
    discovered: list[DiscoveredProvider] = []

    for provider_id, declaration in public:
        provider_prefix = f"{prefix}{provider_id}/"
        days_list: list[DiscoveredDay] = []
        for key in sorted(storage.list_keys(provider_prefix)):
            rel = key.removeprefix(provider_prefix)
            match = _DAY_MANIFEST_RE.fullmatch(rel)
            if match is None:
                continue
            day_iso, version = match.group(1), match.group(2)
            if version != cleaning_version:
                continue
            try:
                date.fromisoformat(day_iso)
                manifest = json.loads(storage.read_bytes(key))
            except (ValueError, json.JSONDecodeError, OSError):
                continue
            if not isinstance(manifest, dict):
                continue
            if manifest.get("provider") != provider_id or manifest.get("service_date") != day_iso:
                continue
            if str(manifest.get("cleaning_version")) != cleaning_version:
                continue
            files_raw = manifest.get("files")
            if not isinstance(files_raw, dict) or not files_raw:
                continue

            alerts_tracked = manifest.get("alerts") != "not_tracked"
            day_files: dict[str, DiscoveredFile] = {}
            valid = True
            for file_name, spec in _TABLE_BY_FILE.items():
                if spec.name == "alerts" and not alerts_tracked:
                    continue
                meta = files_raw.get(file_name)
                if not isinstance(meta, dict):
                    valid = False
                    break
                sha = meta.get("sha256")
                size = meta.get("byte_size")
                rows = meta.get("rows")
                if (
                    not isinstance(sha, str)
                    or not isinstance(size, int)
                    or isinstance(size, bool)
                    or not isinstance(rows, int)
                    or isinstance(rows, bool)
                ):
                    valid = False
                    break
                rel_key = f"{provider_id}/{day_iso}/v{cleaning_version}/{file_name}"
                day_files[spec.name] = DiscoveredFile(
                    provider=provider_id,
                    service_date=day_iso,
                    cleaning_version=cleaning_version,
                    table=spec.name,
                    file_name=file_name,
                    relative_key=rel_key,
                    sha256=sha,
                    byte_size=size,
                    rows=rows,
                )
            if not valid:
                continue
            raw_source_date = manifest.get("source_date")
            src_date = raw_source_date if isinstance(raw_source_date, str) else None
            days_list.append(
                DiscoveredDay(
                    provider=provider_id,
                    service_date=day_iso,
                    cleaning_version=cleaning_version,
                    source_date=src_date,
                    alerts_tracked=alerts_tracked,
                    files=day_files,
                )
            )
        discovered.append(
            DiscoveredProvider(
                provider_id=provider_id,
                declaration=declaration,
                days=tuple(sorted(days_list, key=lambda item: item.service_date)),
            )
        )
    return discovered


def _load_ducklake_extension(conn: duckdb.DuckDBPyConnection) -> None:
    try:
        conn.execute("LOAD ducklake")
    except duckdb.Error:
        conn.execute("INSTALL ducklake")
        conn.execute("LOAD ducklake")


def _configure_s3_for_duckdb(
    conn: duckdb.DuckDBPyConnection, bucket: str, *, env: Mapping[str, str] | None = None
) -> None:
    environ = env if env is not None else os.environ
    try:
        conn.execute("LOAD httpfs")
    except duckdb.Error:
        conn.execute("INSTALL httpfs")
        conn.execute("LOAD httpfs")
    endpoint = (
        environ.get("CLEAN_SOURCE_S3_ENDPOINT")
        or environ.get("CLEAN_READ_S3_ENDPOINT")
        or environ.get("TRANSIT_R2_ENDPOINT")
        or environ.get("S3_ENDPOINT_URL")
        or environ.get("R2_ENDPOINT")
        or ""
    ).strip()
    key_id = (
        environ.get("CLEAN_SOURCE_S3_ACCESS_KEY_ID")
        or environ.get("CLEAN_READ_S3_ACCESS_KEY_ID")
        or environ.get("TRANSIT_R2_READ_ACCESS_KEY_ID")
        or environ.get("AWS_ACCESS_KEY_ID")
        or ""
    ).strip()
    secret = (
        environ.get("CLEAN_SOURCE_S3_SECRET_ACCESS_KEY")
        or environ.get("CLEAN_READ_S3_SECRET_ACCESS_KEY")
        or environ.get("TRANSIT_R2_READ_SECRET_ACCESS_KEY")
        or environ.get("AWS_SECRET_ACCESS_KEY")
        or ""
    ).strip()
    if endpoint.startswith("https://"):
        endpoint = endpoint.removeprefix("https://")
    elif endpoint.startswith("http://"):
        endpoint = endpoint.removeprefix("http://")
    endpoint = endpoint.rstrip("/")
    if not (endpoint and key_id and secret):
        raise RuntimeError(
            "S3/R2 credentials and endpoint are required to read remote Parquet footers"
        )
    conn.execute(
        """
        CREATE SECRET open_data_clean (
            TYPE s3,
            KEY_ID ?,
            SECRET ?,
            ENDPOINT ?,
            REGION 'auto',
            URL_STYLE 'path',
            USE_SSL true,
            SCOPE ?
        )
        """,
        [key_id, secret, endpoint, f"s3://{bucket}/"],
    )


def _licence_payload(
    declaration: Declaration, latest_source_date: str | None
) -> dict[str, Any] | None:
    lic = declaration.download_licence
    if lic is None:
        return None
    date_label = latest_source_date or "unknown"
    return {
        "checked_on": (
            lic.checked_on.isoformat()
            if isinstance(lic.checked_on, date)
            else str(lic.checked_on)
        ),
        "source_date_required": lic.source_date_required,
        "latest_source_date": latest_source_date,
        "name": {"en": lic.name.en, "fr": lic.name.fr},
        "attribution": {
            "en": lic.attribution.en.replace("{source_date}", date_label),
            "fr": lic.attribution.fr.replace("{source_date}", date_label),
        },
        "url": {"en": str(lic.url.en), "fr": str(lic.url.fr)},
        "limits": {"en": lic.limits.en, "fr": lic.limits.fr},
        "non_endorsement": {"en": lic.non_endorsement.en, "fr": lic.non_endorsement.fr},
    }


def _sql_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def build_frozen_ducklake(
    providers: Sequence[DiscoveredProvider],
    output_dir: Path,
    *,
    clean_location: str,
    local_mirror: Path | None = None,
    public_base_url: str = DEFAULT_PUBLIC_BASE_URL,
    cleaning_version: str = CLEANING_VERSION,
) -> CatalogBuildResult:
    """Build a standalone read-only Frozen DuckLake catalog and companion catalog.json."""
    output_dir.mkdir(parents=True, exist_ok=True)
    catalog_path = output_dir / "transit.ducklake"
    if catalog_path.exists():
        catalog_path.unlink()

    base_url = public_base_url.rstrip("/")
    files_base_url = f"{base_url}/files/"
    is_s3 = clean_location.startswith("s3://") and local_mirror is None

    if local_mirror is not None:
        source_prefix = local_mirror.resolve().as_posix().rstrip("/")
    elif is_s3:
        source_prefix = clean_location.rstrip("/")
    else:
        source_prefix = Path(clean_location).resolve().as_posix().rstrip("/")

    conn = duckdb.connect()
    total_files = 0
    path_rewrites: list[tuple[str, str]] = []
    try:
        _load_ducklake_extension(conn)
        if is_s3:
            bucket = clean_location.removeprefix("s3://").split("/", 1)[0]
            _configure_s3_for_duckdb(conn, bucket)

        conn.execute(
            f"ATTACH {_sql_quote('ducklake:' + catalog_path.as_posix())} AS lake "
            f"(DATA_PATH {_sql_quote(source_prefix + '/')})"
        )
        for spec in OPEN_DATA_TABLES:
            conn.execute(spec.create_table_sql("lake"))

        for provider in providers:
            for day in provider.days:
                for spec in OPEN_DATA_TABLES:
                    file_entry = day.files.get(spec.name)
                    if file_entry is None:
                        continue
                    source_uri = f"{source_prefix}/{file_entry.relative_key}"
                    if local_mirror is not None and not Path(source_uri).is_file():
                        continue
                    conn.execute(
                        f"CALL ducklake_add_data_files('lake', {_sql_quote(spec.name)}, "
                        f"{_sql_quote(source_uri)})"
                    )
                    path_rewrites.append((source_uri, file_entry.relative_key))
                    total_files += 1
        conn.execute("DETACH lake")
    finally:
        conn.close()

    # Freeze metadata paths to clean relative HTTPS paths served by data.yesid.dev.
    meta_conn = duckdb.connect(str(catalog_path))
    try:
        meta_conn.execute(
            "UPDATE ducklake_metadata SET value = ? WHERE key = 'data_path'",
            [files_base_url],
        )
        meta_conn.execute("UPDATE ducklake_schema SET path = '', path_is_relative = true")
        meta_conn.execute("UPDATE ducklake_table SET path = '', path_is_relative = true")
        if path_rewrites:
            meta_conn.executemany(
                "UPDATE ducklake_data_file SET path = ?, path_is_relative = true WHERE path = ?",
                [(rel_key, src_uri) for src_uri, rel_key in path_rewrites],
            )
        # Verify no local or s3:// build path leaked into the frozen catalog.
        leaked = meta_conn.execute(
            "SELECT count(*) FROM ducklake_data_file WHERE NOT path_is_relative"
        ).fetchone()
        if leaked is not None and int(leaked[0]) > 0:
            raise RuntimeError("Frozen DuckLake catalog contains non-relative data file paths")
        meta_conn.execute("CHECKPOINT")
    finally:
        meta_conn.close()

    wal_path = Path(f"{catalog_path}.wal")
    if wal_path.exists():
        wal_path.unlink()

    ducklake_sha, ducklake_bytes = file_sha256_and_size(catalog_path)
    snapshot_name = f"transit-{ducklake_sha[:16]}.ducklake"
    ducklake_url = f"{base_url}/catalog.ducklake"
    snapshot_url = f"{base_url}/snapshots/{snapshot_name}"

    providers_meta: list[dict[str, Any]] = []
    total_days = 0
    for provider in providers:
        days = provider.days
        total_days += len(days)
        dates = [item.service_date for item in days]
        latest_source = max((item.source_date for item in days if item.source_date), default=None)
        total_bytes = sum(f.byte_size for d in days for f in d.files.values())
        total_rows = sum(f.rows for d in days for f in d.files.values())
        alerts_tracked = any(d.alerts_tracked for d in days)
        decl = provider.declaration
        providers_meta.append(
            {
                "id": provider.provider_id,
                "name": decl.name,
                "timezone": decl.timezone,
                "labels": {
                    lang: {"city": label.city, "operator": label.operator}
                    for lang, label in decl.labels.items()
                },
                "record_from": dates[0] if dates else None,
                "record_through": dates[-1] if dates else None,
                "days_measured": len(days),
                "latest_source_date": latest_source,
                "alerts_tracked": alerts_tracked,
                "total_bytes": total_bytes,
                "total_rows": total_rows,
                "licence": _licence_payload(decl, latest_source),
                "days": [
                    {
                        "service_date": d.service_date,
                        **({"source_date": d.source_date} if d.source_date else {}),
                        "alerts_tracked": d.alerts_tracked,
                        "files": {
                            name: {
                                "rows": info.rows,
                                "byte_size": info.byte_size,
                                "sha256": info.sha256,
                                "path": info.relative_key,
                            }
                            for name, info in sorted(d.files.items())
                        },
                    }
                    for d in days
                ],
            }
        )

    catalog_json: dict[str, Any] = {
        "format_version": OPEN_DATA_FORMAT_VERSION,
        "generated_at_utc": datetime.now(UTC).isoformat(),
        "cleaning_version": cleaning_version,
        "builder_git_commit": builder_git_commit(),
        "ducklake": {
            "url": ducklake_url,
            "snapshot_url": snapshot_url,
            "sha256": ducklake_sha,
            "byte_size": ducklake_bytes,
            "duckdb_min_version": DUCKDB_MIN_VERSION,
            "attach_sql": (
                "INSTALL ducklake; LOAD ducklake;\n"
                f"ATTACH 'ducklake:{ducklake_url}' AS transit (READ_ONLY);"
            ),
        },
        "files_base_url": files_base_url,
        "live_api": {
            "snapshot_url_template": "https://data.yesid.dev/v2/{city}/live",
            "trips_url_template": "https://data.yesid.dev/v2/{city}/live-trips?stop={stop_id}",
            "arrivals_url_template": (
                "https://data.yesid.dev/v2/{city}/live-arrivals?stops={stop_ids}&limit=10"
            ),
        },
        "summary": {
            "providers": len(providers_meta),
            "days": total_days,
            "files": total_files,
            "total_bytes": sum(item["total_bytes"] for item in providers_meta),
        },
        "providers": providers_meta,
        "tables": [spec.metadata_dict() for spec in OPEN_DATA_TABLES],
        "starter_queries": list(STARTER_QUERIES),
    }
    return CatalogBuildResult(
        ducklake_path=catalog_path,
        ducklake_sha256=ducklake_sha,
        ducklake_bytes=ducklake_bytes,
        catalog_json=catalog_json,
        total_files=total_files,
        total_days=total_days,
    )


def publish_open_data_catalog(
    clean_location: str,
    dest_location: str | None = None,
    *,
    cleaning_version: str = CLEANING_VERSION,
    public_base_url: str = DEFAULT_PUBLIC_BASE_URL,
    local_mirror: Path | None = None,
    project_root: Path | None = None,
) -> dict[str, Any]:
    """Discover public clean days, build Frozen DuckLake + catalog.json, and publish."""
    clean_storage, clean_prefix = storage_for_location(clean_location, "SOURCE")
    dest_storage, dest_prefix = (
        storage_for_location(dest_location, "DEST")
        if dest_location is not None
        else storage_for_location(clean_location, "DEST")
    )

    if local_mirror is not None:
        mirror_storage: BronzeStorage = LocalBronzeStorage(
            storage_backend="local", root=local_mirror
        )
        providers = discover_public_clean_days(
            mirror_storage,
            "",
            cleaning_version=cleaning_version,
            project_root=project_root,
        )
    else:
        providers = discover_public_clean_days(
            clean_storage,
            clean_prefix,
            cleaning_version=cleaning_version,
            project_root=project_root,
        )

    dest_storage.ensure_ready()
    with TemporaryDirectory(prefix="open-data-catalog-") as temporary:
        built = build_frozen_ducklake(
            providers,
            Path(temporary),
            clean_location=clean_location,
            local_mirror=local_mirror,
            public_base_url=public_base_url,
            cleaning_version=cleaning_version,
        )
        snapshot_key = (
            f"{dest_prefix}{OPEN_DATA_PREFIX}/snapshots/"
            f"transit-{built.ducklake_sha256[:16]}.ducklake"
        )
        latest_key = f"{dest_prefix}{OPEN_DATA_PREFIX}/transit.ducklake"
        catalog_key = f"{dest_prefix}{OPEN_DATA_PREFIX}/catalog.json"

        ducklake_bytes = built.ducklake_path.read_bytes()
        put_create_only(
            dest_storage,
            built.ducklake_path,
            snapshot_key,
            expected=(built.ducklake_sha256, built.ducklake_bytes),
        )
        dest_storage.put_overwrite(
            latest_key,
            ducklake_bytes,
            content_type="application/octet-stream",
        )
        catalog_bytes = (
            json.dumps(built.catalog_json, indent=2, ensure_ascii=False) + "\n"
        ).encode("utf-8")
        dest_storage.put_overwrite(
            catalog_key,
            catalog_bytes,
            content_type="application/json",
        )
        return {
            "snapshot_key": snapshot_key,
            "latest_key": latest_key,
            "catalog_key": catalog_key,
            "ducklake_sha256": built.ducklake_sha256,
            "ducklake_bytes": built.ducklake_bytes,
            "providers": len(providers),
            "days": built.total_days,
            "files": built.total_files,
        }
