import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  createOriginHealth,
  DEFAULT_FAILURE_THRESHOLD,
  fetchEngine,
  resetOriginHealth,
  TRANSIENT_RETRY_AFTER_S,
} from "../upstream.ts";

beforeEach(() => {
  resetOriginHealth();
});

const request = new Request("https://worker.invalid//measure?city=stm&format=csv", {
  headers: { Authorization: "Bearer test-engine-token" },
});

function binding() {
  const calls = [];
  return {
    calls,
    getByName(name) {
      assert.equal(name, "network");
      return {
        fetch(upstream) {
          calls.push(upstream);
          return new Response("Container response");
        },
      };
    },
  };
}

test("configured HTTPS origin gets the path, query and bearer and returns its response", async () => {
  const ENGINE = binding();
  const originResponse = new Response("city,wait\nstm,10\n", {
    headers: { "content-type": "text/csv", "x-transit-cleaning-version": "10" },
  });
  const response = await fetchEngine(
    request,
    { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
    async (upstream, options) => {
      assert.equal(upstream.url, "https://origin.invalid//measure?city=stm&format=csv");
      assert.equal(upstream.headers.get("Authorization"), "Bearer test-engine-token");
      assert.equal(options.redirect, "manual");
      assert.equal(options.cache, "no-store");
      assert.ok(options.signal instanceof AbortSignal);
      return originResponse;
    },
  );
  assert.equal(response, originResponse);
  assert.equal(ENGINE.calls.length, 0);
});

const immediateFallbacks = {
  unset: undefined,
  insecure: "http://origin.invalid",
  malformed: "https://user@origin.invalid",
};

for (const [name, origin] of Object.entries(immediateFallbacks)) {
  test(`Container fallback strips the bearer immediately when origin is ${name}`, async () => {
    const ENGINE = binding();
    let originCalls = 0;
    const response = await fetchEngine(
      request,
      { ENGINE, ENGINE_ORIGIN: origin },
      async () => {
        originCalls++;
        return new Response("unused");
      },
    );
    assert.equal(originCalls, 0);
    assert.equal(await response.text(), "Container response");
    assert.equal(ENGINE.calls.length, 1);
    assert.equal(ENGINE.calls[0].url, request.url);
    assert.equal(ENGINE.calls[0].headers.has("Authorization"), false);
  });
}

const gatewayFallbacks = {
  gateway: 502,
  unavailable: 503,
  "gateway timeout": 504,
  network: new TypeError("fetch failed"),
};

for (const [name, failure] of Object.entries(gatewayFallbacks)) {
  test(`transient ${name} returns 503 Retry-After before sustained outage spills to Container`, async () => {
    const ENGINE = binding();
    let originCalls = 0;
    const failOrigin = async () => {
      originCalls++;
      if (failure instanceof Error) throw failure;
      return new Response("upstream failure", { status: failure });
    };

    for (let attempt = 1; attempt < DEFAULT_FAILURE_THRESHOLD; attempt++) {
      const transient = await fetchEngine(
        request,
        { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
        failOrigin,
      );
      assert.equal(transient.status, 503);
      assert.equal(transient.headers.get("Retry-After"), String(TRANSIENT_RETRY_AFTER_S));
      assert.equal(transient.headers.get("Cache-Control"), "no-store");
      assert.equal(ENGINE.calls.length, 0);
    }

    const spilled = await fetchEngine(
      request,
      { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
      failOrigin,
    );
    assert.equal(originCalls, DEFAULT_FAILURE_THRESHOLD);
    assert.equal(await spilled.text(), "Container response");
    assert.equal(ENGINE.calls.length, 1);
    assert.equal(ENGINE.calls[0].url, request.url);
    assert.equal(ENGINE.calls[0].headers.has("Authorization"), false);
  });
}

test("open circuit uses Container during cooldown and closes after a healthy probe", async () => {
  let clock = 10_000;
  const health = createOriginHealth({
    failureThreshold: 2,
    failureWindowMs: 10_000,
    fallbackCooldownMs: 15_000,
    now: () => clock,
  });
  const ENGINE = binding();
  let originHealthy = false;
  let originCalls = 0;
  const fetchOrigin = async () => {
    originCalls++;
    return originHealthy
      ? new Response("VM answer", { status: 200 })
      : new Response("bad gateway", { status: 502 });
  };
  const env = { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" };

  // First failure: transient 503, no Container.
  const first = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(first.status, 503);
  assert.equal(ENGINE.calls.length, 0);

  // Second consecutive failure opens circuit and spills to Container.
  const second = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await second.text(), "Container response");
  assert.equal(originCalls, 2);
  assert.equal(ENGINE.calls.length, 1);

  // During cooldown, traffic goes directly to Container without hitting the dead origin.
  clock += 5_000;
  const duringCooldown = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await duringCooldown.text(), "Container response");
  assert.equal(originCalls, 2);
  assert.equal(ENGINE.calls.length, 2);

  // After cooldown expires, half-open probe fails -> extends cooldown and uses Container.
  clock += 11_000;
  const failedProbe = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await failedProbe.text(), "Container response");
  assert.equal(originCalls, 3);
  assert.equal(ENGINE.calls.length, 3);

  // Still inside extended cooldown -> skips origin.
  clock += 5_000;
  await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(originCalls, 3);
  assert.equal(ENGINE.calls.length, 4);

  // After extended cooldown expires, healthy probe closes circuit and restores VM traffic.
  clock += 11_000;
  originHealthy = true;
  const recovered = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await recovered.text(), "VM answer");
  assert.equal(originCalls, 4);
  assert.equal(ENGINE.calls.length, 4);

  // Subsequent isolated blip does not immediately re-open the circuit.
  originHealthy = false;
  const isolatedBlip = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(isolatedBlip.status, 503);
  assert.equal(ENGINE.calls.length, 4);
});

test("disconnected tunnel (530) opens the circuit immediately, uses Container during cooldown and recovers", async () => {
  let clock = 10_000;
  const health = createOriginHealth({
    failureThreshold: 3,
    fallbackCooldownMs: 15_000,
    now: () => clock,
  });
  const ENGINE = binding();
  const env = { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" };
  let tunnelUp = false;
  let originCalls = 0;
  const fetchOrigin = async () => {
    originCalls++;
    return tunnelUp
      ? new Response("VM answer", { status: 200 })
      : new Response("tunnel down", { status: 530 });
  };

  // Single 530 opens circuit immediately and spills to Container.
  const first = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await first.text(), "Container response");
  assert.equal(originCalls, 1);
  assert.equal(ENGINE.calls.length, 1);
  assert.equal(ENGINE.calls[0].headers.has("Authorization"), false);

  // During cooldown, traffic goes directly to Container without hitting the dead tunnel.
  clock += 5_000;
  const duringCooldown = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await duringCooldown.text(), "Container response");
  assert.equal(originCalls, 1);
  assert.equal(ENGINE.calls.length, 2);

  // After cooldown, a healthy probe closes the circuit.
  clock += 11_000;
  tunnelUp = true;
  const recovered = await fetchEngine(request, env, fetchOrigin, health);
  assert.equal(await recovered.text(), "VM answer");
  assert.equal(originCalls, 2);
  assert.equal(ENGINE.calls.length, 2);
});

test("spaced-out isolated gateway blips reset the streak and never wake the Container", async () => {
  let clock = 1_000;
  const health = createOriginHealth({
    failureThreshold: 2,
    failureWindowMs: 10_000,
    now: () => clock,
  });
  const ENGINE = binding();
  const env = { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" };
  const fail = async () => new Response("gateway blip", { status: 502 });

  assert.equal((await fetchEngine(request, env, fail, health)).status, 503);
  clock += 15_000;
  assert.equal((await fetchEngine(request, env, fail, health)).status, 503);
  clock += 15_000;
  assert.equal((await fetchEngine(request, env, fail, health)).status, 503);
  assert.equal(ENGINE.calls.length, 0);
});

test("bound request recovers from a transient 502 blip via retry without waking Container", async () => {
  const health = createOriginHealth({ failureThreshold: 3, retryAfterSeconds: 0 });
  const ENGINE = binding();
  let attempts = 0;
  const bounded = new Request(request);
  bounded.headers.set("x-transit-record-deadline", String(Date.now() + 10_000));
  const response = await fetchEngine(
    bounded,
    { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
    async () => ++attempts === 1
      ? new Response("gateway blip", { status: 502 })
      : new Response("recovered"),
    health,
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "recovered");
  assert.equal(attempts, 2);
  assert.equal(ENGINE.calls.length, 0);
});

test("repeated origin timeouts open the circuit while caller aborts do not", async (t) => {
  const ENGINE = binding();
  const health = createOriginHealth({ failureThreshold: 2, fallbackCooldownMs: 15_000 });
  const env = { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" };
  const timeout = new DOMException("origin timed out", "TimeoutError");
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(timeout));

  // Caller abort returns 504 without counting against origin health.
  const callerAbort = new AbortController();
  callerAbort.abort();
  const abortedReq = new Request(request, { signal: callerAbort.signal });
  const callerAborted = await fetchEngine(
    abortedReq,
    env,
    async (_upstream, { signal }) => { signal.throwIfAborted(); },
    health,
  );
  assert.equal(callerAborted.status, 504);
  assert.equal(ENGINE.calls.length, 0);

  // First internal origin timeout returns 504 and records 1 failure.
  const firstTimeout = await fetchEngine(
    request,
    env,
    async (_upstream, { signal }) => { signal.throwIfAborted(); },
    health,
  );
  assert.equal(firstTimeout.status, 504);
  assert.equal(ENGINE.calls.length, 0);

  // Second consecutive internal origin timeout opens the circuit and spills to Container.
  const secondTimeout = await fetchEngine(
    request,
    env,
    async (_upstream, { signal }) => { signal.throwIfAborted(); },
    health,
  );
  assert.equal(await secondTimeout.text(), "Container response");
  assert.equal(ENGINE.calls.length, 1);
});

test("origin timeout returns 504 without querying the Container", async (t) => {
  const ENGINE = binding();
  const timeout = new DOMException("origin timed out", "TimeoutError");
  t.mock.method(AbortSignal, "timeout", (delay) => {
    assert.equal(delay, 25_000);
    return AbortSignal.abort(timeout);
  });

  const response = await fetchEngine(
    request,
    { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
    async (_upstream, { signal }) => { signal.throwIfAborted(); },
  );
  assert.equal(response.status, 504);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(ENGINE.calls.length, 0);
});

test("the proxy's record budget extends the origin timeout and stays internal", async (t) => {
  const ENGINE = binding();
  t.mock.method(Date, "now", () => 1_000);
  t.mock.method(AbortSignal, "timeout", (delay) => {
    assert.equal(delay, 40_000);
    return new AbortController().signal;
  });
  const bounded = new Request(request);
  bounded.headers.set("x-transit-record-deadline", "41000");
  const response = await fetchEngine(bounded, { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
    async (upstream) => {
      assert.equal(upstream.headers.has("x-transit-record-deadline"), false);
      return new Response("answer");
    });
  assert.equal(await response.text(), "answer");
});

test("origin busy response retains Retry-After without querying the Container", async () => {
  const ENGINE = binding();
  const busy = Response.json({ message: "busy, try again" }, {
    status: 503,
    headers: { "Retry-After": "1" },
  });
  const response = await fetchEngine(
    request,
    { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
    async () => busy,
  );
  assert.equal(response, busy);
  assert.equal(ENGINE.calls.length, 0);
});

test("other origin statuses are returned to the proxy without a second query", async () => {
  const ENGINE = binding();
  for (const status of [302, 400, 401, 500]) {
    const response = await fetchEngine(
      request,
      { ENGINE, ENGINE_ORIGIN: "https://origin.invalid" },
      async () => new Response("origin response", { status }),
    );
    assert.equal(response.status, status);
  }
  assert.equal(ENGINE.calls.length, 0);
});
