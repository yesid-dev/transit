import { fireEvent, render, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dayOneRecordContext } from '#lib/site/dayOneRecordContext.ts';
import { mapEntryCopy } from '../mapEntry/mapEntry.copy.ts';
import { WHOLE_POSTER } from '../mapEntry/posterProjection.ts';
import NetworkRecord from './NetworkRecord.svelte';
import { defined } from '../../../tests/defined.ts';

const { trackMapOpen } = vi.hoisted(() => ({ trackMapOpen: vi.fn() }));
vi.mock('#lib/site/analytics.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/analytics.ts')>()),
	trackMapOpen,
}));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/network?provider=newcity'), data: {} },
}));
beforeEach(() => trackMapOpen.mockClear());

const unanswered = { kind: 'timeout' as const };
const record = {
	period: { from: '2026-12-04', to: '2026-12-04' },
	city: 'newcity',
	punctuality: unanswered,
	delayDistribution: unanswered,
	dayTypes: unanswered,
	trend: unanswered,
	delivery: unanswered,
	deliveryDays: unanswered,
	hours: unanswered,
	crowding: unanswered,
};
const props = {
	record,
	subject: 'New City',
	operator: 'New City Transit',
	locale: 'en' as const,
	url: new URL('https://transit.yesid.dev/network?provider=newcity'),
} as unknown as Parameters<typeof NetworkRecord>[1];
const dayOne = {
	title: 'No full day recorded yet',
	text: 'transitstats.ca started receiving data on 4 December 2026. The first full-day record will appear after that service day closes.',
	live: null,
};

describe('NetworkRecord on Day 1', () => {
	it('explains Day 1 once under the title, with no empty Record sections', () => {
		const view = render(NetworkRecord, { props, context: dayOneRecordContext(() => dayOne) });
		expect(view.getAllByText(dayOne.title)).toHaveLength(1);
		expect(view.container.querySelector('[data-slot="screen-answer"]')).toBeNull();
		// The only card is the Day-1 explanation itself.
		const cards = view.container.querySelectorAll('[data-slot="record-card"]');
		expect(cards).toHaveLength(1);
		expect(
			defined(cards[0], 'the first card').closest('[data-slot="day-one-record"]'),
		).not.toBeNull();
		expect(view.container.querySelector('[data-slot="map-entry"]')).toBeNull();
		expect(view.container.textContent).not.toMatch(/unavailable|Unavailable/);
	});

	it('draws every section for a city with a Closed day', () => {
		const view = render(NetworkRecord, { props });
		expect(view.container.querySelector('[data-slot="screen-answer"]')).not.toBeNull();
		expect(view.container.textContent).toMatch(/The record is temporarily unavailable\./);
	});
});

describe('NetworkRecord map entry card', () => {
	const picture = {
		posters: { light: '/map/light.avif', dark: '/map/dark.avif' },
		frame: WHOLE_POSTER,
	};

	it.each(['en', 'fr'] as const)(
		'sits after the first grid, pins the period with filters, and tracks clicks (%s)',
		async (locale) => {
			// No dates in the address: the door pins record.period alongside the page's filters.
			const url = new URL(
				`https://transit.test${locale === 'fr' ? '/fr' : ''}/network?provider=newcity&day_type=weekday&time_band=morning&route_type=3`,
			);
			const { container } = render(NetworkRecord, {
				props: { ...props, locale, url, mapPicture: picture },
			});
			const entry = container.querySelector<HTMLElement>('[data-slot="map-entry"]')!;
			expect(entry.previousElementSibling?.querySelector('#bands')).not.toBeNull();
			expect(entry.nextElementSibling?.querySelector('#trend')).not.toBeNull();
			const words = mapEntryCopy[locale].network.record;
			const link = within(entry).getByRole('link', { name: words.title });
			expect(link).toHaveAccessibleDescription(words.line);
			const target = new URL(link.getAttribute('href')!, url);
			expect(target.pathname).toBe(locale === 'fr' ? '/fr/map' : '/map');
			expect(Object.fromEntries(target.searchParams)).toEqual({
				provider: 'newcity',
				frameMode: 'record',
				recordFrom: '2026-12-04',
				recordTo: '2026-12-04',
				day_type: 'weekday',
				time_band: 'morning',
				route_type: '3',
			});
			expect(entry.querySelectorAll('img')).toHaveLength(2);
			await fireEvent.click(link);
			expect(trackMapOpen).toHaveBeenCalledExactlyOnceWith('record', 'network');
		},
	);

	it('is words-only without a poster, and absent without a city or real-time data', () => {
		const wordsOnly = render(NetworkRecord, { props });
		expect(wordsOnly.container.querySelector('[data-slot="map-entry"] img')).toBeNull();
		const noCity = render(NetworkRecord, {
			props: { ...props, record: { ...record, city: '' } } as typeof props,
		});
		expect(noCity.container.querySelector('[data-slot="map-entry"]')).toBeNull();
		const noRealTime = render(NetworkRecord, {
			props: { ...props, realTime: false },
		});
		expect(noRealTime.container.querySelector('[data-slot="map-entry"]')).toBeNull();
		expect(noRealTime.container.querySelector('a[href*="/map"]')).toBeNull();
	});
});
