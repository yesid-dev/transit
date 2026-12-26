import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	cacheNameFor,
	DATA_PATH_PREFIX,
	isDataRequest,
	isKillFlagRequest,
	isNavigationRequest,
	isShellAsset,
	KILL_FLAG_PATH,
	precachePathnames,
	precacheStaticFiles,
	shouldHandle,
	shouldIntercept,
	shouldKill,
} from './swPolicy';

const ORIGIN = 'https://transit.yesid.dev';
const u = (path: string) => new URL(path, ORIGIN);

describe('isDataRequest — live data NEVER cached', () => {
	it('matches the /data/* mount', () => {
		expect(isDataRequest(u('/data/v1/stm/live/network.json'))).toBe(true);
		expect(isDataRequest(u('/data/v1/stm/manifest.json'))).toBe(true);
		expect(isDataRequest(u('/data'))).toBe(true);
	});

	it('matches any /v1/ snapshot segment defensively', () => {
		expect(isDataRequest(u('/v1/stm/live/network.json'))).toBe(true);
		expect(isDataRequest(u('/somebase/v1/stm/static/routes/97.json'))).toBe(true);
	});

	it('does not match shell/static paths', () => {
		expect(isDataRequest(u('/_app/immutable/chunk.abc123.js'))).toBe(false);
		expect(isDataRequest(u('/fonts/inter.woff2'))).toBe(false);
		expect(isDataRequest(u('/'))).toBe(false);
		expect(isDataRequest(u('/lines/97'))).toBe(false);
	});

	it('exposes the canonical data prefix constant', () => {
		expect(DATA_PATH_PREFIX).toBe('/data/');
	});
});

describe('isKillFlagRequest', () => {
	it('matches exactly the kill-flag path', () => {
		expect(isKillFlagRequest(u(KILL_FLAG_PATH))).toBe(true);
		expect(isKillFlagRequest(u('/sw-kill.json'))).toBe(true);
		expect(isKillFlagRequest(u('/sw-kill.json.bak'))).toBe(false);
		expect(isKillFlagRequest(u('/'))).toBe(false);
	});
});

describe('isShellAsset — cache-first only for hashed/static shell', () => {
	const precache = new Set(['/favicon.svg', '/offline.html', '/fonts/inter.woff2']);

	it('treats /_app/immutable/* as a shell asset', () => {
		expect(isShellAsset(u('/_app/immutable/entry/start.abc.js'), precache)).toBe(true);
	});

	it('treats precached static files as shell assets', () => {
		expect(isShellAsset(u('/favicon.svg'), precache)).toBe(true);
		expect(isShellAsset(u('/offline.html'), precache)).toBe(true);
		expect(isShellAsset(u('/fonts/inter.woff2'), precache)).toBe(true);
	});

	it('NEVER treats data or kill-flag as shell assets', () => {
		expect(isShellAsset(u('/data/v1/stm/live/network.json'), precache)).toBe(false);
		expect(isShellAsset(u('/sw-kill.json'), precache)).toBe(false);
	});

	it('does not treat arbitrary paths as shell assets', () => {
		expect(isShellAsset(u('/lines/97'), precache)).toBe(false);
		expect(isShellAsset(u('/some-random.js'), precache)).toBe(false);
	});
});

describe('isNavigationRequest — network-first targets', () => {
	it('matches mode=navigate', () => {
		expect(isNavigationRequest({ mode: 'navigate' })).toBe(true);
	});

	it('matches Accept: text/html', () => {
		expect(
			isNavigationRequest({
				mode: 'cors',
				headers: { get: (n) => (n.toLowerCase() === 'accept' ? 'text/html,*/*' : null) },
			}),
		).toBe(true);
	});

	it('does not match a plain asset request', () => {
		expect(
			isNavigationRequest({
				mode: 'cors',
				headers: { get: () => 'application/javascript' },
			}),
		).toBe(false);
	});
});

describe('shouldHandle — scope guard', () => {
	const headers = (h: Record<string, string> = {}) => ({
		get: (n: string) => h[n.toLowerCase()] ?? null,
	});

	it('handles same-origin GET non-range non-data', () => {
		expect(shouldHandle({ method: 'GET', headers: headers() }, u('/lines/97'), ORIGIN)).toBe(true);
	});

	it('skips non-GET', () => {
		expect(shouldHandle({ method: 'POST', headers: headers() }, u('/lines/97'), ORIGIN)).toBe(
			false,
		);
	});

	it('skips cross-origin', () => {
		expect(
			shouldHandle(
				{ method: 'GET', headers: headers() },
				new URL('https://protomaps.github.io/x.pbf'),
				ORIGIN,
			),
		).toBe(false);
	});

	it('skips Range requests (pmtiles / partial content)', () => {
		expect(
			shouldHandle(
				{ method: 'GET', headers: headers({ range: 'bytes=0-1023' }) },
				u('/something.pmtiles'),
				ORIGIN,
			),
		).toBe(false);
	});

	it('skips the data origin (passthrough)', () => {
		expect(
			shouldHandle(
				{ method: 'GET', headers: headers() },
				u('/data/v1/stm/live/network.json'),
				ORIGIN,
			),
		).toBe(false);
	});

	it('skips the kill-flag (the SW fetches it directly)', () => {
		expect(shouldHandle({ method: 'GET', headers: headers() }, u('/sw-kill.json'), ORIGIN)).toBe(
			false,
		);
	});
});

describe('shouldIntercept — only requests with a service-worker strategy', () => {
	const precache = new Set(['/favicon.svg', '/offline.html']);
	const headers = (h: Record<string, string> = {}) => ({
		get: (n: string) => h[n.toLowerCase()] ?? null,
	});

	it('intercepts navigations for the network-first offline strategy', () => {
		expect(
			shouldIntercept(
				{ method: 'GET', mode: 'navigate', headers: headers() },
				u('/lines/51'),
				ORIGIN,
				precache,
			),
		).toBe(true);
	});

	it('intercepts shell assets for the cache-first strategy', () => {
		expect(
			shouldIntercept(
				{ method: 'GET', mode: 'cors', headers: headers() },
				u('/_app/immutable/entry/start.abc.js'),
				ORIGIN,
				precache,
			),
		).toBe(true);
	});

	it('leaves arbitrary same-origin GET requests to the browser', () => {
		expect(
			shouldIntercept(
				{ method: 'GET', mode: 'cors', headers: headers({ accept: '*/*' }) },
				u('/lines/51?tab=schedule'),
				ORIGIN,
				precache,
			),
		).toBe(false);
	});

	it('keeps data requests outside the service worker', () => {
		expect(
			shouldIntercept(
				{ method: 'GET', mode: 'cors', headers: headers() },
				u('/data/v1/stm/manifest.json'),
				ORIGIN,
				precache,
			),
		).toBe(false);
	});

	it('keeps Range requests outside the service worker', () => {
		expect(
			shouldIntercept(
				{ method: 'GET', mode: 'cors', headers: headers({ range: 'bytes=0-1023' }) },
				u('/basemap.pmtiles'),
				ORIGIN,
				precache,
			),
		).toBe(false);
	});
});

describe('shouldKill — remote kill-switch decision', () => {
	it('kills only on explicit disabled:true', () => {
		expect(shouldKill({ disabled: true })).toBe(true);
	});

	it('fail-open: does not kill on false / missing / null', () => {
		expect(shouldKill({ disabled: false })).toBe(false);
		expect(shouldKill({})).toBe(false);
		expect(shouldKill(null)).toBe(false);
		expect(shouldKill(undefined)).toBe(false);
	});
});

describe('cacheNameFor', () => {
	it('produces a versioned cache name', () => {
		expect(cacheNameFor('1718900000000')).toBe('transit-shell-1718900000000');
		expect(cacheNameFor('abc')).not.toBe(cacheNameFor('def'));
	});
});

describe('precachePathnames', () => {
	it('normalizes build/static URLs to pathnames and includes the offline page', () => {
		const set = precachePathnames(
			['/_app/immutable/start.abc.js', './favicon.svg', `${ORIGIN}/fonts/inter.woff2`],
			ORIGIN,
			'/offline.html',
		);
		expect(set.has('/_app/immutable/start.abc.js')).toBe(true);
		expect(set.has('/favicon.svg')).toBe(true);
		expect(set.has('/fonts/inter.woff2')).toBe(true);
		expect(set.has('/offline.html')).toBe(true);
	});

	it('skips unparseable entries without throwing', () => {
		const set = precachePathnames(['://://bad', '/ok.js'], ORIGIN, '/offline.html');
		expect(set.has('/ok.js')).toBe(true);
		expect(set.has('/offline.html')).toBe(true);
	});
});

function walkStaticFiles(dir: string, prefix = ''): { url: string; fullPath: string }[] {
	const files: { url: string; fullPath: string }[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		const url = `${prefix}/${entry.name}`;
		if (entry.isDirectory()) {
			files.push(...walkStaticFiles(fullPath, url));
		} else if (entry.isFile()) {
			files.push({ url, fullPath });
		}
	}
	return files;
}

describe('precacheStaticFiles', () => {
	const MAX_STATIC_PRECACHE_BYTES = 1_000_000;

	it('leaves the kill flag, share cards, map posters, map glyphs and offline.html out while keeping icons, offline and fonts', () => {
		const staticCandidates = [
			'/favicon.svg',
			'/favicon.ico',
			'/apple-touch-icon.png',
			'/apple-touch-icon-180.png',
			'/fonts/inter.woff2',
			'/offline.html',
			KILL_FLAG_PATH,
			'/map/basemap-montreal-dark-mobile-20260812.avif',
			'/map/basemap-ottawa-posters.json',
			'/map/glyphs/028c18f/Noto Sans Regular/0-255.pbf',
			'/og/en.png',
			'/og/home/stm.en.png',
			'/og/pages/map.fr.png',
			'/og/manifest.json',
		];

		const selected = precacheStaticFiles(staticCandidates, ORIGIN);
		const precache = precachePathnames(
			[...selected, '/_app/immutable/assets/inter-latin-wght-normal.abc123.woff2'],
			ORIGIN,
			'/offline',
		);

		expect(precache.has('/favicon.svg')).toBe(true);
		expect(precache.has('/favicon.ico')).toBe(true);
		expect(precache.has('/apple-touch-icon.png')).toBe(true);
		expect(precache.has('/apple-touch-icon-180.png')).toBe(true);
		expect(precache.has('/fonts/inter.woff2')).toBe(true);
		expect(precache.has('/_app/immutable/assets/inter-latin-wght-normal.abc123.woff2')).toBe(true);
		expect(precache.has('/offline')).toBe(true);

		expect(selected).not.toContain(KILL_FLAG_PATH);
		expect(precache.has(KILL_FLAG_PATH)).toBe(false);
		expect(precache.has('/offline.html')).toBe(false);
		expect(precache.has('/map/basemap-montreal-dark-mobile-20260812.avif')).toBe(false);
		expect(precache.has('/map/basemap-ottawa-posters.json')).toBe(false);
		expect(precache.has('/map/glyphs/028c18f/Noto Sans Regular/0-255.pbf')).toBe(false);
		expect(precache.has('/og/en.png')).toBe(false);
		expect(precache.has('/og/home/stm.en.png')).toBe(false);
		expect(precache.has('/og/pages/map.fr.png')).toBe(false);
		expect(precache.has('/og/manifest.json')).toBe(false);
	});

	it('leaves page requests for /og/ share cards on the network', () => {
		const selected = precacheStaticFiles(['/favicon.svg', '/og/home/stm.en.png'], ORIGIN);
		const precache = precachePathnames(selected, ORIGIN, '/offline');
		const cardUrl = u('/og/home/stm.en.png?v=0123456789abcdef');
		const req = {
			method: 'GET',
			mode: 'no-cors',
			headers: {
				get: (name: string) => (name.toLowerCase() === 'accept' ? 'image/png,*/*' : null),
			},
		};

		expect(isShellAsset(cardUrl, precache)).toBe(false);
		expect(shouldIntercept(req, cardUrl, ORIGIN, precache)).toBe(false);
	});

	it('skips unparseable static URLs without throwing', () => {
		expect(precacheStaticFiles(['http://[::1', '/favicon.svg'], ORIGIN)).toEqual(['/favicon.svg']);
	});

	it('excludes /og/ and map assets from the real apps/web/static tree while keeping shell icons', () => {
		const staticDir = fileURLToPath(new URL('../../../static', import.meta.url));
		const realFiles = walkStaticFiles(staticDir);
		const selected = precacheStaticFiles(
			realFiles.map((file) => file.url),
			ORIGIN,
		);

		expect(selected).toContain('/favicon.svg');
		expect(selected).toContain('/favicon.ico');
		expect(selected).toContain('/apple-touch-icon.png');
		expect(selected).toContain('/apple-touch-icon-180.png');
		expect(selected.filter((path) => path.startsWith('/og/'))).toEqual([]);
		expect(selected.filter((path) => path.startsWith('/map/basemap-'))).toEqual([]);
		expect(selected.filter((path) => path.startsWith('/map/glyphs/'))).toEqual([]);
		expect(selected).not.toContain('/offline.html');
		expect(selected).not.toContain(KILL_FLAG_PATH);
	});

	it('keeps the real apps/web/static install payload under 1 MB', () => {
		const staticDir = fileURLToPath(new URL('../../../static', import.meta.url));
		const realFiles = walkStaticFiles(staticDir);
		const byUrl = new Map(realFiles.map((file) => [file.url, file.fullPath]));
		const selected = precacheStaticFiles(
			realFiles.map((file) => file.url),
			ORIGIN,
		);

		const offlineFile = byUrl.get('/offline.html');
		expect(offlineFile).toBeDefined();
		const totalBytes = [...selected, '/offline.html'].reduce((sum, url) => {
			const fullPath = byUrl.get(url);
			if (!fullPath) throw new Error(`Missing static file on disk for ${url}`);
			return sum + statSync(fullPath).size;
		}, 0);

		expect(
			totalBytes,
			`Real static install precache is ${totalBytes} bytes across ${selected.length + 1} files (ceiling: ${MAX_STATIC_PRECACHE_BYTES})`,
		).toBeLessThanOrEqual(MAX_STATIC_PRECACHE_BYTES);
	});
});
