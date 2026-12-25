import assert from "node:assert/strict";
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { DEFAULT_SITE_ORIGIN, RETIRED_SITE_HOSTS } from "../../apps/web/src/lib/site/address.ts";
import { WEB_ORIGIN } from "../../apps/data-proxy/scripts/probe-v2.mjs";
import { DEPLOY_TARGETS } from "./deploy-scope.mjs";
import { publicEnvironment } from "./web-build-artifact.mjs";

const workflow = readFileSync(
  new URL("../workflows/deploy-now.yml", import.meta.url),
  "utf8",
);
const nodePin = readFileSync(
  new URL("../../.nvmrc", import.meta.url),
  "utf8",
).trim();
const bunPin = readFileSync(
  new URL("../../.bun-version", import.meta.url),
  "utf8",
).trim();
const wranglerPin = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).devDependencies.wrangler;
const web = readFileSync(
  new URL("../workflows/web.yml", import.meta.url),
  "utf8",
);

const jobIn = (name) =>
  workflow.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[\w-]+:\n/)[0];

test("every copy of the production address names the same site", () => {
  // The site is indexed only where its configured and default addresses agree, and a build
  // restores only under the address it was sealed with.
  for (const origin of [
    WEB_ORIGIN,
    DEFAULT_SITE_ORIGIN,
    publicEnvironment("production").PUBLIC_SITE_ORIGIN,
  ])
    assert.equal(origin, DEPLOY_TARGETS.production.origin);
  // The app redirects exactly the address the deploy checks read as retired.
  assert.deepEqual([...RETIRED_SITE_HOSTS].map((host) => `https://${host}`), [
    DEPLOY_TARGETS.production.retiredOrigin,
  ]);
});

test("production changes only by a person promoting a staging-verified build of a commit on main", () => {
  const triggers = workflow.split("\non:\n")[1].split("\npermissions:")[0];
  assert.match(triggers, /workflow_dispatch:/);
  assert.doesNotMatch(
    triggers,
    /(?:push|pull_request|workflow_run|merge_group|schedule):/,
  );
  assert.match(triggers, /ref:[\s\S]*required: false/);
  assert.match(triggers, /options: \[web, data-proxy, both\]/);
  const promote = jobIn("promote-web");
  const proxy = jobIn("promote-data-proxy");
  assert.match(promote, /github.ref == 'refs\/heads\/main'/);
  assert.match(promote, /\(inputs.target == 'web' \|\| inputs.target == 'both'\)/);
  assert.match(
    proxy,
    /if: github.ref == 'refs\/heads\/main' && \(inputs.target == 'data-proxy' \|\| inputs.target == 'both'\)/,
  );
  // With both, the proxy goes first and the web never follows a failed proxy promotion.
  assert.match(promote, /needs: \[promote-data-proxy\]/);
  assert.match(
    promote,
    /needs.promote-data-proxy.result == 'success' \|\| needs.promote-data-proxy.result == 'skipped'/,
  );
  // The proxy, too, takes only a commit on main whose proxy code staging deployed, and with both
  // the web promotes the very commit the proxy job resolved.
  assert.match(proxy, /run: node .github\/scripts\/proxy-promotion.mjs/);
  assert.match(proxy, /TRANSIT_PROMOTE_SOURCE: \$\{\{ inputs.target == 'both' && 'web' \|\| 'proxy' \}\}/);
  assert.match(proxy, /sha: \$\{\{ steps.candidate.outputs.sha \}\}/);
  assert.match(proxy, /ref: \$\{\{ steps.candidate.outputs.sha \}\}/);
  assert.match(promote, /TRANSIT_PROMOTE_REF: \$\{\{ needs.promote-data-proxy.outputs.sha \|\| inputs.ref \}\}/);
  assert.doesNotMatch(proxy, /ref: \$\{\{ inputs.ref \}\}|--env staging/);
  // With both, the web's staging-verified build must exist before the proxy deploys anything.
  const preflight = proxy.split("      - name: Require the web's staging-verified build before the proxy changes\n")[1]
    ?.split("\n      - name:")[0];
  assert.ok(preflight, "Missing web release preflight");
  assert.match(preflight, /if: inputs.target == 'both'/);
  assert.match(preflight, /TRANSIT_SOURCE_SHA: \$\{\{ steps.candidate.outputs.sha \}\}/);
  assert.match(preflight, /run: node .github\/scripts\/web-artifact-promotion.mjs release/);
  assert.doesNotMatch(preflight, /CLOUDFLARE_API_TOKEN|wrangler/);
  const step = (name) => proxy.indexOf(`      - name: ${name}\n`);
  assert.ok(step("Resolve the commit to promote") < step("Require the web's staging-verified build before the proxy changes"));
  assert.ok(step("Require the web's staging-verified build before the proxy changes") < step("Deploy production data proxy Worker"));
  assert.equal(proxy.split("CLOUDFLARE_API_TOKEN:").length - 1, 1, "the deploy is the proxy job's only Cloudflare call");
  // A rotated or new secret reaches production exactly as it reaches staging.
  const required = readFileSync(new URL("../../apps/data-proxy/wrangler.toml", import.meta.url), "utf8")
    .split("\n[secrets]\nrequired = [\n")[1].split("\n]")[0].match(/"(\w+)"/g).map((name) => name.slice(1, -1));
  const staging = readFileSync(new URL("../workflows/deploy-data-proxy.yml", import.meta.url), "utf8");
  const sent = (source) => source.match(/const names = \[([\s\S]*?)\];/)[1].match(/'(\w+)'/g).map((name) => name.slice(1, -1));
  assert.deepEqual(sent(proxy), required);
  assert.deepEqual(sent(staging), required);
  for (const name of required) assert.ok(proxy.includes(`${name}: \${{ secrets.${name} }}`), name);
  assert.match(proxy, /umask 077/);
  assert.match(proxy, /wrangler\.js" deploy --secrets-file "\$proxy_secrets"/);
  for (const setting of [
    "TRANSIT_BUILD_TARGET: production",
    `PUBLIC_SITE_ORIGIN: ${DEPLOY_TARGETS.production.origin}`,
    'PUBLIC_INDEXING: "true"',
  ]) {
    assert.ok(promote.includes(setting), setting);
    assert.ok(web.includes(setting), setting);
  }
  assert.ok(
    promote.includes("PUBLIC_V1_BASE: https://data.yesid.dev/v1"),
    "keep PUBLIC_V1_BASE in promote-web while earlier verified builds remain promotable",
  );
  for (const source of [promote, proxy]) {
    assert.match(source, /environment: production/);
    assert.match(
      source,
      /group: transit-data-edge-production\n\s+cancel-in-progress: false/,
    );
  }
  // Promotion never builds: it deploys the exact build staging verified and served.
  assert.doesNotMatch(promote, /bun run build/);
  assert.match(promote, /TRANSIT_DEPLOY_TARGET: production/);
  assert.match(promote, /deploy-scope.mjs promotion-candidate/);
  assert.match(promote, /web-artifact-promotion.mjs release/);
  assert.match(promote, /ref: \$\{\{ steps.candidate.outputs.sha \}\}/);
  assert.match(promote, /run-id: \$\{\{ steps.release.outputs.run_id \}\}/);
  assert.match(promote, /TRANSIT_PRODUCER_RUN_ID: \$\{\{ steps.release.outputs.producer_run_id \}\}/);
  assert.match(promote, /wrangler deploy --name transit1-web\n/);
  assert.match(promote, /id: previous\n\s+if: .*steps.locked_scope.outputs.bootstrap == 'false'/);
  assert.match(promote, /ROLLBACK_VERSION: \$\{\{ steps.previous.outputs.version_id \}\}/);
  const order = [
    "Validate promotion request",
    "Resolve the commit to promote",
    "Find its staging-verified build",
    "Keep main's production checks",
    "Check out the promoted commit",
    "Recheck the commit inside the production lock",
    "Restore the verified deployment build",
    "Capture rollback version before deployment",
    "Check that the main address does not forward to the old one",
    "Deploy production Worker",
    "Verify deployed source identity",
    "Verify web indexing policy, public v2 and city pages",
  ].map((name) => promote.indexOf(`- name: ${name}\n`));
  assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), String(order));
  assert.match(promote, /post-deploy-layout\.mjs" smoke/);
  // Only a production web deploy redirects the old address, so only it needs the loop check.
  const [, guard] = promote.split("- name: Check that the main address does not forward to the old one\n");
  assert.match(guard, /^ {8}if: steps\.locked_scope\.outputs\.deploy_web == 'true'\n {8}run: node .*post-deploy-layout\.mjs" address\n/);
  assert.doesNotMatch(guard.split("\n      - name:")[0], /continue-on-error|\|\|/);
  assert.doesNotMatch(proxy, /post-deploy-layout\.mjs" address/);
  assert.doesNotMatch(web, /post-deploy-layout\.mjs"? address/);
  assert.match(promote, /post-deploy-layout\.mjs" report/);
});

function runStep(name, cwd, env = {}) {
  const block = workflow
    .split(`      - name: ${name}\n`)[1]
    ?.split("\n      - name:")[0];
  assert.ok(block, `Missing ${name}`);
  const body = block
    .split("        run: |\n")[1]
    .split("\n")
    // A comment introducing the next step is not part of this one's script.
    .filter((line) => !line.startsWith("      #"))
    .map((line) => line.slice(10))
    .join("\n");
  const script = join(cwd, "step.ps1");
  writeFileSync(script, body);
  return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("data proxy request takes a full commit SHA or nothing, and only its own targets", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-deploy-input-"));
  try {
    for (const ref of [
      " ",
      "--help",
      "main",
      "refs/heads/feature/admin-release",
      "main~1",
      "a".repeat(39),
      `${"a".repeat(40)}\n`,
    ]) {
      const result = runStep("Validate deployment request", directory, {
        REQUESTED_REF: ref,
        DEPLOY_TARGET: "data-proxy",
      });
      assert.notEqual(result.status, 0, ref);
    }
    for (const target of ["invalid", "web"]) {
      const badTarget = runStep("Validate deployment request", directory, {
        REQUESTED_REF: "",
        DEPLOY_TARGET: target,
      });
      assert.notEqual(badTarget.status, 0, target);
    }
    for (const ref of ["", "a".repeat(40)]) {
      const result = runStep("Validate deployment request", directory, {
        REQUESTED_REF: ref,
        DEPLOY_TARGET: "both",
      });
      assert.equal(result.status, 0, result.stderr);
    }
    assert.ok(
      workflow.indexOf("Validate deployment request") <
        workflow.indexOf("Check out main dispatch revision"),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a promotion request takes a full commit SHA or nothing", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-promote-input-"));
  try {
    for (const ref of ["main", "a".repeat(39), "A".repeat(40), "--help", ` ${"a".repeat(40)}`, `${"a".repeat(40)}\n`, `${"a".repeat(40)}\nx`]) {
      const result = runStep("Validate promotion request", directory, { REQUESTED_REF: ref });
      assert.notEqual(result.status, 0, ref);
    }
    for (const ref of ["", "a".repeat(40)]) {
      const result = runStep("Validate promotion request", directory, { REQUESTED_REF: ref, DEPLOY_TARGET: "web" });
      assert.equal(result.status, 0, result.stderr);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("resolved data proxy identity is the selected historical checkout and fails closed without a commit", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-deploy-ref-"));
  const output = join(directory, "env");
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Deploy test",
        "-c",
        "user.email=deploy@example.invalid",
        ...args,
      ],
      { cwd: directory, encoding: "utf8", stdio: "pipe" },
    ).trim();
  try {
    const invalid = runStep("Resolve deployed commit", directory, {
      GITHUB_ENV: output,
    });
    assert.notEqual(invalid.status, 0);
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "Historical source");
    const selected = git("rev-parse", "HEAD");
    git("commit", "--quiet", "--allow-empty", "-m", "Newer main");
    git("checkout", "--quiet", "--detach", selected);
    const resolved = runStep("Resolve deployed commit", directory, {
      GITHUB_ENV: output,
    });
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.equal(
      readFileSync(output, "utf8").trim(),
      `TRANSIT_COMMIT_SHA=${selected}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("deployment summaries use actual Wrangler versions and reject missing deployment receipts", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-deploy-summary-"));
  try {
    const scripts = [
      ...workflow.matchAll(
        /node --input-type=module <<'NODE'\n([\s\S]*?)          NODE/g,
      ),
    ];
    assert.equal(scripts.length, 2);
    for (const [, body] of scripts) {
      const receipt = join(directory, "receipt.ndjson");
      const summary = join(directory, "summary.md");
      const env = {
        ...process.env,
        WRANGLER_OUTPUT_FILE_PATH: receipt,
        GITHUB_STEP_SUMMARY: summary,
        TRANSIT_COMMIT_SHA: "a".repeat(40),
        DEPLOY_TARGET: "web",
      };
      writeFileSync(
        receipt,
        JSON.stringify({ type: "wrangler-session" }) +
          "\n" +
          JSON.stringify({ type: "deploy", version_id: "worker-version-123" }) +
          "\n",
      );
      execFileSync(process.execPath, ["--input-type=module", "-e", body], {
        env,
      });
      const result = readFileSync(summary, "utf8");
      assert.ok(result.includes("a".repeat(40)));
      assert.match(result, /Target: web/);
      assert.match(result, /Worker version: worker-version-123/);
      writeFileSync(receipt, JSON.stringify({ type: "wrangler-session" }));
      assert.throws(() =>
        execFileSync(process.execPath, ["--input-type=module", "-e", body], {
          env,
          stdio: "pipe",
        }),
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("web promotions check production with main's scripts, whatever commit they deploy", () => {
  const promote = jobIn("promote-web");
  const control = '"$RUNNER_TEMP/transit-web-checks/.github/scripts';
  // Every production check after the checkout runs main's copy, never the promoted commit's.
  assert.doesNotMatch(promote, /node \.github\/scripts\/(?:post-deploy-layout|deploy-scope)\.mjs (?:locked|address|verify|policy|smoke|report)/);
  for (const check of [
    "deploy-scope.mjs\" locked",
    "post-deploy-layout.mjs\" address",
    "post-deploy-layout.mjs\" verify",
    "post-deploy-layout.mjs\" policy",
    "post-deploy-layout.mjs\" smoke",
    "post-deploy-layout.mjs\" report",
  ]) {
    assert.ok(promote.includes(`node ${control}/${check}`), check);
  }
  const directory = mkdtempSync(join(tmpdir(), "transit-web-checks-"));
  const assets = [
    ".github/scripts/deploy-scope.mjs",
    ".github/scripts/worker-rollback.mjs",
    ".github/scripts/post-deploy-layout.mjs",
    ".github/scripts/layout-setup-result.mjs",
    ".github/scripts/alert-issue.sh",
    "apps/data-proxy/scripts/probe-v2.mjs",
  ];
  try {
    const root = join(directory, "checkout");
    const temporary = join(directory, "runner");
    mkdirSync(temporary, { recursive: true });
    for (const asset of assets) {
      mkdirSync(join(root, asset, ".."), { recursive: true });
      writeFileSync(join(root, asset), readFileSync(new URL(`../../${asset}`, import.meta.url)));
    }
    const result = runStep("Keep main's production checks", root, { RUNNER_TEMP: temporary });
    assert.equal(result.status, 0, result.stderr);
    const kept = join(temporary, "transit-web-checks");
    // The whole scripts folder is kept, so a module the checks import later is kept too.
    assert.ok(readFileSync(join(kept, ".github/scripts/alert-issue.sh")).length > 0);
    for (const asset of assets) {
      assert.deepEqual(
        readFileSync(join(kept, asset)),
        readFileSync(new URL(`../../${asset}`, import.meta.url)),
        asset,
      );
    }
    // The copies load on their own: every module they import was kept with them.
    for (const entry of [".github/scripts/post-deploy-layout.mjs", ".github/scripts/deploy-scope.mjs"]) {
      const loaded = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(join(kept, entry)).href)});`],
        { encoding: "utf8" },
      );
      assert.equal(loaded.status, 0, loaded.stderr);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("older application refs use deployment control files preserved from the main dispatch revision", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-deploy-control-"));
  const assets = [
    ".nvmrc",
    ".bun-version",
    "apps/data-proxy/scripts/probe-v2.mjs",
  ];
  function step(name) {
    const block = workflow
      .split(`      - name: ${name}\n`)[1]
      ?.split("\n      - name:")[0];
    assert.ok(block, `Missing ${name}`);
    return block
      .split("        run: |\n")[1]
      .split("\n")
      .map((line) => line.slice(10))
      .join("\n");
  }
  try {
    const root = join(directory, "checkout");
    const temporary = join(directory, "runner");
    mkdirSync(root);
    mkdirSync(temporary);
    for (const asset of assets) {
      mkdirSync(join(root, asset, ".."), { recursive: true });
      writeFileSync(join(root, asset), `main control: ${asset}`);
    }
    const run = (name) => {
      const script = join(directory, "step.ps1");
      writeFileSync(script, step(name));
      execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", script], {
        cwd: root,
        env: { ...process.env, RUNNER_TEMP: temporary },
        stdio: "pipe",
      });
    };
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ devDependencies: { wrangler: wranglerPin } }),
    );
    writeFileSync(join(root, ".nvmrc"), nodePin + "\n");
    writeFileSync(join(root, ".bun-version"), bunPin + "\n");
    run("Preserve main deployment controls");
    // Model checkout of a historical ref that has none of these controls.
    for (const asset of assets) rmSync(join(root, asset));
    // Actual old metadata: no Node file and Wrangler lives in data-proxy.
    const historical = JSON.stringify({
      name: "transit",
      private: true,
      workspaces: ["apps/*", "packages/*"],
      devDependencies: { turbo: "^2.5.0" },
    });
    writeFileSync(join(root, "package.json"), historical);
    assert.equal(JSON.parse(historical).devDependencies?.wrangler, undefined);
    const control = join(temporary, "transit-deploy-control");
    assert.equal(readFileSync(join(control, ".nvmrc"), "utf8").trim(), nodePin);
    assert.equal(
      readFileSync(join(control, ".bun-version"), "utf8").trim(),
      bunPin,
    );
    assert.equal(
      JSON.parse(readFileSync(join(control, "package.json"), "utf8"))
        .dependencies.wrangler,
      wranglerPin,
    );
    assert.match(workflow, /node-version-file: \.nvmrc/);
    assert.ok(
      workflow.indexOf("Set up deployment Node") <
        workflow.indexOf("Check out deployment ref"),
    );
    assert.match(workflow, /bun-version-file: \.bun-version/);
    assert.ok(
      workflow.indexOf("Set up deployment Bun") <
        workflow.indexOf("Check out deployment ref"),
    );
    assert.match(workflow, /run: bun install --frozen-lockfile/);
    assert.doesNotMatch(jobIn("promote-data-proxy"), /uses: \.\/\.github\/actions\/setup/);
    for (const asset of assets.slice(2)) {
      assert.equal(
        readFileSync(join(temporary, "transit-deploy-control", asset), "utf8"),
        `main control: ${asset}`,
      );
    }
    assert.match(
      workflow,
      /node "\$RUNNER_TEMP\/transit-deploy-control\/apps\/data-proxy\/scripts\/probe-v2.mjs"/,
    );
    assert.ok(
      workflow.indexOf("Preserve main deployment controls") <
        workflow.indexOf("Check out deployment ref"),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
