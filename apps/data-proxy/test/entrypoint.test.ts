import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { after } from "node:test";
import type { ProxyBindings } from "../src/types.ts";

const VIRTUAL_WORKERS = "virtual:cloudflare-workers";
const VIRTUAL_PUBLIC_ASSETS = "virtual:generated-public-cities";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: VIRTUAL_WORKERS };
    }
    if (specifier === "./.generated-public-cities.json") {
      return { shortCircuit: true, url: VIRTUAL_PUBLIC_ASSETS };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_WORKERS) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class WorkerEntrypoint {
            constructor(ctx, env) {
              this.ctx = ctx;
              this.env = env;
            }
          }
        `,
      };
    }
    if (url === VIRTUAL_PUBLIC_ASSETS) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export default {
            cities: ["stm", "octranspo"],
            openDataCities: ["stm", "octranspo"],
            retiredBasemaps: {
              "/v1/stm/static/basemap/montreal.pmtiles": "https://data.yesid.dev/v2/stm/basemap/montreal.pmtiles",
            },
            defaultCity: "stm",
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

after(() => {
  hooks.deregister();
});

const { default: entrypoint, Questions } = await import("../src/entrypoint.ts");

function makeExecutionContext(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

function makeEnv(overrides: ProxyBindings = {}) {
  const engineCalls: Request[] = [];
  const limitKeys: string[] = [];
  const env = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "entry-token",
    ENGINE: {
      async fetch(request: Request) {
        engineCalls.push(request);
        const { pathname } = new URL(request.url);
        if (pathname === "/healthz") return Response.json({ boot_id: "boot-1" });
        if (pathname === "/cities") {
          return Response.json({
            answer_revision: "0123456789abcdef",
            cleaning_version: 12,
            default_provider: "stm",
            providers: [
              {
                id: "stm",
                timezone: "America/Toronto",
                labels: { en: { operator: "STM" }, fr: { operator: "STM" } },
                download_licence: {
                  checked_on: "2026-11-22",
                  name: { en: "Fixture", fr: "Fixture" },
                  attribution: { en: "STM", fr: "STM" },
                  url: { en: "https://example.org", fr: "https://example.org" },
                  limits: { en: "As is", fr: "Tel quel" },
                  non_endorsement: { en: "Independent", fr: "Independant" },
                  source: { en: "STM", fr: "de la STM" },
                },
              },
            ],
          });
        }
        return Response.json({ value: { on_time: 0.9 } }, {
          headers: {
            "x-transit-cleaning-version": "12",
            "x-transit-answer-revision": "0123456789abcdef",
            "x-transit-days-pending": "0",
          },
        });
      },
    },
    QUESTION_LIMIT: {
      async limit({ key }: { key: string }) {
        limitKeys.push(key);
        return { success: true };
      },
    },
    ...overrides,
  } as unknown as Env;
  return { env, engineCalls, limitKeys };
}

test("default entrypoint delegates public routes with generated public cities and retired basemaps", async () => {
  const { env } = makeEnv();
  const redirect = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v1/stm/static/basemap/montreal.pmtiles"),
    env,
    makeExecutionContext(),
  );
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "https://data.yesid.dev/v2/stm/basemap/montreal.pmtiles");

  const privateLive = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v2/private-city/live"),
    env,
    makeExecutionContext(),
  );
  assert.equal(privateLive.status, 404);
});

test("Questions entrypoint probes engine health on GET /v2/health and routes bound questions", async () => {
  const { env, engineCalls, limitKeys } = makeEnv();
  const questions = new Questions(makeExecutionContext(), env);

  const health = await questions.fetch(new Request("https://data.yesid.dev/v2/health"));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { engine: "ok" });
  const firstEngineCall = engineCalls[0];
  assert.ok(firstEngineCall);
  assert.equal(new URL(firstEngineCall.url).pathname, "/healthz");

  // Non-GET /v2/health does not probe /healthz and returns 405 from serveBoundQuestion.
  const postHealth = await questions.fetch(
    new Request("https://data.yesid.dev/v2/health", { method: "POST" }),
  );
  assert.equal(postHealth.status, 405);
  assert.equal(engineCalls.length, 1);

  // Private live city stays hidden behind the generated publicCities set.
  const hidden = await questions.fetch(new Request("https://data.yesid.dev/v2/private-city/live"));
  assert.equal(hidden.status, 404);

  // Bound question forwards visitor IP for rate limiting and strips it upstream.
  const boundA = await questions.fetch(new Request(
    "https://data.yesid.dev/v2/stm/measure?measure=on_time&from=2020-01-01&to=2020-01-02",
    { headers: { "cf-connecting-ip": "192.0.2.1", "x-transit-visitor-ip": "198.51.100.7" } },
  ));
  assert.equal(boundA.status, 200);
  const measureRequest = engineCalls.find((req) => new URL(req.url).pathname === "/measure");
  assert.ok(measureRequest);
  assert.equal(measureRequest.headers.get("x-transit-visitor-ip"), null);

  const boundB = await questions.fetch(new Request(
    "https://data.yesid.dev/v2/stm/measure?measure=on_time&from=2020-01-01&to=2020-01-02&line=24",
    { headers: { "cf-connecting-ip": "192.0.2.2", "x-transit-visitor-ip": "198.51.100.7" } },
  ));
  assert.equal(boundB.status, 200);
  // Same x-transit-visitor-ip yields the same rate-limit key even when cf-connecting-ip differs.
  assert.equal(limitKeys.length, 2);
  assert.equal(limitKeys[0], limitKeys[1]);
});

test("Questions entrypoint routes downloads and uses x-transit-visitor-ip for admission", async (t) => {
  const { env, limitKeys } = makeEnv({
    TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "fixture-key",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "fixture-secret",
  });
  // Questions instantiates the production Workers adapter, which reads globalThis.fetch.
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));

  const questions = new Questions(makeExecutionContext(), env);
  const first = await questions.fetch(new Request("https://data.yesid.dev/v2/stm/download?date=2026-11-20", {
    headers: { "cf-connecting-ip": "192.0.2.10", "x-transit-visitor-ip": "203.0.113.5" },
  }));
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { status: string }).status, "missing");

  const second = await questions.fetch(new Request("https://data.yesid.dev/v2/stm/download?date=2026-11-20", {
    headers: { "cf-connecting-ip": "192.0.2.20", "x-transit-visitor-ip": "203.0.113.5" },
  }));
  assert.equal(second.status, 200);

  const third = await questions.fetch(new Request("https://data.yesid.dev/v2/stm/download?date=2026-11-20", {
    headers: { "cf-connecting-ip": "192.0.2.10", "x-transit-visitor-ip": "203.0.113.6" },
  }));
  assert.equal(third.status, 200);

  assert.equal(limitKeys.length, 3);
  assert.equal(limitKeys[0], limitKeys[1]);
  assert.notEqual(limitKeys[0], limitKeys[2]);
});
