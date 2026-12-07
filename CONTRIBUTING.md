# Contributing to Transit

Transit has four apps: `apps/db` (Python raw capture, clean Parquet builds, and
live publication), `apps/engine` (DuckDB Record query engine), `apps/data-proxy`
(Cloudflare `/v2/*` Worker), and `apps/web` (bilingual SvelteKit web app). Keep
each change inside its app, preserve the `/v2/*` contracts, and leave missing
values unknown or not measured rather than filling them in. Never commit dotenv
files, credentials or raw operational artifacts.

## Set up

Install Node from [.nvmrc](.nvmrc) and Bun from [.bun-version](.bun-version), then:

```sh
git clone https://github.com/yesid-dev/transit.git
cd transit
bun install --frozen-lockfile
bun run setup:hooks
bun run dev
```

`setup:hooks` turns on the pre-commit check for generated social cards and
icons. `bun run dev` serves http://localhost:5173 from the public `/v2/*` API on
`data.yesid.dev`; it needs internet access but no database, API keys or
Cloudflare account.

For a dependency change, run `bun install` on your machine and commit the intended
`bun.lock` change. CI's `bun install --frozen-lockfile` on Linux decides whether
it works. If that install fails, regenerate the lockfile with the pinned Bun on
a Linux host or in CI, then rerun the checks. Windows work stays on native tools.
For an unchanged checkout, a local frozen-install failure is a setup problem;
keep incidental lockfile changes out of your commit.

## Check a change

```sh
bun run test:commands
bun run --cwd apps/data-proxy check
bun run --cwd apps/data-proxy test
bun run --cwd apps/web check
bun run --cwd apps/web lint
bun run --cwd apps/web lint:design
bun run --cwd apps/web format:check
bun run --cwd apps/web test
bun run --cwd apps/web build
```

Browser tests build the app and drive it with Playwright. From `apps/web`,
install Chromium once with `bunx playwright install chromium`, then run
`bun run test:e2e`. Core e2e uses pinned Chromium from the browser toolchain
manifests, which cover linux-x64 and win32-x64. The CI layout job uses the
pinned Playwright container.

For a fast loop while you work, run `bun run test:changed` from the root on
Windows or Linux after installing repository dependencies and Playwright
browsers. It uses the merge base with
`origin/main` plus staged, unstaged and untracked files; fetch main to refresh it.
Vitest follows affected module graphs. Data, assets and generators use full
owning suites; filesystem-based checks are retained explicitly. The tested
browser map selects changed/related specs at phone and desktop sizes; unknown/shared paths select all specs there.
Selection reasons, runner results and elapsed times are printed. Existing project
filters and skips apply. Use `--all` for full suites, including theme/motion
variants, or `--base HEAD` to benchmark a small edit against a candidate commit.
This local loop supplements the full CI gates; failures propagate.

CI also checks the social cards, icons, map posters and deploy dry runs. Shared
design changes belong in
[yesid.design](https://github.com/yesid-dev/yesid.design); the `@yesid/*`
URLs in `package.json` and `apps/web/package.json` pin the exact release in use.

## Python pipelines

With Python from [.python-version](.python-version) and
[uv](https://docs.astral.sh/uv/), run checks inside `apps/db` or `apps/engine`:

```sh
uv sync --locked --managed-python
uv run --locked ruff check src tests
uv run --locked mypy
uv run --locked pytest tests
```

Neither `apps/db` nor `apps/engine` uses a PostgreSQL database; clean Parquet
builds (`v13`, `corridors/v1`, `search/v1`, `stretch/v13`, `vehicle_labels/v1`),
Frozen DuckLake open-data catalog builds (`open-data/v1`), and Record queries
run in DuckDB over local directories or R2 (`transit-raw` and `transit-clean`).
Capturing live feeds from agencies needs provider API keys. Some tests exercise
Bash scripts and POSIX processes, so only a Linux run, as in CI, covers them.

To backfill missing daily `vehicle_labels/v1` side files for already-built days
without touching Parquet tables or manifests (idempotent; skips days that
already have a side file):

```sh
uv run --directory apps/db transit-ops backfill-vehicle-labels \
  --source s3://transit-raw \
  --dest s3://transit-clean \
  --provider <city> \
  --from 2026-11-01 \
  --to 2026-12-06
```

Repeat `--provider` for multiple cities, omit `--provider` to process every
declared network with `vehicle_label_source: label`, or pass `--dry-run` to
inspect which days would be written.

## Deploys and operations

Deploys and scheduled jobs run from [GitHub Actions](.github/workflows) and the
Linux VM systemd units with the maintainer's Cloudflare and R2 storage access.
Pull requests to `main` merge through GitHub's merge queue as a squash; the
queue runs the required checks on the merged result, so a branch doesn't have to
be up to date with `main` first. Production web deployment (`transit1-web`)
waits for the build, unit tests and core e2e. The full layout grid runs after
deployment on that same SHA; pull requests that change the UI also run it
before merge, and the merge queue skips it. Never point tests at production.
Pull requests from branches of this repository get a noindex web preview at
`pr-<number>-transit-web.<subdomain>.workers.dev`, linked from the PR's
`preview` deployment; fork pull requests skip it.

## Questions and reports

See [SUPPORT.md](SUPPORT.md) for questions and bug reports and
[SECURITY.md](SECURITY.md) for vulnerabilities.
