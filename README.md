# Transit

[![web](https://github.com/yesid-dev/transit/actions/workflows/web.yml/badge.svg?branch=main)](https://github.com/yesid-dev/transit/actions/workflows/web.yml)

Transit is an independent public record of transit service in Montréal (`stm`,
STM), Ottawa (`octranspo`, OC Transpo), and Gatineau (`sto`, STO). It captures
GTFS and GTFS-Realtime feeds to `transit-raw` (R2), builds daily clean Parquet
tables and live snapshots in `transit-clean` (R2) with no PostgreSQL database,
answers historical Record questions with DuckDB, and serves `/v2/*` through
`data.yesid.dev` for the bilingual (EN/FR) web app. When an agency does not
publish a value, Transit shows it as unknown or not measured instead of
estimating it.

Live at [transit.yesid.dev](https://transit.yesid.dev).

## Stack

| Path | What it does | Built with |
| --- | --- | --- |
| `apps/db` | Captures raw GTFS and GTFS-Realtime feeds to `transit-raw` (R2), builds daily clean Parquet editions (`v12`), street corridors (`corridors/v1`), search/map indexes, and stretch-timing tables (`stretch/v13`), and publishes live fleet and alert snapshots (`live/v2`) to `transit-clean` (R2) with no PostgreSQL database | Python, DuckDB, uv |
| `apps/engine` | Answers historical Record questions with DuckDB over mirrored or R2 clean Parquet tables (VM primary plus Cloudflare Container fallback) | Python, DuckDB, Uvicorn, Cloudflare Containers |
| `apps/data-proxy` | Serves `/v2/*` live, Record, basemap, and download endpoints on `data.yesid.dev` backed by `transit-engine` and the warmed `transit-question-answers` R2 cache, plus `/api/v1/kpis` and legacy `308`/`410` redirects | Cloudflare Workers, R2, KV |
| `apps/web` | Bilingual (EN/FR) public web app (`transit1-web`); consumes `apps/data-proxy` and never touches R2 or clean storage directly | SvelteKit, Svelte 5, Tailwind CSS 4, MapLibre GL (2D/3D), LayerChart, Cloudflare Workers |

Bun workspaces and Turborepo run the JavaScript apps. Design tokens, motion and
shared UI come from one pinned
[yesid.design](https://github.com/yesid-dev/yesid.design) release (`v0.67.0`).

## How it works

- **Providers are configuration.** Each agency is one file in
  [apps/db/config/providers](apps/db/config/providers) (`stm.yaml`,
  `octranspo.yaml`, `sto.yaml`): feeds and their capture cadence, map bounds and
  framing, basemap, lines that publish no live data (`lines_without_live_data`),
  and how late its live feed arrives (`live_source_lag_seconds`). Its `public`
  block controls how the web app and data proxy expose it.
- **Live capture.** Per-city systemd capture units
  (`transit-capture@<city>.service`) poll each enabled feed into `transit-raw`
  (R2): vehicle positions every 20 seconds for STM and OC Transpo (30 seconds
  for STO), trip updates every 30 seconds, and service alerts every 5 minutes
  for STM and STO. OC Transpo publishes no alerts feed. Schedule timers capture
  new static GTFS editions daily after local midnight.
- **Live publication.** Per-city live units (`transit-live@<city>.service`)
  read each capture unit's local `/run/transit-capture-<city>/heartbeat.json`
  pointer to fetch the latest raw object directly via `GetObject`, falling back
  to `ListObjectsV2` if the pointer is absent or stale. They combine those
  captures with the active dated schedule, skip unchanged `live/v2` writes, and
  publish fleet and alert snapshots to `transit-clean` (R2). `apps/data-proxy`
  serves them at `GET /v2/{city}/live` and `GET /v2/{city}/live-trips` on
  `data.yesid.dev`.
- **Clean Parquet and Record answers.** Scheduled jobs build daily `v12` clean
  Parquet editions, `corridors/v1` street corridors, `search/v1` schedule
  indexes, and `stretch/v13` stretch-timing tables in `transit-clean`.
  `apps/engine` answers historical Record questions with DuckDB over the VM's
  verified local mirror (with a Cloudflare Container fallback reading R2
  directly). `apps/data-proxy` caches settled answers in
  `transit-question-answers` (R2), warmed nightly after each clean sync.
- **Freshness on screen.** Live age comes from vehicle positions and trip
  updates; alerts show their own "checked" time. Estimated positions are
  opt-in. They move each vehicle along its route at its reported speed for a
  limited time (70 seconds for STM, longer for a provider with source lag),
  never past a next stop ahead of it, and a vehicle shows as Not reporting
  after a cutoff that also grows by the provider's source lag.
- **Map.** MapLibre renders a 2D/3D per-provider
  [Protomaps](https://protomaps.com) basemap that the
  [refresh-basemap](.github/workflows/refresh-basemap.yml) workflow rebuilds
  monthly and publishes to `transit-clean` for `/v2/{city}/basemap/*.pmtiles`.
  The Record Map offers five plain-language layers (Late stops, Schedule delay,
  Traffic delay, Speed, Extra wait) with unified 2D/3D rendering.
- **Status colours.** Transport status takes the yesid.design status tokens:
  on time is the page's ink, early is blue, and late and severe share red,
  told apart by shape and word (late ▲, severe ◆). On the live map a severe
  vehicle carries its ◆ at every zoom and the other status badges appear from
  zoom 13; the legend states each status's exact minutes. Interface feedback
  that is not transport status, such as Live, failed or stale, uses the kit's
  signal colours instead;
  [statusTokenOwnership.test.ts](apps/web/src/lib/styles/statusTokenOwnership.test.ts)
  enforces the split. In forced-colours mode, SVG status marks take the system
  ink, and shape, position and the legend glyphs carry the status.
- **Site shell.** The menu has four groups: Now, Explore, Rankings and reports,
  and About the data. The footer's top edge is the kit's hazard strip.

[GLOSSARY.md](GLOSSARY.md) defines the terms used in the code and the UI, such
as Live age, Estimated position and Silent trip.

## Quickstart

Install Node from [.nvmrc](.nvmrc) and Bun from [.bun-version](.bun-version), then:

```sh
git clone https://github.com/yesid-dev/transit.git
cd transit
bun install --frozen-lockfile
bun run dev
```

Open http://localhost:5173. The dev server reads the public `/v2/*` API through
`data.yesid.dev`, so it needs an internet connection but no database, API keys
or Cloudflare account.

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) covers checks, browser tests and the Python
  pipelines (`apps/db` and `apps/engine`).
- [apps/data-proxy/README.md](apps/data-proxy/README.md) documents the `/v2/*`
  data proxy, basemap, download, and compatibility routes.
- [apps/engine/README.md](apps/engine/README.md) documents the DuckDB Record
  engine API, VM mirror, and Cloudflare Container fallback.
- The
  [Architecture wiki](https://yesid-dev.notion.site/3663e8630690815b927dea4888252234?v=4093e8630690803dbdba000c6dfd9439)
  documents how the system is built, tested, deployed and operated.

## Admin deployment

Dispatch from main to build and deploy a selected SHA or branch immediately,
without running tests or waiting for CI. Targets are `web` (default), `data-proxy`,
or `both`; the job summary records the deployed SHA and Worker version per target.
Production deployments share a non-cancelling lock.

```sh
gh workflow run deploy-now.yml -R yesid-dev/transit --ref main -f ref=<sha> -f target=web
```

For Linux VM services (`transit-capture@`, `transit-live@`,
`transit-clean-days`, `transit-stretch-days`, and `transit-engine`), use the
systemd release updaters under `apps/db/ops/linux/` (`update-capture.sh`,
`update-live.sh`) and `apps/engine/ops/linux/` (`update-engine.sh`).

### Raw capture on the Linux VM

The capture unit takes one provider ID (`stm`, `octranspo`, or `sto`), polls its
enabled feeds, and writes original responses to `transit-raw` (R2). It uses no
PostgreSQL connection.

From a clean checkout of the approved capture revision, with the VM clock
synchronized, prepare the root-owned systemd environment files:

~~~sh
timedatectl show --property=NTPSynchronized --value
sudo install -d -m 0750 /etc/transit-capture
sudoedit /etc/transit-capture/r2-write.env
sudoedit /etc/transit-capture/sto.env
sudo chown root:root /etc/transit-capture/r2-write.env /etc/transit-capture/sto.env
sudo chmod 0600 /etc/transit-capture/r2-write.env /etc/transit-capture/sto.env
~~~

- `r2-write.env` takes `BRONZE_STORAGE_BACKEND` (S3),
  `BRONZE_S3_ENDPOINT`, `BRONZE_S3_BUCKET` (`transit-raw`),
  `BRONZE_S3_ACCESS_KEY`, `BRONZE_S3_SECRET_KEY`, and optionally
  `BRONZE_S3_REGION`.
- Each provider's `<city>.env` supplies its API credentials and optional feed
  URL overrides (for example `STM_API_KEY`, `OCTRANSPO_API_KEY`, or
  `STO_PUBLIC_KEY` and `STO_PRIVATE_KEY`). Keep registered keys with their
  owner.

Install and start the unit after the clock reports `yes`:

~~~sh
sudo install -m 0644 apps/db/ops/linux/transit-capture@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo bash apps/db/ops/linux/update-capture.sh HEAD sto
sudo systemctl enable --now transit-capture@sto.service
sudo journalctl -u transit-capture@sto.service -n 30 --no-pager
~~~

`update-capture.sh` stages a locked release, validates configuration without
fetching feeds, then restarts the listed instances that were running. Pass all
running city instances when updating their shared release. Re-run it with the
previous approved revision and the same cities to roll back an update. To stop
an instance, run `sudo systemctl disable --now transit-capture@<city>.service`.
Preserve the raw objects and rolling download state under
`/var/lib/transit-capture-<city>/` in either case.

A new schedule edition can renumber every trip, as OC Transpo's do. Live trips
then join the timetable only once that edition is stored. The schedule timer
checks a city's static feed alone, hourly from 00:25 to 04:25 Toronto time:
after local midnight, so the capture date is the day the edition starts, and
before the first trips. It stores a file only when it differs from the newest
stored capture, and needs only `r2-write.env`. It serves OC Transpo and STM.
Gatineau's capture daemon already stores its schedule daily, under its
download limit. After `update-capture.sh` has installed the release:

~~~sh
sudo install -m 0644 apps/db/ops/linux/transit-schedule-capture@.service \
  apps/db/ops/linux/transit-schedule-capture@.timer /etc/systemd/system/
sudo systemctl daemon-reload
for city in octranspo stm; do
  sudo systemctl start "transit-schedule-capture@$city.service"
  sudo systemctl enable --now "transit-schedule-capture@$city.timer"
done
~~~

**Raw Capture Freshness** checks `transit-raw` every 30 minutes for each
enabled feed in a provider manifest with `capture_enabled: true`. It uses the
capture timestamp in the newest raw key. Static feeds are late after 1.5 times
their polling interval (36 hours for the daily schedule). The outside alert
marks realtime feeds late after three polling intervals, with a 15-minute
minimum. The VM heartbeat uses three realtime polling intervals with a
one-minute minimum (90 seconds for Gatineau trips and positions). The
workflow reports late, missing and unavailable feeds through the
pipeline-alert GitHub issue channel. It mentions Yesito on the first failure,
keeps one issue open during the incident and closes it on recovery.

For planned maintenance, disable **Raw Capture Freshness** in GitHub Actions
and re-enable it when capture resumes. An open issue stays in place until the
next successful check. To check by hand from the repository root, set
`BRONZE_STORAGE_BACKEND=s3` and the read-only `BRONZE_S3_*` values in your
environment and run:

~~~sh
uv run --project apps/db --managed-python --locked python -m transit_ops.capture_freshness
~~~

To fetch one sample per feed and see counts, sizes and prospective raw keys,
run the following from the repository root with the feed variables already
provided through your environment. Use the dry run before the service starts
or after stopping it and waiting a full download window (10 minutes for STO).

~~~sh
uv run --project apps/db --managed-python --locked python -m transit_ops.raw_capture sto --dry-run
~~~

For a local clean-day check, select a provider (`stm`, `octranspo`, or `sto`)
in **Clean service days**, or run `transit-ops clean-days --provider <city>
--from YYYY-MM-DD --to YYYY-MM-DD --source s3://transit-raw --dest
/path/to/clean` with the raw read environment. Use `python -m
transit_ops.live.playback <city> --source s3://transit-raw --inspect` with
that same read environment to check which realtime feeds the live publisher
can read without writing a snapshot.
The read variables are `CLEAN_SOURCE_S3_ENDPOINT`,
`CLEAN_SOURCE_S3_ACCESS_KEY_ID`, `CLEAN_SOURCE_S3_SECRET_ACCESS_KEY` and
optionally `CLEAN_SOURCE_S3_REGION` and `CLEAN_SOURCE_S3_SESSION_TOKEN`.

Each measured clean day is followed by its stretch timing (cleaning version 13)
under `stretch/v13/<city>/<date>/` in the same destination. It holds the
`stretches`, `stretch_passes` and `stretch_summary` tables and a receipt written
last. Each table file carries its checksum in its name, and the receipt lists
them under `tables`; only listed files are data. Every stop-to-stop run is cut
into pieces of about 100 m, and each pass records entry and exit, speed while
moving and time stopped. It reads three files of the v12 day, checked against
the v12 receipt, and the schedule ZIP that receipt pins. On the VM,
`transit-stretch-days.service` builds it after `transit-clean-days.service`
succeeds and the engine has copied the new v12 days, so it never delays them.
A failure is reported without failing the run, and the next run tries again.
That unit is the only stretch builder: `transit-ops clean-days`, which the
GitHub workflow runs, builds v12 days only. To build
one day from local copies, use `transit-ops stretch-passes --provider --date
--clean-day --schedule --out`.

### Public live answer

`GET /v2/{city}/live` serves the capture publisher's city snapshot. Its optional
`scheduled_now` and `non_responding` counts describe trips scheduled now and
trips without a reporting vehicle. `cancelled_now` counts agency cancellations
on measured lines, and `non_responding_by_route` lists silent counts as
`{route_id, count}` per line. The publisher uses GTFS elapsed service time in
the city's zone, including times after midnight. The denominator starts at
first departure, ends at last arrival and excludes cancellations and lines
declared without live data. A trip becomes eligible to be silent after its
first five minutes, with no grace after arrival. A fresh matching position
is one reported within 90 seconds plus the declared source lag. The counts are
null when the schedule, fresh movement feeds or vehicle trip IDs are unavailable.
The optional `silent_trips` list contains up to 100 trips with the longest
silence first, with GTFS departure seconds and the local clock time. Each row
uses the last position stamp the publisher saw for that service day, or the
first departure to calculate the elapsed silence when that stamp is unknown.
City and line counts cover the full set. Each feed reports its declared
`expected_every_seconds` and the last capture's `bytes`. The top-level
`schedule` reports the in-force edition's capture time, effective date and
ZIP bytes when known.

The city answer and `GET /v2/{city}/live-trips` use the same dated schedule
to resolve vehicle and stop delays. A delay uses a fresh feed delay when
supplied, or an absolute prediction minus the scheduled arrival or departure
for that same stop. A fresh feed can carry an unchanged prediction for the
dated trip regardless of feed direction, and delay expires when the last
predicted arrival or departure is more than the feed's freshness window in
the past, allowing the vehicle to use its next usable upcoming call.
Live trip updates include `trip_headsign` from the matched schedule edition's
`trips.txt`, plus `scheduled_start` (the trip's first timetabled departure, Unix
epoch seconds) and `scheduled_origin` (its first stop ID). Each matched stop includes `scheduled_arrival` and
`scheduled_departure` as Unix epoch seconds from the dated service-day
schedule. Skipped and no-data stops keep their scheduled times, even when
delays are unavailable. Missing timetable values and unmatched or duplicate
trip updates carry nulls. Earlier publications omit these fields.
On time is from one minute early through five minutes late, inclusive.

## Analytics

The production site counts visits and a few named interactions with cookieless
Plausible (the event list is in `apps/web/src/lib/site/analytics.ts`), and loads
the Cloudflare Web Analytics beacon when `PUBLIC_CF_BEACON_TOKEN` is also set.
Local runs and forks send nothing unless `PUBLIC_PLAUSIBLE_DOMAIN` is set and
the page is served from that host.

## License

The source is under the [MIT License](LICENSE). Agency data, map data, fonts and
GSAP keep their own terms, listed in [NOTICE](NOTICE). Transit is not affiliated
with STM, OC Transpo, STO or any other transit agency.
