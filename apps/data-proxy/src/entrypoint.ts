import { WorkerEntrypoint } from "cloudflare:workers";
import { createWorkerContext } from "./context.ts";
import { isDownloadPath, serveDownload } from "./downloads.ts";
import { isOpenDataPath, serveOpenData } from "./open-data.ts";
import { probeEngine, serveBoundQuestion } from "./questions.ts";
import publicAssets from "./.generated-public-cities.json";
import worker from "./worker.ts";

const publicCities = new Set<string>(publicAssets.cities);
const retiredBasemaps = new Map<string, string>(Object.entries(publicAssets.retiredBasemaps));
const assets = {
  publicCities,
  retiredBasemaps,
  defaultCity: publicAssets.defaultCity,
};

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return worker.fetch(request, createWorkerContext(env, ctx, assets));
  },
};

// Only a service binding can reach this named entrypoint.
export class Questions extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
    const runtime = createWorkerContext(this.env, this.ctx, assets);
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/v2/health") {
      return probeEngine(runtime, request.signal);
    }
    if (isDownloadPath(pathname)) {
      return serveDownload(request, runtime, request.headers.get("x-transit-visitor-ip"));
    }
    if (isOpenDataPath(pathname)) {
      return serveOpenData(request, runtime, request.headers.get("x-transit-visitor-ip"));
    }
    return serveBoundQuestion(request, runtime);
  }
}
