import { env } from 'cloudflare:workers';
import { z } from 'zod';
import { RETRY_WINDOW_MAX_MS } from '#lib/features/record/recordRetrySteps.ts';
import { retryAfterMs } from '#lib/live/livePoll.ts';
import {
	isHeavyQuestion,
	periodQuestion,
	questionUrl,
	QUESTION_ORIGIN,
	type EnginePeriod,
	type EngineQuestion,
} from './engineQuestion.ts';
import { corridorReasons, type CorridorReason } from './engineSchemas.ts';
import { servedRequest, servedToCrawler, timeQuestion } from './questionTiming.ts';

export const ENGINE_TIMEOUT_MS = 20_000;
const RECORD_TIMEOUT_MS = 45_000;

export type EngineResult<T> =
	| { kind: 'answer'; answer: T; lastGood?: true; cacheStale?: true }
	| { kind: 'unreachable'; status?: number; reason?: CorridorReason; retry?: () => void }
	| { kind: 'busy'; retryAfterMs?: number }
	| { kind: 'unconfigured' | 'timeout' };

export function questionProxyOrigin(): string {
	const configured = env.QUESTION_PROXY_ORIGIN;
	return typeof configured === 'string' && configured.trim() ? configured.trim() : QUESTION_ORIGIN;
}

export function engineFetch(
	question: EngineQuestion,
	signal: AbortSignal,
	visitorIp?: string | null,
	recordDeadline?: number,
) {
	// Vite has no deployed Questions service, even when its local Worker exposes the binding.
	const local = import.meta.env.MODE === 'development';
	const proxy = local ? undefined : env.QUESTION_PROXY;
	const fixture = env.QUESTION_FIXTURE_ORIGIN;
	const direct = fixture ?? (local ? QUESTION_ORIGIN : undefined);
	if (!proxy && !direct) return null;
	// Staging names its own proxy's address, so the two proxies never share an edge-cache key.
	const proxyOrigin = questionProxyOrigin();
	const url = questionUrl(question, proxy ? proxyOrigin : direct);
	const headers = new Headers();
	// Revalidate stale proxy city lists synchronously so newly opened networks do not redirect.
	if (question.path === '/cities') headers.set('cache-control', 'max-stale=0');
	if (proxy && visitorIp) headers.set('x-transit-visitor-ip', visitorIp);
	if (proxy && recordDeadline) headers.set('x-transit-record-deadline', String(recordDeadline));
	// When the Engine is full, a crawler's questions wait so that people's are answered.
	if (proxy && servedToCrawler()) headers.set('x-transit-crawler', '1');
	const request = new Request(url, { headers, signal, redirect: 'manual' });
	return proxy ? proxy.fetch(request) : fetch(request);
}

export async function query<T>(
	question: EngineQuestion,
	schema: z.ZodType<T>,
	visitorIp?: string | null,
	record = false,
	requestSignal?: AbortSignal,
): Promise<EngineResult<T>> {
	const timeout = record ? RECORD_TIMEOUT_MS : ENGINE_TIMEOUT_MS;
	const deadline = AbortSignal.timeout(timeout);
	const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline;
	const recordDeadline = record ? Date.now() + timeout - 250 : undefined;
	const settle = timeQuestion(question.parameters.measure ?? question.path.slice(1));
	let headers: Headers | null = null;
	try {
		const response = await engineFetch(question, signal, visitorIp, recordDeadline);
		if (!response) return { kind: 'unconfigured' };
		headers = response.headers;
		if (
			question.parameters.view === 'map' &&
			question.parameters.group === 'segment' &&
			!question.parameters.line &&
			response.status === 409
		) {
			const { reason } = z.object({ reason: z.enum(corridorReasons) }).parse(await response.json());
			return { kind: 'unreachable', status: 409, reason };
		}
		const retryAfter = response.headers.get('retry-after');
		if (!response.ok) await response.body?.cancel().catch(() => {});
		if (response.status === 503 && retryAfter !== null)
			// A wait that cannot be read still says busy: screens then wait their longest window.
			return { kind: 'busy', retryAfterMs: retryAfterMs(retryAfter) ?? RETRY_WINDOW_MAX_MS };
		if (
			response.status === 400 &&
			(question.parameters.include_overall ||
				question.parameters.view === 'map' ||
				question.path.endsWith('/download'))
		)
			return { kind: 'unreachable', status: 400 };
		if (!response.ok) return { kind: 'unreachable' };
		const { success, data } = schema.safeParse(await response.json());
		if (!success) return { kind: 'unreachable' };
		return {
			kind: 'answer',
			answer: data,
			...(response.headers.get('x-transit-answer') === 'last-good' && { lastGood: true }),
			...(response.headers.get('x-transit-cache') === 'stale' && { cacheStale: true }),
		};
	} catch {
		return { kind: signal.aborted ? 'timeout' : 'unreachable' };
	} finally {
		settle(headers);
	}
}

/**
 * How long a heavy question gives the page's quick questions to reach the engine ahead of it. It
 * only orders arrival and stays well below READY_WAIT_MS so proxy-cached heavy answers still land
 * in SSR when a quick question misses cache.
 */
export const QUICK_HEAD_START_MS = 100;
/**
 * How long the page's other quick questions give its lead questions (the reading at the top of the
 * screen) to reach the engine first. Like the heavy head start, it only orders arrival.
 */
export const LEAD_HEAD_START_MS = 60;
type PageReadings = { lead: Promise<unknown>[]; quick: Promise<unknown>[] };
// Keyed by the request: SvelteKit gives the handle hook and each load function its own copy of
// the event, and every copy carries the same request.
const pageReadings = new WeakMap<Request, PageReadings>();

/** Whether a record question carries the reading at the top of its screen. */
export type RecordOrder = { lead?: boolean };

/** Resolves when the readings settle or the head start ends, whichever comes first. */
export async function headStart(readings: Promise<unknown>[], ms: number) {
	let hold: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.allSettled(readings),
		new Promise((resolve) => (hold = setTimeout(resolve, ms))),
	]);
	clearTimeout(hold);
}

/**
 * Asks a record question once, with the record limit, for the page that is being served. A rider
 * who leaves the page cancels it, so the engine stops working for nobody. The engine answers two
 * questions at a time in the order they arrive, so the page sends them in three steps: its lead
 * questions at once, its other quick questions once the lead ones it has already asked settle (or
 * after their short head start), and a heavy question once the quick ones settle (or after theirs).
 */
export async function recordQuery<T>(
	question: EngineQuestion,
	schema: z.ZodType<T>,
	visitorIp: string | null | undefined,
	signal?: AbortSignal,
	order: RecordOrder = {},
): Promise<EngineResult<T>> {
	const page = servedRequest();
	const requestSignal = signal ?? page?.signal;
	if (!page) return query(question, schema, visitorIp, true, requestSignal);
	let readings = pageReadings.get(page);
	if (!readings) pageReadings.set(page, (readings = { lead: [], quick: [] }));
	const ask = () => query(question, schema, visitorIp, true, requestSignal);
	if (order.lead) {
		const reading = ask();
		readings.lead.push(reading);
		readings.quick.push(reading);
		return reading;
	}
	if (!isHeavyQuestion(question.parameters)) {
		const lead = [...readings.lead];
		const reading = lead.length
			? headStart(lead, LEAD_HEAD_START_MS).then(() =>
					requestSignal?.aborted ? ({ kind: 'timeout' } as const) : ask(),
				)
			: ask();
		readings.quick.push(reading);
		return reading;
	}
	// The page asks its other questions in the same turn; let them all be counted first.
	await new Promise((resolve) => setTimeout(resolve, 0));
	await headStart(readings.quick, QUICK_HEAD_START_MS);
	if (requestSignal?.aborted) return { kind: 'timeout' };
	return ask();
}

export function periodQuery<T>(
	path: string,
	period: EnginePeriod,
	parameters: Record<string, string>,
	schema: z.ZodType<T>,
	signal?: AbortSignal,
	order?: RecordOrder,
) {
	return recordQuery(
		periodQuestion(period, path, parameters),
		schema,
		period.visitorIp,
		signal,
		order,
	);
}
