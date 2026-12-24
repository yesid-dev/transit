import adapter from '@sveltejs/adapter-cloudflare';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { projectRunes } from '@yesid/config/svelte/project-runes.js';
import boot from '@yesid/ui/boot.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dev = process.env.NODE_ENV === 'development';
export const reloadNoticeHash = /** @type {`sha256-${string}`} */ (
	'sha256-' +
		createHash('sha256')
			.update(readFileSync(new URL('./src/lib/pwa/reloadNotice.js', import.meta.url)))
			.digest('base64')
);

/**
 * The document CSP in SvelteKit's unquoted form. `_headers` serves it without hashes on static
 * assets; securityHeaders.test.ts keeps the two in sync.
 * @param {`sha256-${string}`[]} scriptHashes
 * @returns {NonNullable<NonNullable<import('@sveltejs/kit/vite').Config['csp']>['directives']>}
 */
export function cspDirectives(...scriptHashes) {
	return {
		'default-src': ['self'],
		'base-uri': ['self'],
		'object-src': ['none'],
		'frame-ancestors': ['none'],
		'img-src': ['self', 'data:', 'blob:', 'https://protomaps.github.io'],
		'font-src': ['self'],
		'style-src': ['self', 'unsafe-inline'],
		'script-src': [
			'self',
			...scriptHashes,
			'wasm-unsafe-eval',
			'https://static.cloudflareinsights.com',
			...(dev ? /** @type {const} */ (['unsafe-eval']) : []),
		],
		'connect-src': [
			'self',
			'https://data.yesid.dev',
			// The staging proxy, which serves the staging map's tiles.
			'https://data1.yesid.dev',
			'https://cdn.jsdelivr.net',
			'https://extensions.duckdb.org',
			'https://cloudflareinsights.com',
			'https://protomaps.github.io',
			...(dev ? /** @type {const} */ (['ws:', 'wss:']) : []),
		],
		'worker-src': ['self', 'blob:'],
		'manifest-src': ['self'],
		'upgrade-insecure-requests': true,
	};
}

/** @type {import('@sveltejs/kit/vite').Config} */
const config = {
	preprocess: vitePreprocess(),
	compilerOptions: {
		// Default to rune mode for project code, except node_modules.
		// Can be removed in Svelte 6.
		runes: projectRunes(import.meta.dirname),
	},
	// Link all stylesheets as immutable assets instead of inlining a size-selected subset.
	// Mixing <link> and inlined <style> tags changes cascade order between chunks, and linked
	// stylesheets stay cached across navigations instead of repeating in every HTML response.
	inlineStyleThreshold: 0,
	// Runtime nonces authorize streamed load results. Prerendered pages use hashes, and
	// hooks.server.ts swaps the nonce for hashes on any page that arrives whole, so it can be cached.
	csp: {
		mode: 'auto',
		directives: cspDirectives(
			/** @type {`sha256-${string}`} */ (boot.hash),
			/** @type {`sha256-${string}`} */ (boot.announcementHash),
			reloadNoticeHash,
		),
	},
	// src/lib/pwa/register.ts registers the worker behind the kill switch and production gate.
	serviceWorker: { register: false },
	adapter: adapter(),
	version: {
		// Freshness lever for long-lived sessions. `name` already defaults to a
		// per-build timestamp (busts the service-worker cache + /_app/version.json
		// every deploy); the missing piece was the POLL. With pollInterval set,
		// SvelteKit polls /_app/version.json and flips `updated.current` true on a
		// new deploy, so a tab left open / resumed standalone PWA upgrades on its
		// next navigation (see src/lib/pwa/appVersion.ts + the +layout.svelte
		// beforeNavigate hook). Cold loads are already kept fresh network-first by
		// the service worker. Value mirrors VERSION_POLL_INTERVAL_MS (60_000ms);
		// a test in appVersion.test.ts asserts the two stay in sync.
		pollInterval: 60_000,
	},
};

export default config;
