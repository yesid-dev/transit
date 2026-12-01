import { z } from 'zod';
import { resolveProvider } from '#lib/providers/providers.ts';
import { v1Provider } from '#lib/providers/config.ts';
import { CityCatalogSchema } from '#lib/schemas/providers.ts';
import type { ApproximateLocation } from '#lib/providers/requestLocation.ts';
import { scheduleIndexSchema, type ScheduleEdition } from '#lib/search/searchIndex.ts';
import { query } from './engineTransport.ts';
import { citiesQuestion, scheduleQuestion } from './engineQuestion.ts';

const catalogSchema = CityCatalogSchema.safeExtend({
	answer_revision: z
		.string()
		.regex(/^[a-f0-9]{16}$/)
		.optional()
		.catch(undefined),
});
type Catalog = z.infer<typeof catalogSchema>;
const CATALOG_REFRESH_MS = 30_000;
const TIMETABLE_REFRESH_MS = 60 * 60 * 1000;
const BOOT_BUDGET_MS = 1500;

let catalog: Catalog | undefined;
let catalogRead: Promise<void> | undefined;
let catalogRetryAt = 0;
let discoveryFailed = false;
const timetables = new Map<
	string,
	{
		edition: ScheduleEdition | null;
		revision?: string;
		retryAt: number;
		read?: Promise<void>;
	}
>();

function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | null> {
	if (!signal) return work;
	if (signal.aborted) return Promise.resolve(null);
	return new Promise((resolve, reject) => {
		const onAbort = () => resolve(null);
		signal.addEventListener('abort', onAbort, { once: true });
		work.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});
}

function ensureCatalogRead(visitorIp: string | null, waitUntil?: (work: Promise<void>) => void) {
	if (!catalogRead && Date.now() >= catalogRetryAt) {
		catalogRead = query(citiesQuestion, catalogSchema, visitorIp)
			.then((result) => {
				discoveryFailed = result.kind !== 'answer';
				if (result.kind !== 'answer') return;
				catalog = result.answer;
				for (const city of timetables.keys()) {
					if (!catalog.providers.some(({ id }) => id === city)) timetables.delete(city);
				}
			})
			.finally(() => {
				catalogRetryAt = Date.now() + CATALOG_REFRESH_MS;
				catalogRead = undefined;
			});
		waitUntil?.(catalogRead);
	}
}

function scheduleRevision(city: string, knownCatalog: Catalog | undefined) {
	const provider = knownCatalog?.providers.find(({ id }) => id === city);
	return provider && knownCatalog?.answer_revision && knownCatalog.cleaning_version !== undefined
		? `${knownCatalog.cleaning_version}/${knownCatalog.answer_revision}/${provider.record_through ?? ''}`
		: undefined;
}

function readEdition(
	city: string,
	knownCatalog: Catalog | undefined,
	visitorIp: string | null,
	waitUntil?: (work: Promise<void>) => void,
) {
	const provider = knownCatalog?.providers.find(({ id }) => id === city);
	const revision = scheduleRevision(city, knownCatalog);
	const prior = timetables.get(city);
	const state = prior ?? { edition: null, retryAt: 0 };
	if (prior?.read) return prior;
	if (
		prior &&
		Date.now() < prior.retryAt &&
		(revision ? prior.revision === revision : prior.edition !== null)
	) {
		return prior;
	}
	timetables.set(city, state);
	state.read = query(scheduleQuestion(city), scheduleIndexSchema, visitorIp)
		.then((result) => {
			state.revision = revision;
			const fresh = result.kind === 'answer' && !result.lastGood && !result.cacheStale;
			if (result.kind === 'answer' && (fresh || !state.edition)) {
				state.edition = result.answer.schedule;
			}
			const knownProvider = Boolean(provider ?? catalog?.providers.some(({ id }) => id === city));
			if (state.edition) {
				state.retryAt =
					Date.now() + (fresh && revision ? TIMETABLE_REFRESH_MS : CATALOG_REFRESH_MS);
			} else {
				state.retryAt = knownProvider ? Date.now() + CATALOG_REFRESH_MS : 0;
			}
		})
		.finally(() => {
			state.read = undefined;
			const knownProvider = Boolean(provider ?? catalog?.providers.some(({ id }) => id === city));
			if (!state.edition && !knownProvider && timetables.get(city) === state) {
				timetables.delete(city);
			}
		});
	waitUntil?.(state.read);
	return state;
}

export async function withinBootBudget<T>(
	work: Promise<T>,
	started: number,
): Promise<T | undefined> {
	const remaining = BOOT_BUDGET_MS - (performance.now() - started);
	if (remaining <= 0) return undefined;
	let cancel: (() => void) | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<undefined>((resolve) => {
				const timer = setTimeout(resolve, remaining);
				cancel = () => clearTimeout(timer);
			}),
		]);
	} finally {
		cancel?.();
	}
}

export async function cachedCityCatalog(visitorIp?: string | null): Promise<Catalog> {
	ensureCatalogRead(visitorIp ?? null);
	if (catalogRead) await catalogRead;
	if (!catalog || discoveryFailed) throw new Error('Provider catalog unavailable');
	return catalog;
}

export async function cachedScheduleEdition(
	city: string,
	visitorIp?: string | null,
	signal?: AbortSignal,
): Promise<ScheduleEdition | null> {
	if (signal?.aborted) return null;
	const state = readEdition(city, catalog, visitorIp ?? null);
	if (!state.edition && state.read) {
		const done = await raceAbort(
			state.read.then(() => true),
			signal,
		);
		if (!done) return null;
	}
	return state.edition;
}

export function readTimetable({
	url,
	location,
	visitorIp,
	needsSchedule,
	waitUntil,
}: {
	url: URL;
	location?: ApproximateLocation | null;
	visitorIp: string | null;
	needsSchedule: boolean;
	waitUntil?: (work: Promise<void>) => void;
}) {
	const started = performance.now();
	ensureCatalogRead(visitorIp, waitUntil);

	const lastCatalog = catalog;
	const likelyCity = lastCatalog
		? resolveProvider(url, lastCatalog, location).provider.id
		: v1Provider(url);

	// Speculate on the explicit or last-known city while discovery is in flight.
	const speculative = needsSchedule
		? readEdition(likelyCity, lastCatalog, visitorIp, waitUntil)
		: undefined;
	const loadCatalog = async () => {
		if (catalogRead && !catalog) await withinBootBudget(catalogRead, started);
		if (!catalog || discoveryFailed) throw new Error('Provider catalog unavailable');
		return catalog;
	};

	return {
		loadCatalog,
		lastCatalog,
		async loadEdition(city: string) {
			if (!needsSchedule) return null;
			const state =
				speculative && city === likelyCity
					? speculative
					: readEdition(city, catalog, visitorIp, waitUntil);
			// A first read made alongside discovery can be kept as a fallback for this city.
			if (catalog?.providers.some(({ id }) => id === city) && !timetables.has(city)) {
				timetables.set(city, state);
			}
			if ((!state.edition || !catalog?.answer_revision) && state.read)
				await withinBootBudget(state.read, started);
			return state.edition;
		},
	};
}
