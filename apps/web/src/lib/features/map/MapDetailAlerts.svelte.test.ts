import { render, screen } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import MapDetailAlerts from './MapDetailAlerts.svelte';
import { MAP_SELECTION_DETAIL_COPY } from './mapSelectionDetail.copy';
import type { Alert } from '#lib/schemas/index.ts';
import { AlertMessageProvenanceSchema } from '#lib/schemas/alerts.ts';

const frenchMessage = AlertMessageProvenanceSchema.parse({
	snapshot_id: '1',
	alert_index: 0,
	captured_utc: '2026-10-04T00:00:00Z',
	header_language: 'fr',
	description_language: 'fr',
	url_language: 'fr',
});

describe('MapDetailAlerts (passive hover peek)', () => {
	it.each([null, []])('renders nothing when alerts are %o', (alerts) => {
		const { container } = render(MapDetailAlerts, {
			props: { alerts, locale: 'en', t: MAP_SELECTION_DETAIL_COPY.en },
		});
		expect(container.querySelector('.map-alerts')).toBeNull();
	});

	it.each(['en', 'fr'] as const)('rejects raw provider copy in %s', (locale) => {
		const { container } = render(MapDetailAlerts, {
			props: {
				alerts: [
					{
						id: 'raw-copy',
						severity: 'watch',
						header_key: 'Votre ligne',
						header_text: 'Votre arrêt',
						header_text_en: 'Your stop',
						description: 'null',
						description_en: '{"text": None}',
					} as Alert,
				],
				locale,
				t: MAP_SELECTION_DETAIL_COPY[locale],
			},
		});
		expect(screen.getByText(locale === 'en' ? 'Notice' : 'Avis')).toBeInTheDocument();
		expect(container.textContent).not.toMatch(/Votre ligne|Votre arrêt|Your stop|None|null/);
	});

	it.each(['en', 'fr'] as const)('cleans HTML in %s and shows additional alert count', (locale) => {
		const { container } = render(MapDetailAlerts, {
			props: {
				alerts: [
					{
						id: 'source-message',
						severity: 'high',
						header_key: 'Unused key',
						description: '<p>Arrêt <strong>déplacé</strong> &amp; accessible.</p>',
						description_en: '<p>Stop <strong>moved</strong> &amp; accessible.</p>',
					} as Alert,
					{
						id: 'second-alert',
						severity: 'watch',
						header_key: 'Delay',
					} as Alert,
				],
				locale,
				t: MAP_SELECTION_DETAIL_COPY[locale],
			},
		});
		expect(
			screen.getByText(
				locale === 'en' ? 'Stop moved & accessible.' : 'Arrêt déplacé & accessible.',
			),
		).toBeInTheDocument();
		expect(container.querySelector('strong')).toBeNull();
		expect(screen.getByText(`+1 ${MAP_SELECTION_DETAIL_COPY[locale].more}`)).toBeInTheDocument();
	});

	it('language-tags foreign provider text and marks unspecified header_key fallbacks', () => {
		const foreign = render(MapDetailAlerts, {
			props: {
				alerts: [
					{
						id: 'foreign',
						message: frenchMessage,
						severity: 'high',
						header_key: 'Votre ligne',
						description: 'Détour français',
						description_en: null,
					} as Alert,
				],
				locale: 'en',
				t: MAP_SELECTION_DETAIL_COPY.en,
			},
		});
		expect(screen.getByText('Détour français')).toHaveAttribute('lang', 'fr');
		expect(screen.getByText('(French only)')).toBeInTheDocument();
		foreign.unmount();

		render(MapDetailAlerts, {
			props: {
				alerts: [{ id: 'key', severity: 'watch', header_key: 'Réduction de service' } as Alert],
				locale: 'en',
				t: MAP_SELECTION_DETAIL_COPY.en,
			},
		});
		expect(screen.getByText('Réduction de service')).toHaveAttribute('lang', '');
		expect(screen.queryByText('(French only)')).not.toBeInTheDocument();
	});
});
