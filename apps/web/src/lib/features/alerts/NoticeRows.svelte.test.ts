import { render, screen } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import { groupAlertCards, liveAlertCards } from './alertCards';
import NoticeRows from './NoticeRows.svelte';

const now = Date.parse('2026-11-25T12:00:00Z');
const activePeriod: [string | null, string | null][] = [['2026-11-25T00:00:00Z', null]];

describe('NoticeRows', () => {
	it.each(['en', 'fr'] as const)(
		'renders untagged alert text in %s without marking it up as French',
		(locale) => {
			const cards = groupAlertCards(
				liveAlertCards(
					[
						{
							id: 'untagged-1',
							header: { '': 'STOP CLOSURE - Robb Ave Roadwork' },
							description: { '': 'Detour along Cooke Avenue.' },
							url: {},
							cause: null,
							effect: 'DETOUR',
							severity: null,
							routes: ['3-COM'],
							stops: [],
							periods: activePeriod,
						},
					],
					now,
				),
			);
			render(NoticeRows, {
				props: { cards, locale, timeZone: 'America/Vancouver', stopName: (id) => id, live: true },
			});
			const heading = screen.getByRole('heading', { name: 'STOP CLOSURE - Robb Ave Roadwork' });
			const body = screen.getByText('Detour along Cooke Avenue.');
			expect(heading).not.toHaveAttribute('lang');
			expect(body).not.toHaveAttribute('lang');
		},
	);

	it.each([
		['en', 'Bridge closure', 'Use shuttle bus.'],
		['fr', 'Fermeture du pont', 'Prenez la navette.'],
	] as const)('keeps %s lang attributes for fully tagged notices', (locale, title, bodyText) => {
		const cards = groupAlertCards(
			liveAlertCards(
				[
					{
						id: 'tagged-1',
						header: { en: 'Bridge closure', fr: 'Fermeture du pont' },
						description: { en: 'Use shuttle bus.', fr: 'Prenez la navette.' },
						url: {},
						cause: null,
						effect: null,
						severity: null,
						routes: ['24'],
						stops: [],
						periods: activePeriod,
					},
				],
				now,
			),
		);
		render(NoticeRows, {
			props: { cards, locale, timeZone: 'America/Toronto', stopName: (id) => id, live: true },
		});
		expect(screen.getByRole('heading', { name: title })).toHaveAttribute('lang', locale);
		expect(screen.getByText(bodyText)).toHaveAttribute('lang', locale);
	});
});
