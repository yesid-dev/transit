import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { registerHooks } from "node:module";
import test, { after } from "node:test";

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

const hadTimingSafeEqual = typeof crypto.subtle.timingSafeEqual === "function";
const originalTimingSafeEqual = crypto.subtle.timingSafeEqual;
if (!hadTimingSafeEqual) {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value(left, right) {
      return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
    },
  });
}

after(() => {
  hooks.deregister();
  if (!hadTimingSafeEqual) {
    delete crypto.subtle.timingSafeEqual;
  } else if (crypto.subtle.timingSafeEqual !== originalTimingSafeEqual) {
    crypto.subtle.timingSafeEqual = originalTimingSafeEqual;
  }
});

const { TransitEngine, default: worker } = await import("../worker.js");

function engineBinding(responseText = "Container ok") {
  const calls = [];
  return {
    calls,
    getByName(name) {
      assert.equal(name, "network");
      return {
        fetch(upstream) {
          calls.push(upstream);
          return new Response(responseText, {
            headers: { "content-type": "application/json" },
          });
        },
      };
    },
  };
}

test("TransitEngine configures Container defaults and forwards only allowlisted env vars", () => {
  const ctx = { id: "ctx-1" };
  const env = {
    ENGINE_CLEAN_ROOT: "s3://transit-clean",
    ENGINE_S3_ENDPOINT: "acct.r2.cloudflarestorage.com",
    ENGINE_CLEANING_VERSION: "12",
    ENGINE_CONCURRENCY: "2",
    ENGINE_QUERY_THREADS: "4",
    ENGINE_QUERY_MEMORY_MIB: "1024",
    ENGINE_QUEUE_SIZE: "32",
    ENGINE_QUEUE_WAIT_MS: "5000",
    AWS_ACCESS_KEY_ID: "key-id",
    AWS_SECRET_ACCESS_KEY: "secret-key",
    AWS_SESSION_TOKEN: undefined,
    TRANSIT1_ENGINE_ACCESS_TOKEN: "must-not-leak",
    ENGINE_ORIGIN: "https://origin.invalid",
    UNRELATED_VAR: "ignored",
  };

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
    ENGINE_QUEUE_SIZE: "32",
    ENGINE_QUEUE_WAIT_MS: "5000",
    AWS_ACCESS_KEY_ID: "key-id",
    AWS_SECRET_ACCESS_KEY: "secret-key",
  });
});

const unauthorizedCases = [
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
    const ENGINE = engineBinding();
    const request = new Request("https://engine.invalid/cities", { headers });
    const response = await worker.fetch(request, {
      ENGINE,
      TRANSIT1_ENGINE_ACCESS_TOKEN: token,
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("WWW-Authenticate"), "Bearer");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { message: "Unauthorized" });
    assert.equal(ENGINE.calls.length, 0);
  });
}

test("valid bearer token forwards to Container fallback and strips Authorization", async () => {
  const ENGINE = engineBinding('{"cities":[]}');
  const request = new Request("https://engine.invalid/cities?foo=bar", {
    headers: { Authorization: "Bearer good-token", "X-Custom": "keep" },
  });
  const response = await worker.fetch(request, {
    ENGINE,
    TRANSIT1_ENGINE_ACCESS_TOKEN: "good-token",
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"cities":[]}');
  assert.equal(ENGINE.calls.length, 1);
  assert.equal(ENGINE.calls[0].url, "https://engine.invalid/cities?foo=bar");
  assert.equal(ENGINE.calls[0].headers.has("Authorization"), false);
  assert.equal(ENGINE.calls[0].headers.get("X-Custom"), "keep");
});

test("valid bearer token forwards to configured HTTPS origin with Authorization intact", async (t) => {
  const ENGINE = engineBinding();
  const originCalls = [];
  t.mock.method(globalThis, "fetch", async (upstream, options) => {
    originCalls.push({ upstream, options });
    return new Response('{"ok":true}', { status: 200 });
  });

  const request = new Request("https://engine.invalid/measure?city=stm", {
    headers: { Authorization: "Bearer good-token" },
  });
  const response = await worker.fetch(request, {
    ENGINE,
    ENGINE_ORIGIN: "https://origin.invalid",
    TRANSIT1_ENGINE_ACCESS_TOKEN: "good-token",
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"ok":true}');
  assert.equal(originCalls.length, 1);
  assert.equal(originCalls[0].upstream.url, "https://origin.invalid/measure?city=stm");
  assert.equal(originCalls[0].upstream.headers.get("Authorization"), "Bearer good-token");
  assert.equal(ENGINE.calls.length, 0);
});
