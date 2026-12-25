import { z } from 'zod';
import type { CityId, VersionedCityCatalog } from '../../../../../contracts/v2.ts';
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
}) satisfies z.ZodType<VersionedCityCatalog>;
const _exactVersionedCatalog: z.infer<typeof catalogSchema> = {} as VersionedCityCatalog;
type Catalog = VersionedCityCatalog;
const CATALOG_REFRESH_MS = 30_000;
const TIMETABLE_REFRESH_MS = 60 * 60 * 1000;
const BOOT_BUDGET_MS = 1500;
/** As long as one question may take: a read another visitor's request dropped may never settle. */
const LATE_READ_MS = 20_000;

let catalog: Catalog | undefined;
let catalogRead: Promise<void> | undefined;
let catalogRetryAt = 0;
let discoveryFailed = false;
const timetables = new Map<
	CityId,
	{
		edition: ScheduleEdition | null;
		revision?: string;
		retryAt: number;
		read?: Promise<void>;
	}
>();

function ensureCatalogRead(visitorIp: string | null, waitUntil?: (work: Promise<void>) => void) {
	if (!catalogRead && Date.now() >= catalogRetryAt) {
		catalogRead = query(citiesQuestion, catalogSchema, visitorIp)
			.then((result) => {
				discoveryFailed = result.kind !== 'answer';
				if (result.kind === 'answer') {
					catalog = result.answer;
					catalogRetryAt = Date.now() + CATALOG_REFRESH_MS;
					for (const city of timetables.keys()) {
						if (!catalog.providers.some(({ id }) => id === city)) timetables.delete(city);
					}
				} else if (result.kind === 'busy') {
					catalogRetryAt =
						Date.now() + Math.min(result.retryAfterMs ?? CATALOG_REFRESH_MS, CATALOG_REFRESH_MS);
				} else {
					catalogRetryAt = catalog ? Date.now() + CATALOG_REFRESH_MS : 0;
				}
			})
			.finally(() => {
				catalogRead = undefined;
			});
		waitUntil?.(catalogRead);
	}
}

function scheduleRevision(city: CityId, knownCatalog: Catalog | undefined) {
	const provider = knownCatalog?.providers.find(({ id }) => id === city);
	return provider && knownCatalog?.answer_revision && knownCatalog.cleaning_version !== undefined
		? `${knownCatalog.cleaning_version}/${knownCatalog.answer_revision}/${provider.record_through ?? ''}`
		: undefined;
}

function readEdition(
	city: CityId,
	knownCatalog: Catalog | undefined,
	visitorIp: string | null,
	waitUntil?: (work: Promise<void>) => void,
) {
	const provider = knownCatalog?.providers.find(({ id }) => id === city);
	const revision = scheduleRevision(city, knownCatalog);
	const prior = timetables.get(city);
	const state = prior ?? { edition: null, retryAt: 0 };
	if (prior?.read) return prior;
	if (revision && prior && prior.revision === revision && Date.now() < prior.retryAt) {
		return prior;
	}
	if (provider) timetables.set(city, state);
	state.read = query(scheduleQuestion(city), scheduleIndexSchema, visitorIp)
		.then((result) => {
			state.revision = revision;
			if (result.kind === 'answer') {
				const fresh = !result.lastGood && !result.cacheStale;
				state.retryAt =
					Date.now() + (fresh && revision ? TIMETABLE_REFRESH_MS : CATALOG_REFRESH_MS);
				if (fresh || !state.edition) {
					state.edition = result.answer.schedule;
				}
			} else if (result.kind === 'busy') {
				state.retryAt =
					Date.now() + Math.min(result.retryAfterMs ?? CATALOG_REFRESH_MS, CATALOG_REFRESH_MS);
			} else {
				state.retryAt = state.edition ? Date.now() + CATALOG_REFRESH_MS : 0;
			}
		})
		.finally(() => {
			state.read = undefined;
		});
	waitUntil?.(state.read);
	return state;
}

export function withinBootBudget<T>(work: Promise<T>, started: number): Promise<T | undefined> {
	return within(work, BOOT_BUDGET_MS - (performance.now() - started));
}

async function within<T>(work: Promise<T>, remaining: number): Promise<T | undefined> {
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
	if (catalog && !discoveryFailed && Date.now() < catalogRetryAt) return catalog;
	const result = await query(citiesQuestion, catalogSchema, visitorIp ?? null);
	discoveryFailed = result.kind !== 'answer';
	if (result.kind !== 'answer') throw new Error('Provider catalog unavailable');
	catalog = result.answer;
	catalogRetryAt = Date.now() + CATALOG_REFRESH_MS;
	for (const city of timetables.keys()) {
		if (!catalog.providers.some(({ id }) => id === city)) timetables.delete(city);
	}
	return catalog;
}

export async function cachedScheduleEdition(
	city: CityId,
	visitorIp?: string | null,
	signal?: AbortSignal,
): Promise<ScheduleEdition | null> {
	if (signal?.aborted) return null;
	const revision = scheduleRevision(city, catalog);
	const prior = timetables.get(city);
	if (
		revision &&
		prior &&
		prior.revision === revision &&
		prior.edition &&
		Date.now() < prior.retryAt
	) {
		return prior.edition;
	}
	const result = await query(
		scheduleQuestion(city),
		scheduleIndexSchema,
		visitorIp ?? null,
		false,
		signal,
	);
	if (result.kind !== 'answer') return null;
	const fresh = !result.lastGood && !result.cacheStale;
	if (revision && fresh) {
		timetables.set(city, {
			edition: result.answer.schedule,
			revision,
			retryAt: Date.now() + TIMETABLE_REFRESH_MS,
		});
	}
	return result.answer.schedule;
}

/**
 * The full edition the root layout read for each request. The browser only gets a slice of it;
 * page loaders that need the whole timetable read it here instead of asking again.
 */
const requestEditions = new WeakMap<Request, ScheduleEdition | null>();
const lateEditions = new WeakMap<Request, () => Promise<ScheduleEdition | null>>();

export function rememberRequestEdition(
	request: Request,
	edition: ScheduleEdition | null,
	late?: () => Promise<ScheduleEdition | null>,
): void {
	requestEditions.set(request, edition);
	if (!edition && late) lateEditions.set(request, late);
}

/**
 * The timetable the layout stopped waiting for on this request, once the read already on its way
 * lands; `null` when it brings nothing. It starts no read of its own.
 */
export async function lateScheduleEdition(request: Request): Promise<ScheduleEdition | null> {
	return (await lateEditions.get(request)?.()) ?? null;
}

/**
 * The edition the root layout read on this request, `null` when that read came back empty, or
 * `undefined` when the layout did not read one here. After `await parent()` the layout has run on
 * the same request, even on a client navigation that reuses its data.
 */
export function layoutScheduleEdition(request: Request): ScheduleEdition | null | undefined {
	return requestEditions.has(request) ? (requestEditions.get(request) ?? null) : undefined;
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
	const editionState = (city: CityId) => {
		const state = city === likelyCity ? speculative : undefined;
		// A first read made alongside discovery can be kept as a fallback for this city.
		if (state && catalog?.providers.some(({ id }) => id === city) && !timetables.has(city)) {
			timetables.set(city, state);
		}
		return state;
	};
	const loadCatalog = async () => {
		if (catalogRead && !catalog) await withinBootBudget(catalogRead, started);
		if (!catalog || discoveryFailed) throw new Error('Provider catalog unavailable');
		return catalog;
	};

	return {
		loadCatalog,
		lastCatalog,
		async loadEdition(city: CityId) {
			if (!needsSchedule) return null;
			const state = editionState(city) ?? readEdition(city, catalog, visitorIp, waitUntil);
			if ((!state.edition || !catalog?.answer_revision) && state.read)
				await withinBootBudget(state.read, started);
			return state.edition;
		},
		/** What the reads already on their way bring once the boot budget is spent. */
		async lateEdition(city: CityId) {
			const state = await within(
				(async () => {
					await catalogRead;
					const known = editionState(city) ?? timetables.get(city);
					await known?.read;
					return known;
				})(),
				LATE_READ_MS,
			);
			return catalog ? (state?.edition ?? null) : null;
		},
	};
}
