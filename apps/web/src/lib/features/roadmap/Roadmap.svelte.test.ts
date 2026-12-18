import { render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import Roadmap from './Roadmap.svelte';

const { language } = vi.hoisted(() => ({ language: { value: 'en' as 'en' | 'fr' } }));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));

const LICENSED_DEC_25 = [
	'GO Transit',
	'UP Express',
	'TransLink',
	'STL',
	'Saskatoon Transit',
	'Burlington Transit',
	'Roam',
	'Cornwall Transit',
];

const UNLICENSED_JAN_8 = [
	'GOVA',
	'RMWB Transit',
	'Medicine Hat Transit',
	'North Bay Transit',
	'Ontario Northland',
	'Belleville Transit',
	'STS Saguenay',
	'Saint-Jean-sur-Richelieu',
	'STC Pierre-De Saurel',
	'Mont-Tremblant',
	'L’inter des Laurentides (TACL)',
	'MRC de Montcalm',
	'MRC du Haut-Saint-Laurent',
	'Rouyn-Noranda',
];

it.each(['en', 'fr'] as const)(
	'represents all 22 upcoming networks across the Dec 25 and Jan 8 launch waves in %s',
	(locale) => {
		language.value = locale;
		const { container } = render(Roadmap);

		expect(
			screen.getByRole('heading', {
				level: 3,
				name:
					locale === 'en'
						? 'Eight more licensed networks (target: December 25, 2026)'
						: 'Huit nouveaux réseaux sous licence ouverte (cible\u00a0: 25 décembre 2026)',
			}),
		).toBeVisible();
		expect(
			screen.getByRole('heading', {
				level: 3,
				name:
					locale === 'en'
						? 'Fourteen more Canadian networks (target: January 8, 2027)'
						: 'Quatorze autres réseaux canadiens (cible\u00a0: 8 janvier 2027)',
			}),
		).toBeVisible();

		const dec25 = container.querySelector('#dec-25-networks');
		const jan8 = container.querySelector('#jan-8-networks');
		expect(dec25).not.toBeNull();
		expect(jan8).not.toBeNull();

		for (const network of LICENSED_DEC_25) {
			expect(dec25).toHaveTextContent(network);
		}
		for (const network of UNLICENSED_JAN_8) {
			expect(jan8).toHaveTextContent(network);
		}
		expect(container.textContent).not.toMatch(/\u2014|\bagence\b/iu);
	},
);
