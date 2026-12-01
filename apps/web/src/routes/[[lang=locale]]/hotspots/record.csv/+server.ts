import { rankingsCsvHandler } from '#lib/server/rankingsRecord.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = rankingsCsvHandler('/hotspots');
