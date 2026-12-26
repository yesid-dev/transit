# transitstats.ca engine

`apps/engine` answers historical Record questions with DuckDB over the clean
Parquet tables and side files that `apps/db` writes, for every provider declared
in `apps/db/config/providers`. It serves from a Linux VM mirror behind
`transit-engine-origin.yesid.dev`, with a Cloudflare Container fallback reading
`s3://transit-clean` through DuckDB `httpfs`. The data proxy asks it for the
websites, and staging and production share it.

Measure methods and hosting runbooks live in the
[Architecture wiki](https://yesid-dev.notion.site/3663e8630690815b927dea4888252234?v=4093e8630690803dbdba000c6dfd9439).
Dependency pins live in `pyproject.toml`, `uv.lock` and `package.json`; runtime
settings live in `ops/linux/` (the VM) and `wrangler.jsonc` (the Container).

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
| `GET /schedule-map` | Route shapes and stops for the schedule map, optionally cut to named lines |
| `GET /corridor-map` | Latest corridor map index |
| `GET /healthz` | Liveness check |

## How questions are declared

- `question_catalogue.py` lists every public question once: parameters and their
  rules, lane, cache and warm-up policy. The server routes and parses from it, and
  the cities answer carries a capability statement built from it, which the data
  proxy reads before asking an older Engine.
- `answer_contract.py` declares the shape of each Record answer the web reads.
  Tests check real answers against it.
- `store.py` is the one interface for reading clean tables and side files, in each
  storage mode: local mirror, mirror with a cold fallback to object storage, or
  object storage alone.

After changing a question or an answer shape, rewrite the generated copies used by
the data proxy and the web app, then commit them. Tests fail while a copy is stale.

```bash
uv run --locked python -m transit_engine.question_catalogue
uv run --locked python -m transit_engine.answer_contract
```

## Local development

Run commands from `apps/engine` with uv-managed Python:

```bash
uv sync --locked --managed-python
uv run --locked --managed-python transit-engine
```

The Engine takes no arguments. It reads its settings from the environment:
`ENGINE_CLEAN_ROOT` (a local directory of clean tables, `./clean-days` by default)
and `ENGINE_PORT` (8080). To read R2 instead, sync with `--extra r2`, set
`ENGINE_CLEAN_ROOT` to an `s3://` URL, and set `ENGINE_S3_ENDPOINT`,
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

## Verification

```bash
uv run --locked --managed-python pytest
uv run --locked --managed-python ruff check src tests
uv run --locked --managed-python mypy
bun run check
bun run test
```

## Operational scripts

- `python -m transit_engine.sync_clean` copies clean tables, side files, stretch
  tables and feed audits from `transit-clean` to the Linux mirror.
- `transit-engine-timing` and `transit-engine-burst` benchmark a running Engine.
- `ops/linux/` holds the systemd units, environment file and release script;
  `worker.ts` and `upstream.ts` are the Cloudflare Worker that tries the VM and
  falls back to the Container.

## Releasing

Merging does not release the Engine. Both websites use it, so a release reaches
visitors at once: check old and new code against the same requests in each storage
mode first, and release the VM (`ops/linux/update-engine.sh`) and the backup
Container (the `deploy-engine` workflow) from the same commit. That workflow also
starts the backup, asks it a question and prints how long both took. The release script
also updates the Engine's systemd units that are already installed on the VM; a
new unit has to be installed by hand once.

The Engine serves only the networks its release declares `stage: public`, and the
website reads its city list from it, so a network opens with the Engine release.
Release the website, the data proxy, the live publishers and the clean days first.
Then check that `GET /v2/cities` reports the `answer_revision` that was compared.

`ENGINE_WARM_PREEMPT=1` lets a visitor question stop a running warm-up query. The VM
service unit turns it on; outside the unit it is off unless set.
