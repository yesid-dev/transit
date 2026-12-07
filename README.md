# Transit

[![web](https://github.com/yesid-dev/transit/actions/workflows/web.yml/badge.svg?branch=main)](https://github.com/yesid-dev/transit/actions/workflows/web.yml)

Transit is an independent public record of Canadian transit service across every
enabled agency declared in [apps/db/config/providers](apps/db/config/providers).
It captures GTFS and GTFS-Realtime feeds to `transit-raw` (R2), builds daily
clean Parquet tables and live snapshots in `transit-clean` (R2) with no
PostgreSQL database, answers historical Record questions with DuckDB, and serves
`/v2/*` through `data.yesid.dev` for the bilingual (EN/FR) web app. When an
agency does not publish a value, Transit shows it as unknown or not measured
instead of estimating it.

Live at [transit.yesid.dev](https://transit.yesid.dev). Merged changes to the web
app and data proxy appear first on staging
([transit1.yesid.dev](https://transit1.yesid.dev) and `data1.yesid.dev`) and reach
the live site only when a maintainer promotes them.

## Stack

| Path | What it does | Built with |
| --- | --- | --- |
| `apps/db` | Captures raw GTFS and GTFS-Realtime feeds to `transit-raw` (R2), builds daily clean Parquet editions (`v13`, adding GTFS `block_id` on top of `v12`), street corridors (`corridors/v1`), search/map indexes, stretch-timing tables (`stretch/v13`), and the read-only Frozen DuckLake open-data catalog (`open-data/v1`), and publishes live fleet and alert snapshots (`live/v2`) to `transit-clean` (R2) with no PostgreSQL database | Python, DuckDB, uv |
| `apps/engine` | Answers historical Record questions with DuckDB over mirrored or R2 clean Parquet tables (VM primary plus Cloudflare Container fallback), including missing-data splits, partial-day hours covered, and GPS position integrity diagnostics | Python, DuckDB, Uvicorn, Cloudflare Containers |
| `apps/data-proxy` | Serves `/v2/*` live, multi-stop live arrivals, Record, open-data Frozen DuckLake / Range-cached Parquet, basemap, and download endpoints on `data.yesid.dev` backed by `transit-engine` and the warmed `transit-question-answers` R2 cache, plus `/api/v1/kpis` and legacy `308`/`410` redirects | Cloudflare Workers, R2, KV |
| `apps/web` | Bilingual (EN/FR) public web app (`transit1-web`) with an on-demand DuckDB-WASM SQL Explorer on `/download`; consumes `apps/data-proxy` and never touches R2 or clean storage directly | SvelteKit, Svelte 5, Tailwind CSS 4, MapLibre GL (2D/3D), DuckDB-WASM, Cloudflare Workers |

[contracts/v2.ts](contracts/v2.ts) holds the `/v2/*` answer shapes that the data
proxy and the web app both import.

Bun workspaces and Turborepo run the JavaScript apps. Design tokens, motion,
and shared UI come from the single [yesid.design](https://github.com/yesid-dev/yesid.design)
release pinned in `package.json` and `apps/web/package.json`.

## How it works

- **Providers are configuration.** Each agency is declared in its own YAML file
  under [apps/db/config/providers](apps/db/config/providers) (for example
  `stm.yaml`, `octranspo.yaml`, and `sto.yaml`): feeds and capture cadence, map
  bounds and framing, basemap, lines without live data
  (`lines_without_live_data`), source lag (`live_source_lag_seconds`), the city's
  French form (`labels.fr.city_of`), and whether the feed's vehicle label is a
  rider-facing fleet number (`vehicle_label_source`). Where a schedule prefixes
  its ids with a booking code that the live feeds omit,
  `schedule_id_prefix_pattern` declares the prefix to strip. A provider at
  `stage: capturing` is not shown to visitors.
- **Live capture and publication.** Per-city capture units poll enabled feeds
  into `transit-raw` (R2) and write a local heartbeat pointer; live units read
  new captures directly, combine them with the dated schedule, skip unchanged
  writes, and publish `live/v2` fleet and alert snapshots to `transit-clean`
  (R2). `apps/data-proxy` serves them at `GET /v2/{city}/live`,
  `GET /v2/{city}/live-trips`, and the CORS-enabled multi-stop
  `GET /v2/{city}/live-arrivals` endpoint (for e-ink displays, Home Assistant,
  and external add-ons).
- **Clean Parquet, Record answers, and Open Data.** Scheduled jobs build daily
  `v13` clean Parquet editions, `corridors/v1`, `search/v1`, `stretch/v13`
  stretch-timing tables, `vehicle_labels/v1` side files, and the read-only Frozen
  DuckLake catalog (`open-data/v1`) in `transit-clean`, one child process per
  city so that one failing city does not stop the others. A daily job also audits
  each city's feeds against the GTFS specifications. `apps/engine` answers historical Record
  questions with DuckDB over the VM mirror (with a Cloudflare Container fallback
  reading R2), including measures (with daily `hours_covered`, partial-day flags,
  `< 25%` day exclusion, and weekly grouping), rankings, missing-data splits
  (`GET /missing-data`), GPS position integrity checks (`GET /gps-integrity`),
  schedule change diffs (`GET /schedule-diff`), fleet supply vs. scheduled
  demand (`GET /fleet-supply`), and block and vehicle shift traces
  (`GET /blocks`). `apps/data-proxy` caches settled answers in
  `transit-question-answers` and serves Range-cached Parquet files and the
  Frozen DuckLake catalog under `/v2/open-data/*`. The web app surfaces partial-day
  coverage across Record screens, missing-data trends and GPS checks on `/status`,
  and a browser-side DuckDB-WASM SQL Explorer plus Frozen DuckLake and Live API
  snippets on `/download`.
- **Live age on screen.** Live age comes from vehicle positions and trip
  updates; alerts show their own checked time. Estimated positions are opt-in,
  move vehicles along their route up to the next stop, and mark vehicles as Not
  reporting after 150 seconds plus the provider's declared source lag.
- **Map and status colours.** MapLibre renders per-provider
  [Protomaps](https://protomaps.com) basemaps served at `/v2/{city}/basemap/*.pmtiles`,
  plus five 2D/3D Record layers (Late stops, Schedule delay, Traffic delay,
  Speed, Extra wait). Transport status uses `yesid.design` status tokens: on
  time uses page ink, early uses violet/purple, and late uses red, paired with
  distinct shapes and words; interface feedback uses signal tokens, enforced by
  [statusTokenOwnership.test.ts](apps/web/src/lib/styles/statusTokenOwnership.test.ts).

[GLOSSARY.md](GLOSSARY.md) defines the terms used in code and UI, such as Live
age, Estimated position, Silent trip, and Record.

## Quickstart

Install Node from [.nvmrc](.nvmrc) and Bun from [.bun-version](.bun-version), then:

```sh
git clone https://github.com/yesid-dev/transit.git
cd transit
bun install --frozen-lockfile
bun run dev
```

Open http://localhost:5173. The dev server reads public `/v2/*` endpoints from
`data.yesid.dev`, so it needs internet access and no local database, API keys,
or Cloudflare account.

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) covers local checks, Playwright tests, and
  the Python pipelines (`apps/db` and `apps/engine`).
- [apps/data-proxy/README.md](apps/data-proxy/README.md) summarizes `/v2/*`
  proxy, basemap, download, and compatibility routes.
- [apps/engine/README.md](apps/engine/README.md) summarizes the DuckDB Record
  engine, local run commands, and deployment layout.
- Operational runbooks, systemd guides, and architecture records live in the
  [Architecture wiki](https://yesid-dev.notion.site/3663e8630690815b927dea4888252234?v=4093e8630690803dbdba000c6dfd9439).

## Analytics

The production site counts visits and named interactions with cookieless
Plausible (event list in `apps/web/src/lib/site/analytics.ts`), and loads the
Cloudflare Web Analytics beacon when `PUBLIC_CF_BEACON_TOKEN` is set. Local
runs and forks send nothing unless `PUBLIC_PLAUSIBLE_DOMAIN` is configured for
the served host.

## License

Source code is licensed under the [MIT License](LICENSE). Agency data, map
data, fonts, and third-party notices are listed in [NOTICE](NOTICE). Transit is
not affiliated with STM, OC Transpo, STO, or any other transit agency.
