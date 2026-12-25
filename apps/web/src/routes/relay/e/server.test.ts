import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relayAnalyticsEvent } from '@yesid/analytics/relay';
import wranglerConfig from '../../../../wrangler.toml?raw';

const FIXTURE_ENV = {
	PUBLIC_PLAUSIBLE_DOMAIN: 'plausible-site.example',
	PUBLIC_SITE_ORIGIN: 'https://site.example',
};
const env = vi.hoisted(() => ({ PUBLIC_PLAUSIBLE_DOMAIN: '', PUBLIC_SITE_ORIGIN: '' }));
vi.mock('$app/env/public', async () => ({
	...(await import('../../../tests/publicEnv.ts')).PUBLIC_ENV,
	get PUBLIC_SITE_ORIGIN() {
		return env.PUBLIC_SITE_ORIGIN;
	},
	get PUBLIC_PLAUSIBLE_DOMAIN() {
		return env.PUBLIC_PLAUSIBLE_DOMAIN;
	},
}));
const { limit } = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ env: { TELEMETRY_RATE_LIMITER: { limit } } }));
beforeEach(() => {
	Object.assign(env, FIXTURE_ENV);
	limit.mockReset().mockResolvedValue({ success: true });
});

const { POST } = await import('./+server');

const pageview = {
	n: 'pageview',
	d: 'site.example',
	u: 'https://site.example/lines',
	r: null,
};

function call(body: unknown, origin = 'https://site.example') {
	const request = new Request(`${origin}/relay/e`, {
		method: 'POST',
		headers: { 'Content-Type': 'text/plain', 'User-Agent': 'Agent/1.0' },
		body: JSON.stringify(body),
	});
	return POST({ request, getClientAddress: () => '203.0.113.7' } as Parameters<typeof POST>[0]);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('POST /relay/e', () => {
	it('forwards a Transit pageview to Plausible once, with the visitor address', async () => {
		const upstream = vi.fn(async () => new Response('ok', { status: 202 }));
		vi.stubGlobal('fetch', upstream);

		const response = await call(pageview);

		expect(response.status).toBe(202);
		expect(upstream).toHaveBeenCalledOnce();
		const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://plausible.io/api/event');
		expect(init.headers).toMatchObject({
			'X-Forwarded-For': '203.0.113.7',
			'User-Agent': 'Agent/1.0',
		});
		// Plausible files the visit under its own identifier, with the address the page was on.
		expect(JSON.parse(init.body as string)).toMatchObject({
			d: 'plausible-site.example',
			u: 'https://site.example/lines',
		});
	});

	it.each([
		['a preview', 'https://pr-7-transit-web-staging.example.workers.dev'],
		['the address Plausible knows the site by', 'https://plausible-site.example'],
		['a subdomain of the site', 'https://www.site.example'],
	])('is absent on %s, which is not the configured site', async (_name, origin) => {
		const upstream = vi.fn();
		vi.stubGlobal('fetch', upstream);
		const event = { ...pageview, d: new URL(origin).hostname, u: `${origin}/lines` };
		expect((await call(event, origin)).status).toBe(404);
		expect(upstream).not.toHaveBeenCalled();
	});

	// Production's own settings and the real @yesid/analytics/relay, which has a host check of its own.
	it('sends a visit on transitstats.ca to the existing Plausible site, and none from elsewhere', async () => {
		const vars = wranglerConfig.split('\n[vars]\n')[1]!.split('\n[')[0]!;
		for (const name of ['PUBLIC_PLAUSIBLE_DOMAIN', 'PUBLIC_SITE_ORIGIN'] as const)
			env[name] = new RegExp(`^${name} = "(.*)"$`, 'm').exec(vars)![1]!;
		const upstream = vi.fn(async () => new Response('ok', { status: 202 }));
		vi.stubGlobal('fetch', upstream);
		const event = {
			n: 'Map Open Live',
			d: 'transitstats.ca',
			u: 'https://transitstats.ca/lines/24',
			r: null,
			p: { locale: 'fr', theme: 'dark', provider: 'stm', placement: 'line' },
		};

		expect((await call(event, 'https://transitstats.ca')).status).toBe(202);
		expect(upstream).toHaveBeenCalledOnce();
		const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://plausible.io/api/event');
		expect(JSON.parse(init.body as string)).toEqual({ ...event, d: 'transit.yesid.dev' });

		expect((await call(event, 'https://transit.yesid.dev')).status).toBe(404);
		for (const page of ['https://transit.yesid.dev/lines/24', 'https://example.test/lines/24'])
			expect((await call({ ...event, u: page }, 'https://transitstats.ca')).status).toBe(400);
		expect(upstream).toHaveBeenCalledOnce();
	});

	it('changes only the site identifier in the request the package makes', async () => {
		const upstream = vi.fn(async () => new Response('ok', { status: 202 }));
		vi.stubGlobal('fetch', upstream);
		await call({ ...pageview, r: 'https://referrer.example/path', p: { locale: 'en' } });
		const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
		const { body, signal, ...sent } = init;
		const event = { ...pageview, r: 'https://referrer.example/', p: { locale: 'en' } };

		const packageFetch = vi.fn(async () => new Response('ok', { status: 202 }));
		await relayAnalyticsEvent(
			new Request('https://site.example/relay/e', {
				method: 'POST',
				headers: { 'User-Agent': 'Agent/1.0' },
				body: JSON.stringify(event),
			}),
			{ domain: 'site.example', clientAddress: '203.0.113.7', fetch: packageFetch },
		);
		const [ownUrl, own] = packageFetch.mock.calls[0] as unknown as [string, RequestInit];
		const { body: ownBody, signal: ownSignal, ...ownSent } = own;

		expect(url).toBe(ownUrl);
		expect(sent).toEqual(ownSent);
		expect(sent).toEqual({
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': 'Agent/1.0',
				'X-Forwarded-For': '203.0.113.7',
			},
			redirect: 'manual',
		});
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(ownSignal).toBeInstanceOf(AbortSignal);
		expect(JSON.parse(body as string)).toEqual({
			...JSON.parse(ownBody as string),
			d: 'plausible-site.example',
		});
	});

	it.each([
		['https://transit.yesid.dev/lines?provider=stm', null],
		['https://yesid.dev/blog', 'https://yesid.dev/'],
		['https://transit.yesid.dev.example/', 'https://transit.yesid.dev.example/'],
	])('reports the referrer %s as %s', async (r, reported) => {
		const upstream = vi.fn(async () => new Response('ok', { status: 202 }));
		vi.stubGlobal('fetch', upstream);
		expect((await call({ ...pageview, r })).status).toBe(202);
		const [, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
		expect(JSON.parse(init.body as string).r).toBe(reported);
	});

	it('answers 400 to the empty event a deploy check sends', async () => {
		const upstream = vi.fn();
		vi.stubGlobal('fetch', upstream);
		expect((await call({})).status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it('answers 502 without a retry when Plausible fails', async () => {
		const upstream = vi.fn(async () => new Response('', { status: 500 }));
		vi.stubGlobal('fetch', upstream);

		expect((await call(pageview)).status).toBe(502);
		expect(upstream).toHaveBeenCalledOnce();
	});

	it('refuses an event for the parent yesid.dev site, so a visit is never counted under both', async () => {
		const upstream = vi.fn();
		vi.stubGlobal('fetch', upstream);

		expect((await call({ ...pageview, d: 'yesid.dev' })).status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it('is absent where measurement is off', async () => {
		env.PUBLIC_PLAUSIBLE_DOMAIN = '';
		const upstream = vi.fn();
		vi.stubGlobal('fetch', upstream);

		expect((await call(pageview)).status).toBe(404);
		expect(upstream).not.toHaveBeenCalled();
	});

	it('forwards only the approved event fields, dimensions and URL data', async () => {
		const upstream = vi.fn(async () => new Response('', { status: 202 }));
		vi.stubGlobal('fetch', upstream);
		const response = await call({
			...pageview,
			n: 'Search Result',
			u: pageview.u + '?q=search&provider=stm&utm_source=notice#selection',
			r: 'https://referrer.example/path?q=search',
			extra: 'ignored',
			p: {
				locale: 'fr',
				theme: 'dark',
				provider: 'stm',
				kind: 'route',
				placement: 'page',
				search: 'ignored',
			},
		});
		expect(response.status).toBe(202);
		const [, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
		expect(JSON.parse(init.body as string)).toEqual({
			n: 'Search Result',
			d: env.PUBLIC_PLAUSIBLE_DOMAIN,
			u: pageview.u + '?utm_source=notice',
			r: 'https://referrer.example/',
			p: { locale: 'fr', theme: 'dark', provider: 'stm', kind: 'route' },
		});
	});

	it.each([
		['Map Card Live', 'overview', 'footer'],
		['Map Card Record', 'line', 'menu'],
		['Map Open Live', 'overview', 'footer'],
		['Map Open Record', 'line', 'menu'],
		['Portfolio Click', 'footer', 'overview'],
		['Repo Click', 'page', 'rankings'],
	])(
		'forwards %s with a place of its own kind (%s), never another event’s (%s)',
		async (n, own, crossed) => {
			const upstream = vi.fn(async () => new Response('', { status: 202 }));
			vi.stubGlobal('fetch', upstream);
			for (const placement of [own, crossed, 'anything else'])
				await call({
					...pageview,
					n,
					p: { locale: 'en', theme: 'dark', provider: 'stm', kind: 'route', placement },
				});
			const sent = (upstream.mock.calls as unknown as [string, RequestInit][]).map(
				([, init]) => JSON.parse(init.body as string).p,
			);
			const context = { locale: 'en', theme: 'dark', provider: 'stm' };
			expect(sent).toEqual([{ ...context, placement: own }, context, context]);
		},
	);

	it('marks only Map Card Live and Map Card Record as non-interactive on transitstats.ca', async () => {
		const vars = wranglerConfig.split('\n[vars]\n')[1]!.split('\n[')[0]!;
		for (const name of ['PUBLIC_PLAUSIBLE_DOMAIN', 'PUBLIC_SITE_ORIGIN'] as const)
			env[name] = new RegExp(`^${name} = "(.*)"$`, 'm').exec(vars)![1]!;
		const upstream = vi.fn(async () => new Response('', { status: 202 }));
		vi.stubGlobal('fetch', upstream);
		const cases = [
			['Map Card Live', 'overview', false],
			['Map Card Record', 'line', false],
			['Map Open Live', 'overview', undefined],
			['Map Open Record', 'line', undefined],
			['pageview', undefined, undefined],
			['theme_switch', undefined, undefined],
			['Portfolio Click', 'footer', undefined],
			['404', undefined, undefined],
		] as const;

		for (const [n, placement] of cases) {
			const response = await call(
				{
					n,
					d: 'transitstats.ca',
					u: 'https://transitstats.ca/lines/24',
					r: null,
					interactive: false,
					p: {
						locale: 'en',
						theme: 'dark',
						provider: 'stm',
						...(placement ? { placement } : {}),
					},
				},
				'https://transitstats.ca',
			);
			expect(response.status, n).toBe(202);
		}

		const forwarded = (upstream.mock.calls as unknown as [string, RequestInit][]).map(
			([, init]) => JSON.parse(init.body as string) as Record<string, unknown>,
		);
		expect(forwarded.map(({ n, d, u, interactive }) => [n, d, u, interactive])).toEqual(
			cases.map(([n, , interactive]) => [
				n,
				'transit.yesid.dev',
				'https://transitstats.ca/lines/24',
				interactive,
			]),
		);
		for (const body of forwarded.slice(2)) {
			expect(Object.hasOwn(body, 'interactive'), String(body.n)).toBe(false);
		}
	});

	it('forwards built-in theme_switch events with approved dimensions only', async () => {
		const upstream = vi.fn(async () => new Response('', { status: 202 }));
		vi.stubGlobal('fetch', upstream);
		const response = await call({
			...pageview,
			n: 'theme_switch',
			p: { locale: 'en', theme: 'light', provider: 'stm', extra: 'drop' },
		});
		expect(response.status).toBe(202);
		const [, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
		expect(JSON.parse(init.body as string)).toEqual({
			n: 'theme_switch',
			d: env.PUBLIC_PLAUSIBLE_DOMAIN,
			u: pageview.u,
			r: null,
			p: { locale: 'en', theme: 'light', provider: 'stm' },
		});
	});

	it('refuses unsupported event names and off-site page URLs', async () => {
		const upstream = vi.fn();
		vi.stubGlobal('fetch', upstream);
		expect((await call({ ...pageview, n: 'unexpected event' })).status).toBe(400);
		expect((await call({ ...pageview, u: 'https://example.test/' })).status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it('applies the rate budget before forwarding an event', async () => {
		limit.mockResolvedValueOnce({ success: false });
		const upstream = vi.fn();
		vi.stubGlobal('fetch', upstream);
		const response = await call(pageview);
		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('60');
		expect(limit).toHaveBeenCalledWith({ key: 'relay:203.0.113.7' });
		expect(upstream).not.toHaveBeenCalled();
	});
});
