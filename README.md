# transitstats.ca

[![web](https://github.com/yesid-dev/transit/actions/workflows/web.yml/badge.svg?branch=main)](https://github.com/yesid-dev/transit/actions/workflows/web.yml)

transitstats.ca is an independent public record of Canadian transit service, for
every agency declared in [apps/db/config/providers](apps/db/config/providers). It keeps
the agencies' GTFS and GTFS-Realtime feeds, shows what is running now, and
answers how reliable lines, stops and whole networks have been, in English and
French. When an agency does not publish a value, transitstats.ca shows it as
unknown or not measured instead of estimating it.

AI built most of the code. I made the decisions. I'm a SQL developer and data
analyst, and AI allowed me to take on a big-scale project like this. I learned
so much building this, thanks to AI and getting to know new tech. Happy to
explain, and the code is open, so feel free to poke around.

Live at [transitstats.ca](https://transitstats.ca).

## Architecture

```mermaid
flowchart LR
  feeds[Agency feeds] --> capture["Capture (apps/db)"]
  capture --> raw[("transit-raw (R2)")]
  raw --> publisher["Live publisher (apps/db)"]
  raw --> builds["Daily builds (apps/db)"]
  publisher --> clean[("transit-clean (R2)")]
  builds --> clean
  clean --> engine["Engine, DuckDB (apps/engine)"]
  publisher --> origin[Live origin]
  origin --> proxy["Data proxy, /v2 (apps/data-proxy)"]
  clean --> proxy
  engine --> proxy
  proxy --> web["Web app (apps/web)"]
```

There is no database server. Raw captures and clean Parquet tables live in
Cloudflare R2, and DuckDB reads them.

| Path | What it does | Built with |
| --- | --- | --- |
| `apps/db` | Captures feeds to `transit-raw`; publishes live fleet, trip and alert snapshots; builds the daily clean tables, their side files, the feed audit and the open-data catalog in `transit-clean` | Python, DuckDB, uv |
| `apps/engine` | Answers historical Record questions over the clean tables, from a Linux VM mirror with a Cloudflare Container fallback that reads R2 | Python, DuckDB, Uvicorn, Cloudflare Containers |
| `apps/data-proxy` | Serves `/v2/*`: live, Record answers, open data, downloads and basemaps; caches settled answers in R2 | Cloudflare Workers, R2, KV |
| `apps/web` | The bilingual public website. It asks `apps/data-proxy` for everything and never reads storage itself | SvelteKit, Svelte 5, Tailwind CSS 4, MapLibre GL, DuckDB-WASM, Cloudflare Workers |

[contracts/v2.ts](contracts/v2.ts) holds the `/v2/*` answer shapes that the data
proxy and the web app both import. Bun workspaces and Turborepo run the apps.
Design tokens, motion and shared UI come from the one
[yesid.design](https://github.com/yesid-dev/yesid.design) release pinned in
`package.json` and `apps/web/package.json`.

### Staging and production

| | Website | Public data | Changes when |
| --- | --- | --- | --- |
| Staging | [transit1.yesid.dev](https://transit1.yesid.dev) | `data1.yesid.dev` | a change merges to `main` |
| Production | [transitstats.ca](https://transitstats.ca) | `data.yesid.dev` | a maintainer promotes a commit staging has served |

`transit.yesid.dev` forwards every page to the same page on transitstats.ca.

Both sites share one Engine, live publisher and clean storage. Those are released
separately, never by a merge.

## How it works

- **Providers are configuration.** Each agency has one YAML file in
  [apps/db/config/providers](apps/db/config/providers): its feeds and capture
  cadence, map framing and basemap, lines without live data, vehicle fields with
  no usable value, source lag, French place name, vehicle label and licence. A
  provider at `stage: capturing` is recorded but not shown to visitors.
- **Live.** Capture workers poll each city's feeds into `transit-raw`. Live
  publishers join new captures with the dated schedule and write `live/v2`
  snapshots to a local origin and to `transit-clean`.
- **Record.** Scheduled jobs build each city's daily clean tables in a separate
  process, so one failing city does not stop the others. The Engine answers
  measures, rankings, schedule changes, fleet supply, vehicle blocks, missing
  data and GPS position checks from them, and says when a day was only partly
  covered.
- **Open data.** Daily Parquet tables are downloadable, and a read-only
  [DuckLake](https://ducklake.select) catalog lets DuckDB query them over HTTPS.
  The website's `/download` page also runs SQL in the browser with DuckDB-WASM.
- **Map.** MapLibre draws per-city [Protomaps](https://protomaps.com) basemaps,
  live vehicles, and Record layers in 2D and 3D. Cards on the Overview, Network,
  stop, line and departure pages open it on what the page shows.
- **Late data.** A line, stop, departure, vehicle or trip page answers at once when
  its data is late, waits and fills in, instead of showing an error page.

[GLOSSARY.md](GLOSSARY.md) defines the words used in code and on screen, such as
Live age, Estimated position, Silent trip and Record.

## Quickstart

Install Node from [.nvmrc](.nvmrc) and Bun from [.bun-version](.bun-version), then:

```sh
git clone https://github.com/yesid-dev/transit.git
cd transit
bun install --frozen-lockfile
bun run dev
```

Open http://localhost:5173. The dev server reads the public `/v2/*` endpoints on
`data.yesid.dev`, so it needs internet access and no database, API keys or
Cloudflare account.

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, checks, Python pipelines and deploys.
- [apps/data-proxy/README.md](apps/data-proxy/README.md): the `/v2/*` routes.
- [apps/engine/README.md](apps/engine/README.md): the Engine's routes, local run
  and release.
- [Architecture wiki](https://yesid-dev.notion.site/3663e8630690815b927dea4888252234?v=4093e8630690803dbdba000c6dfd9439):
  measure methods, runbooks and architecture records.

## Analytics

The production site counts visits and named interactions with cookieless
Plausible (event list in `apps/web/src/lib/site/analytics.ts`), and loads the
Cloudflare Web Analytics beacon when `PUBLIC_CF_BEACON_TOKEN` is set. Only the
host in `PUBLIC_SITE_ORIGIN` is measured, and only when `PUBLIC_PLAUSIBLE_DOMAIN`
names the site in Plausible, so local runs and staging send nothing.

## License

Source code is licensed under the [MIT License](LICENSE). Agency data, map
data, fonts and third-party notices are listed in [NOTICE](NOTICE).
transitstats.ca is not affiliated with any transit agency.
