import { z } from 'zod';

const coordinate = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);

export const corridorMapAnswer = z.object({
	schedule: z
		.object({
			date: z.iso.date(),
			paths: z.array(
				z.tuple([
					z.string(),
					z.union([z.literal(0), z.literal(1)]),
					z.string(),
					z.string(),
					z.array(coordinate).min(2),
				]),
			),
		})
		.nullable(),
});

type CorridorMap = NonNullable<z.infer<typeof corridorMapAnswer>['schedule']>;
type CorridorPath = CorridorMap['paths'][number];
export type CorridorIndex = ReadonlyMap<string, readonly CorridorPath[]>;
const pairKey = (from: string, to: string) => `${from}\u0000${to}`;

export function indexCorridorPaths({ paths }: CorridorMap): CorridorIndex {
	const index = new Map<string, CorridorPath[]>();
	for (const path of paths) {
		const key = pairKey(path[2], path[3]);
		const candidates = index.get(key);
		if (candidates) candidates.push(path);
		else index.set(key, [path]);
	}
	return index;
}

export function corridorPath(
	index: CorridorIndex | null | undefined,
	from: string,
	to: string,
	lines: readonly string[] | undefined,
	direction: string,
) {
	return index
		?.get(pairKey(from, to))
		?.find(
			([line, dir]) =>
				(!lines?.length || lines.includes(line)) && (!direction || String(dir) === direction),
		)?.[4];
}

const MAX_CACHED_CITIES = 8;

interface CorridorPathBucket {
	readonly cache: Map<string, CorridorIndex>;
	readonly inFlight: Map<string, Promise<CorridorIndex | null>>;
}

const bucketsByFetch = new WeakMap<typeof fetch, CorridorPathBucket>();

function activeBucket(): CorridorPathBucket {
	let bucket = bucketsByFetch.get(globalThis.fetch);
	if (!bucket) {
		bucket = { cache: new Map(), inFlight: new Map() };
		bucketsByFetch.set(globalThis.fetch, bucket);
	}
	return bucket;
}

function rememberCorridorPaths(
	bucket: CorridorPathBucket,
	city: string,
	index: CorridorIndex,
): void {
	bucket.cache.delete(city);
	while (bucket.cache.size >= MAX_CACHED_CITIES) {
		const oldest = bucket.cache.keys().next().value;
		if (oldest === undefined) break;
		bucket.cache.delete(oldest);
	}
	bucket.cache.set(city, index);
}

/** Return previously loaded corridor street geometry synchronously when cached for `city`. */
export function peekCorridorPaths(city: string): CorridorIndex | undefined {
	const bucket = bucketsByFetch.get(globalThis.fetch);
	const cached = bucket?.cache.get(city);
	if (!bucket || !cached) return undefined;
	bucket.cache.delete(city);
	bucket.cache.set(city, cached);
	return cached;
}

/** Load and index a city's corridor paths, sharing in-flight requests across prefetch and mount. */
export function fetchCorridorPaths(
	city: string,
	signal?: AbortSignal,
): Promise<CorridorIndex | null> {
	const cached = peekCorridorPaths(city);
	if (cached) return Promise.resolve(cached);
	if (signal?.aborted) return Promise.resolve(null);
	const bucket = activeBucket();
	let request = bucket.inFlight.get(city);
	if (!request) {
		request = fetch(`/api/corridor-map?${new URLSearchParams({ city })}`)
			.then(async (response) => {
				if (!response.ok) return null;
				const parsed = corridorMapAnswer.safeParse(await response.json());
				if (!parsed.success || !parsed.data.schedule) return null;
				const indexed = indexCorridorPaths(parsed.data.schedule);
				rememberCorridorPaths(bucket, city, indexed);
				return indexed;
			})
			.catch(() => null)
			.finally(() => {
				if (bucket.inFlight.get(city) === request) bucket.inFlight.delete(city);
			});
		bucket.inFlight.set(city, request);
	}
	if (!signal) return request;
	return new Promise<CorridorIndex | null>((resolve) => {
		const onAbort = () => resolve(null);
		signal.addEventListener('abort', onAbort, { once: true });
		void request.then((result) => {
			signal.removeEventListener('abort', onAbort);
			resolve(signal.aborted ? null : result);
		});
	});
}

/** Fire-and-forget route-entry prefetch into the shared per-city corridor cache. */
export function prefetchCorridorPaths(city: string): void {
	if (!city) return;
	void fetchCorridorPaths(city);
}

/** Drop cached and in-flight corridor path entries for the active `fetch` implementation. */
export function clearCorridorPathCache(): void {
	const bucket = bucketsByFetch.get(globalThis.fetch);
	bucket?.cache.clear();
	bucket?.inFlight.clear();
}
