import { Container } from "@cloudflare/containers";
import { fetchEngine, type EngineEnv } from "./upstream.ts";

const runtimeKeys = [
  "ENGINE_CLEAN_ROOT",
  "ENGINE_S3_ENDPOINT",
  "ENGINE_CLEANING_VERSION",
  "ENGINE_CONCURRENCY",
  "ENGINE_QUERY_THREADS",
  "ENGINE_QUERY_MEMORY_MIB",
  "ENGINE_QUEUE_SIZE",
  "ENGINE_QUEUE_WAIT_MS",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;

export class TransitEngine extends Container<EngineEnv> {
  defaultPort = 8080;
  sleepAfter = "5m";
  pingEndpoint = "ping/healthz";

  constructor(ctx: ConstructorParameters<typeof Container>[0], env: EngineEnv) {
    super(ctx, env);
    this.envVars = Object.fromEntries(
      runtimeKeys
        .map((name) => [name, env[name]] as const)
        .filter((entry): entry is readonly [typeof entry[0], string] => entry[1] !== undefined),
    );
  }
}

const encoder = new TextEncoder();

export default {
  async fetch(request: Request, env: EngineEnv): Promise<Response> {
    const authorization = request.headers.get("Authorization");
    const token = env.TRANSIT1_ENGINE_ACCESS_TOKEN;
    if (authorization && token) {
      const [provided, expected] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(authorization)),
        crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
      ]);
      if (crypto.subtle.timingSafeEqual(provided, expected)) {
        return fetchEngine(request, env);
      }
    }
    return Response.json({ message: "Unauthorized" }, {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" },
    });
  },
};
