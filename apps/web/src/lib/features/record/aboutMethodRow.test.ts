import { describe, expect, it } from 'vitest';
import { aboutMethodField, aboutTransitHref, seenAnErrorLink } from './aboutMethodRow.ts';

describe('aboutMethodField', () => {
	it.each([
		['en', 'Method', 'How we measure', 'Seen an error?'],
		['fr', 'Méthode', 'Comment on mesure', 'Vous avez vu une erreur\u00a0?'],
	] as const)('builds the shared Method row in %s', (locale, label, method, error) => {
		const field = aboutMethodField('/metrics?provider=demo&period=7-days', locale);
		expect(field).toEqual({
			key: 'method',
			label,
			text: null,
			links: [
				{ href: '/metrics?provider=demo&period=7-days', label: method },
				{ href: '/metrics?provider=demo&period=7-days#about-transit', label: error },
			],
		});
	});

	it('places extra screen links between How we measure and Seen an error?', () => {
		const field = aboutMethodField('/metrics?provider=demo', 'en', [
			{ href: '/blocks?provider=demo', label: 'Blocks and vehicle shifts' },
		]);
		expect(field.links).toEqual([
			{ href: '/metrics?provider=demo', label: 'How we measure' },
			{ href: '/blocks?provider=demo', label: 'Blocks and vehicle shifts' },
			{ href: '/metrics?provider=demo#about-transit', label: 'Seen an error?' },
		]);
	});

	it('replaces any existing fragment when linking to About Transit', () => {
		expect(aboutTransitHref('/fr/metrics?provider=demo#existing')).toBe(
			'/fr/metrics?provider=demo#about-transit',
		);
		expect(seenAnErrorLink('/metrics#about-transit', 'en')).toEqual({
			href: '/metrics#about-transit',
			label: 'Seen an error?',
		});
	});
});
