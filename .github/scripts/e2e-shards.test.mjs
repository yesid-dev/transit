import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  estimateGroupSeconds,
  groupRows,
  parsePreloadArg,
  planShards,
} from "./e2e-shards.mjs";

const workflow = readFileSync(
  new URL("../workflows/web.yml", import.meta.url),
  "utf8",
);
const config = readFileSync(
  new URL("../../apps/web/e2e/playwright.config.ts", import.meta.url),
  "utf8",
);
const plannerPath = fileURLToPath(new URL("./e2e-shards.mjs", import.meta.url));
const e2eJob = workflow.split("\n  e2e:\n")[1]?.split(/\n {2}[\w-]+:\n/)[0];
assert.ok(e2eJob, "Missing e2e job");

const step = (name) => {
  const block = e2eJob
    .split(`      - name: ${name}\n`)[1]
    ?.split("\n      - name:")[0];
  assert.ok(block, `Missing e2e step: ${name}`);
  return block;
};

const evaluateIf = (block) => {
  const match = block.match(/^\s+if: \$\{\{ (.+) \}\}$/m);
  assert.ok(match, `Missing if expression in:\n${block}`);
  return new Function(
    "github",
    "matrix",
    "steps",
    "success",
    "failure",
    "cancelled",
    `return (${match[1]});`,
  );
};

const fakeCatalog = (specs) => ({
  config: {},
  errors: [],
  suites: [
    {
      title: "root",
      specs: specs.map(([project, file, count]) => ({
        file,
        tests: Array.from({ length: count }, () => ({ projectName: project })),
      })),
    },
  ],
});

test("e2e builds once, plans time-balanced shards, and isolates line-record-edition into a single-worker pass", () => {
  const build = step("Build e2e app");
  const main = step("e2e");
  const single = step("e2e (line-record-edition)");
  assert.ok(
    e2eJob.indexOf("name: Build e2e app\n") < e2eJob.indexOf("name: e2e\n"),
  );
  assert.ok(
    e2eJob.indexOf("name: e2e\n") <
      e2eJob.indexOf("name: e2e (line-record-edition)\n"),
  );
  assert.match(e2eJob, /timeout-minutes:\s*15\b/);
  assert.match(build, /id: build\n\s+run: bun run build\n/);
  assert.doesNotMatch(main, /bun run build/);
  assert.doesNotMatch(single, /bun run build/);
  assert.match(main, /TRANSIT_E2E_EXCLUDE_LINE_RECORD_EDITION: "1"/);
  assert.doesNotMatch(single, /TRANSIT_E2E_EXCLUDE_LINE_RECORD_EDITION/);
  assert.doesNotMatch(main, /continue-on-error:\s*true/);
  assert.doesNotMatch(single, /continue-on-error:\s*true/);
  assert.match(main, /--list --reporter=json/);
  assert.match(main, /node \.\.\/\.\.\/\.github\/scripts\/e2e-shards\.mjs/);
  assert.match(main, /--test-list="\$RUNNER_TEMP\/e2e-plan\/shard-\$\{SHARD_INDEX\}\.txt"/);
  assert.doesNotMatch(main, /--shard=/);
  assert.match(
    main,
    /projects=\(--project=http --project=phone --project=desktop\)\n\s+preload_shards="1,3"/,
  );
  assert.match(
    main,
    /projects=\(--project=http --project=phone --project=tablet --project=desktop --project=reduced-motion --project=light --project=dark\)\n\s+preload_shards="1,2,3"/,
  );
  assert.match(single, /--workers=1\b/);
  assert.doesNotMatch(single, /--shard=/);
  assert.match(single, /line-record-edition\\\.spec\\\.ts\$/);
  // Local runs keep line-record-edition enabled unless the CI switch is explicitly set.
  assert.match(
    config,
    /process\.env\.TRANSIT_E2E_EXCLUDE_LINE_RECORD_EDITION === '1'/,
  );
  assert.match(
    config,
    /lineRecordEditionSpec = \/\(\?:[\^]\|\[\\\\\/\]\)line-record-edition\\\.spec\\\.ts\$\//,
  );
});

test("single-worker pass covers every project on preloaded shards and still runs after a main-pass failure", () => {
  const single = step("e2e (line-record-edition)");
  const runs = evaluateIf(single);

  for (const event of [
    "pull_request",
    "merge_group",
    "push",
    "workflow_dispatch",
  ]) {
    const shards =
      event === "pull_request"
        ? [1, 2, 3, 4, 5, 6, 7, 8]
        : [1, 2, 3, 4, 5, 6];
    const selected = [];
    for (const shard of shards) {
      for (const buildOutcome of ["success", "failure", "skipped"]) {
        for (const mainFailed of [false, true]) {
          for (const isCancelled of [false, true]) {
            const actual = runs(
              { event_name: event },
              { shard },
              { build: { outcome: buildOutcome } },
              () => !mainFailed && !isCancelled,
              () => mainFailed && !isCancelled,
              () => isCancelled,
            );
            const expectedShard =
              event === "pull_request"
                ? [1, 2, 3].includes(shard)
                : [1, 3].includes(shard);
            const expected =
              !isCancelled && buildOutcome === "success" && expectedShard;
            assert.equal(
              actual,
              expected,
              `${event} shard=${shard} build=${buildOutcome} mainFailed=${mainFailed} cancelled=${isCancelled}`,
            );
          }
        }
      }
      if (
        runs(
          { event_name: event },
          { shard },
          { build: { outcome: "success" } },
          () => true,
          () => false,
          () => false,
        )
      )
        selected.push(shard);
    }
    assert.deepEqual(
      selected,
      event === "pull_request" ? [1, 2, 3] : [1, 3],
      `selected shards for ${event}`,
    );
  }

  assert.match(single, /1\) project=phone ;;/);
  assert.match(single, /2\) project=tablet ;;/);
  assert.match(single, /3\) project=desktop ;;/);
});

test("both e2e passes upload traces and reports from separate directories under distinct artifact names", () => {
  const mainUpload = step("Upload e2e failure evidence");
  const single = step("e2e (line-record-edition)");
  const singleUpload = step("Upload line-record-edition failure evidence");

  const mainName = mainUpload.match(/^\s+name: (.+)$/m)?.[1];
  const singleName = singleUpload.match(/^\s+name: (.+)$/m)?.[1];
  assert.ok(mainName && singleName);
  assert.notEqual(mainName, singleName);

  // Separate output and HTML report directories prevent the single-worker pass from wiping main-pass evidence.
  assert.match(
    single,
    /PLAYWRIGHT_HTML_OUTPUT_DIR: \$\{\{ runner\.temp \}\}\/e2e-line-record-edition\/playwright-report/,
  );
  assert.match(
    single,
    /--output="\$RUNNER_TEMP\/e2e-line-record-edition\/test-results"/,
  );
  assert.match(mainUpload, /apps\/web\/test-results\/\*\*\/trace\.zip/);
  assert.match(mainUpload, /apps\/web\/playwright-report\//);
  assert.match(
    singleUpload,
    /\$\{\{ runner\.temp \}\}\/e2e-line-record-edition\/test-results\/\*\*\/trace\.zip/,
  );
  assert.match(
    singleUpload,
    /\$\{\{ runner\.temp \}\}\/e2e-line-record-edition\/playwright-report\//,
  );

  // Each upload runs only when its own pass failed and the job was not cancelled.
  const mainRuns = evaluateIf(mainUpload);
  const singleRuns = evaluateIf(singleUpload);
  for (const [e2eOutcome, singleOutcome, isCancelled] of [
    ["success", "success", false],
    ["failure", "success", false],
    ["success", "failure", false],
    ["failure", "failure", false],
    ["failure", "skipped", false],
    ["failure", "failure", true],
    ["skipped", "skipped", false],
  ]) {
    const anyFailed = e2eOutcome === "failure" || singleOutcome === "failure";
    const steps = {
      e2e: { outcome: e2eOutcome },
      e2e_line_record_edition: { outcome: singleOutcome },
    };
    const call = (fn) =>
      fn(
        {},
        {},
        steps,
        () => !anyFailed && !isCancelled,
        () => anyFailed && !isCancelled,
        () => isCancelled,
      );
    assert.equal(
      call(mainRuns),
      !isCancelled && e2eOutcome === "failure",
      `main upload e2e=${e2eOutcome} single=${singleOutcome} cancelled=${isCancelled}`,
    );
    assert.equal(
      call(singleRuns),
      !isCancelled && singleOutcome === "failure",
      `single upload e2e=${e2eOutcome} single=${singleOutcome} cancelled=${isCancelled}`,
    );
  }
});

test("planner partitions every spec group exactly once, accounts for preloaded shards, and is deterministic", () => {
  const catalog = fakeCatalog([
    ["http", "health.spec.ts", 2],
    ["phone", "a.spec.ts", 40],
    ["phone", "map-reports.spec.ts", 32],
    ["tablet", "a.spec.ts", 40],
    ["tablet", "map-reports.spec.ts", 32],
    ["desktop", "a.spec.ts", 40],
    ["desktop", "map-reports.spec.ts", 32],
    ["desktop", "z.spec.ts", 20],
    ["light", "accessibility.spec.ts", 56],
    ["dark", "accessibility.spec.ts", 56],
    ["reduced-motion", "map-reduced-motion.spec.ts", 1],
  ]);

  const first = planShards(catalog, 4, [1, 3]);
  const second = planShards(catalog, 4, [1, 3]);
  assert.deepEqual(first, second);

  const allSelectors = first.flatMap((shard) => shard.selectors);
  assert.equal(allSelectors.length, 11);
  assert.equal(new Set(allSelectors).size, 11);

  // Desktop and map specs weight higher than ordinary phone cases, and preloaded shards
  // receive less main-pass work to leave room for the single-worker pass.
  assert.ok(
    estimateGroupSeconds({ project: "desktop", file: "a.spec.ts", cases: 10 }) >
      estimateGroupSeconds({ project: "phone", file: "a.spec.ts", cases: 10 }),
  );
  assert.ok(
    estimateGroupSeconds({
      project: "desktop",
      file: "map-reports.spec.ts",
      cases: 10,
    }) >
      estimateGroupSeconds({ project: "desktop", file: "a.spec.ts", cases: 10 }),
  );
  const preloadedCases = first[0].cases + first[2].cases;
  const plainCases = first[1].cases + first[3].cases;
  assert.ok(preloadedCases < plainCases);
});

test("planner fails closed on invalid catalogs, load errors, native sharding, and invalid CLI args", () => {
  assert.throws(() => groupRows({ errors: [{ message: "boom" }], suites: [] }));
  assert.throws(() => groupRows({ config: { shard: { current: 1, total: 2 } }, suites: [] }));
  assert.throws(() => groupRows({ suites: [] }));
  assert.throws(() =>
    groupRows(fakeCatalog([["desktop", "../escape.spec.ts", 1]])),
  );
  assert.throws(() =>
    groupRows(fakeCatalog([["desktop", "not-a-spec.ts", 1]])),
  );
  assert.throws(() =>
    planShards(fakeCatalog([["desktop", "a.spec.ts", 1]]), 2),
  );
  assert.throws(() =>
    planShards(
      fakeCatalog([
        ["desktop", "a.spec.ts", 1],
        ["phone", "a.spec.ts", 1],
      ]),
      2,
      [3],
    ),
  );
  assert.throws(() => parsePreloadArg("1,a"));

  // CLI smoke check: writes one exact shard file from a catalog.
  const dir = mkdtempSync(join(tmpdir(), "transit-e2e-shards-"));
  try {
    const catalogFile = join(dir, "catalog.json");
    const shard1 = join(dir, "shard-1.txt");
    const shard2 = join(dir, "shard-2.txt");
    writeFileSync(
      catalogFile,
      JSON.stringify(
        fakeCatalog([
          ["phone", "a.spec.ts", 10],
          ["desktop", "map-reports.spec.ts", 10],
          ["light", "accessibility.spec.ts", 10],
        ]),
      ),
    );
    execFileSync(
      process.execPath,
      [plannerPath, catalogFile, shard1, "1", "2", "1"],
      { stdio: "pipe" },
    );
    execFileSync(
      process.execPath,
      [plannerPath, catalogFile, shard2, "2", "2", "1"],
      { stdio: "pipe" },
    );
    const lines = [
      ...readFileSync(shard1, "utf8").trim().split("\n"),
      ...readFileSync(shard2, "utf8").trim().split("\n"),
    ].sort();
    assert.deepEqual(lines, [
      "[desktop] › map-reports.spec.ts",
      "[light] › accessibility.spec.ts",
      "[phone] › a.spec.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
