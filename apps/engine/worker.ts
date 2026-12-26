import { Container } from "@cloudflare/containers";
import {
  fetchEngine,
  type EngineUpstreamContext,
  type OriginFetch,
  type OriginHealthTracker,
} from "./upstream.ts";

const runtimeKeys: ReadonlySet<string> = new Set([
  "ENGINE_CLEAN_ROOT",
  "ENGINE_S3_ENDPOINT",
  "ENGINE_CLEANING_VERSION",
  "ENGINE_CONCURRENCY",
  "ENGINE_QUERY_THREADS",
  "ENGINE_QUERY_MEMORY_MIB",
  "ENGINE_HEAVY_CONCURRENCY",
  "ENGINE_HEAVY_QUERY_THREADS",
  "ENGINE_HEAVY_QUERY_MEMORY_MIB",
  "ENGINE_TEMP_DIR",
  "ENGINE_MAX_TEMP_MIB",
  "ENGINE_PARTIALS_MAX_MIB",
  "ENGINE_PARTIALS_MAX_ENTRIES",
  "ENGINE_QUEUE_SIZE",
  "ENGINE_QUEUE_WAIT_MS",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]);

export interface EngineWorkerContext extends EngineUpstreamContext {
  readonly token?: string;
}

const defaultOriginFetch: OriginFetch = (input, init) => globalThis.fetch(input, init);

export function createEngineContext(
  env: Env,
  overrides: { fetch?: OriginFetch; health?: OriginHealthTracker } = {},
): EngineWorkerContext {
  return {
    origin: env.ENGINE_ORIGIN,
    container: env.ENGINE,
    token: env.TRANSIT1_ENGINE_ACCESS_TOKEN,
    fetch: overrides.fetch ?? defaultOriginFetch,
    health: overrides.health,
  };
}

export class TransitEngine extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "5m";
  pingEndpoint = "ping/healthz";

  constructor(ctx: ConstructorParameters<typeof Container>[0], env: Env) {
    super(ctx, env);
    this.envVars = Object.fromEntries(
      Object.entries(env).filter(
        (entry): entry is [string, string] => runtimeKeys.has(entry[0]) && typeof entry[1] === "string",
      ),
    );
  }
}

const encoder = new TextEncoder();

export async function handleEngineRequest(
  request: Request,
  ctx: EngineWorkerContext,
): Promise<Response> {
  const authorization = request.headers.get("Authorization");
  const token = ctx.token;
  if (authorization && token) {
    const [provided, expected] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(authorization)),
      crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
    ]);
    if (crypto.subtle.timingSafeEqual(provided, expected)) {
      return fetchEngine(request, ctx);
    }
  }
  return Response.json({ message: "Unauthorized" }, {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" },
  });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleEngineRequest(request, createEngineContext(env));
  },
};
