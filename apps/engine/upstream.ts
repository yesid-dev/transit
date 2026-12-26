const gatewayFailures = new Set([502, 504]);
const immediateFallbackStatuses = new Set([530]);
/** The deploy check sets it to reach the backup while the VM is up. Only a holder of the token gets here. */
const ASK_BACKUP_HEADER = "x-transit-ask-backup";
// Allow five seconds beyond ENGINE_TIMEOUT_MS in apps/web/src/lib/server/engine.ts.
const originTimeoutMs = 25_000;
const recordTimeoutMs = 45_000;

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_FAILURE_WINDOW_MS = 120_000;
export const DEFAULT_FALLBACK_COOLDOWN_MS = 30_000;
export const TRANSIENT_RETRY_AFTER_S = 2;

export interface OriginHealthOptions {
  failureThreshold?: number;
  failureWindowMs?: number;
  fallbackCooldownMs?: number;
  retryAfterSeconds?: number;
  now?: () => number;
}

interface OriginHealthState {
  consecutiveFailures: number;
  lastFailureAt: number;
  openUntil: number;
}

export interface OriginHealthTracker {
  readonly retryAfterSeconds: number;
  shouldUseFallback(originKey: string): boolean;
  recordSuccess(originKey: string): void;
  recordFailure(originKey: string, options?: { immediate?: boolean }): boolean;
  reset(): void;
}

export function createOriginHealth({
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  failureWindowMs = DEFAULT_FAILURE_WINDOW_MS,
  fallbackCooldownMs = DEFAULT_FALLBACK_COOLDOWN_MS,
  retryAfterSeconds = TRANSIENT_RETRY_AFTER_S,
  now = () => Date.now(),
}: OriginHealthOptions = {}): OriginHealthTracker {
  const origins = new Map<string, OriginHealthState>();

  return {
    retryAfterSeconds,
    shouldUseFallback(originKey: string): boolean {
      const state = origins.get(originKey);
      return state !== undefined && state.openUntil > now();
    },
    recordSuccess(originKey: string): void {
      origins.delete(originKey);
    },
    recordFailure(originKey: string, { immediate = false }: { immediate?: boolean } = {}): boolean {
      const current = now();
      const previous = origins.get(originKey);
      if (immediate) {
        origins.set(originKey, {
          consecutiveFailures: Math.max(failureThreshold, (previous?.consecutiveFailures ?? 0) + 1),
          lastFailureAt: current,
          openUntil: current + fallbackCooldownMs,
        });
        return true;
      }
      if (previous && previous.openUntil > 0) {
        // Half-open probe after cooldown still failed; extend fallback cooldown.
        previous.consecutiveFailures += 1;
        previous.lastFailureAt = current;
        previous.openUntil = current + fallbackCooldownMs;
        return true;
      }
      const expired = !previous ||
        current - previous.lastFailureAt > failureWindowMs ||
        current < previous.lastFailureAt;
      const consecutiveFailures = expired ? 1 : previous.consecutiveFailures + 1;
      const open = consecutiveFailures >= failureThreshold;
      origins.set(originKey, {
        consecutiveFailures,
        lastFailureAt: current,
        openUntil: open ? current + fallbackCooldownMs : 0,
      });
      return open;
    },
    reset(): void {
      origins.clear();
    },
  };
}

const defaultOriginHealth = createOriginHealth();

export function resetOriginHealth(): void {
  defaultOriginHealth.reset();
}

export interface EngineContainerNamespace {
  getByName(name: string): {
    fetch(request: Request): Response | Promise<Response>;
  };
}

export type OriginFetch = (input: Request, init?: RequestInit) => Promise<Response>;

export interface EngineUpstreamContext {
  readonly origin?: string;
  readonly container?: EngineContainerNamespace;
  readonly fetch: OriginFetch;
  readonly health?: OriginHealthTracker;
}

export async function fetchEngine(
  request: Request,
  ctx: EngineUpstreamContext,
): Promise<Response> {
  const health = ctx.health ?? defaultOriginHealth;
  const requested = Number(request.headers.get("x-transit-record-deadline"));
  const deadline = Number.isSafeInteger(requested) && requested > 0
    ? Math.min(requested, Date.now() + recordTimeoutMs)
    : undefined;
  const signal = deadline === undefined ? request.signal : AbortSignal.any([
    request.signal, AbortSignal.timeout(Math.max(0, deadline - Date.now())),
  ]);
  const first = await fetchOnce(request, ctx, signal, deadline, health);
  const retryAfter = first.headers.get("retry-after");
  // An Engine whose line is full says so; asking it again at once only doubles the overload.
  // Its busy for a question still running, or short of memory, is still worth one more ask.
  if (deadline === undefined || first.status !== 503 || retryAfter === null ||
      !/^\d+$/.test(retryAfter) || signal.aborted ||
      first.headers.get("x-transit-busy-reason") === "full") return first;

  const delay = Math.max(100, Number(retryAfter) * 1_000) + Math.random() * 250;
  if (Date.now() + delay + 250 >= deadline) return first;
  await first.body?.cancel();
  if (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      signal.addEventListener("abort", finish, { once: true });
    });
  }
  if (!signal.aborted) {
    try {
      const retried = await fetchOnce(request, ctx, signal, deadline, health);
      if (!signal.aborted) return retried;
      await retried.body?.cancel();
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  return Response.json({ message: "busy, try again" }, {
    status: 503, headers: { "retry-after": retryAfter },
  });
}

async function fetchOnce(
  request: Request,
  ctx: EngineUpstreamContext,
  requestSignal: AbortSignal,
  deadline: number | undefined,
  health: OriginHealthTracker,
): Promise<Response> {
  if (ctx.origin && request.headers.get(ASK_BACKUP_HEADER) !== "1") {
    const origin = URL.parse(ctx.origin);
    if (origin?.protocol === "https:" && origin.href === origin.origin + "/") {
      const originKey = origin.origin;
      if (!health.shouldUseFallback(originKey)) {
        const incoming = new URL(request.url);
        // Set URL components directly so even a path starting with // stays on the configured host.
        origin.pathname = incoming.pathname;
        origin.search = incoming.search;
        const timeoutSignal = deadline === undefined
          ? AbortSignal.timeout(originTimeoutMs)
          : null;
        const signal = timeoutSignal
          ? AbortSignal.any([timeoutSignal, requestSignal])
          : requestSignal;
        const upstream = new Request(origin, request);
        upstream.headers.delete("x-transit-record-deadline");
        let response: Response | undefined;
        let timedOut = false;
        let immediateFailure = false;
        try {
          response = await ctx.fetch(upstream, {
            redirect: "manual",
            cache: "no-store",
            signal,
          });
        } catch {
          if (requestSignal.aborted) {
            return Response.json({ message: "Engine origin timed out" }, {
              status: 504,
              headers: { "Cache-Control": "no-store" },
            });
          }
          timedOut = Boolean(timeoutSignal?.aborted);
        }
        if (response) {
          immediateFailure = immediateFallbackStatuses.has(response.status);
          const unavailable = immediateFailure ||
            gatewayFailures.has(response.status) ||
            (response.status === 503 && !response.headers.has("Retry-After"));
          if (!unavailable) {
            health.recordSuccess(originKey);
            return response;
          }
          await response.body?.cancel().catch(() => {});
        }
        if (!health.recordFailure(originKey, { immediate: immediateFailure })) {
          if (timedOut) {
            return Response.json({ message: "Engine origin timed out" }, {
              status: 504,
              headers: { "Cache-Control": "no-store" },
            });
          }
          return Response.json({ message: "busy, try again" }, {
            status: 503,
            headers: {
              "Retry-After": String(health.retryAfterSeconds),
              "Cache-Control": "no-store",
            },
          });
        }
      }
    }
  }
  if (!ctx.container) {
    return Response.json({ message: "Engine container unavailable" }, {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const upstream = new Request(request, { signal: requestSignal, redirect: "manual" });
  upstream.headers.delete("Authorization");
  upstream.headers.delete("x-transit-record-deadline");
  upstream.headers.delete(ASK_BACKUP_HEADER);
  try {
    return await ctx.container.getByName("network").fetch(upstream);
  } catch (error) {
    if (!requestSignal.aborted) throw error;
    return Response.json({ message: "Engine container timed out" }, {
      status: 504,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
