import { render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import Page from './+page.svelte';

const { language, address } = vi.hoisted(() => ({
	language: { value: 'en' as 'en' | 'fr' },
	address: { value: 'https://transit.test/stop/S1?provider=fixture-city&frameMode=record' },
}));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL(address.value);
		},
		data: {},
		state: {},
	},
}));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));

it.each([
	['en', '', 'All stops', 'Stop 56789, line 24'],
	['fr', '/fr', 'Tous les arrêts', 'Arrêt 56789, ligne 24'],
] as const)(
	'shows the stop title and its way back in Record before the city has a record (%s)',
	(locale, prefix, back, subtitle) => {
		language.value = locale;
		address.value = `https://transit.test${prefix}/stop/S1?provider=fixture-city&frameMode=record`;
		const { container } = render(Page, {
			props: {
				data: {
					lang: locale,
					providerId: 'fixture-city',
					provider: {
						id: 'fixture-city',
						labels: {
							en: { city: 'Fixtureville', operator: 'Fixture Transit' },
							fr: { city: 'Fixtureville', operator: 'Fixture Transit' },
						},
						timezone: 'America/Toronto',
					},
					schedule: null,
					seed: { id: 'S1', name: 'Van Horne / Rockland' },
					stopCode: '56789',
					stopLines: ['24'],
					outsideCurrentTimetable: false,
					frameLive: false,
					scheduleOnly: false,
					tripUpdatesPublished: true,
					hasAlerts: false,
					// A city on its first capture day has no record period, so no record is loaded.
					record: null,
					capture: null,
					trips: null,
				} as unknown as ComponentProps<typeof Page>['data'],
			},
		});
		expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Van Horne / Rockland');
		expect(container.querySelector('.stop-code')).toHaveTextContent('56789');
		expect(container.querySelector('.screen-subtitle')).toHaveTextContent(subtitle);
		expect(screen.getByRole('link', { name: back })).toHaveAttribute(
			'href',
			`${prefix}/stops?provider=fixture-city&frameMode=record`,
		);
		// The title stands in a page section of the Record screen: the page is never left blank.
		expect(container.querySelector('#stop-title')?.closest('[data-slot="page-section"]')).not.toBe(
			null,
		);
		expect(container.querySelector('[data-record-state], [data-record-pending]')).toBeNull();
	},
);

it.each([
	['en', '', 'Stop 56789, lines 1, 6, 11, 13, 15'],
	['fr', '/fr', 'Arrêt 56789, lignes 1, 6, 11, 13, 15'],
] as const)('lists a stop’s lines in natural order in %s', (locale, prefix, subtitle) => {
	language.value = locale;
	address.value = `https://transit.test${prefix}/stop/S1?provider=fixture-city&frameMode=record`;
	const { container } = render(Page, {
		props: {
			data: {
				lang: locale,
				providerId: 'fixture-city',
				provider: {
					id: 'fixture-city',
					labels: {
						en: { city: 'Fixtureville', operator: 'Fixture Transit' },
						fr: { city: 'Fixtureville', operator: 'Fixture Transit' },
					},
					timezone: 'America/Toronto',
				},
				schedule: null,
				seed: { id: 'S1', name: 'Van Horne / Rockland' },
				stopCode: '56789',
				stopLines: ['1', '11', '13', '15', '6'],
				outsideCurrentTimetable: false,
				frameLive: false,
				scheduleOnly: false,
				tripUpdatesPublished: true,
				hasAlerts: false,
				record: null,
				capture: null,
				trips: null,
			} as unknown as ComponentProps<typeof Page>['data'],
		},
	});
	expect(container.querySelector('.screen-subtitle')).toHaveTextContent(subtitle);
});
