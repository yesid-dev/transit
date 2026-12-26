import { z } from 'zod';
import type { CityId, VersionedCityCatalog } from '../../../../../contracts/v2.ts';
import { validCityId } from '#lib/engine/cityId.ts';
import { resolveProvider } from '#lib/providers/providers.ts';
import { v1Provider } from '#lib/providers/config.ts';
import { CityCatalogSchema } from '#lib/schemas/providers.ts';
import type { ApproximateLocation } from '#lib/providers/requestLocation.ts';
import { scheduleIndexSchema, type ScheduleEdition } from '#lib/search/searchIndex.ts';
import { query } from './engineTransport.ts';
import { citiesQuestion, freshCitiesQuestion, scheduleQuestion } from './engineQuestion.ts';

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
const UNKNOWN_REFRESH_POLL_MS = 1_000;
const TIMETABLE_REFRESH_MS = 60 * 60 * 1000;
const BOOT_BUDGET_MS = 1500;
/**
 * As long as one question may take. A request can end without settling the read it started, so a
 * read older than this is lost: nobody waits for it and the next request starts its own.
 */
const READ_LIMIT_MS = 20_000;
/** How long a page waits for its timetable after its first byte, from the start of its request. */
const LATE_EDITION_MS = 10_000;

interface SharedRead {
	work: Promise<void>;
	since: number;
	revalidate?: boolean;
	askedUnknown?: Set<CityId>;
}
const inFlight = (read: SharedRead | undefined) =>
	read && Date.now() - read.since < READ_LIMIT_MS ? read : undefined;

let catalog: Catalog | undefined;
let catalogRead: SharedRead | undefined;
let catalogRetryAt = 0;
let unknownCatalogRetryAt = 0;
let unknownProxyRefreshPending = false;
let unknownProxyRefreshRetryAt = 0;
let discoveryFailed = false;
const timetables = new Map<
	CityId,
	{
		edition: ScheduleEdition | null;
		revision?: string;
		retryAt: number;
		read?: SharedRead;
	}
>();

function ensureCatalogRead(
	visitorIp: string | null,
	waitUntil?: (work: Promise<void>) => void,
	{
		force = false,
		revalidate = false,
		askedUnknown,
	}: { force?: boolean; revalidate?: boolean; askedUnknown?: CityId } = {},
) {
	const running = inFlight(catalogRead);
	if (running) {
		if (askedUnknown) {
			running.askedUnknown ??= new Set();
			running.askedUnknown.add(askedUnknown);
		}
		waitUntil?.(running.work);
		return;
	}
	if (!force && Date.now() < catalogRetryAt) return;
	const asked = askedUnknown ? new Set<CityId>([askedUnknown]) : new Set<CityId>();
	const read: SharedRead = {
		since: Date.now(),
		revalidate,
		askedUnknown: asked,
		work: query(revalidate ? freshCitiesQuestion : citiesQuestion, catalogSchema, visitorIp)
			.then((result) => {
				if (catalogRead !== read) return;
				discoveryFailed = result.kind !== 'answer';
				if (result.kind === 'answer') {
					catalog = result.answer;
					const proxyRefreshing = Boolean(result.cacheStale && !result.lastGood);
					catalogRetryAt = Date.now() + CATALOG_REFRESH_MS;
					if (!proxyRefreshing) {
						unknownProxyRefreshPending = false;
						unknownProxyRefreshRetryAt = 0;
					} else if (unknownProxyRefreshPending) {
						unknownProxyRefreshRetryAt = Date.now() + UNKNOWN_REFRESH_POLL_MS;
					}
					const stillUnknown = [...asked].some(
						(city) => !catalog!.providers.some(({ id }) => id === city),
					);
					if (stillUnknown) {
						if (revalidate) {
							unknownCatalogRetryAt = Date.now() + CATALOG_REFRESH_MS;
							if (proxyRefreshing) {
								unknownProxyRefreshPending = true;
								unknownProxyRefreshRetryAt = Date.now() + UNKNOWN_REFRESH_POLL_MS;
							}
						} else if (!proxyRefreshing) {
							unknownCatalogRetryAt = Date.now() + CATALOG_REFRESH_MS;
						}
					}
					for (const city of timetables.keys()) {
						if (!catalog.providers.some(({ id }) => id === city)) timetables.delete(city);
					}
				} else if (result.kind === 'busy') {
					unknownProxyRefreshPending = false;
					unknownProxyRefreshRetryAt = 0;
					catalogRetryAt =
						Date.now() + Math.min(result.retryAfterMs ?? CATALOG_REFRESH_MS, CATALOG_REFRESH_MS);
					if (asked.size > 0)
						unknownCatalogRetryAt = Math.max(unknownCatalogRetryAt, catalogRetryAt);
				} else {
					unknownProxyRefreshPending = false;
					unknownProxyRefreshRetryAt = 0;
					catalogRetryAt = catalog ? Date.now() + CATALOG_REFRESH_MS : 0;
					if (catalog && asked.size > 0) {
						unknownCatalogRetryAt = Math.max(unknownCatalogRetryAt, catalogRetryAt);
					}
				}
			})
			.finally(() => {
				if (catalogRead === read) catalogRead = undefined;
			}),
	};
	catalogRead = read;
	// Each request that waits for the read keeps it alive, not only the one that started it.
	waitUntil?.(read.work);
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
	const running = inFlight(prior?.read);
	if (prior && running) {
		waitUntil?.(running.work);
		return prior;
	}
	if (revision && prior && prior.revision === revision && Date.now() < prior.retryAt) {
		return prior;
	}
	if (provider) timetables.set(city, state);
	const read: SharedRead = {
		since: Date.now(),
		work: query(scheduleQuestion(city), scheduleIndexSchema, visitorIp)
			.then((result) => {
				if (state.read !== read) return;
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
				if (state.read === read) state.read = undefined;
			}),
	};
	state.read = read;
	waitUntil?.(read.work);
	return state;
}

export function withinBootBudget<T>(work: Promise<T>, started: number): Promise<T | undefined> {
	return within(work, BOOT_BUDGET_MS - (performance.now() - started));
}

export async function within<T>(work: Promise<T>, remaining: number): Promise<T | undefined> {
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
	const lastCatalog = catalog;
	const requested = url.searchParams.getAll('provider');
	const askedCity = requested.length === 1 && validCityId(requested[0]) ? requested[0] : undefined;
	const missingFromCatalog = (known: Catalog | undefined) =>
		Boolean(askedCity && known && !known.providers.some(({ id }) => id === askedCity));
	const confirmUnknown = (known: Catalog | undefined) =>
		missingFromCatalog(known) &&
		(Date.now() >= unknownCatalogRetryAt ||
			(unknownProxyRefreshPending && Date.now() >= unknownProxyRefreshRetryAt));
	const needsUnknownConfirm = confirmUnknown(lastCatalog);

	ensureCatalogRead(visitorIp, waitUntil, {
		force: needsUnknownConfirm,
		// Only revalidate stale proxy lists when confirming a network missing from our kept list.
		revalidate: needsUnknownConfirm && !unknownProxyRefreshPending,
		askedUnknown:
			askedCity && (!lastCatalog || missingFromCatalog(lastCatalog)) ? askedCity : undefined,
	});

	const likelyCity = lastCatalog
		? resolveProvider(url, lastCatalog, location).provider.id
		: v1Provider(url);

	// Speculate on the explicit or last-known city while discovery is in flight.
	const speculative =
		needsSchedule && !needsUnknownConfirm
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
		const first = inFlight(catalogRead);
		if (first && (!catalog || confirmUnknown(catalog))) await withinBootBudget(first.work, started);
		// If the read we awaited was not already a fresh check for this unknown city (e.g. cold
		// boot or an earlier background refresh that returned a stale kept list), run one now.
		if (
			catalog &&
			!discoveryFailed &&
			confirmUnknown(catalog) &&
			!unknownProxyRefreshPending &&
			!first?.revalidate
		) {
			ensureCatalogRead(visitorIp, waitUntil, {
				force: true,
				revalidate: true,
				askedUnknown: askedCity,
			});
			const second = inFlight(catalogRead);
			if (second) await withinBootBudget(second.work, started);
		}
		if (!catalog || discoveryFailed) throw new Error('Provider catalog unavailable');
		return catalog;
	};

	return {
		loadCatalog,
		lastCatalog,
		async loadEdition(city: CityId) {
			if (!needsSchedule) return null;
			const state = editionState(city) ?? readEdition(city, catalog, visitorIp, waitUntil);
			const read = inFlight(state.read);
			if ((!state.edition || !catalog?.answer_revision) && read)
				await withinBootBudget(read.work, started);
			return state.edition;
		},
		/** What the reads already on their way bring once the boot budget is spent. */
		async lateEdition(city: CityId) {
			const state = await within(
				(async () => {
					await inFlight(catalogRead)?.work;
					const known = editionState(city) ?? timetables.get(city);
					await inFlight(known?.read)?.work;
					return known;
				})().catch(() => undefined),
				LATE_EDITION_MS - (performance.now() - started),
			);
			return catalog ? (state?.edition ?? null) : null;
		},
	};
}
