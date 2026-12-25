import { render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import { ROADMAP_NETWORKS } from 'virtual:roadmap-networks';
import Roadmap from './Roadmap.svelte';
import { roadmapEntries } from './roadmap.copy';

const { language } = vi.hoisted(() => ({ language: { value: 'en' as 'en' | 'fr' } }));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));

it.each(['en', 'fr'] as const)(
	'renders every capturing network from declarations across the upcoming and pending entries in %s',
	(locale) => {
		language.value = locale;
		const { container } = render(Roadmap);

		expect(ROADMAP_NETWORKS.capturingLicensed.length).toBe(4);
		expect(ROADMAP_NETWORKS.capturingPending.length).toBe(12);

		expect(
			screen.getByRole('heading', {
				level: 3,
				name: locale === 'en' ? '4 more networks, coming next' : '4 autres réseaux, bientôt',
			}),
		).toBeVisible();
		expect(
			screen.getByRole('heading', {
				level: 3,
				name: locale === 'en' ? '12 more Canadian networks' : '12 autres réseaux canadiens',
			}),
		).toBeVisible();

		const nextNetworks = container.querySelector('#next-networks');
		const pendingNetworks = container.querySelector('#pending-networks');
		expect(nextNetworks).not.toBeNull();
		expect(pendingNetworks).not.toBeNull();

		for (const network of ROADMAP_NETWORKS.capturingLicensed) {
			expect(nextNetworks).toHaveTextContent(network.labels[locale].operator);
		}
		for (const network of ROADMAP_NETWORKS.capturingPending) {
			expect(pendingNetworks).toHaveTextContent(network.labels[locale].operator);
		}
		expect(pendingNetworks).toHaveTextContent("TACL (L'inter), Laurentides");
		expect(nextNetworks?.textContent).not.toContain('city_of:');
		expect(pendingNetworks?.textContent).not.toContain('city_of:');
		expect(container.textContent).not.toMatch(/\u2014|\bagence\b/iu);
	},
);

it('uses singular English and French copy when either capturing group has one network', () => {
	const entries = roadmapEntries({
		publicCount: 45,
		capturingLicensed: [
			{
				id: 'stl',
				labels: {
					en: { city: 'Laval', operator: 'STL' },
					fr: { city: 'Laval', operator: 'STL' },
				},
			},
		],
		capturingPending: [
			{
				id: 'belleville',
				labels: {
					en: { city: 'Belleville', operator: 'Belleville Transit' },
					fr: { city: 'Belleville', operator: 'Belleville Transit' },
				},
			},
		],
	});

	const nextEntry = entries.find((entry) => entry.id === 'next-networks');
	const pendingEntry = entries.find((entry) => entry.id === 'pending-networks');

	expect(nextEntry?.title.en).toBe('One more network, coming next');
	expect(nextEntry?.title.fr).toBe('Un autre réseau, bientôt');
	expect(nextEntry?.description.en).toBe(
		'STL (Laval) is recording privately while we finish the last checks. It goes public with its live map, its record and its downloads.',
	);
	expect(nextEntry?.description.fr).toBe(
		'STL (Laval) enregistre déjà ses données en privé pendant les dernières vérifications. Il sera publié avec sa carte en direct, son bilan et ses téléchargements.',
	);

	expect(pendingEntry?.title.en).toBe('One more Canadian network');
	expect(pendingEntry?.title.fr).toBe('Un autre réseau canadien');
	expect(pendingEntry?.description.en).toBe(
		'One network is recording privately while we ask its operator to confirm that its data may be reused: Belleville Transit. It goes public once its operator says yes.',
	);
	expect(pendingEntry?.description.fr).toBe(
		'Un réseau enregistre déjà ses données en privé pendant que nous demandons à sa société de transport de confirmer la réutilisation de ses données\u00a0: Belleville Transit. Il sera publié dès qu’elle dira oui.',
	);
});
