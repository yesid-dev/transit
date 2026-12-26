import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  createOriginHealth,
  DEFAULT_FAILURE_THRESHOLD,
  fetchEngine,
  resetOriginHealth,
  TRANSIENT_RETRY_AFTER_S,
  type EngineContainerNamespace,
  type OriginFetch,
} from "../upstream.ts";

beforeEach(() => {
  resetOriginHealth();
});

const request = new Request("https://worker.invalid//measure?city=stm&format=csv", {
  headers: { Authorization: "Bearer test-engine-token" },
});

function binding(): EngineContainerNamespace & { calls: Request[] } {
  const calls: Request[] = [];
  return {
    calls,
    getByName(name: string) {
      assert.equal(name, "network");
      return {
        fetch(upstream: Request) {
          calls.push(upstream);
          return new Response("Container response");
        },
      };
    },
  };
}

test("configured HTTPS origin gets the path, query and bearer and returns its response", async () => {
  const container = binding();
  const originResponse = new Response("city,wait\nstm,10\n", {
    headers: { "content-type": "text/csv", "x-transit-cleaning-version": "10" },
  });
  const response = await fetchEngine(request, {
    container,
    origin: "https://origin.invalid",
    fetch: async (upstream, options) => {
      assert.equal(upstream.url, "https://origin.invalid//measure?city=stm&format=csv");
      assert.equal(upstream.headers.get("Authorization"), "Bearer test-engine-token");
      assert.equal(options?.redirect, "manual");
      assert.equal(options?.cache, "no-store");
      assert.ok(options?.signal instanceof AbortSignal);
      return originResponse;
    },
  });
  assert.equal(response, originResponse);
  assert.equal(container.calls.length, 0);
});

const immediateFallbacks: Record<string, string | undefined> = {
  unset: undefined,
  insecure: "http://origin.invalid",
  malformed: "https://user@origin.invalid",
};

for (const [name, origin] of Object.entries(immediateFallbacks)) {
  test(`Container fallback strips the bearer immediately when origin is ${name}`, async () => {
    const container = binding();
    let originCalls = 0;
    const response = await fetchEngine(request, {
      container,
      origin,
      fetch: async () => {
        originCalls++;
        return new Response("unused");
      },
    });
    assert.equal(originCalls, 0);
    assert.equal(await response.text(), "Container response");
    assert.equal(container.calls.length, 1);
    const call = container.calls[0];
    assert.ok(call);
    assert.equal(call.url, request.url);
    assert.equal(call.headers.has("Authorization"), false);
  });
}

const gatewayFallbacks: Record<string, number | Error> = {
  gateway: 502,
  unavailable: 503,
  "gateway timeout": 504,
  network: new TypeError("fetch failed"),
};

for (const [name, failure] of Object.entries(gatewayFallbacks)) {
  test(`transient ${name} returns 503 Retry-After before sustained outage spills to Container`, async () => {
    const container = binding();
    let originCalls = 0;
    const failOrigin: OriginFetch = async () => {
      originCalls++;
      if (failure instanceof Error) throw failure;
      return new Response("upstream failure", { status: failure });
    };

    for (let attempt = 1; attempt < DEFAULT_FAILURE_THRESHOLD; attempt++) {
      const transient = await fetchEngine(request, {
        container,
        origin: "https://origin.invalid",
        fetch: failOrigin,
      });
      assert.equal(transient.status, 503);
      assert.equal(transient.headers.get("Retry-After"), String(TRANSIENT_RETRY_AFTER_S));
      assert.equal(transient.headers.get("Cache-Control"), "no-store");
      assert.equal(container.calls.length, 0);
    }

    const spilled = await fetchEngine(request, {
      container,
      origin: "https://origin.invalid",
      fetch: failOrigin,
    });
    assert.equal(originCalls, DEFAULT_FAILURE_THRESHOLD);
    assert.equal(await spilled.text(), "Container response");
    assert.equal(container.calls.length, 1);
    const call = container.calls[0];
    assert.ok(call);
    assert.equal(call.url, request.url);
    assert.equal(call.headers.has("Authorization"), false);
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
  const container = binding();
  let originHealthy = false;
  let originCalls = 0;
  const fetchOrigin: OriginFetch = async () => {
    originCalls++;
    return originHealthy
      ? new Response("VM answer", { status: 200 })
      : new Response("bad gateway", { status: 502 });
  };
  const ctx = { container, origin: "https://origin.invalid", fetch: fetchOrigin, health };

  // First failure: transient 503, no Container.
  const first = await fetchEngine(request, ctx);
  assert.equal(first.status, 503);
  assert.equal(container.calls.length, 0);

  // Second consecutive failure opens circuit and spills to Container.
  const second = await fetchEngine(request, ctx);
  assert.equal(await second.text(), "Container response");
  assert.equal(originCalls, 2);
  assert.equal(container.calls.length, 1);

  // During cooldown, traffic goes directly to Container without hitting the dead origin.
  clock += 5_000;
  const duringCooldown = await fetchEngine(request, ctx);
  assert.equal(await duringCooldown.text(), "Container response");
  assert.equal(originCalls, 2);
  assert.equal(container.calls.length, 2);

  // After cooldown expires, half-open probe fails -> extends cooldown and uses Container.
  clock += 11_000;
  const failedProbe = await fetchEngine(request, ctx);
  assert.equal(await failedProbe.text(), "Container response");
  assert.equal(originCalls, 3);
  assert.equal(container.calls.length, 3);

  // Still inside extended cooldown -> skips origin.
  clock += 5_000;
  await fetchEngine(request, ctx);
  assert.equal(originCalls, 3);
  assert.equal(container.calls.length, 4);

  // After extended cooldown expires, healthy probe closes circuit and restores VM traffic.
  clock += 11_000;
  originHealthy = true;
  const recovered = await fetchEngine(request, ctx);
  assert.equal(await recovered.text(), "VM answer");
  assert.equal(originCalls, 4);
  assert.equal(container.calls.length, 4);

  // Subsequent isolated blip does not immediately re-open the circuit.
  originHealthy = false;
  const isolatedBlip = await fetchEngine(request, ctx);
  assert.equal(isolatedBlip.status, 503);
  assert.equal(container.calls.length, 4);
});

test("disconnected tunnel (530) opens the circuit immediately, uses Container during cooldown and recovers", async () => {
  let clock = 10_000;
  const health = createOriginHealth({
    failureThreshold: 3,
    fallbackCooldownMs: 15_000,
    now: () => clock,
  });
  const container = binding();
  let tunnelUp = false;
  let originCalls = 0;
  const fetchOrigin: OriginFetch = async () => {
    originCalls++;
    return tunnelUp
      ? new Response("VM answer", { status: 200 })
      : new Response("tunnel down", { status: 530 });
  };
  const ctx = { container, origin: "https://origin.invalid", fetch: fetchOrigin, health };

  // Single 530 opens circuit immediately and spills to Container.
  const first = await fetchEngine(request, ctx);
  assert.equal(await first.text(), "Container response");
  assert.equal(originCalls, 1);
  assert.equal(container.calls.length, 1);
  const firstCall = container.calls[0];
  assert.ok(firstCall);
  assert.equal(firstCall.headers.has("Authorization"), false);

  // During cooldown, traffic goes directly to Container without hitting the dead tunnel.
  clock += 5_000;
  const duringCooldown = await fetchEngine(request, ctx);
  assert.equal(await duringCooldown.text(), "Container response");
  assert.equal(originCalls, 1);
  assert.equal(container.calls.length, 2);

  // After cooldown, a healthy probe closes the circuit.
  clock += 11_000;
  tunnelUp = true;
  const recovered = await fetchEngine(request, ctx);
  assert.equal(await recovered.text(), "VM answer");
  assert.equal(originCalls, 2);
  assert.equal(container.calls.length, 2);
});

test("spaced-out isolated gateway blips reset the streak and never wake the Container", async () => {
  let clock = 1_000;
  const health = createOriginHealth({
    failureThreshold: 2,
    failureWindowMs: 10_000,
    now: () => clock,
  });
  const container = binding();
  const fail: OriginFetch = async () => new Response("gateway blip", { status: 502 });
  const ctx = { container, origin: "https://origin.invalid", fetch: fail, health };

  assert.equal((await fetchEngine(request, ctx)).status, 503);
  clock += 15_000;
  assert.equal((await fetchEngine(request, ctx)).status, 503);
  clock += 15_000;
  assert.equal((await fetchEngine(request, ctx)).status, 503);
  assert.equal(container.calls.length, 0);
});

test("bound request recovers from a transient 502 blip via retry without waking Container", async () => {
  const health = createOriginHealth({ failureThreshold: 3, retryAfterSeconds: 0 });
  const container = binding();
  let attempts = 0;
  const bounded = new Request(request);
  bounded.headers.set("x-transit-record-deadline", String(Date.now() + 10_000));
  const response = await fetchEngine(bounded, {
    container,
    origin: "https://origin.invalid",
    fetch: async () => ++attempts === 1
      ? new Response("gateway blip", { status: 502 })
      : new Response("recovered"),
    health,
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "recovered");
  assert.equal(attempts, 2);
  assert.equal(container.calls.length, 0);
});

test("bound request does not ask a full Engine again", async () => {
  const container = binding();
  let attempts = 0;
  const bounded = new Request(request);
  bounded.headers.set("x-transit-record-deadline", String(Date.now() + 10_000));
  const response = await fetchEngine(bounded, {
    container,
    origin: "https://origin.invalid",
    fetch: async () => {
      attempts += 1;
      return Response.json({ message: "busy, try again" }, {
        status: 503,
        headers: {
          "Retry-After": "1",
          "x-transit-answer-revision": "8120fe22d837c957",
          "x-transit-busy-reason": "full",
        },
      });
    },
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "1");
  assert.equal(attempts, 1);
  assert.equal(container.calls.length, 0);
});

test("repeated origin timeouts open the circuit while caller aborts do not", async (t) => {
  const container = binding();
  const health = createOriginHealth({ failureThreshold: 2, fallbackCooldownMs: 15_000 });
  const timeout = new DOMException("origin timed out", "TimeoutError");
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(timeout));
  const abortedOrigin: OriginFetch = async (_upstream, init) => {
    init?.signal?.throwIfAborted();
    return new Response("unreachable");
  };
  const ctx = { container, origin: "https://origin.invalid", fetch: abortedOrigin, health };

  // Caller abort returns 504 without counting against origin health.
  const callerAbort = new AbortController();
  callerAbort.abort();
  const abortedReq = new Request(request, { signal: callerAbort.signal });
  const callerAborted = await fetchEngine(abortedReq, ctx);
  assert.equal(callerAborted.status, 504);
  assert.equal(container.calls.length, 0);

  // First internal origin timeout returns 504 and records 1 failure.
  const firstTimeout = await fetchEngine(request, ctx);
  assert.equal(firstTimeout.status, 504);
  assert.equal(container.calls.length, 0);

  // Second consecutive internal origin timeout opens the circuit and spills to Container.
  const secondTimeout = await fetchEngine(request, ctx);
  assert.equal(await secondTimeout.text(), "Container response");
  assert.equal(container.calls.length, 1);
});

test("origin timeout returns 504 without querying the Container", async (t) => {
  const container = binding();
  const timeout = new DOMException("origin timed out", "TimeoutError");
  t.mock.method(AbortSignal, "timeout", (delay: number) => {
    assert.equal(delay, 25_000);
    return AbortSignal.abort(timeout);
  });

  const response = await fetchEngine(request, {
    container,
    origin: "https://origin.invalid",
    fetch: async (_upstream, init) => {
      init?.signal?.throwIfAborted();
      return new Response("unreachable");
    },
  });
  assert.equal(response.status, 504);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(container.calls.length, 0);
});

test("the proxy's record budget extends the origin timeout and stays internal", async (t) => {
  const container = binding();
  t.mock.method(Date, "now", () => 1_000);
  t.mock.method(AbortSignal, "timeout", (delay: number) => {
    assert.equal(delay, 40_000);
    return new AbortController().signal;
  });
  const bounded = new Request(request);
  bounded.headers.set("x-transit-record-deadline", "41000");
  const response = await fetchEngine(bounded, {
    container,
    origin: "https://origin.invalid",
    fetch: async (upstream) => {
      assert.equal(upstream.headers.has("x-transit-record-deadline"), false);
      return new Response("answer");
    },
  });
  assert.equal(await response.text(), "answer");
});

test("origin busy response retains Retry-After without querying the Container", async () => {
  const container = binding();
  const busy = Response.json({ message: "busy, try again" }, {
    status: 503,
    headers: { "Retry-After": "1" },
  });
  const response = await fetchEngine(request, {
    container,
    origin: "https://origin.invalid",
    fetch: async () => busy,
  });
  assert.equal(response, busy);
  assert.equal(container.calls.length, 0);
});

test("other origin statuses are returned to the proxy without a second query", async () => {
  const container = binding();
  for (const status of [302, 400, 401, 500]) {
    const response = await fetchEngine(request, {
      container,
      origin: "https://origin.invalid",
      fetch: async () => new Response("origin response", { status }),
    });
    assert.equal(response.status, status);
  }
  assert.equal(container.calls.length, 0);
});

test("warm marker header is forwarded to both HTTPS origin and Container fallback", async () => {
  const container = binding();
  const warmRequest = new Request(request, {
    headers: {
      Authorization: "Bearer test-engine-token",
      "x-transit-warm": "1",
      "x-transit-record-deadline": String(Date.now() + 10_000),
    },
  });
  const originResponse = await fetchEngine(warmRequest, {
    container,
    origin: "https://origin.invalid",
    fetch: async (upstream) => {
      assert.equal(upstream.headers.get("x-transit-warm"), "1");
      assert.equal(upstream.headers.has("x-transit-record-deadline"), false);
      return new Response("warm ok");
    },
  });
  assert.equal(await originResponse.text(), "warm ok");

  const fallbackResponse = await fetchEngine(warmRequest, {
    container,
    origin: undefined,
    fetch: async () => {
      throw new Error("unexpected origin fetch");
    },
  });
  assert.equal(await fallbackResponse.text(), "Container response");
  const call = container.calls[0];
  assert.ok(call);
  assert.equal(call.headers.get("x-transit-warm"), "1");
  assert.equal(call.headers.has("x-transit-record-deadline"), false);
  assert.equal(call.headers.has("Authorization"), false);
});

test("the deploy check reaches the backup by name while the VM is up", async () => {
  const container = binding();
  let originCalls = 0;
  const ctx = {
    container,
    origin: "https://origin.invalid",
    fetch: async () => {
      originCalls++;
      return new Response("VM answer");
    },
  };
  const ask = (value: string) => fetchEngine(new Request(request, { headers: { "x-transit-ask-backup": value } }), ctx);

  assert.equal(await (await ask("1")).text(), "Container response");
  assert.equal(originCalls, 0);
  assert.equal(container.calls[0]!.headers.get("x-transit-ask-backup"), null);

  // Anything else, and every question of a visitor, goes to the VM as before.
  assert.equal(await (await ask("0")).text(), "VM answer");
  assert.equal(await (await fetchEngine(request, ctx)).text(), "VM answer");
  assert.equal(container.calls.length, 1);
});

test("a question the backup cannot finish in time is a timeout, any other failure stays an error", async () => {
  const fail = (work: (upstream: Request) => Promise<Response>): EngineContainerNamespace => ({
    getByName: () => ({ fetch: work }),
  });
  const caller = new AbortController();
  const slow = fetchEngine(new Request(request, { signal: caller.signal }), {
    container: fail((upstream) => new Promise((_resolve, reject) => {
      upstream.signal.addEventListener("abort", () => reject(upstream.signal.reason), { once: true });
      caller.abort();
    })),
    fetch: async () => new Response("unused"),
  });
  assert.equal((await slow).status, 504);

  await assert.rejects(fetchEngine(request, {
    container: fail(async () => { throw new Error("no container"); }),
    fetch: async () => new Response("unused"),
  }), /no container/);
});
