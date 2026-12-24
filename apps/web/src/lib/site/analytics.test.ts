import { describe, expect, it, vi } from 'vitest';

const { createAnalytics, trackEvent } = vi.hoisted(() => {
	const trackEvent = vi.fn();
	return { trackEvent, createAnalytics: vi.fn(() => ({ trackEvent })) };
});
vi.mock('@yesid/analytics/client', () => ({ createAnalytics }));

const { startAnalytics, outboundEvent, trackMapOpen } = await import('./analytics');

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

describe('startAnalytics', () => {
	it('starts one tracker for its own domain, sending through the relay, however often it is called', () => {
		const options = {
			domain: 'transit.yesid.dev',
			beaconToken: undefined,
			context: () => ({ locale: 'en', provider: 'fixture_city' }),
			providers: ['fixture_city'],
		};
		startAnalytics(options);
		startAnalytics(options);

		expect(createAnalytics).toHaveBeenCalledOnce();
		expect(createAnalytics).toHaveBeenCalledWith(
			expect.objectContaining({ props: expect.objectContaining({ provider: ['fixture_city'] }) }),
			expect.objectContaining({ domain: 'transit.yesid.dev', endpoint: '/relay/e' }),
		);
	});
});

it('names the map a card opened and the kind of page the card was on', () => {
	trackMapOpen('live', 'overview');
	trackMapOpen('record', 'line');
	expect(trackEvent.mock.calls).toEqual([
		['Map Open Live', { placement: 'overview' }],
		['Map Open Record', { placement: 'line' }],
	]);
});
