# Transit Data Proxy

`apps/data-proxy` (`transit-data-proxy`) is the Cloudflare Worker serving
`/v2/*` on `https://data.yesid.dev` for every enabled public transit provider
declared in `apps/db/config/providers`. It sits in front of the `transit-engine`
service binding,
clean storage (`transit-clean` in R2), the warmed `transit-question-answers` R2
cache, and the `QUESTION_LAST_GOOD` KV fallback. The web app (`transit1-web`)
also calls its `Questions` Worker entrypoint over a service binding.

## Endpoints

- **City catalog:** `GET /v2/cities` returns declared public cities, coverage,
  and each provider's `basemap_v2_url` (the absolute public PMTiles URL on
  `https://data.yesid.dev`, or `null` when the provider has no matching basemap
  declaration).
- **Live snapshots and arrivals:** `GET /v2/{city}/live` and
  `GET /v2/{city}/live-trips` serve the `live/v2` fleet and alert snapshots
  written to `transit-clean`. `GET /v2/{city}/live-arrivals?stops=S1,S2[&lines=L1][&limit=12]`
  merges upcoming arrivals across up to 10 stops with 5-second Edge caching and
  `CORS *` for e-ink displays, Home Assistant, and external add-ons.
- **Record questions and indexes:** `GET /v2/{city}/measure`,
  `GET /v2/{city}/ranking`, `GET /v2/{city}/data-health`,
  `GET /v2/{city}/missing-data`, `GET /v2/{city}/gps-integrity`,
  `GET /v2/{city}/schedule-diff`, `GET /v2/{city}/fleet-supply`,
  `GET /v2/{city}/blocks`, `GET /v2/{city}/feed-validation[?date=YYYY-MM-DD]`
  (the city's feeds checked against the GTFS specifications; `validation` is
  `null` until an audit is published), `GET /v2/how-we-measure`, and schedule, corridor,
  and search index routes proxy to `transit-engine` and cache settled responses
  in `transit-question-answers` (R2).
- **Open Data (Frozen DuckLake and Range-cached Parquet):**
  `GET /v2/open-data/catalog.json` serves the public manifest of cities, date
  coverage, table schemas, licences, live API templates, and starter SQL queries.
  `GET` and `HEAD /v2/open-data/catalog.ducklake` (plus immutable
  `/v2/open-data/snapshots/transit-{sha16}.ducklake`) and
  `/v2/open-data/files/{city}/{YYYY-MM-DD}/v{ver}/{table}.parquet` support HTTP
  byte-range requests (`206`/`416`), `CORS *`, and Cloudflare Edge caching for
  DuckDB 2.0 / DuckLake 1.1 clients and the in-browser DuckDB-WASM SQL Explorer.
- **Downloads:** `GET /v2/{city}/download` lists daily clean Parquet tables and
  licence attribution for one service date (`?date=YYYY-MM-DD`) or a full date
  range (`?from=YYYY-MM-DD&to=YYYY-MM-DD`, up to 400 days under one admission
  token). `GET` and `HEAD /v2/{city}/download/{date}/{file}` serve Parquet
  tables and README files as attachments from `transit-clean`.
- **Basemap API:** `GET` and `HEAD /v2/{city}/basemap/{file}.pmtiles` support
  byte ranges and conditional requests. The route serves PMTiles from clean
  storage and exposes `X-Transit-Source: clean` to browser clients. A missing
  object returns HTTP 404 with the proxy's standard empty body and no source
  header. A clean-storage failure or timeout before the first bytes returns an
  empty HTTP 503 with `Cache-Control: no-store` and `Retry-After: 30`.

## Legacy and compatibility routes

- Legacy public data URLs (`/v1/*`, `/data/v1/*`, `/api/v1/*`) return HTTP 410
  and point to Transit Downloads (`https://transit.yesid.dev/download`).
- Declared basemap bookmarks redirect with HTTP 308 to their current PMTiles
  URLs under `/v2/{city}/basemap/`.
- The brand site's exact `/api/v1/kpis` URL serves a live summary from the
  default city's v2 vehicle capture and schedule. Its 30-second Worker cache
  is rechecked for live age and feed health on every response.
