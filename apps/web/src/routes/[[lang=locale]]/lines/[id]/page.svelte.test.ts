import { render } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import { configureV1Runtime } from '#lib/live/runtime.ts';
import Page from './+page.svelte';

const { language, provider } = vi.hoisted(() => {
	const labels = { city: 'Fixtureville', operator: 'Fixture Transit' };
	return {
		language: { value: 'en' as 'en' | 'fr' },
		provider: {
			id: 'fixture-city',
			labels: { en: labels, fr: labels },
			timezone: 'America/Toronto',
			inputs: { vehicle_positions: true, trip_updates: true },
			download_licence: { source: { fr: 'de Fixture Transit' } },
		},
	};
});
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			const prefix = language.value === 'fr' ? '/fr' : '';
			return new URL(`https://transit.test${prefix}/lines/24?provider=fixture-city&frameMode=live`);
		},
		data: { provider },
		state: {},
	},
}));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));

const NOW = Date.parse('2026-06-21T12:00:00Z');
let restoreRuntime: () => void;
beforeEach(() => {
	const clock = { serverNow: NOW, noteServerEpochMs: () => {}, subscribe: () => () => {} };
	restoreRuntime = configureV1Runtime({ clock, refresh: { epoch: 0 } });
});
afterEach(() => restoreRuntime());

/** A Live page the Record confirmed while the timetable could not be read. */
function livePage(locale: 'en' | 'fr', feedAnswers: boolean) {
	language.value = locale;
	const at = new Date(NOW - 10_000).toISOString();
	const feed = { captured_at: at, source_at: at, fresh_for_seconds: 60, source_lag_seconds: 0 };
	const capture = {
		version: 2,
		city: 'fixture-city',
		published_at: at,
		stable_vehicle_ids: true,
		feeds: { vehicle_positions: { family: 'vehicle_positions', ...feed, read_failed: false } },
		vehicle_positions: [],
		alerts: [],
	};
	return render(Page, {
		props: {
			data: {
				lang: locale,
				providerId: 'fixture-city',
				provider,
				schedule: null,
				seed: { id: '24', name: '24' },
				outsideCurrentTimetable: false,
				frameLive: true,
				scheduleOnly: false,
				realTime: true,
				hasAlerts: false,
				mainStops: [],
				mapPicture: null,
				stopNames: {},
				directionHeadsigns: {},
				predictionHeadsigns: {},
				record: null,
				trips: null,
				capture: feedAnswers ? capture : { ...capture, feeds: {}, vehicle_positions: null },
			} as unknown as ComponentProps<typeof Page>['data'],
		},
	}).container;
}

it.each([
	['en', 'No vehicle is reporting on this line now.', 'No vehicles are reporting on this line.'],
	[
		'fr',
		'Aucun véhicule ne transmet sa position sur cette ligne en ce moment.',
		'Aucun véhicule ne transmet sa position sur cette ligne.',
	],
] as const)(
	'says no vehicle is reporting on a live feed when the timetable was not read (%s)',
	(locale, sentence, listed) => {
		const page = livePage(locale, true);
		expect(page.querySelector('#line-detail-profile')).toHaveTextContent(sentence);
		expect(page.querySelector('#line-detail-live')).toHaveTextContent(listed);
		expect(page).not.toHaveTextContent(/temporarily unavailable|temporairement indisponibles/u);
	},
);

it('still says the positions are unavailable when the feed is', () => {
	expect(livePage('en', false).querySelector('#line-detail-profile')).toHaveTextContent(
		'Live vehicle positions are temporarily unavailable.',
	);
});
