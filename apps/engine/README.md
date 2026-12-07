# Transit engine

`apps/engine` answers historical Record questions with DuckDB over clean Parquet
tables and side files (`v12`/`v13` daily editions, `corridors/v1`, `search/v1`,
`maps/v1`, `stretch/v13`, and `vehicle_labels/v1`) for every enabled provider declared in
`apps/db/config/providers`.
Production serves from a Linux VM mirror behind `transit-engine-origin.yesid.dev`
with a Cloudflare Container fallback reading `s3://transit-clean` via DuckDB
`httpfs`.

Long-form measure specifications, methodology details, and hosting runbooks live
in Notion (see the repository root `AGENTS.md`). Dependency pins live in
`pyproject.toml`, `uv.lock`, and `package.json`; runtime defaults live in
`ops/linux/engine.env` and `wrangler.jsonc`.

## HTTP endpoints

| Route | Purpose |
| --- | --- |
| `GET /measure` | Single measure, family, or grouped series (`format=csv` optional) |
| `GET /ranking` | Worst-first line, stop, departure, segment, or vehicle ranking (`format=csv` optional) |
| `GET /schedule-diff` | Compare two dated published GTFS timetables for a city or line (`format=csv` optional) |
| `GET /fleet-supply` | Time-weighted concurrent vehicles in service vs. scheduled live-tracked trips (`format=csv` optional) |
| `GET /blocks` | GTFS `block_id` and `vehicle_id` shift explorer with mid-block swap traversal (`format=csv` optional) |
| `GET /data-health` | Per-day manifest and file integrity report over up to 400 days |
| `GET /missing-data` | Daily and weekly missing-data split (`bus_silent` vs. `feed_down`) and service hours covered (`format=csv` optional) |
| `GET /gps-integrity` | Objective vehicle GPS anomaly diagnostics (`null_island`, `out_of_bounds`, `teleport_jump`) on the heavy lane (`format=csv` optional) |
| `GET /feed-validation` | A city's published feed audit against the GTFS specifications, newest or by `date`; read from the mirror without a query |
| `GET /how-we-measure` | Bilingual measure method catalog |
| `GET /cities` | Configured providers, record receipts, and stretch receipts |
| `GET /search-index` | Latest schedule search index and recent tracked vehicle IDs |
| `GET /schedule-index` | Latest schedule map index |
| `GET /corridor-map` | Latest corridor map index |
| `GET /healthz` | Liveness check |

## Local development

Run commands from `apps/engine` using uv-managed Python:

```bash
uv sync --locked --managed-python
uv run --locked --managed-python transit-engine --root <clean-root> --port 8080
```

Set `ENGINE_S3_ENDPOINT`, `AWS_ACCESS_KEY_ID`, and `AWS_SECRET_ACCESS_KEY` (with
`--extra r2` synced) to read directly from R2 instead of a local mirror.

## Verification

```bash
uv run --locked --managed-python pytest
uv run --locked --managed-python ruff check src tests
uv run --locked --managed-python mypy
node --test test/*.test.ts
```

## Operational scripts

- `python -m transit_engine.sync_clean` syncs prefix-scoped clean tables,
  schedule indexes, stretch tables, and `vehicle_labels/v1` side files from
  `transit-clean` to the Linux mirror.
- `transit-engine-timing` and `transit-engine-burst` benchmark live or local
  queries against the running engine.
- `ops/linux/` holds the Linux systemd units, environment template, and update
  script; `worker.ts` and `upstream.ts` implement the Cloudflare Worker edge
  gateway and Container fallback.
