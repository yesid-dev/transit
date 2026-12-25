import { render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import { ROADMAP_NETWORKS } from 'virtual:roadmap-networks';
import Roadmap from './Roadmap.svelte';

const { language } = vi.hoisted(() => ({ language: { value: 'en' as 'en' | 'fr' } }));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));

it.each(['en', 'fr'] as const)(
	'renders every capturing network from declarations across the Dec 25 and Jan 8 waves in %s',
	(locale) => {
		language.value = locale;
		const { container } = render(Roadmap);

		expect(ROADMAP_NETWORKS.capturingLicensed.length).toBe(10);
		expect(ROADMAP_NETWORKS.capturingPending.length).toBe(12);

		expect(
			screen.getByRole('heading', {
				level: 3,
				name:
					locale === 'en'
						? '10 more licensed networks (target: December 25, 2026)'
						: '10 nouveaux réseaux sous licence ouverte (cible\u00a0: 25 décembre 2026)',
			}),
		).toBeVisible();
		expect(
			screen.getByRole('heading', {
				level: 3,
				name:
					locale === 'en'
						? '12 more Canadian networks (target: January 8, 2027)'
						: '12 autres réseaux canadiens (cible\u00a0: 8 janvier 2027)',
			}),
		).toBeVisible();

		const dec25 = container.querySelector('#dec-25-networks');
		const jan8 = container.querySelector('#jan-8-networks');
		expect(dec25).not.toBeNull();
		expect(jan8).not.toBeNull();

		for (const network of ROADMAP_NETWORKS.capturingLicensed) {
			expect(dec25).toHaveTextContent(network.labels[locale].operator);
		}
		for (const network of ROADMAP_NETWORKS.capturingPending) {
			expect(jan8).toHaveTextContent(network.labels[locale].operator);
		}
		expect(jan8).toHaveTextContent("TACL (L'inter), Laurentides");
		expect(dec25?.textContent).not.toContain('city_of:');
		expect(jan8?.textContent).not.toContain('city_of:');
		expect(container.textContent).not.toMatch(/\u2014|\bagence\b/iu);
	},
);
