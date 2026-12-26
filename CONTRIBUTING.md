# Contributing to transitstats.ca

transitstats.ca has four apps: `apps/db` (Python raw capture, clean Parquet builds,
and live publication), `apps/engine` (DuckDB Record query engine), `apps/data-proxy`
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
bun run --cwd apps/engine check
bun run --cwd apps/engine test
bun run --cwd apps/web check
bun run --cwd apps/web lint
bun run --cwd apps/web lint:design
bun run --cwd apps/web format:check
bun run --cwd apps/web test
bun run --cwd apps/web build
```

Browser tests build the app and drive it with Playwright. From `apps/web`,
install Chromium once with `bunx playwright install chromium`, then run
`bun run test:e2e`. The layout grid, `bun run test:e2e:layout`, also needs WebKit
(`bunx playwright install webkit`). Local runs use Playwright's own browsers. CI
installs the Chromium pinned in the browser toolchain manifests for core e2e and
for the layout grid, and runs the grid inside the pinned Playwright container,
which supplies WebKit.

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

Clean builds and Record questions run in DuckDB over local directories or R2, so
there is no database server to set up. `uv run transit-ops --help` in `apps/db`
lists the pipeline commands. Capturing feeds from agencies needs provider API
keys; [.env.example](.env.example) names them. Some tests exercise Bash scripts
and POSIX processes, so only a Linux run, as in CI, covers them.

The Engine declares its questions and answer shapes once. After changing either,
run these in `apps/engine` and commit the rewritten copies under
`apps/data-proxy/src` and `apps/web/src/lib/engine`:

```sh
uv run --locked python -m transit_engine.question_catalogue
uv run --locked python -m transit_engine.answer_contract
```

## Deploys and operations

Deploys and scheduled jobs run from [GitHub Actions](.github/workflows) and the
Linux VM systemd units with the maintainer's Cloudflare and R2 storage access.
Pull requests to `main` merge through GitHub's merge queue as a squash; the
queue runs the required checks on the merged result, so a branch doesn't have to
be up to date with `main` first. A merge deploys to staging only: the web app to
`transit-web-staging` (transit1.yesid.dev), after the build, unit tests and core
e2e, and the data proxy to `transit-data-proxy-staging` (data1.yesid.dev). The
full layout grid runs after the staging web deployment on that same SHA; pull
requests that change the UI also run it before merge, and the merge queue skips
it. Production changes only when a maintainer runs the
[promotion workflow](.github/workflows/deploy-now.yml), which gives the production
web Worker the exact build staging served. Never point tests at production.
Pull requests from branches of this repository get a noindex web preview at
`pr-<number>-transit-web-staging.<subdomain>.workers.dev`, linked from the PR's
`preview` deployment; fork pull requests skip it.

Merging does not release the back end, which staging and production share. A
maintainer releases it separately:

- the Engine, on the VM with
  [update-engine.sh](apps/engine/ops/linux/update-engine.sh) and as the fallback
  Container with the [Engine workflow](.github/workflows/deploy-engine.yml);
- capture, with [update-capture.sh](apps/db/ops/linux/update-capture.sh);
- live publication and the daily builds, with
  [update-live.sh](apps/db/ops/linux/update-live.sh).

The scheduled GitHub clean-day builder runs the released commit named by the
repository variable `BACKEND_RELEASE_SHA`, not `main`, and fails when it is not
set. The [rollback workflow](.github/workflows/rollback.yml) returns the
production website to an earlier version.

### Open a network

The website reads its city list from the Engine at run time, the data proxy has a
fixed list from its build, and the Engine serves only the networks its release
declares `stage: public`. A maintainer therefore releases the Engine last:

1. Promote the website and the data proxy.
2. Release the live publishers with `update-live.sh` and every city, then turn on
   `transit-live@<city>` for each new one.
3. Copy the new clean days to the VM's mirror.
4. Release the Engine on the VM, then its fallback Container. It must report the
   answer revision that was compared before the release.
5. Run the feed checks and publish the open-data catalog.

## Questions and reports

See [SUPPORT.md](SUPPORT.md) for questions and bug reports and
[SECURITY.md](SECURITY.md) for vulnerabilities.
