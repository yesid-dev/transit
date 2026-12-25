import { afterEach, describe, expect, it, vi } from 'vitest';

const { createAnalytics, trackEvent } = vi.hoisted(() => {
	const trackEvent = vi.fn();
	return { trackEvent, createAnalytics: vi.fn(() => ({ trackEvent })) };
});
vi.mock('@yesid/analytics/client', () => ({ createAnalytics }));

const {
	ANALYTICS_EVENTS,
	measuredHost,
	startAnalytics,
	outboundEvent,
	trackMapCard,
	trackMapOpen,
} = await import('./analytics');

afterEach(() => {
	vi.unstubAllGlobals();
});

function openPage(href: string) {
	const addEventListener = vi.fn();
	vi.stubGlobal('location', new URL(href));
	vi.stubGlobal('document', { addEventListener });
	return addEventListener;
}

const options = {
	plausibleSite: 'plausible-site.example',
	siteOrigin: 'https://site.example',
	beaconToken: undefined,
	context: () => ({ locale: 'en', provider: 'fixture_city' }),
	providers: ['fixture_city'],
};

describe('outboundEvent', () => {
	it('recognizes organization repository links while preserving personal profile handling', () => {
		expect(outboundEvent(new URL('https://github.com/yesid-dev/transit'))).toBe('Repo Click');
		expect(outboundEvent(new URL('https://github.com/yesid-dev/yesid.design/releases'))).toBe(
			'Repo Click',
		);
		for (const url of [
			'https://github.com/mgkdante',
			'https://github.com/mgkdante/',
			'https://github.com/yesid-dev',
			'https://github.com/yesid-dev/',
			'https://github.com/yesid-dev-other/transit',
			'https://example.com/yesid-dev/transit',
		]) {
			expect(outboundEvent(new URL(url)), url).toBeUndefined();
		}
		expect(outboundEvent(new URL('https://yesid.dev'))).toBe('Portfolio Click');
	});
});

describe('measuredHost', () => {
	const site = 'https://site.example';
	it('is the configured site’s own host, whatever Plausible calls the site', () => {
		expect(measuredHost('plausible-site.example', site, 'site.example')).toBe('site.example');
	});

	it.each([
		['analytics is off', '', 'site.example'],
		['the page is on a preview', 'plausible-site.example', 'pr-7.example.workers.dev'],
		['the page is on the Plausible name', 'plausible-site.example', 'plausible-site.example'],
		['the page is on a subdomain', 'plausible-site.example', 'www.site.example'],
		['there is no page', 'plausible-site.example', undefined],
	])('is undefined when %s', (_name, plausibleSite, hostname) => {
		expect(measuredHost(plausibleSite, site, hostname)).toBeUndefined();
	});
});

describe('startAnalytics', () => {
	it('starts one tracker for the site’s own host, sending through the relay, however often it is called', () => {
		const addEventListener = openPage('https://site.example/lines');
		startAnalytics(options);
		startAnalytics(options);

		expect(createAnalytics).toHaveBeenCalledOnce();
		expect(createAnalytics).toHaveBeenCalledWith(
			expect.objectContaining({ props: expect.objectContaining({ provider: ['fixture_city'] }) }),
			expect.objectContaining({ domain: 'site.example', endpoint: '/relay/e' }),
		);
		expect(addEventListener.mock.calls.map(([name]) => name)).toEqual(['click', 'auxclick']);
	});

	it.each(['https://plausible-site.example/lines', 'https://pr-7.example.workers.dev/lines'])(
		'measures nothing on %s, which is not the configured site',
		async (href) => {
			vi.resetModules();
			createAnalytics.mockClear();
			const addEventListener = openPage(href);
			(await import('./analytics')).startAnalytics(options);
			expect(createAnalytics).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ domain: undefined }),
			);
			expect(addEventListener).not.toHaveBeenCalled();
		},
	);
});

it('names the map a card showed or opened and the kind of page the card was on', () => {
	expect(ANALYTICS_EVENTS).toEqual(
		expect.arrayContaining([
			'Map Card Live',
			'Map Card Record',
			'Map Open Live',
			'Map Open Record',
		]),
	);
	trackMapCard('live', 'overview');
	trackMapCard('record', 'line');
	trackMapOpen('live', 'overview');
	trackMapOpen('record', 'line');
	expect(trackEvent.mock.calls).toEqual([
		['Map Card Live', { placement: 'overview' }],
		['Map Card Record', { placement: 'line' }],
		['Map Open Live', { placement: 'overview' }],
		['Map Open Record', { placement: 'line' }],
	]);
});
