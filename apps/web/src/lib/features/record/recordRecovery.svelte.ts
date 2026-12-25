import { WAITING_KINDS } from '#lib/site/ready.ts';
import { z } from 'zod';
import { untrack } from 'svelte';
import { beforeNavigate } from '$app/navigation';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { setScreenReadings } from './onDemandReading.svelte.ts';
import { getRecordRecovered, getRecordRetry, getRecordRetryWindow } from './recordPatience.ts';
import {
	readingPaths,
	readingsAddress,
	withReadings,
	type RecoveryQuery,
} from './recordReadings.ts';
import { RECOVERY_DELAYS_MS, retryWindowMs } from './recordRetrySteps.ts';

/** After the page's readings settle: ask again after about 5 s, then 15 s, then stop. */
export { RECOVERY_DELAYS_MS };
/** "Try again" asks at once, then follows the same steps. */
const TRY_AGAIN_DELAYS_MS = [0, ...RECOVERY_DELAYS_MS];
const RECOVERY_REQUEST_MS = 50_000;
const RECOVERY_READING_LIMIT = 20;

export type { RecoveryQuery };

/**
 * What recovery reads from a settled reading: its kind, how long to wait when busy, and whether it
 * is a page's subject that turned out missing or long late, which puts nothing on the screen.
 */
const settledSchema = z
	.object({
		kind: z.string().optional().catch(undefined),
		retryAfterMs: z.number().optional().catch(undefined),
		answer: z
			.object({ state: z.unknown().optional(), late: z.unknown().optional() })
			.optional()
			.catch(undefined),
	})
	.catch({});
type Settled = z.infer<typeof settledSchema>;
const usable = ({ kind, answer }: Settled) =>
	kind === 'answer' && answer?.state !== 'missing' && !answer?.late;
/** `/api/record-recovery` answers each reading it asked again by its place. */
const recoveredReadingsSchema = z.record(z.string(), z.unknown());
const waitingKinds = WAITING_KINDS;

/**
 * Asks a screen's readings again when the engine or the visitor limit said "busy": cards that
 * wait show "Waiting for a turn. This card asks again in a few seconds." while it asks; after the last try they show the honest
 * end state, and the screen offers one "Try again" for all of them. Answered readings keep their
 * place: only the missing ones are asked and replaced. A navigation, such as a screen's own
 * "Try again" that reloads its data, stops any automatic ask until it completes: the screen asks
 * once, never twice.
 */
export function recoverReadings<T extends object>(
	getRoot: () => T | null | undefined,
	getQuery: (root: T) => RecoveryQuery | null,
	/** False when the cards inside belong to another screen, which lends them its own cut. */
	lendsCut = true,
) {
	const recordRecovered = getRecordRecovered();
	const registerRetry = getRecordRetry();
	const showRetryWindow = getRecordRetryWindow();
	// The same screen and cut let its cards ask readings the page never loads.
	if (lendsCut) setScreenReadings(getRoot, getQuery);
	let recovered = $state.raw<{
		initial: T;
		answers: ReadonlyMap<string, PromiseLike<unknown>>;
	} | null>(null);
	let navigating = false;
	let pause: (() => void) | undefined;
	let resume: (() => void) | undefined;

	beforeNavigate(({ from, to, complete }) => {
		// A jump to a place on the same page reloads nothing.
		const sameDocument =
			from && to && from.url.pathname === to.url.pathname && from.url.search === to.url.search;
		if (sameDocument && from.url.hash !== to.url.hash) return;
		navigating = true;
		pause?.();
		void complete
			.catch(() => {})
			.finally(() => {
				navigating = false;
				resume?.();
			});
	});

	$effect(() => {
		const current = getRoot();
		// The query is read once for the readings it belongs to: an address change alone asks nothing.
		const query = current && untrack(() => getQuery(current));
		if (!current || !query) return;
		const isWaiting = (result: Settled) =>
			waitingKinds.has(String(result.kind)) ||
			(query.screen === 'departure' && result.kind === 'unreachable');
		const initial: T = current;
		const readings = readingPaths(initial);
		if (!readings.size) return;

		const controller = new AbortController();
		const waiting = new SvelteMap<string, { due: number; attempt: number }>();
		const failed = new SvelteSet<string>();
		let brought = false;
		const windows = new SvelteMap<string, number>();
		const answers = new SvelteMap<string, PromiseLike<unknown>>();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let delays = RECOVERY_DELAYS_MS;
		let inFlight = false;
		let flight: AbortController | undefined;
		let releaseRetry: (() => void) | undefined;

		function rememberWindow(path: string, result: Settled) {
			const delay = result.retryAfterMs;
			if (result.kind === 'busy' && delay !== undefined && Number.isFinite(delay))
				windows.set(path, Date.now() + retryWindowMs(delay));
		}

		function queue(path: string, attempt: number) {
			const delay = delays[attempt];
			if (delay === undefined) return;
			waiting.set(path, {
				attempt,
				due: Math.max(Date.now() + delay, windows.get(path) ?? 0),
			});
		}

		function publish() {
			recovered = { initial, answers: new SvelteMap(answers) };
		}

		async function read(paths: string[]) {
			try {
				const signal = AbortSignal.any([
					controller.signal,
					flight!.signal,
					AbortSignal.timeout(RECOVERY_REQUEST_MS),
				]);
				const response = await fetch(readingsAddress(query!, paths), { signal });
				if (!response.ok) return;
				const results = recoveredReadingsSchema.parse(await response.json());
				if (signal.aborted) return;
				for (const [path, result] of Object.entries(results)) {
					// Readings that come with another (stop names with their ranking) replace theirs.
					if (!readings.has(path)) continue;
					const settled = settledSchema.parse(result);
					rememberWindow(path, settled);
					if (isWaiting(settled)) continue;
					brought ||= usable(settled);
					if (waiting.delete(path) && settled.kind === 'unreachable') failed.add(path);
					answers.set(path, Promise.resolve(result));
				}
				if (!waiting.size && !failed.size && brought) recordRecovered?.();
				publish();
			} catch {
				// The next step also covers transport failures and incomplete responses.
			}
		}

		function tryAgain() {
			if (controller.signal.aborted) return;
			releaseRetry?.();
			releaseRetry = undefined;
			const paths = [...failed];
			failed.clear();
			delays = TRY_AGAIN_DELAYS_MS;
			for (const path of paths) {
				queue(path, 0);
				answers.set(path, Promise.resolve({ kind: 'busy' }));
			}
			publish();
			schedule();
		}

		function offerTryAgain() {
			if (!waiting.size && failed.size && !releaseRetry) releaseRetry = registerRetry?.(tryAgain);
		}

		async function recover() {
			if (document.hidden || controller.signal.aborted || navigating) return;
			inFlight = true;
			flight = new AbortController();
			const paths = [...waiting].filter(([, step]) => step.due <= Date.now()).map(([path]) => path);
			const batches = [];
			for (let index = 0; index < paths.length; index += RECOVERY_READING_LIMIT) {
				batches.push(read(paths.slice(index, index + RECOVERY_READING_LIMIT)));
			}
			await Promise.all(batches);
			inFlight = false;
			if (controller.signal.aborted) return;
			if (flight.signal.aborted) return schedule();
			let exhausted = false;
			for (const path of paths) {
				const step = waiting.get(path);
				if (!step) continue;
				const next = step.attempt + 1;
				if (delays[next] !== undefined) queue(path, next);
				else {
					waiting.delete(path);
					failed.add(path);
					answers.set(path, Promise.resolve({ kind: 'unreachable' }));
					exhausted = true;
				}
			}
			if (exhausted) publish();
			schedule();
		}

		function schedule() {
			clearTimeout(timer);
			if (inFlight || navigating || controller.signal.aborted || document.hidden) return;
			const now = Date.now();
			const openAt = Math.max(
				0,
				...[...waiting.keys(), ...failed].map((path) => windows.get(path) ?? 0),
			);
			showRetryWindow?.(openAt > now ? openAt : null);
			if (waiting.size) {
				const due = Math.min(...Array.from(waiting.values(), (step) => step.due));
				timer = setTimeout(() => void recover(), Math.max(0, due - now));
			} else if (openAt > now) {
				timer = setTimeout(schedule, openAt - now);
			} else offerTryAgain();
		}
		document.addEventListener('visibilitychange', schedule);
		pause = () => {
			clearTimeout(timer);
			flight?.abort();
		};
		resume = () => {
			// The navigation kept these readings: start their steps again, never at once.
			delays = RECOVERY_DELAYS_MS;
			for (const path of waiting.keys()) queue(path, 0);
			schedule();
		};

		const settled = [...readings].map(async ([path, reading]) => {
			try {
				const result = settledSchema.parse(await reading);
				rememberWindow(path, result);
				return [path, result] as const;
			} catch {
				return [path, settledSchema.parse(null)] as const;
			}
		});
		void Promise.all(settled).then((results) => {
			if (controller.signal.aborted) return;
			for (const [path, result] of results) {
				if (!isWaiting(result)) continue;
				queue(path, 0);
				// A reading cut at its limit waits like a busy one while it is asked again.
				if (result.kind === 'timeout' && query.screen !== 'departure')
					answers.set(path, Promise.resolve({ kind: 'busy' }));
			}
			if (!waiting.size) return;
			if (answers.size) publish();
			schedule();
		});
		return () => {
			controller.abort();
			clearTimeout(timer);
			pause = resume = undefined;
			releaseRetry?.();
			showRetryWindow?.(null);
			document.removeEventListener('visibilitychange', schedule);
		};
	});

	return () => {
		const current = getRoot();
		if (!current || recovered?.initial !== current) return current;
		return withReadings(current, recovered.answers);
	};
}
