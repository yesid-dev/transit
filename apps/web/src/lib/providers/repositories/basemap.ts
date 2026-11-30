import { adapter } from '#lib/live/adapter/index.ts';
import type { AdapterCtx } from '#lib/live/adapter/index.ts';
import type { BasemapFile } from '#lib/schemas/index.ts';

export const getBasemap: (ctx?: AdapterCtx) => Promise<BasemapFile | null> = (ctx) =>
	adapter.basemap.get(ctx);
