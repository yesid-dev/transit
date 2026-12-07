import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as scope from "./deploy-scope.mjs";
import * as worker from "./worker-rollback.mjs";
import { report } from "./post-deploy-layout.mjs";

const version = "12345678-1234-1234-1234-123456789abc";

test("inside the staging lock, only the main tip can bootstrap and an older push cannot overwrite newer code", async () => {
  const root = mkdtempSync(join(tmpdir(), "transit-deploy-order-"));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Transit test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd: root, encoding: "utf8", stdio: "pipe" },
    ).trim();
  try {
    git("init", "--initial-branch=main");
    mkdirSync(join(root, "apps/web"), { recursive: true });
    writeFileSync(join(root, "apps/web/source.txt"), "A");
    git("add", "apps/web/source.txt");
    git("commit", "-m", "A");
    const a = git("rev-parse", "HEAD");
    writeFileSync(join(root, "apps/web/source.txt"), "B");
    git("commit", "-am", "B");
    const b = git("rev-parse", "HEAD");
    git("remote", "add", "origin", root);
    git("checkout", "--detach", a);
    const env = {
      TRANSIT_DEPLOY_TARGET: "staging",
      TRANSIT_DEPLOY_EVENT: "push",
      TRANSIT_DEPLOY_AFTER: a,
    };
    const dispatch = { ...env, TRANSIT_DEPLOY_EVENT: "workflow_dispatch" };
    const live = async () => ({
      status: 200,
      json: async () => ({ service: "transit-web-staging", commit: b }),
    });
    const unavailable = async () => {
      throw new Error("identity unavailable");
    };
    const missing = async () => true;
    const existing = async () => false;
    const ownStaging = async () => "transit-web-staging";
    const decide = (environment, health, workerMissing = existing, owner = ownStaging) =>
      scope.lockedDeploymentDecision(environment, root, health, workerMissing, owner);
    const skip = { deployWeb: false, bootstrap: false, recovery: false };
    const deploy = { deployWeb: true, bootstrap: false, recovery: false };
    assert.deepEqual(await decide(env, live), skip);
    assert.deepEqual(await decide(env, unavailable, missing), skip);
    assert.deepEqual(await decide(dispatch, unavailable), skip);
    git("branch", "-f", "main", a);
    await assert.rejects(decide(env, unavailable), /Cannot read the live SHA of existing transit-web-staging/);
    await assert.rejects(
      decide(env, unavailable, async () => {
        throw new Error("Cloudflare lookup failed");
      }),
      /Cloudflare lookup failed/,
    );
    assert.deepEqual(await decide(env, unavailable, missing), { deployWeb: true, bootstrap: true, recovery: false });
    assert.deepEqual(await decide(dispatch, unavailable), { deployWeb: true, bootstrap: false, recovery: true });
    assert.deepEqual(await decide(env, live), skip);
    assert.deepEqual(await decide(dispatch, live), deploy);
    git("branch", "-f", "main", b);
    git("checkout", "--detach", b);
    const olderLive = async () => ({
      status: 200,
      json: async () => ({ service: "transit-web-staging", commit: a }),
    });
    assert.deepEqual(await decide({ ...env, TRANSIT_DEPLOY_AFTER: b }, olderLive), deploy);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a push never deploys production, and transit1.yesid.dev moves to staging only by dispatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "transit-promotion-order-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "user.name=Transit test",
        "-c", "user.email=test@example.invalid", ...args],
      { cwd: root, encoding: "utf8", stdio: "pipe" },
    ).trim();
  try {
    git("init", "--initial-branch=main");
    git("commit", "--allow-empty", "-m", "promoted");
    const promoted = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "newer main");
    const tip = git("rev-parse", "HEAD");
    git("checkout", "--detach", promoted);
    git("commit", "--allow-empty", "-m", "never merged");
    const stray = git("rev-parse", "HEAD");
    git("remote", "add", "origin", root);
    const health = (service, commit) => async () => ({ status: 200, json: async () => ({ service, commit }) });
    const existing = async () => false;
    const noDomainRead = async () => assert.fail("production never reads the staging domain");
    const production = (event, after) => ({
      TRANSIT_DEPLOY_TARGET: "production",
      TRANSIT_DEPLOY_EVENT: event,
      TRANSIT_DEPLOY_AFTER: after,
    });

    git("checkout", "--quiet", "--detach", promoted);
    await assert.rejects(
      scope.lockedDeploymentDecision(production("push", promoted), root, health("transit1-web", tip), existing, noDomainRead),
      /A push never deploys production/,
    );
    await assert.rejects(
      scope.lockedDeploymentDecision({ ...production("push", promoted), TRANSIT_DEPLOY_TARGET: "" }, root),
      /Invalid deployment target/,
    );
    // A promotion may name a commit behind the main tip, even one older than production serves.
    assert.deepEqual(
      await scope.lockedDeploymentDecision(production("workflow_dispatch", promoted), root, health("transit1-web", tip), existing, noDomainRead),
      { deployWeb: true, bootstrap: false, recovery: false },
    );
    git("checkout", "--quiet", "--detach", stray);
    await assert.rejects(
      scope.lockedDeploymentDecision(production("workflow_dispatch", stray), root, health("transit1-web", tip), existing, noDomainRead),
      /Only a commit on main can be promoted/,
    );

    git("checkout", "--quiet", "--detach", tip);
    const staging = { TRANSIT_DEPLOY_TARGET: "staging", TRANSIT_DEPLOY_AFTER: tip };
    const heldByProduction = async (hostname) => {
      assert.equal(hostname, "transit1.yesid.dev");
      return "transit1-web";
    };
    const productionAnswers = health("transit1-web", promoted);
    await assert.rejects(
      scope.lockedDeploymentDecision({ ...staging, TRANSIT_DEPLOY_EVENT: "push" }, root, productionAnswers, existing, heldByProduction),
      /transit1\.yesid\.dev belongs to transit1-web; dispatch web\.yml/,
    );
    await assert.rejects(
      scope.lockedDeploymentDecision({ ...staging, TRANSIT_DEPLOY_EVENT: "push" }, root, productionAnswers, existing, async () => {
        throw new Error("Cannot read the Custom Domain transit1.yesid.dev");
      }),
      /Cannot read the Custom Domain/,
    );
    assert.deepEqual(
      await scope.lockedDeploymentDecision({ ...staging, TRANSIT_DEPLOY_EVENT: "workflow_dispatch" }, root, productionAnswers, async () => true, heldByProduction),
      { deployWeb: true, bootstrap: true, recovery: false },
    );
    assert.deepEqual(
      await scope.lockedDeploymentDecision({ ...staging, TRANSIT_DEPLOY_EVENT: "push" }, root, productionAnswers, async () => true, async () => undefined),
      { deployWeb: true, bootstrap: true, recovery: false },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("overlapping grids cannot change another deployment run or attempts alert", () => {
  const root = mkdtempSync(join(tmpdir(), "transit-alert-order-"));
  try {
    const a = {
      GH_REPO: "yesid-dev/transit",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      DEPLOY_RESULT: "success",
      LAYOUT_RESULT: "success",
      ROLLBACK_VERSION: version,
      GITHUB_STEP_SUMMARY: join(root, "summary"),
    };
    const b = {
      ...a,
      GITHUB_SHA: "b".repeat(40),
      GITHUB_RUN_ID: "124",
      LAYOUT_RESULT: "failure",
    };
    const calls = [];
    const execute = (_command, args) => {
      calls.push(args);
      return "";
    };
    assert.throws(() => report(b, execute), /alert published/);
    report(a, execute);
    assert.notEqual(calls[0][2], calls[1][2]);
    calls.length = 0;
    report({ ...b, LAYOUT_RESULT: "success" }, execute);
    assert.throws(
      () => report({ ...a, LAYOUT_RESULT: "failure" }, execute),
      /alert published/,
    );
    assert.notEqual(calls[0][2], calls[1][2]);
    calls.length = 0;
    report(a, execute);
    report({ ...a, GITHUB_RUN_ATTEMPT: "2" }, execute);
    assert.notEqual(calls[0][2], calls[1][2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("successful layout cannot conceal failed smoke after a Worker deployment", () => {
  const root = mkdtempSync(join(tmpdir(), "transit-smoke-alert-"));
  try {
    const env = {
      GH_REPO: "yesid-dev/transit",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      DEPLOY_RESULT: "failure",
      LAYOUT_RESULT: "success",
      ROLLBACK_VERSION: version,
      GITHUB_STEP_SUMMARY: join(root, "summary"),
    };
    let action;
    assert.throws(
      () =>
        report(env, (_command, args) => {
          action = args[1];
          return "";
        }),
      /alert published/,
    );
    assert.equal(action, "fire");
    assert.ok(
      readFileSync(env.GITHUB_STEP_SUMMARY, "utf8").includes(
        `-f version=${version}`,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback guidance captures the current 100-percent Worker version before mutation", () => {
  assert.equal(typeof worker.currentWorkerVersion, "function");
  assert.equal(
    worker.currentWorkerVersion((_node, args) => {
      assert.deepEqual(args.slice(1), ["deployments", "list", "--json", "--name", "transit1-web"]);
      return JSON.stringify([
        {
          created_on: "2026-11-10T05:00:00Z",
          versions: [{ version_id: version, percentage: 100 }],
        },
        {
          created_on: "2026-11-09T05:00:00Z",
          versions: [
            {
              version_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              percentage: 100,
            },
          ],
        },
      ]);
    }),
    version,
  );
  assert.throws(
    () => worker.currentWorkerVersion(() => JSON.stringify([])),
    /active/,
  );
  assert.equal(
    worker.currentWorkerVersion(() => JSON.stringify([]), { allowEmpty: true }),
    undefined,
  );
  assert.throws(
    () => worker.currentWorkerVersion(() => JSON.stringify({}), { allowEmpty: true }),
    /active/,
  );
  assert.throws(
    () =>
      worker.currentWorkerVersion(() =>
        JSON.stringify([
          {
            created_on: "2026-11-10T05:00:00Z",
            versions: [{ version_id: version, percentage: 50 }],
          },
        ]),
      ),
    /active/,
  );
});
