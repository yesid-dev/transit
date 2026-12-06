// What a visitor gets when the Engine that answers is older than the proxy. Each row
// takes the baseline statement, removes what an older Engine lacked, and asks the proxy.
import assert from "node:assert/strict";
import { test } from "node:test";
import baseline from "../src/engine-baseline.json" with { type: "json" };
import { decide, engineCapabilities, type EngineCapabilities } from "../src/engine-skew.ts";
import { parseQuestion } from "../src/question-params.ts";
import type { ProxyBindings } from "../src/types.ts";
import { parsePublicCityCatalog } from "../src/validate.ts";
import worker from "../src/worker.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

const WINDOW = "from=2020-01-01&to=2020-01-02";
const MAP = `/v2/demo/measure?${WINDOW}&view=map`;
const LINES = encodeURIComponent('["A"]');
const ANSWER = { state: ["measured"], value: [1] };

type Statement = EngineCapabilities | "none" | "invalid";
type Change = (engine: EngineCapabilities) => void;

const withoutValue = (question: string, param: string, ...values: string[]): Change => (engine) => {
  const accepted = engine.questions[question]?.[param];
  assert.ok(Array.isArray(accepted), `${question} ${param} lists its values`);
  engine.questions[question]![param] = accepted.filter((value) => !values.includes(value));
};
const withoutParam = (question: string, param: string): Change => (engine) => {
  assert.ok(engine.questions[question]?.[param], `${question} accepts ${param}`);
  delete engine.questions[question]![param];
};
const withoutReading = (measure: string, group: string): Change => (engine) => {
  engine.map_readings = engine.map_readings.filter(([m, g]) => m !== measure || g !== group);
};

function statement(...changes: Change[]): EngineCapabilities {
  const engine = structuredClone(baseline.capabilities) as unknown as EngineCapabilities;
  for (const change of changes) change(engine);
  return engine;
}

interface Row {
  engine: string;
  statement: Statement;
  ask: string;
  /** What the Engine replies when it is asked. */
  reply?: () => Response;
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** The query the Engine was asked, or null when the proxy did not ask. */
  asked: string | null;
}

const ROWS: Row[] = [
  {
    engine: "older Engine without clear runs",
    statement: statement(withoutValue("measure", "measure", "clear_run_time_lost"),
      withoutReading("clear_run_time_lost", "segment")),
    ask: `${MAP}&measure=clear_run_time_lost&group=segment`,
    status: 409, body: { reason: "map_layer_unsupported" }, asked: null,
  },
  {
    engine: "older Engine without waits by line and stop",
    statement: statement(withoutValue("measure", "group", "line_stop"),
      withoutReading("excess_wait_time", "line_stop")),
    ask: `${MAP}&measure=excess_wait_time&group=line_stop&route_type=3`,
    status: 409, body: { reason: "map_layer_unsupported" }, asked: null,
  },
  {
    engine: "older Engine without stretch timing",
    statement: statement(
      withoutValue("measure", "measure", "stretch_timing", "stretch_time_lost", "stretch_clear_run_speed"),
      withoutValue("measure", "group", "stretch"),
    ),
    ask: `${MAP}&measure=stretch_time_lost&group=stretch`,
    status: 409, body: { reason: "map_layer_unsupported" }, asked: null,
  },
  {
    engine: "older Engine without layer filters",
    statement: statement(withoutParam("measure", "lines")),
    ask: `${MAP}&measure=clear_run_time_lost&group=segment&lines=${LINES}`,
    status: 409, body: { reason: "map_layer_unsupported" }, asked: null,
  },
  {
    engine: "older Engine without network corridors",
    statement: statement(withoutReading("mean_time_lost", "segment")),
    ask: `${MAP}&measure=mean_time_lost&group=segment&direction=0`,
    status: 409, body: { reason: "network_corridors_unsupported" }, asked: null,
  },
  {
    engine: "older Engine without the map view, late share by stop",
    statement: statement(withoutParam("measure", "view")),
    ask: `${MAP}&measure=late&group=stop_id`,
    status: 503, body: { message: "engine unavailable" }, headers: { "retry-after": "30" }, asked: null,
  },
  {
    engine: "older Engine without the map view, time lost on one line",
    statement: statement(withoutParam("measure", "view")),
    ask: `${MAP}&measure=mean_time_lost&group=segment&line=51&direction=0`,
    status: 503, body: { message: "engine unavailable" }, headers: { "retry-after": "30" }, asked: null,
  },
  {
    engine: "older Engine without delay distributions",
    statement: statement(withoutValue("measure", "measure", "delay_distribution")),
    ask: `/v2/demo/measure?measure=delay_distribution&${WINDOW}`,
    status: 409, body: { reason: "delay_distribution_unsupported", message: "engine unavailable" }, asked: null,
  },
  {
    engine: "older Engine without schedule map line cuts",
    statement: statement(withoutParam("schedule-map", "lines")),
    ask: `/v2/demo/schedule-map?lines=${LINES}`,
    status: 200, body: ANSWER, asked: "/schedule-map?city=demo",
  },
  {
    engine: "older Engine without a measure that has no narrower form",
    statement: statement(withoutValue("measure", "measure", "on_time")),
    ask: `/v2/demo/measure?measure=on_time&${WINDOW}`,
    reply: () => Response.json({ message: "unknown measure" }, { status: 400 }),
    status: 400, body: { message: "unknown measure" },
    asked: `/measure?city=demo&${WINDOW}&measure=on_time`,
  },
  {
    engine: "failover: the other origin, on another release, refuses a layer the stated Engine draws",
    statement: statement(),
    ask: `${MAP}&measure=clear_run_time_lost&group=segment`,
    reply: () => Response.json({ message: "unknown measure" }, {
      status: 400, headers: { "x-transit-answer-revision": "fedcba9876543210" },
    }),
    status: 409, body: { reason: "map_layer_unsupported" },
    asked: `/measure?city=demo&${WINDOW}&group=segment&measure=clear_run_time_lost&view=map`,
  },
  {
    engine: "failover: the other origin refuses a late share map, so the last good answer or a retry",
    statement: statement(),
    ask: `${MAP}&measure=late&group=stop_id`,
    reply: () => Response.json({ message: "unknown parameter" }, {
      status: 400, headers: { "x-transit-answer-revision": "fedcba9876543210" },
    }),
    status: 503, body: { message: "engine unavailable" }, headers: { "retry-after": "30" },
    asked: `/measure?city=demo&${WINDOW}&group=stop_id&measure=late&view=map`,
  },
  {
    engine: "the stated Engine itself refuses a layer: its own message stands",
    statement: statement(),
    ask: `${MAP}&measure=clear_run_time_lost&group=segment`,
    reply: () => Response.json({ message: "unknown measure" }, {
      status: 400, headers: { "x-transit-answer-revision": "0123456789abcdef" },
    }),
    status: 400, body: { message: "unknown measure" },
    asked: `/measure?city=demo&${WINDOW}&group=segment&measure=clear_run_time_lost&view=map`,
  },
  {
    engine: "2026-11-23: a proxy deployed ahead of an Engine that sends no statement",
    statement: "none",
    ask: `${MAP}&measure=clear_run_time_lost&group=segment`,
    status: 200, body: ANSWER,
    asked: `/measure?city=demo&${WINDOW}&group=segment&measure=clear_run_time_lost&view=map`,
  },
  {
    engine: "an unreadable statement is read as the baseline",
    statement: "invalid",
    ask: `${MAP}&measure=stretch_time_lost&group=stretch`,
    status: 200, body: ANSWER,
    asked: `/measure?city=demo&${WINDOW}&group=stretch&measure=stretch_time_lost&view=map`,
  },
];

function proxy(engine: Statement, reply: () => Response = () => Response.json(ANSWER)) {
  const asked: string[] = [];
  const cities = {
    answer_revision: "0123456789abcdef",
    cleaning_version: 13,
    default_provider: "demo",
    providers: [{ id: "demo", timezone: "America/Toronto" }],
    ...(engine === "none" ? {} : { capabilities: engine === "invalid" ? { questions: "all" } : engine }),
  };
  const env: ProxyBindings = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "fixture-token",
    QUESTION_LIMIT: { limit: async () => ({ success: true }) },
    ENGINE: {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/cities") return Response.json(cities);
        url.searchParams.sort();
        asked.push(`${url.pathname}${url.search}`);
        return reply();
      },
    },
  };
  const { ctx, flush } = createTestContext({ env, publicCities: new Set(["demo"]) });
  return {
    asked,
    env,
    async fetch(path: string) {
      const response = await worker.fetch(new Request(`https://data.yesid.dev${path}`), ctx);
      await flush();
      return response;
    },
  };
}

for (const row of ROWS) {
  test(`${row.engine}: ${row.ask.replace(/^\/v2\/demo\//, "")}`, async () => {
    const f = proxy(row.statement, row.reply);
    const response = await f.fetch(row.ask);
    assert.equal(response.status, row.status);
    assert.deepEqual(await response.json(), row.body);
    for (const [name, value] of Object.entries(row.headers ?? {})) assert.equal(response.headers.get(name), value);
    const sorted = (query: string) => {
      const [path, search = ""] = query.split("?");
      const params = new URLSearchParams(search);
      params.sort();
      return `${path}?${params}`;
    };
    assert.deepEqual(f.asked, row.asked === null ? [] : [sorted(row.asked)]);
  });
}

test("the public cities answer leaves the statement out, and an older proxy still reads it", async () => {
  const f = proxy(statement());
  const catalog = await (await f.fetch("/v2/cities")).json() as Record<string, unknown>;
  assert.equal(Object.hasOwn(catalog, "capabilities"), false);
  // The proxy before this statement validated the cities answer with this same parser,
  // which keeps fields it does not know.
  const read = parsePublicCityCatalog(JSON.stringify({
    default_provider: "demo",
    providers: [{ id: "demo", timezone: "America/Toronto" }],
    capabilities: statement(),
  }));
  assert.ok(read);
  assert.deepEqual(read.capabilities, statement());
});

test("an Engine without a statement answers the baseline: not everything, not nothing", () => {
  const engine = engineCapabilities(undefined);
  const question = parseQuestion(new URL(`https://data.yesid.dev${MAP}&measure=clear_run_time_lost&group=segment`));
  assert.ok(question);
  assert.deepEqual(decide(question, engine), { kind: "ask" });
  // A parameter a later proxy forwards and the baseline never had.
  question.upstream.searchParams.set("zone", "1");
  assert.deepEqual(decide(question, engine), {
    kind: "unavailable", conflict: { reason: "map_layer_unsupported" },
  });
});

test("2026-11-23: an Engine whose cities answer has no download licences", async () => {
  const f = proxy("none");
  const storage: string[] = [];
  const env = f.env;
  Object.assign(env, {
    TRANSIT1_R2_ENDPOINT: "https://fixture.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "fixture-key",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "fixture-secret",
  });
  const { ctx } = createTestContext({
    env,
    publicCities: new Set(["demo"]),
    fetch: async (input) => {
      storage.push(String(input instanceof Request ? input.url : input));
      return new Response(null, { status: 404 });
    },
  });
  const response = await worker.fetch(new Request("https://data.yesid.dev/v2/demo/download?date=2020-01-01"), ctx);
  // The licence lives in the Engine's cities answer, so downloads wait for that Engine.
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { message: "download licence unavailable" });
  assert.deepEqual(f.asked, []);
  assert.deepEqual(storage, []);
});
