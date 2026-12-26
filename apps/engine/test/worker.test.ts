import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { registerHooks } from "node:module";
import test, { after } from "node:test";
import type { EngineContainerNamespace } from "../upstream.ts";

const VIRTUAL_CONTAINERS = "virtual:cloudflare-containers";
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@cloudflare/containers") {
      return { shortCircuit: true, url: VIRTUAL_CONTAINERS };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_CONTAINERS) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class Container {
            constructor(ctx, env) {
              this.ctx = ctx;
              this.env = env;
            }
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const subtleRecord = crypto.subtle as unknown as {
  timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
};
const hadTimingSafeEqual = typeof subtleRecord.timingSafeEqual === "function";
const originalTimingSafeEqual = subtleRecord.timingSafeEqual;
if (!hadTimingSafeEqual) {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value(left: ArrayBuffer, right: ArrayBuffer) {
      return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
    },
  });
}

after(() => {
  hooks.deregister();
  if (!hadTimingSafeEqual) {
    delete subtleRecord.timingSafeEqual;
  } else if (subtleRecord.timingSafeEqual !== originalTimingSafeEqual) {
    subtleRecord.timingSafeEqual = originalTimingSafeEqual;
  }
});

const { TransitEngine, handleEngineRequest } = await import("../worker.ts");

function engineBinding(responseText = "Container ok"): EngineContainerNamespace & { calls: Request[] } {
  const calls: Request[] = [];
  return {
    calls,
    getByName(name: string) {
      assert.equal(name, "network");
      return {
        fetch(upstream: Request) {
          calls.push(upstream);
          return new Response(responseText, {
            headers: { "content-type": "application/json" },
          });
        },
      };
    },
  };
}

const unusedFetch = async (): Promise<Response> => {
  throw new Error("unexpected origin fetch");
};

test("TransitEngine configures Container defaults and forwards only allowlisted env vars", () => {
  const ctx = { id: "ctx-1" } as unknown as ConstructorParameters<typeof TransitEngine>[0];
  const env = {
    ENGINE_CLEAN_ROOT: "s3://transit-clean",
    ENGINE_S3_ENDPOINT: "acct.r2.cloudflarestorage.com",
    ENGINE_CLEANING_VERSION: "12",
    ENGINE_CONCURRENCY: "2",
    ENGINE_QUERY_THREADS: "4",
    ENGINE_QUERY_MEMORY_MIB: "1024",
    ENGINE_HEAVY_CONCURRENCY: "1",
    ENGINE_HEAVY_QUERY_THREADS: "2",
    ENGINE_HEAVY_QUERY_MEMORY_MIB: "2048",
    ENGINE_TEMP_DIR: "/tmp/duckdb",
    ENGINE_MAX_TEMP_MIB: "2048",
    ENGINE_QUEUE_SIZE: "32",
    ENGINE_QUEUE_WAIT_MS: "5000",
    AWS_ACCESS_KEY_ID: "key-id",
    AWS_SECRET_ACCESS_KEY: "secret-key",
    AWS_SESSION_TOKEN: undefined,
    TRANSIT1_ENGINE_ACCESS_TOKEN: "must-not-leak",
    ENGINE_ORIGIN: "https://origin.invalid",
    UNRELATED_VAR: "ignored",
  } as unknown as Env;

  const container = new TransitEngine(ctx, env);
  assert.equal(container.defaultPort, 8080);
  assert.equal(container.sleepAfter, "5m");
  assert.equal(container.pingEndpoint, "ping/healthz");
  assert.deepEqual(container.envVars, {
    ENGINE_CLEAN_ROOT: "s3://transit-clean",
    ENGINE_S3_ENDPOINT: "acct.r2.cloudflarestorage.com",
    ENGINE_CLEANING_VERSION: "12",
    ENGINE_CONCURRENCY: "2",
    ENGINE_QUERY_THREADS: "4",
    ENGINE_QUERY_MEMORY_MIB: "1024",
    ENGINE_HEAVY_CONCURRENCY: "1",
    ENGINE_HEAVY_QUERY_THREADS: "2",
    ENGINE_HEAVY_QUERY_MEMORY_MIB: "2048",
    ENGINE_TEMP_DIR: "/tmp/duckdb",
    ENGINE_MAX_TEMP_MIB: "2048",
    ENGINE_QUEUE_SIZE: "32",
    ENGINE_QUEUE_WAIT_MS: "5000",
    AWS_ACCESS_KEY_ID: "key-id",
    AWS_SECRET_ACCESS_KEY: "secret-key",
  });
});

const unauthorizedCases: Array<{
  name: string;
  headers: Record<string, string>;
  token: string | undefined;
}> = [
  { name: "missing Authorization header", headers: {}, token: "secret-token" },
  {
    name: "wrong bearer token of same length",
    headers: { Authorization: "Bearer secret-tokeX" },
    token: "secret-token",
  },
  {
    name: "wrong bearer token of different length",
    headers: { Authorization: "Bearer short" },
    token: "secret-token",
  },
  {
    name: "non-Bearer scheme",
    headers: { Authorization: "Basic secret-token" },
    token: "secret-token",
  },
  {
    name: "missing configured server token",
    headers: { Authorization: "Bearer secret-token" },
    token: undefined,
  },
  {
    name: "empty configured server token",
    headers: { Authorization: "Bearer " },
    token: "",
  },
];

for (const { name, headers, token } of unauthorizedCases) {
  test(`rejects ${name} with 401 and does not call Container`, async () => {
    const container = engineBinding();
    const request = new Request("https://engine.invalid/cities", { headers });
    const response = await handleEngineRequest(request, {
      container,
      token,
      fetch: unusedFetch,
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("WWW-Authenticate"), "Bearer");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { message: "Unauthorized" });
    assert.equal(container.calls.length, 0);
  });
}

test("valid bearer token forwards to Container fallback and strips Authorization", async () => {
  const container = engineBinding('{"cities":[]}');
  const request = new Request("https://engine.invalid/cities?foo=bar", {
    headers: { Authorization: "Bearer good-token", "X-Custom": "keep" },
  });
  const response = await handleEngineRequest(request, {
    container,
    token: "good-token",
    fetch: unusedFetch,
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"cities":[]}');
  assert.equal(container.calls.length, 1);
  const call = container.calls[0];
  assert.ok(call);
  assert.equal(call.url, "https://engine.invalid/cities?foo=bar");
  assert.equal(call.headers.has("Authorization"), false);
  assert.equal(call.headers.get("X-Custom"), "keep");
});

test("valid bearer token forwards to configured HTTPS origin with Authorization intact", async () => {
  const container = engineBinding();
  const originCalls: Array<{ upstream: Request; options?: RequestInit }> = [];

  const request = new Request("https://engine.invalid/measure?city=stm", {
    headers: { Authorization: "Bearer good-token" },
  });
  const response = await handleEngineRequest(request, {
    container,
    origin: "https://origin.invalid",
    token: "good-token",
    fetch: async (upstream, options) => {
      originCalls.push({ upstream, options });
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"ok":true}');
  assert.equal(originCalls.length, 1);
  const call = originCalls[0];
  assert.ok(call);
  assert.equal(call.upstream.url, "https://origin.invalid/measure?city=stm");
  assert.equal(call.upstream.headers.get("Authorization"), "Bearer good-token");
  assert.equal(container.calls.length, 0);
});
