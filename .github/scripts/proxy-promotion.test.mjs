import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { proxyPaths, resolveProxyPromotion } from "./proxy-promotion.mjs";

const workflow = readFileSync(new URL("../workflows/deploy-data-proxy.yml", import.meta.url), "utf8");

test("the proxy's paths are the ones its staging deploy triggers on", () => {
  const paths = proxyPaths(workflow);
  assert.ok(paths.includes("apps/data-proxy/**"));
  assert.ok(paths.includes("apps/db/config/providers/**"));
  assert.ok(paths.includes(".github/workflows/deploy-data-proxy.yml"));
  assert.throws(() => proxyPaths("on:\n  push:\n"), /No paths/);
});

test("every path entry is read in all three quoting forms, and anything else fails", () => {
  const block = (entries) => `on:\n  push:\n    branches: [main]\n    paths:\n${entries}\n\npermissions:\n  contents: read\n`;
  assert.deepEqual(
    proxyPaths(block([
      '      - "apps/data-proxy/**"',
      "      - 'apps/db/config/providers/**' # comment",
      "      # a comment line",
      "      - bun.lock",
      "",
      "      - .nvmrc",
    ].join("\n"))),
    ["apps/data-proxy/**", "apps/db/config/providers/**", "bun.lock", ".nvmrc"],
  );
  for (const entry of ['      - "!docs/**"', "      - [a, b]", '      - "unclosed', "      -apps/x"])
    assert.throws(() => proxyPaths(block('      - "apps/data-proxy/**"\n' + entry)), /Unreadable path entry/, entry);
});

test("a proxy promotion takes only a commit whose proxy code staging deployed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "transit-proxy-promotion-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "user.name=Transit test",
        "-c", "user.email=test@example.invalid", ...args],
      { cwd: root, encoding: "utf8", stdio: "pipe" },
    ).trim();
  const commit = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    git("add", path);
    git("commit", "-m", path);
    return git("rev-parse", "HEAD");
  };
  git("init", "--initial-branch=main");
  commit(".github/workflows/deploy-data-proxy.yml", workflow);
  const proxyOne = commit("apps/data-proxy/src/a.ts", "1");
  const webOnly = commit("apps/web/src/a.ts", "1");
  const proxyTwo = commit("apps/data-proxy/src/b.ts", "2");
  const tip = commit("apps/web/src/b.ts", "2");
  git("checkout", "--detach", webOnly);
  const stray = commit("apps/data-proxy/src/c.ts", "3");
  git("checkout", "--detach", tip);
  git("remote", "add", "origin", root);

  // Run ids grow with each commit's position, so later code has the larger id.
  const ids = new Map([[proxyOne, 101], [webOnly, 102], [proxyTwo, 103], [tip, 104], [stray, 105]]);
  const run = (head_sha, extra = {}) => ({
    id: ids.get(head_sha), head_sha, event: "push", head_branch: "main", status: "completed", conclusion: "success",
    path: ".github/workflows/deploy-data-proxy.yml", repository: { full_name: "yesid-dev/transit" }, ...extra,
  });
  const api = (runs) => async (path) => {
    assert.match(path, /^\/actions\/workflows\/deploy-data-proxy\.yml\/runs\?branch=main&event=push&status=success/);
    return { workflow_runs: runs };
  };
  const stagingServes = (commit) => async () => ({
    status: 200,
    json: async () => ({ service: "transit-web-staging", commit }),
  });
  const noStaging = async () => assert.fail("a named commit or a proxy source needs no staging site read");
  const resolveWith = (env, runs, fetcher = noStaging) =>
    resolveProxyPromotion(
      { GITHUB_REPOSITORY: "yesid-dev/transit", TRANSIT_PROMOTE_SOURCE: "proxy", ...env },
      { cwd: root, api: api(runs), fetcher },
    );

  // A web-only commit after a deployed proxy change carries that same proxy code.
  assert.equal(await resolveWith({ TRANSIT_PROMOTE_REF: webOnly }, [run(proxyOne)]), webOnly);
  // The tip's proxy code changed after the last staging deploy: refused until staging runs it.
  await assert.rejects(resolveWith({ TRANSIT_PROMOTE_REF: tip }, [run(proxyOne)]), /Staging never deployed the proxy code/);
  await assert.rejects(
    resolveWith({ TRANSIT_PROMOTE_REF: tip }, [run(proxyTwo, { conclusion: "failure" }), run(proxyOne)]),
    /Staging never deployed the proxy code/,
  );
  await assert.rejects(
    resolveWith({ TRANSIT_PROMOTE_REF: tip }, [run(proxyTwo, { event: "workflow_dispatch" })]),
    /Staging never deployed the proxy code/,
  );
  assert.equal(await resolveWith({ TRANSIT_PROMOTE_REF: tip }, [run(proxyTwo), run(proxyOne)]), tip);
  // A batched push whose head is later than the change still ran it.
  assert.equal(await resolveWith({ TRANSIT_PROMOTE_REF: tip }, [run(tip)]), tip);
  // Blank: the commit the staging proxy last deployed, or with the web, the commit staging serves.
  assert.equal(await resolveWith({}, [run(proxyTwo), run(proxyOne)]), proxyTwo);
  // The newest run by id, whatever order the API lists them in.
  assert.equal(await resolveWith({}, [run(proxyOne), run(proxyTwo)]), proxyTwo);
  assert.equal(
    await resolveWith({ TRANSIT_PROMOTE_SOURCE: "web" }, [run(proxyTwo)], stagingServes(tip)),
    tip,
  );
  await assert.rejects(
    resolveWith({ TRANSIT_PROMOTE_SOURCE: "web" }, [run(proxyOne)], stagingServes(tip)),
    /Staging never deployed the proxy code/,
  );
  await assert.rejects(resolveWith({}, []), /Staging does not report a commit/);
  // Never a commit off main, and never a staging run of one.
  await assert.rejects(resolveWith({ TRANSIT_PROMOTE_REF: stray }, [run(stray)]), /is not a commit on main/);
  for (const ref of ["main", tip.slice(0, 12)])
    await assert.rejects(resolveWith({ TRANSIT_PROMOTE_REF: ref }, [run(tip)]), /full 40-character commit SHA/);
  await assert.rejects(resolveWith({ TRANSIT_PROMOTE_SOURCE: "both" }, [run(tip)]), /Invalid promotion source/);
});
