import { cleanup, fireEvent, render, within } from '@testing-library/svelte';
import { createRawSnippet, settled, tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KitNavigationSimulator } from '#lib/features/map/__fixtures__/KitNavigationSimulator.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { V1Context } from '#lib/live/boot.ts';
import type { IsoUtc } from '#lib/schemas/index.ts';
import type { SearchList } from '#lib/search/transitSearch.ts';
import { navPillCopy } from '#lib/i18n/messages.ts';
import { NAV_GROUPS, YESID_HOUSE_LINK } from '#lib/content/nav.ts';
import { REPOSITORY_URL } from '#lib/site/deployment.ts';
import { announcement } from '#lib/site/announcement.ts';
import { footerCopy } from '#lib/components/layout/footer.copy.ts';

it.each(['en', 'fr'] as const)(
	'the footer shows the four groups, then Information in %s',
	async (locale) => {
		const view = renderWithoutV1(locale === 'en' ? '/privacy' : '/fr/privacy', locale);
		const footer = view.getByTestId('footer');
		const groups = within(footer).getAllByRole('navigation');
		const labels = [
			...NAV_GROUPS.map((group) =>
				group.key === 'reports'
					? footerCopy[locale].reportsLabel
					: group.key === 'about'
						? footerCopy[locale].dataLabel
						: group.label[locale],
			),
			footerCopy[locale].infoLabel,
		];
		for (const [index, name] of labels.entries())
			expect(groups[index]).toBe(within(footer).getByRole('navigation', { name }));
		expect(groups).toHaveLength(labels.length);
		await fireEvent.click(view.getByRole('button', { name: /Open menu|Ouvrir le menu/ }));
		expect(
			within(view.getByRole('dialog', { name: navPillCopy[locale].menu })).getByRole('heading', {
				name: locale === 'en' ? 'Rankings and reports' : 'Classements et rapports',
			}),
		).toBeInTheDocument();
		expect(footer.querySelectorAll('[data-slot="footer-hazard-edge"]')).toHaveLength(1);
		expect(footer.querySelector('[data-slot="footer-street-edge"]')).toBeNull();
	},
);

it.each([
	['/', 'en'],
	['/fr', 'fr'],
	['/privacy', 'en'],
	['/fr/privacy', 'fr'],
] as const)(
	'says who wrote the code, with the one link to it, in the footer of %s',
	(path, locale) => {
		const footer = renderWithoutV1(path, locale).getByTestId('footer');
		const { before, link, after } = footerCopy[locale].aiNote;
		expect(footer.querySelector('[data-slot="ai-note"]')!.textContent!.trim()).toBe(
			before + link + after,
		);
		// A visitor reads what the site is first, and the kit's own tagline stays empty.
		const lines = [...footer.querySelectorAll('.footer-brand > p, .footer-brand > span:empty')];
		expect(lines.slice(-3).map((line) => line.getAttribute('data-slot'))).toEqual([
			'footer-tagline',
			'ai-note',
			null,
		]);
		expect(within(footer).getAllByText(footerCopy[locale].tagline)).toHaveLength(1);
		const links = footer.querySelectorAll<HTMLAnchorElement>('a[href*="github.com"]');
		expect([...links].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
			[link, REPOSITORY_URL],
		]);
	},
);

it.each([
	['/', 'en'],
	['/fr', 'fr'],
	['/privacy', 'en'],
	['/fr/privacy', 'fr'],
] as const)(
	'places one made-by link to yesid.dev in the footer and keeps About Yesid in the menu on %s',
	async (path, locale) => {
		const view = renderWithoutV1(path, locale);
		const footer = view.getByTestId('footer');
		const yesidLinks = footer.querySelectorAll<HTMLAnchorElement>('a[href*="yesid.dev"]');
		expect(yesidLinks).toHaveLength(1);
		const credit = yesidLinks[0]!;
		expect(footer.querySelector('[data-slot="made-by"]')!.textContent!.trim()).toBe(
			locale === 'fr' ? 'Fait par yesid.dev' : 'Made by yesid.dev',
		);
		expect(credit).toHaveAttribute(
			'href',
			locale === 'fr' ? 'https://yesid.dev/fr' : 'https://yesid.dev',
		);
		expect(credit).toHaveAttribute('target', '_blank');
		expect(credit).toHaveAttribute('rel', 'noopener');
		expect(credit).toHaveAccessibleName(/^yesid\.dev \(.+\)$/);

		const dataNav = within(footer).getByRole('navigation', { name: footerCopy[locale].dataLabel });
		expect(
			within(dataNav).queryByRole('link', {
				name: `${YESID_HOUSE_LINK.label[locale]} ${navPillCopy[locale].newTab}`,
			}),
		).toBeNull();

		await fireEvent.click(view.getByRole('button', { name: /Open menu|Ouvrir le menu/ }));
		const menu = view.getByRole('dialog', { name: navPillCopy[locale].menu });
		const about = within(menu).getByRole('link', {
			name: `${YESID_HOUSE_LINK.label[locale]} ${navPillCopy[locale].newTab}`,
		});
		expect(about).toHaveAttribute('href', YESID_HOUSE_LINK.href[locale]);
		// Our own site may see that the visit came from here, so no `noreferrer`.
		expect(about).toHaveAttribute('rel', 'noopener');
	},
);

it.each(['/', '/fr'] as const)('keeps the footer ground on %s', (path) => {
	const view = renderWithoutV1(path, path === '/' ? 'en' : 'fr');
	expect(
		view.getByTestId('footer').querySelectorAll('[data-slot="footer-hazard-edge"]'),
	).toHaveLength(1);
});

const harness = vi.hoisted(() => {
	const beforeNavigateCallbacks: Array<(navigation: unknown) => unknown> = [];
	const onNavigateCallbacks: Array<(navigation: unknown) => unknown> = [];
	const afterNavigateCallbacks: Array<(navigation: unknown) => unknown> = [];
	const runViewTransition = vi.fn(async () => {});
	const updated = { current: false };
	return {
		setPath: (_pathname: string, _data?: object) => {},
		shallowUrl: (_pathname: string) => {},
		beforeNavigateCallbacks,
		onNavigateCallbacks,
		afterNavigateCallbacks,
		runViewTransition,
		updated,
	};
});

vi.mock('$app/state', async () => {
	const { writable } = await import('svelte/store');
	const { createPageState } = await import('../tests/pageState.svelte.ts');
	const page = createPageState({
		url: new URL('https://transit.yesid.dev/privacy'),
		params: {},
		route: { id: '/[[lang=locale]]/privacy' },
		status: 200,
		error: null,
		data: {},
		form: null,
		state: {},
	});
	harness.setPath = (pathname: string, data: object = {}) => {
		page.set({
			url: new URL(pathname, window.location.origin),
			params: pathname.startsWith('/fr/') ? { lang: 'fr' } : {},
			route: { id: '/[[lang=locale]]/legal' },
			status: 200,
			error: null,
			data,
			form: null,
			state: {},
		});
	};
	harness.shallowUrl = (pathname: string) => {
		window.history.replaceState({}, '', pathname);
		page.update((current) => ({ ...current, state: { ...current.state } }));
	};
	return { page: page.page, updated: harness.updated, navigating: writable(null) };
});

vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	invalidateAll: vi.fn(),
	onNavigate: vi.fn((callback: (navigation: unknown) => unknown) => {
		harness.onNavigateCallbacks.push(callback);
	}),
	beforeNavigate: vi.fn((callback: (navigation: unknown) => unknown) => {
		harness.beforeNavigateCallbacks.push(callback);
	}),
	afterNavigate: vi.fn((callback: (navigation: unknown) => unknown) => {
		harness.afterNavigateCallbacks.push(callback);
	}),
}));
vi.mock('$app/env', () => ({ browser: false }));
vi.mock('$app/env/public', async () => ({
	...(await import('./../tests/publicEnv.ts')).PUBLIC_ENV,
	...{},
}));

vi.mock('@yesid/ui/dashboard', async (importOriginal) => ({
	...(await importOriginal<typeof import('@yesid/ui/dashboard')>()),
	EdgeState: (await import('./__fixtures__/RootLayoutEdgeStateStub.svelte')).default,
}));
vi.mock('#lib/seo/routeSeo.ts', async (importOriginal) => ({
	// canonicalRoutePath stays real so the layout head uses the delocalized
	// pathname of the route under test.
	...(await importOriginal<typeof import('#lib/seo/routeSeo.ts')>()),
	resolveRouteSeo: () => ({
		title: 'Legal',
		description: 'Legal document description.',
		siteName: 'Transit',
		imagePath: '/og/en.png',
		imageAlt: 'Transit',
	}),
	isEphemeralPath: () => false,
	breadcrumbItemsForHead: () => [],
	resolveDatasetSeo: () => ({ name: 'Dataset', description: 'Dataset description.' }),
}));
vi.mock('#lib/seo/jsonld.ts', () => ({
	websiteJsonLd: () => ({}),
	breadcrumbJsonLd: () => null,
	organizationJsonLd: () => ({}),
	datasetJsonLd: () => ({}),
}));
vi.mock('#lib/site/config.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/config.ts')>()),
	readPublicSiteConfig: () => ({
		siteOrigin: 'https://transit.yesid.dev',
		indexing: false,
		siteName: 'Transit',
	}),
}));
vi.mock('#lib/site/errorPage.ts', () => ({
	errorDocumentHead: () => ({ title: 'Error', description: 'Error' }),
}));
vi.mock('#lib/live/boot.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/boot.ts')>()),
	bootV1: vi.fn(),
}));
vi.mock('#lib/providers/repositories/static.ts', () => ({
	getRoute: vi.fn(),
	getRoutesIndex: vi.fn(),
	getStop: vi.fn(),
	getStopsIndex: vi.fn(),
	getStopsIndexSlim: vi.fn(),
}));
vi.mock('#lib/live/resource.svelte.ts', () => ({
	createResource: () => ({ data: null, error: null, loading: false, settled: false }),
}));
vi.mock('#lib/stores/index.ts', () => ({
	dataRefresh: {
		epoch: 0,
		run: vi.fn(),
		refreshing: false,
		ageSeconds: null,
	},
	dataPulse: { subscribeCapture: vi.fn(() => vi.fn()) },
	motionMode: { current: 'raw', isSmooth: false, toggle: vi.fn() },
}));
vi.mock('#lib/pwa/register.ts', () => ({ registerServiceWorker: vi.fn() }));
vi.mock('#lib/pwa/appVersion.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/pwa/appVersion.ts')>()),
}));
vi.mock('#lib/site/vitals.ts', () => ({ startVitals: () => vi.fn() }));
vi.mock('@yesid/motion/utils/viewTransition', () => ({
	viewTransition: harness.runViewTransition,
}));
vi.mock('@yesid/ui/state', async (importOriginal) => ({
	...(await importOriginal<typeof import('@yesid/ui/state')>()),
	clock: {
		serverNow: Date.parse('2026-08-03T00:00:00Z'),
		serverNowContinuousMs: () => Date.parse('2026-08-03T00:00:00Z'),
		subscribe: vi.fn(() => vi.fn()),
	},
	desktop: { current: true },
}));
const headerList = vi.hoisted(() => ({ current: null as SearchList | null }));
vi.mock('#lib/search/transitSearch.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/search/transitSearch.ts')>();
	return {
		...real,
		searchTransit: (...args: Parameters<typeof real.searchTransit>) =>
			headerList.current ?? real.searchTransit(...args),
	};
});

import RootLayout from './+layout.svelte';
import { searchTransit } from '#lib/search/transitSearch.ts';
import RootLayoutMapRouteHarness from './__fixtures__/RootLayoutMapRouteHarness.svelte';

const children = createRawSnippet(() => ({
	render: () => '<article data-testid="legal-child">Legal child</article>',
}));

function loadedV1(lang: 'en' | 'fr'): V1Context {
	return {
		lang,
		labels: {},
		manifest: {
			provider: 'fixture',
			display_name: 'Fixture Transit',
			bbox: [-74, 45, -73, 46],
			attribution: 'Fixture attribution',
			dataset_version: 'fixture-v1',
			labels: {},
			files: { live: { generated_utc: '2026-08-03T00:00:00Z' as IsoUtc, source_lag_s: 0 } },
			surfaces: [],
		},
	};
}

function renderRoot(
	pathname: string,
	lang: 'en' | 'fr',
	v1: V1Context | null,
	discoveryError = false,
) {
	harness.beforeNavigateCallbacks.length = 0;
	harness.onNavigateCallbacks.length = 0;
	harness.afterNavigateCallbacks.length = 0;
	harness.runViewTransition.mockClear();
	harness.updated.current = false;
	harness.setPath(pathname);
	const data = {
		lang,
		v1,
		v1Error: v1 === null,
		loadSnapshots: pathname.includes('/map') || pathname === '/network',
		schedule: null,
		routeTypes: [],
		serverBoot: v1 ? ('succeeded' as const) : ('failed' as const),
		providerId: parseCityId(v1?.manifest.provider ?? 'stm'),
		defaultProviderId: parseCityId('stm'),
		provider: null,
		providers: [],
		discoveryError,
		redirectHref: null,
	};
	if (v1 && /^\/(?:fr\/)?map$/u.test(pathname)) {
		return render(RootLayoutMapRouteHarness, { props: { data } });
	}
	return render(RootLayout, {
		props: {
			data,
			children,
		},
	});
}

function renderWithoutV1(pathname: string, lang: 'en' | 'fr') {
	return renderRoot(pathname, lang, null);
}

function expectInfoDestinationsAbsent(
	surface: HTMLElement,
	infoLabel: string,
	links: readonly (readonly [label: string, href: string])[],
): void {
	const scoped = within(surface);
	expect(scoped.queryByRole('group', { name: infoLabel })).not.toBeInTheDocument();
	for (const [label, href] of links) {
		expect(scoped.queryByRole('link', { name: label })).not.toBeInTheDocument();
		const candidates = [...surface.querySelectorAll(`a[href="${href}"]`)];
		expect(candidates.filter((link) => !link.closest('[data-slot="announcement-banner"]'))).toEqual(
			[],
		);
	}
}

afterEach(() => {
	cleanup();
	document.body.style.removeProperty('overflow');
	document.body.style.removeProperty('pointer-events');
});

it('names no canonical address while the city list is missing', () => {
	const links = () =>
		document.head.querySelectorAll('link[rel="canonical"], link[hreflang]').length;
	renderRoot('/lines/24', 'en', null);
	expect(links()).toBeGreaterThan(0);
	cleanup();
	// Without the list the address would name another city's line 24.
	renderRoot('/lines/24', 'en', null, true);
	expect(links()).toBe(0);
});

it.each(['/departure/24-0-0700', '/vehicle/40067'])(
	'leaves the wait and the reload to a Live page that is confirming its subject: %s',
	async (path) => {
		const { invalidateAll } = await import('$app/navigation');
		vi.mocked(invalidateAll).mockClear();
		harness.setPath(path);
		const data = {
			lang: 'en' as const,
			v1: null,
			v1Error: true,
			loadSnapshots: true,
			schedule: null,
			routeTypes: [],
			serverBoot: 'failed' as const,
			providerId: parseCityId('stm'),
			defaultProviderId: parseCityId('stm'),
			provider: null,
			providers: [],
			discoveryError: true,
			redirectHref: null,
		};
		// Any other Live page without its city says so, and loads again by itself.
		const other = render(RootLayout, { props: { data, children } });
		expect(other.queryByTestId('legal-child')).toBeNull();
		expect(invalidateAll).toHaveBeenCalledOnce();
		cleanup();
		vi.mocked(invalidateAll).mockClear();
		harness.setPath(path, { confirming: { from: '', to: '', identity: new Promise(() => {}) } });
		const waiting = render(RootLayout, { props: { data, children } });
		expect(waiting.getByTestId('legal-child')).toBeInTheDocument();
		expect(invalidateAll).not.toHaveBeenCalled();
	},
);

describe('root layout data-independent legal routes', () => {
	it('resets the window on a new path but preserves query and history navigation', () => {
		renderWithoutV1('/privacy', 'en');
		const scrollTo = vi.spyOn(window, 'scrollTo');
		const navigate = (from: string, to: string, type = 'link') => {
			for (const callback of harness.afterNavigateCallbacks) {
				callback({ from: { url: new URL(from) }, to: { url: new URL(to) }, type });
			}
		};

		navigate('https://transit.yesid.dev/privacy', 'https://transit.yesid.dev/privacy?provider=stm');
		expect(scrollTo).not.toHaveBeenCalled();
		navigate('https://transit.yesid.dev/terms', 'https://transit.yesid.dev/privacy', 'popstate');
		expect(scrollTo).not.toHaveBeenCalled();

		navigate('https://transit.yesid.dev/privacy', 'https://transit.yesid.dev/terms');
		expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
		scrollTo.mockRestore();
	});

	it.each(['en', 'fr'] as const)(
		'preserves shallow filters in the %s language link',
		async (locale) => {
			const path = `${locale === 'fr' ? '/fr' : ''}/alerts`;
			const { getByRole, container } = renderWithoutV1(path, locale);
			await fireEvent.click(getByRole('button', { name: /Open menu|Ouvrir le menu/ }));
			for (const severity of ['watch', 'critical', '']) {
				const query = `?provider=stm&route=144&stop=52458&from=2026-09-21&to=2026-09-21${severity ? `&severity=${severity}` : ''}#alerts`;
				harness.shallowUrl(path + query);
				await tick();
				const links = container.querySelectorAll('[data-testid="language-toggle"]');
				expect(links).toHaveLength(1);
				for (const link of links)
					expect(link).toHaveAttribute('href', `${locale === 'en' ? '/fr' : ''}/alerts${query}`);
			}
		},
	);

	it('does not geocode a submitted header search while provider boot is unavailable', async () => {
		const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"results":[]}'));
		try {
			const { getByRole } = renderWithoutV1('/network?provider=octranspo', 'en');
			await fireEvent.input(getByRole('combobox', { name: 'Search the network' }), {
				target: { value: 'Bank Street' },
			});
			await fireEvent.submit(getByRole('search'));
			await settled();
			expect(request).not.toHaveBeenCalled();
		} finally {
			request.mockRestore();
		}
	});
	it('uses a fresh document when a navigation changes provider', () => {
		renderWithoutV1('/network?provider=stm', 'en');
		const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
		const cancel = vi.fn();
		const href = 'https://transit.yesid.dev/network?provider=octranspo';
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: false,
			to: { url: new URL(href) },
			cancel,
		});
		expect(cancel).toHaveBeenCalledOnce();
		expect(assign).toHaveBeenCalledWith(href);
		assign.mockRestore();
	});

	it('reloads in beforeNavigate on a new deploy even when site storage is blocked or the same address is clicked again', () => {
		renderWithoutV1('/lines', 'en');
		harness.updated.current = true;
		const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
		const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
		const originalStorage = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
		Object.defineProperty(window, 'sessionStorage', {
			configurable: true,
			get() {
				throw new DOMException('storage blocked', 'SecurityError');
			},
		});
		try {
			const href = 'https://transit.yesid.dev/lines/24';
			const firstCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'link',
				to: { url: new URL(href) },
				cancel: firstCancel,
			});
			expect(firstCancel).toHaveBeenCalledOnce();
			expect(assign).toHaveBeenCalledExactlyOnceWith(href);

			// Clicking the same link again within 60 s (e.g. after Back from bfcache) still reloads.
			const secondCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'link',
				to: { url: new URL(href) },
				cancel: secondCancel,
			});
			expect(secondCancel).toHaveBeenCalledOnce();
			expect(assign).toHaveBeenCalledTimes(2);
			expect(reload).not.toHaveBeenCalled();
		} finally {
			if (originalStorage) Object.defineProperty(window, 'sessionStorage', originalStorage);
			assign.mockRestore();
			reload.mockRestore();
		}
	});

	it('leaves Back and Forward uncancelled in beforeNavigate on a new deploy so onNavigate reloads in place', async () => {
		renderWithoutV1('/lines/24', 'en');
		harness.updated.current = true;
		const destination = new URL('/lines', window.location.origin);
		window.history.replaceState({ sveltekit: 'old' }, '', destination.pathname);
		const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
		const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
		const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
		const replaceState = vi.spyOn(window.history, 'replaceState');
		try {
			const cancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'popstate',
				to: { url: destination },
				cancel,
			});
			expect(cancel).not.toHaveBeenCalled();
			expect(assign).not.toHaveBeenCalled();
			expect(replace).not.toHaveBeenCalled();
			expect(reload).not.toHaveBeenCalled();

			const pending = harness.onNavigateCallbacks.at(-1)?.({
				from: { url: new URL('/lines/24', window.location.origin) },
				to: { url: destination },
				willUnload: false,
				type: 'popstate',
				complete: Promise.resolve(),
			});
			expect(pending).toBeInstanceOf(Promise);
			const settledNav = vi.fn();
			void (pending as Promise<unknown>).then(settledNav, settledNav);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(settledNav).not.toHaveBeenCalled();
			expect(replaceState).toHaveBeenCalledWith(null, '', destination.href);
			expect(reload).toHaveBeenCalledOnce();
			expect(assign).not.toHaveBeenCalled();
		} finally {
			window.history.replaceState({}, '', '/');
			assign.mockRestore();
			replace.mockRestore();
			reload.mockRestore();
			replaceState.mockRestore();
			window.sessionStorage.removeItem('transit:version-reload');
		}
	});

	it('asks claimFreshnessReload for automatic goto navigations in beforeNavigate while allowing visitor clicks', () => {
		renderWithoutV1('/lines', 'en');
		harness.updated.current = true;
		window.sessionStorage.removeItem('transit:version-reload');
		const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
		try {
			const href = 'https://transit.yesid.dev/lines/24';
			const firstGotoCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'goto',
				to: { url: new URL(href) },
				cancel: firstGotoCancel,
			});
			expect(firstGotoCancel).toHaveBeenCalledOnce();
			expect(assign).toHaveBeenCalledExactlyOnceWith(href);

			// A repeated automatic goto to the same address within 60 s must not reload again.
			const secondGotoCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'goto',
				to: { url: new URL(href) },
				cancel: secondGotoCancel,
			});
			expect(secondGotoCancel).not.toHaveBeenCalled();
			expect(assign).toHaveBeenCalledOnce();

			// A visitor click or form submit may still load the fresh document.
			const clickCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'link',
				to: { url: new URL(href) },
				cancel: clickCancel,
			});
			expect(clickCancel).toHaveBeenCalledOnce();
			expect(assign).toHaveBeenCalledTimes(2);

			// Blocked storage fails closed for automatic goto navigations.
			const originalStorage = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
			Object.defineProperty(window, 'sessionStorage', {
				configurable: true,
				get() {
					throw new DOMException('storage blocked', 'SecurityError');
				},
			});
			try {
				const blockedGotoCancel = vi.fn();
				harness.beforeNavigateCallbacks.at(-1)?.({
					willUnload: false,
					type: 'goto',
					to: { url: new URL('https://transit.yesid.dev/stops') },
					cancel: blockedGotoCancel,
				});
				expect(blockedGotoCancel).not.toHaveBeenCalled();
				expect(assign).toHaveBeenCalledTimes(2);
			} finally {
				if (originalStorage) Object.defineProperty(window, 'sessionStorage', originalStorage);
			}
		} finally {
			assign.mockRestore();
			window.sessionStorage.removeItem('transit:version-reload');
		}
	});

	it('drops chosen map place params from transit:version-reload on automatic goto and Back reloads', async () => {
		renderWithoutV1('/lines', 'en');
		harness.updated.current = true;
		window.sessionStorage.removeItem('transit:version-reload');
		const withPlace = new URL(
			'/map?provider=stm&route=24&near=45.525686%2C-73.594764&nearLabel=123+Main+St&nearPrecision=address',
			window.location.origin,
		);
		const cleared = new URL('/map?provider=stm&route=24', window.location.origin);
		const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
		const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
		const replaceState = vi.spyOn(window.history, 'replaceState');
		try {
			const firstGotoCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'goto',
				to: { url: withPlace },
				cancel: firstGotoCancel,
			});
			expect(firstGotoCancel).toHaveBeenCalledOnce();
			expect(assign).toHaveBeenCalledExactlyOnceWith(withPlace.href);
			expect(
				JSON.parse(window.sessionStorage.getItem('transit:version-reload') ?? 'null'),
			).toMatchObject({
				url: cleared.href,
			});

			// A repeated automatic goto after clearing the place still hits the once-a-minute guard.
			const secondGotoCancel = vi.fn();
			harness.beforeNavigateCallbacks.at(-1)?.({
				willUnload: false,
				type: 'goto',
				to: { url: cleared },
				cancel: secondGotoCancel,
			});
			expect(secondGotoCancel).not.toHaveBeenCalled();
			expect(assign).toHaveBeenCalledOnce();

			// Back (popstate) to a map URL with a chosen place reloads in place without storing the place.
			window.sessionStorage.removeItem('transit:version-reload');
			window.history.replaceState({ sveltekit: 'old' }, '', withPlace.pathname + withPlace.search);
			const pending = harness.onNavigateCallbacks.at(-1)?.({
				from: { url: new URL('/lines', window.location.origin) },
				to: { url: withPlace },
				willUnload: false,
				type: 'popstate',
				complete: Promise.resolve(),
			});
			expect(pending).toBeInstanceOf(Promise);
			expect(replaceState).toHaveBeenCalledWith(null, '', withPlace.href);
			expect(reload).toHaveBeenCalledOnce();
			expect(
				JSON.parse(window.sessionStorage.getItem('transit:version-reload') ?? 'null'),
			).toMatchObject({
				url: cleared.href,
			});
		} finally {
			window.history.replaceState({}, '', '/');
			assign.mockRestore();
			reload.mockRestore();
			replaceState.mockRestore();
			window.sessionStorage.removeItem('transit:version-reload');
		}
	});

	it('reloads via location.reload in onNavigate for a fragment destination and fails closed when storage is blocked', async () => {
		renderWithoutV1('/lines', 'en');
		harness.updated.current = true;
		const destination = new URL('/metrics#about-transit', window.location.origin);
		window.history.replaceState(
			{ sveltekit: 'old' },
			'',
			destination.pathname + destination.search + destination.hash,
		);
		const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
		const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
		const replaceState = vi.spyOn(window.history, 'replaceState');
		try {
			const pending = harness.onNavigateCallbacks.at(-1)?.({
				from: { url: new URL('/lines', window.location.origin) },
				to: { url: destination },
				willUnload: false,
				type: 'link',
				complete: Promise.resolve(),
			});
			expect(pending).toBeInstanceOf(Promise);
			const settled = vi.fn();
			void (pending as Promise<unknown>).then(settled, settled);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(settled).not.toHaveBeenCalled();
			expect(replaceState).toHaveBeenCalledWith(null, '', destination.href);
			expect(reload).toHaveBeenCalledOnce();
			expect(replace).not.toHaveBeenCalled();
			expect(harness.runViewTransition).not.toHaveBeenCalled();

			// Blocked storage fails closed in onNavigate instead of throwing.
			reload.mockClear();
			const originalStorage = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
			Object.defineProperty(window, 'sessionStorage', {
				configurable: true,
				get() {
					throw new DOMException('storage blocked', 'SecurityError');
				},
			});
			try {
				const fallbackNav = {
					from: { url: new URL('/lines', window.location.origin) },
					to: { url: new URL('/stops', window.location.origin) },
					willUnload: false,
					type: 'link',
					complete: Promise.resolve(),
				};
				await expect(harness.onNavigateCallbacks.at(-1)?.(fallbackNav)).resolves.toBeUndefined();
				expect(reload).not.toHaveBeenCalled();
				expect(harness.runViewTransition).toHaveBeenCalledOnce();
			} finally {
				if (originalStorage) Object.defineProperty(window, 'sessionStorage', originalStorage);
			}
		} finally {
			window.history.replaceState({}, '', '/');
			replace.mockRestore();
			reload.mockRestore();
			replaceState.mockRestore();
			window.sessionStorage.removeItem('transit:version-reload');
		}
	});

	it('activates the top route progress bar on page/filter transitions and clears it after navigation', async () => {
		const view = renderWithoutV1('/lines?provider=stm&period=7-days', 'en');
		const progress = view.container.querySelector('[data-slot="route-progress"]');
		expect(progress).not.toBeNull();
		expect(progress).toHaveAttribute('aria-hidden', 'true');
		expect(progress).not.toHaveAttribute('data-active');

		// Hash-only or shallow goto updates do not activate the route bar.
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: false,
			shallow: true,
			type: 'goto',
			from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
			to: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=30-days') },
			cancel: vi.fn(),
		});
		await tick();
		expect(progress).not.toHaveAttribute('data-active');

		// Filter or route navigation activates the top bar immediately.
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: false,
			shallow: false,
			type: 'link',
			from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
			to: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=30-days') },
			cancel: vi.fn(),
		});
		await tick();
		expect(progress).toHaveAttribute('data-active', 'true');

		// Completing the navigation clears the bar cleanly.
		for (const callback of harness.afterNavigateCallbacks) {
			callback({
				from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
				to: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=30-days') },
				type: 'link',
				shallow: false,
			});
		}
		await tick();
		expect(progress).not.toHaveAttribute('data-active');
	});

	it('clears the top route progress bar on cancelled or superseded navigations and ignores leave/unload', async () => {
		const view = renderWithoutV1('/lines?provider=stm&period=7-days', 'en');
		const progress = view.container.querySelector('[data-slot="route-progress"]');
		expect(progress).not.toBeNull();

		// External leave or generic unload (e.g. file download) never activates the bar.
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: true,
			shallow: false,
			type: 'leave',
			from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
			to: null,
			cancel: vi.fn(),
		});
		await tick();
		expect(progress).not.toHaveAttribute('data-active');

		// Cancelled or aborted navigation clears via navigation.complete without afterNavigate.
		const first = Promise.withResolvers<void>();
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: false,
			shallow: false,
			type: 'link',
			from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
			to: { url: new URL('https://transit.yesid.dev/stops?provider=stm&period=7-days') },
			complete: first.promise,
			cancel: vi.fn(),
		});
		await tick();
		expect(progress).toHaveAttribute('data-active', 'true');

		first.reject(new Error('cancelled'));
		await first.promise.catch(() => {});
		await tick();
		expect(progress).not.toHaveAttribute('data-active');

		// A superseded navigation keeps the bar active until the latest navigation settles.
		const older = Promise.withResolvers<void>();
		const newer = Promise.withResolvers<void>();
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: false,
			shallow: false,
			type: 'link',
			from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
			to: { url: new URL('https://transit.yesid.dev/stops?provider=stm&period=7-days') },
			complete: older.promise,
			cancel: vi.fn(),
		});
		harness.beforeNavigateCallbacks.at(-1)?.({
			willUnload: false,
			shallow: false,
			type: 'link',
			from: { url: new URL('https://transit.yesid.dev/lines?provider=stm&period=7-days') },
			to: { url: new URL('https://transit.yesid.dev/network?provider=stm&period=7-days') },
			complete: newer.promise,
			cancel: vi.fn(),
		});
		await tick();
		expect(progress).toHaveAttribute('data-active', 'true');

		older.resolve();
		await older.promise;
		await tick();
		expect(progress).toHaveAttribute('data-active', 'true');

		newer.resolve();
		await newer.promise;
		await tick();
		expect(progress).not.toHaveAttribute('data-active');
	});
	it.each([
		['/privacy', 'en', 'Open-source and third-party rights are identified'],
		['/fr/terms', 'fr', 'Les droits liés au code ouvert et au contenu tiers sont indiqués'],
	] as const)(
		'renders %s with v1=null and a static legal footer attribution',
		(pathname, lang, attribution) => {
			const { getByTestId, queryByTestId } = renderWithoutV1(pathname, lang);

			expect(getByTestId('legal-child')).toBeInTheDocument();
			expect(queryByTestId('root-layout-edge-state')).not.toBeInTheDocument();
			expect(getByTestId('footer')).toHaveTextContent(attribution);
		},
	);

	it.each([
		['/roadmap', 'en'],
		['/fr/roadmap', 'fr'],
	] as const)(
		'renders %s with v1=null and the product footer, not the legal one',
		(pathname, lang) => {
			const { getByTestId, queryByTestId, container } = renderWithoutV1(pathname, lang);
			expect(getByTestId('legal-child')).toBeInTheDocument();
			expect(queryByTestId('root-layout-edge-state')).not.toBeInTheDocument();
			// The Roadmap is a product page: no legal status bar under the footer.
			expect(container.querySelector('[data-slot="legal-footer-status"]')).toBeNull();
		},
	);

	it('keeps the v1 outage state on data-dependent routes', () => {
		const { getByTestId, queryByTestId } = renderWithoutV1('/network', 'en');

		expect(getByTestId('root-layout-edge-state')).toBeInTheDocument();
		expect(queryByTestId('legal-child')).not.toBeInTheDocument();
		expect(getByTestId('footer')).not.toHaveTextContent(
			'Open-source and third-party rights are identified',
		);
	});

	it.each([
		{
			pathname: '/map',
			lang: 'en' as const,
			loaded: true,
			footer: false,
			openMenu: 'Open menu',
			infoLabel: 'Information',
			links: [
				['Privacy', '/privacy'],
				['Terms', '/terms'],
				['Roadmap', '/roadmap'],
			] as const,
		},
		{
			pathname: '/fr/map',
			lang: 'fr' as const,
			loaded: true,
			footer: false,
			openMenu: 'Ouvrir le menu',
			infoLabel: 'Information',
			links: [
				['Confidentialité', '/fr/privacy'],
				['Conditions d’utilisation', '/fr/terms'],
				['Feuille de route', '/fr/roadmap'],
			] as const,
		},
		{
			pathname: '/privacy',
			lang: 'en' as const,
			loaded: false,
			footer: true,
			openMenu: 'Open menu',
			infoLabel: 'Information',
			links: [
				['Privacy', '/privacy'],
				['Terms', '/terms'],
				['Roadmap', '/roadmap'],
			] as const,
		},
		{
			pathname: '/fr/privacy',
			lang: 'fr' as const,
			loaded: false,
			footer: true,
			openMenu: 'Ouvrir le menu',
			infoLabel: 'Information',
			links: [
				['Confidentialité', '/fr/privacy'],
				['Conditions d’utilisation', '/fr/terms'],
				['Feuille de route', '/fr/roadmap'],
			] as const,
		},
		{
			pathname: '/lines',
			lang: 'en' as const,
			loaded: true,
			footer: true,
			openMenu: 'Open menu',
			infoLabel: 'Information',
			links: [
				['Privacy', '/privacy'],
				['Terms', '/terms'],
				['Roadmap', '/roadmap'],
			] as const,
		},
		{
			pathname: '/fr/lines',
			lang: 'fr' as const,
			loaded: true,
			footer: true,
			openMenu: 'Ouvrir le menu',
			infoLabel: 'Information',
			links: [
				['Confidentialité', '/fr/privacy'],
				['Conditions d’utilisation', '/fr/terms'],
				['Feuille de route', '/fr/roadmap'],
			] as const,
		},
	])(
		'keeps the announcement and footer links out of the menu for $pathname',
		async ({ pathname, lang, loaded, footer, openMenu, infoLabel, links }) => {
			const view = renderRoot(pathname, lang, loaded ? loadedV1(lang) : null);
			expect(view.container.querySelector('[data-slot="app-shell"]')).toBeInTheDocument();
			const banner = view.container.querySelector<HTMLElement>('[data-slot="announcement-banner"]');
			if (announcement.enabled && banner) {
				expect(
					within(banner).getByRole('link', { name: announcement[lang].message }),
				).toHaveAttribute('href', announcement[lang].href);
			}
			expect(Boolean(banner)).toBe(announcement.enabled);
			if (loaded) {
				expect(
					footer
						? view.getByTestId('legal-child')
						: view.container.querySelector('.map-progressive'),
				).toBeInTheDocument();
				expect(view.queryByTestId('root-layout-edge-state')).not.toBeInTheDocument();
			}

			if (footer) {
				const infoFooter = within(view.getByTestId('footer')).getByRole('navigation', {
					name: infoLabel,
				});
				for (const [label, href] of links) {
					expect(within(infoFooter).getByRole('link', { name: label })).toHaveAttribute(
						'href',
						`${href}?provider=${loaded ? 'fixture' : 'stm'}`,
					);
				}
			} else {
				expect(view.queryByTestId('footer')).not.toBeInTheDocument();
				expectInfoDestinationsAbsent(view.container, infoLabel, links);
			}

			await fireEvent.click(view.getByRole('button', { name: openMenu }));
			const menu = view.getByRole('dialog', { name: navPillCopy[lang].menu });
			expect(menu).toBeInTheDocument();
			expectInfoDestinationsAbsent(menu, infoLabel, links);

			const chromeSurfaces = [
				...view.container.querySelectorAll<HTMLElement>('header'),
				view.container.querySelector<HTMLElement>('[data-slot="app-shell-chrome"]'),
			].filter((surface): surface is HTMLElement => surface !== null);
			expect(chromeSurfaces.length).toBeGreaterThan(0);
			for (const surface of chromeSurfaces) {
				expectInfoDestinationsAbsent(surface, infoLabel, links);
			}
		},
	);

	it.each([
		['ordinary map exit', '/map', '/lines'],
		['accepted target normalized at commit', '/map/', '/map'],
		['localized accepted target normalized at commit', '/fr/map/', '/fr/map'],
	] as const)(
		'delegates %s to the ordinary View Transition path',
		async (_shape, fromPath, toPath) => {
			renderWithoutV1(fromPath, fromPath.startsWith('/fr/') ? 'fr' : 'en');
			const navigation = {
				from: { url: new URL(`https://transit.yesid.dev${fromPath}`) },
				to: { url: new URL(`https://transit.yesid.dev${toPath}`) },
				willUnload: false,
				complete: Promise.resolve(),
			};

			const blocker = harness.onNavigateCallbacks.at(-1)?.(navigation);

			expect(harness.runViewTransition).toHaveBeenCalledOnce();
			expect(harness.runViewTransition).toHaveBeenCalledWith(navigation);
			await expect(blocker).resolves.toBeUndefined();
		},
	);

	it('commits the root shell from a locked map to a rendered document', async () => {
		const view = renderWithoutV1('/map', 'en');
		const frame = view.container.querySelector<HTMLElement>('[data-slot="app-frame"]');
		expect(frame).toHaveClass('full-viewport');
		expect(view.container.querySelector('#main-flow')).toHaveClass('map-flow');
		const simulator = new KitNavigationSimulator({
			publishPage: (href) => harness.setPath(new URL(href).pathname),
			publishNavigating: () => {},
			settled,
			tick,
			activeElement: () => document.activeElement,
			bodyElement: () => document.body,
			resetFocus: () => document.body.focus(),
		});
		simulator.setPageUrl('https://transit.yesid.dev/map');
		for (const callback of harness.onNavigateCallbacks) {
			simulator.onNavigate(callback);
		}
		const accepted = simulator.startNavigation('https://transit.yesid.dev/privacy');

		await simulator.commitNavigation('https://transit.yesid.dev/privacy');
		await expect(accepted.navigation.complete).resolves.toBeUndefined();

		expect(view.container.querySelector('#page-scroller')).toBeNull();
		expect(frame).not.toHaveClass('full-viewport');
		expect(view.container.querySelector('#main-flow')).toHaveClass('page-flow');
		expect(view.getByTestId('legal-child')).toBeInTheDocument();
		expect(harness.runViewTransition).toHaveBeenCalledWith(accepted.navigation);
	});
});

it('a header result keeps the tab and period the reader sees, not the ones first requested', async () => {
	headerList.current = searchTransit(
		{ query: '1' },
		{ routes: [{ id: '1-373', short: '1', long: 'Confederation', type: 1 }], stops: [] },
	);
	try {
		const view = renderWithoutV1('/lines/24?tab=reliability&grain=month&from=2026-11-01', 'en');
		// The record view mirrors its corrected state shallowly: page.url keeps the old query.
		harness.shallowUrl('/lines/24?tab=schedule&grain=range&from=2026-11-02&to=2026-11-08');
		await fireEvent.input(view.getByRole('combobox', { name: 'Search the network' }), {
			target: { value: '1' },
		});
		const row = view.getByRole('option', { name: 'Line 1 · Confederation Metro' });
		const href = new URL(row.getAttribute('href')!, 'https://transit.local');
		expect(href.pathname).toBe('/lines/1-373');
		expect(['tab', 'grain', 'from', 'to'].map((key) => href.searchParams.get(key))).toEqual([
			'schedule',
			'range',
			'2026-11-02',
			'2026-11-08',
		]);
	} finally {
		headerList.current = null;
		window.history.replaceState({}, '', '/');
	}
});
