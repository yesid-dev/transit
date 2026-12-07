import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const read = (name) =>
  readFileSync(new URL(`../workflows/${name}`, import.meta.url), "utf8");
const workflow = read("web.yml");
const rollback = read("rollback.yml");
const promotion = read("deploy-now.yml");
const jobIn = (source, name) =>
  source.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[\w-]+:\n/)[0];
const job = (name) => jobIn(workflow, name);

test("production and queue gates keep the complete PR grid out of the deploy path", () => {
  assert.match(job("layout"), /github.event_name == 'pull_request'/);
  assert.match(job("post-deploy-layout"), /needs: \[deploy-staging, web-dependencies\]/);
  assert.match(job("post-deploy-layout"), /steps: \*layout-steps/);
  assert.match(job("layout"), /steps: &layout-steps/);
  assert.match(
    job("layout"),
    /bun x playwright test -c e2e\/playwright.config.ts --project=layout-\* --workers=2 --test-list=/,
  );
  assert.ok(
    job("layout").indexOf("name: Build layout test app") <
      job("layout").indexOf("name: layout\n"),
  );
  assert.match(
    job("post-deploy-layout"),
    /shard: \[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12\]/,
  );
  assert.match(job("ci"), /GITHUB_EVENT_NAME -ne 'pull_request'/);
  assert.match(
    job("deploy-staging"),
    /needs: \[ci, deploy_scope, ci-work, web-dependencies\]/,
  );
  assert.doesNotMatch(job("deploy-staging"), /needs:.*post-deploy/);
  assert.match(
    workflow,
    /group: web-\$\{\{ github.ref == 'refs\/heads\/main' && github.run_id \|\| github.ref \}\}/,
  );
});

test("promotion binds download and restoration to the selected run and keeps the source-build fallback", () => {
  assert.match(
    job("ci-work"),
    /node .github\/scripts\/web-artifact-promotion.mjs/,
  );
  assert.match(
    job("ci-work"),
    /if: steps.promote.outputs.promoted != 'true'\n\s+run: bun run build/,
  );
  assert.match(
    job("ci-work"),
    /run-id: \$\{\{ steps.promote.outputs.run_id \}\}/,
  );
  assert.match(
    job("deploy-staging"),
    /TRANSIT_PRODUCER_RUN_ID: \$\{\{ needs.ci.outputs.producer_run_id \}\}/,
  );
  assert.match(
    job("deploy-staging"),
    /run-id: \$\{\{ needs.ci.outputs.producer_run_id \}\}/,
  );
  assert.doesNotMatch(
    job("deploy_scope"),
    /github.event.before|TRANSIT_DEPLOY_BEFORE/,
  );
});

test("post-deploy failures use the shared alert, and rollback and promotion share the production lock", () => {
  assert.match(job("post-deploy-result"), /issues: write/);
  assert.match(job("post-deploy-result"), /post-deploy-layout.mjs report/);
  assert.match(job("post-deploy-result"), /TRANSIT_DEPLOY_TARGET: staging/);
  assert.match(rollback, /workflow_dispatch:/);
  assert.match(rollback, /required: false/);
  assert.doesNotMatch(rollback, /\n  push:|\n  pull_request:|needs:/);
  for (const source of [jobIn(promotion, "promote-web"), rollback]) {
    assert.match(source, /environment: production/);
    assert.match(
      source,
      /group: transit-data-edge-production\n\s+cancel-in-progress: false/,
    );
  }
  // Staging never waits behind a promotion, and never holds the production lock.
  assert.match(job("deploy-staging"), /environment: staging/);
  assert.match(job("deploy-staging"), /group: transit-web-staging\n\s+cancel-in-progress: false/);
});

test("a successful deploy receipt survives failed verification and controls reporting", () => {
  const deploy = job("deploy-staging");
  assert.match(deploy, /deployed: \$\{\{ steps.deploy.outputs.deployed \}\}/);
  assert.match(deploy, /node .github\/scripts\/deploy-scope.mjs locked/);
  assert.match(deploy, /TRANSIT_DEPLOY_TARGET: staging/);
  assert.match(deploy, /wrangler deploy --env staging/);
  assert.doesNotMatch(deploy, /r2 bucket cors set|vars.PUBLIC_(?:PLAUSIBLE|CF_BEACON)/);
  assert.match(job("preview"), /!github.event.pull_request.draft/);
  assert.match(job("preview"), /versions upload --env staging/);
  assert.match(job("preview"), /id: upload\n\s+if: steps.preview_ready.outputs.ready == 'true'/);
  assert.match(job("preview"), /Build \(adapter-cloudflare\)[\s\S]*?PUBLIC_INDEXING: "false"\n\s+run: bun run build/);
  assert.match(deploy, /TRANSIT_WAIT_FOR_DOMAIN: .*steps.locked_scope.outputs.bootstrap == 'true' \|\| steps.locked_scope.outputs.recovery == 'true'/);
  assert.match(deploy, /post-deploy-layout.mjs policy/);
  assert.match(deploy, /post-deploy-layout.mjs smoke/);
  assert.match(deploy, /&& printf 'deployed=true\\n'/);
  for (const name of ["post-deploy-layout", "post-deploy-result"]) {
    assert.match(
      job(name),
      /always\(\) && needs.deploy-staging.outputs.deployed == 'true'/,
    );
    assert.doesNotMatch(
      job(name),
      /needs.deploy-staging.result == 'success'/,
    );
  }
  assert.match(
    job("post-deploy-layout"),
    /outputs.identity_verified == 'true'/,
  );
  assert.match(
    job("post-deploy-result"),
    /DEPLOY_RESULT: \$\{\{ needs.deploy-staging.result \}\}/,
  );
});

test("staging publishes for promotion only the build it verified and served", () => {
  const deploy = job("deploy-staging");
  const publish = deploy.split("      - name: Publish the staging-verified build for promotion\n")[1]
    ?.split("\n      - name:")[0];
  assert.ok(publish, "Missing release publication");
  assert.match(publish, /if: steps.smoke.outcome == 'success'/);
  assert.ok(
    publish.includes(
      "name: transit-web-release-${{ github.sha }}-${{ needs.ci.outputs.producer_run_id }}-${{ needs.ci.outputs.producer_attempt }}-${{ needs.ci.outputs.manifest_sha256 }}",
    ),
  );
  assert.match(publish, /path: \$\{\{ runner.temp \}\}\/transit-web-build\/\n/);
  assert.match(publish, /retention-days: 30/);
  assert.ok(deploy.indexOf("id: smoke") < deploy.indexOf("Publish the staging-verified build"));
  // Separate carry lineages: staging builds never become production's carried files.
  assert.match(deploy, /key: transit-web-staging-immutable-/);
  assert.match(jobIn(promotion, "promote-web"), /restore-keys: transit-web-immutable-\n/);
});

// The parts of a workflow this guard needs: its triggers and the text of every run: scalar. The
// repository's scripts have no YAML library, so this reads the GitHub Actions shapes in use: an
// `on:` mapping, list or scalar, and run: values that are plain, literal (|) or folded (>), with
// shell line continuations joined. A workflow without an `on:` key fails the guard.
function workflowShape(name, source) {
  const lines = source.replace(/\r/g, "").split("\n");
  const at = lines.findIndex((line) => /^(?:on|"on"|'on'):(?:\s|$)/.test(line));
  assert.ok(at >= 0, `${name}: no on: block`);
  const inline = lines[at].replace(/^[^:]+:\s*/, "").replace(/\s+#.*$/, "").trim();
  const triggers = [];
  if (inline) {
    for (const value of inline.replace(/^\[|\]$/g, "").split(","))
      if (value.trim()) triggers.push(value.trim().replace(/^["']|["']$/g, ""));
  } else {
    for (const line of lines.slice(at + 1)) {
      if (/^\S/.test(line)) break;
      const key = line.match(/^ {2}["']?([A-Za-z_]+)["']?:/);
      if (key) triggers.push(key[1]);
    }
  }
  assert.ok(triggers.length > 0, `${name}: empty on: block`);
  const commands = [];
  for (const [index, line] of lines.entries()) {
    const run = line.match(/^(\s*)(?:- )?run:\s*(.*)$/);
    if (!run) continue;
    let value = run[2].trim();
    if (/^[|>][-+]?$/.test(value)) {
      const folded = value.startsWith(">");
      const body = [];
      for (const next of lines.slice(index + 1)) {
        if (next.trim() !== "" && next.match(/^\s*/)[0].length <= run[1].length) break;
        body.push(next.trim());
      }
      value = body.join(folded ? " " : "\n");
    }
    commands.push(value.replace(/\\\n\s*/g, " "));
  }
  return { triggers, commands };
}

const AUTOMATIC = new Set([
  "push", "pull_request", "pull_request_target", "merge_group", "schedule",
  "workflow_run", "repository_dispatch", "workflow_call", "check_run", "check_suite",
  "deployment", "release", "issues", "issue_comment", "create", "delete",
]);
const PRODUCTION = /transit1-web|transit-data-proxy(?![\w-])|environment:\s*production\b|worker-rollback\.mjs|deploy:(?:web|data-proxy)\b/;
const MUTATION = /wrangler(?:\.js"?)?\s+(?:deploy|versions\s+(?:upload|deploy)|rollback|triggers\s+deploy|secret\s+(?:put|bulk)|delete)\b[^\n]*/g;

// Every finding of the guard for one workflow, so the rule itself can be tested.
function productionMutations(name, source) {
  const { triggers, commands } = workflowShape(name, source);
  if (!triggers.some((trigger) => AUTOMATIC.has(trigger))) return [];
  const findings = [];
  const production = source.match(PRODUCTION);
  if (production) findings.push(`${name}: names ${production[0]}`);
  for (const command of commands)
    for (const [mutation] of command.matchAll(MUTATION))
      if (!/--env[ =]staging(?![\w-])|--dry-run\b/.test(mutation)) findings.push(`${name}: ${mutation}`);
  return findings;
}

// A merge must never change what a visitor of transit.yesid.dev gets.
test("no automatic workflow can deploy, upload to or roll back a production Worker", () => {
  for (const name of readdirSync(new URL("../workflows/", import.meta.url))) {
    // The data proxy split is separate: this workflow still deploys the production proxy.
    if (name === "deploy-data-proxy.yml") continue;
    assert.deepEqual(productionMutations(name, read(name)), [], name);
  }
  for (const [name, source] of [["deploy-now.yml", promotion], ["rollback.yml", rollback]]) {
    assert.deepEqual(workflowShape(name, source).triggers, ["workflow_dispatch"], name);
  }
});

test("the production guard reads every trigger form and joined commands", () => {
  const steps = (run) => `jobs:\n  deploy:\n    steps:\n      - name: Deploy\n        run: ${run}\n`;
  const flagged = [
    ["on: [push, workflow_dispatch]\n" + steps("wrangler deploy --name x"), /wrangler deploy --name x/],
    ["on: push\n" + steps("wrangler deploy"), /wrangler deploy/],
    ["on:\n  schedule:\n    - cron: '0 * * * *'\n" + steps(">-\n          ../../node_modules/.bin/wrangler deploy\n          --name worker"), /wrangler deploy --name worker/],
    ["on:\n  push:\n" + steps("|\n          node wrangler.js deploy \\\n            --env production"), /deploy\s+--env production/],
    ["on:\n  push:\n" + steps("wrangler versions upload --env staging-like"), /versions upload/],
    ["'on':\n  pull_request:\n" + steps("bun run deploy:web"), /names deploy:web/],
    ["on:\n  push:\n" + steps("echo transit-data-proxy is production"), /names transit-data-proxy/],
    ["on:\n  push:\njobs:\n  x:\n    environment: production\n", /environment: production/],
  ];
  for (const [source, expected] of flagged) {
    const findings = productionMutations("fixture.yml", source);
    assert.equal(findings.length, 1, source);
    assert.match(findings[0], expected, source);
  }
  for (const source of [
    "on:\n  push:\n" + steps(">-\n          wrangler deploy\n          --env staging"),
    "on:\n  push:\n" + steps("wrangler deploy --dry-run"),
    "on:\n  push:\n" + steps("echo transit-data-proxy-staging"),
    "on:\n  workflow_dispatch:\n" + steps("wrangler deploy --name transit1-web"),
  ])
    assert.deepEqual(productionMutations("fixture.yml", source), [], source);
  assert.throws(() => productionMutations("fixture.yml", steps("wrangler deploy")), /no on: block/);
});
