import { render, waitFor } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import health from '../../../../e2e/clean-table-health.json';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { RankingsRecord } from '#lib/server/engine.ts';
import Rankings from '../rankings/Rankings.svelte';
import RecordDataHealth from './RecordDataHealth.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transit.test/fr?provider=newcity'),
		data: { provider: { id: 'newcity', feed_languages: ['en'] } },
	},
}));

const url = new URL('https://transit.test/fr?provider=newcity');
const period = { preset: '7-days', from: health.from, to: health.to } as const;
const waiting = () => new Promise<never>(() => {});
const said = () => document.body.textContent!.replace(/[\u00a0\u202f]/gu, ' ');
const note = 'Exemple publie ses noms et ses avis en anglais seulement.';

it('says on the French data health record that the agency writes in English only', async () => {
	render(RecordDataHealth, {
		locale: 'fr',
		url,
		operator: 'Exemple',
		subject: 'Exemple',
		record: {
			city: parseCityId('newcity'),
			period,
			coverage: waiting(),
			accessibility: waiting(),
			alertEffects: null,
			deliveryDays: waiting(),
			scorecard: {
				vehicle_field_completeness: waiting(),
				live_trip_coverage: waiting(),
				prediction_error: waiting(),
				poll_success: waiting(),
				feed_age_at_capture: waiting(),
			},
			health: waiting(),
			methods: waiting(),
		},
	});
	await waitFor(() => expect(said()).toContain(note));
});

const ranking: RankingsRecord = {
	form: 'ranking',
	kind: 'line',
	measure: 'excess_wait_time',
	class: 'all',
	available_classes: [],
	ranked_count: 0,
	state: 'no_frequent_periods',
	state_text: { en: 'No frequent periods', fr: 'Aucune période fréquente' },
	rows: [],
	excluded: [],
	range_notes: {},
	coverage_note: null,
	evidence: {
		start_date: health.from,
		end_date: health.to,
		days_included: [health.from],
		days_measured: [health.from],
		days_not_measured: [],
		method_version: '4',
		cleaning_versions: [12],
		query_ms: 12,
	},
	info: [
		{ minimum_sample: 20, text: { en: { definition: 'Wait.' }, fr: { definition: 'Attente.' } } },
	],
};

it('says it under the French rankings too', async () => {
	render(Rankings, {
		locale: 'fr',
		url,
		operator: 'Exemple',
		record: {
			selection: { kind: 'line', measure: 'excess_wait_time', serviceClass: null },
			period,
			city: parseCityId('newcity'),
			notTracked: false,
			answer: Promise.resolve({
				kind: 'answer' as const,
				answer: ranking,
				identities: { stops: {}, headsigns: {} },
			}),
			reference: null,
		},
	});
	await waitFor(() => expect(said()).toContain(note));
});
