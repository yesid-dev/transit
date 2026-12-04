# Transit Data Proxy

`apps/data-proxy` (`transit-data-proxy`) is the Cloudflare Worker serving
`/v2/*` on `https://data.yesid.dev` for Montréal (`stm`), Ottawa (`octranspo`),
and Gatineau (`sto`). It sits in front of the `transit-engine` service binding,
clean storage (`transit-clean` in R2), the warmed `transit-question-answers` R2
cache, and the `QUESTION_LAST_GOOD` KV fallback. The web app (`transit1-web`)
also calls its `Questions` Worker entrypoint over a service binding.

## Endpoints

- **City catalog:** `GET /v2/cities` returns declared public cities, coverage,
  and each provider's `basemap_v2_url` (the absolute public PMTiles URL on
  `https://data.yesid.dev`, or `null` when the provider has no matching basemap
  declaration).
- **Live snapshots:** `GET /v2/{city}/live` and `GET /v2/{city}/live-trips`
  serve the `live/v2` fleet and alert snapshots written to `transit-clean`.
- **Record questions and indexes:** `GET /v2/measure`, `GET /v2/ranking`,
  `GET /v2/{city}/schedule-diff`, `GET /v2/{city}/fleet-supply`,
  `GET /v2/{city}/blocks`, `GET /v2/data-health`, `GET /v2/how-we-measure`, and
  schedule, corridor, and search index routes proxy to `transit-engine` and
  cache settled responses in `transit-question-answers` (R2).
- **Downloads:** `GET` and `HEAD /v2/{city}/download/*` serve clean Parquet
  tables and licence attribution files from `transit-clean`.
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
