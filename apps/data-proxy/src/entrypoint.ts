import { WorkerEntrypoint } from "cloudflare:workers";
import { createWorkerContext } from "./context.ts";
import { isDownloadPath, serveDownload } from "./downloads.ts";
import { isOpenDataPath, serveOpenData } from "./open-data.ts";
import { probeEngine, serveBoundQuestion } from "./questions.ts";
import { recordProxyUsage, rollupProxyUsage } from "./usage.ts";
import publicAssets from "./.generated-public-cities.json";
import worker from "./worker.ts";

const publicCities = new Set<string>(publicAssets.cities);
const openDataCities = new Set<string>(publicAssets.openDataCities);
const retiredBasemaps = new Map<string, string>(Object.entries(publicAssets.retiredBasemaps));
const assets = {
  publicCities,
  openDataCities,
  retiredBasemaps,
  defaultCity: publicAssets.defaultCity,
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const runtime = createWorkerContext(env, ctx, assets);
    const response = await worker.fetch(request, runtime);
    recordProxyUsage(runtime.env.PROXY_USAGE, request, response, publicCities);
    return response;
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const runtime = createWorkerContext(env, ctx, assets);
    const outcome = await rollupProxyUsage(runtime, { now: new Date(controller.scheduledTime) });
    console.info({ message: "Proxy usage rollup finished", ...outcome });
  },
};

// Only a service binding can reach this named entrypoint.
export class Questions extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const runtime = createWorkerContext(this.env, this.ctx, assets);
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/v2/health") {
      return probeEngine(runtime, request.signal);
    }
    const visitorIp = request.headers.get("x-transit-visitor-ip");
    const response = isDownloadPath(pathname)
      ? await serveDownload(request, runtime, visitorIp)
      : isOpenDataPath(pathname)
        ? await serveOpenData(request, runtime, visitorIp)
        : await serveBoundQuestion(request, runtime);
    // Only the website Worker holds this binding, and nearly every visitor question arrives
    // here; leaving it uncounted hid a whole scraper surge from the daily totals.
    recordProxyUsage(runtime.env.PROXY_USAGE, request, response, publicCities, undefined, "website");
    return response;
  }
}
