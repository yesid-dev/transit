import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { frameSurfaceRailContext } from '#lib/components/shell/shellContext.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { ScheduleDiff } from '#lib/server/engine.ts';
import ScheduleChangesScreen from './ScheduleChangesScreen.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transit.yesid.dev/schedule-changes?provider=octranspo'),
		data: {},
	},
}));

const provider = {
	id: 'octranspo',
	name: 'OC Transpo',
	city: 'Ottawa',
	region: 'ON',
	country: 'CA',
	timezone: 'America/Toronto',
	record_from: '2026-09-01',
	record_through: '2026-11-26',
	labels: {
		en: { city: 'Ottawa', operator: 'OC Transpo', short: 'OC Transpo' },
		fr: { city: 'Ottawa', operator: 'OC Transpo', short: 'OC Transpo' },
	},
	inputs: {
		vehicle_positions: true,
		trip_updates: true,
		alerts: false,
		occupancy: false,
		schedule_archive: true,
	},
} as unknown as PublicCity;

const measuredNetworkDiff: ScheduleDiff = {
	city: 'octranspo',
	before: '2026-10-29',
	after: '2026-11-26',
	cuts: {},
	state: 'measured',
	state_text: { en: 'Measured', fr: 'Mesuré' },
	same_schedule_edition: false,
	before_day: {
		service_date: '2026-10-29',
		day_type: 'weekday',
		cleaning_version: '12',
		schedule_sha256: 'a'.repeat(64),
		status: 'present',
		reason: null,
	},
	after_day: {
		service_date: '2026-11-26',
		day_type: 'weekday',
		cleaning_version: '12',
		schedule_sha256: 'b'.repeat(64),
		status: 'present',
		reason: null,
	},
	summary: {
		before_trips: 1200,
		after_trips: 1120,
		trips_delta: -80,
		trips_delta_pct: -0.0667,
		before_hours: 620.5,
		after_hours: 580.0,
		hours_delta: -40.5,
		before_lines: 140,
		after_lines: 139,
		lines_added: 1,
		lines_removed: 2,
	},
	periods: [
		{
			period: 'am_peak',
			period_text: { en: 'Morning peak (6 to 9am)', fr: 'Pointe du matin (6 h à 9 h)' },
			start_hour: 6,
			end_hour: 9,
			before_trips: 320,
			after_trips: 290,
			trips_delta: -30,
			before_frequency: 106.7,
			after_frequency: 96.7,
			frequency_delta: -10.0,
		},
	],
	lines: [
		{
			route_id: '88',
			status: 'decreased',
			before_trips: 140,
			after_trips: 118,
			trips_delta: -22,
			trips_delta_pct: -0.1571,
			before_hours: 95.0,
			after_hours: 82.0,
			hours_delta: -13.0,
		},
	],
	departures: [],
	evidence: {
		cleaning_version: '12',
		method_version: 'schedule-diff-v1',
		days_pending: 0,
		query_ms: 14,
	},
};

describe('ScheduleChangesScreen', () => {
	it('renders network diff summary, periods, lines and CSV download action', async () => {
		const view = render(ScheduleChangesScreen, {
			props: {
				city: 'octranspo',
				provider,
				before: '2026-10-29',
				after: '2026-11-26',
				line: null,
				direction: null,
				diff: { kind: 'answer', answer: measuredNetworkDiff },
				routes: [{ id: '88', short: '88', long: 'Baseline' }],
				locale: 'en',
			},
		});

		expect(view.getByRole('heading', { name: /Schedule changes/ })).toBeTruthy();
		expect(view.getByText('OC Transpo, Ottawa')).toBeTruthy();
		expect(
			view.getByText('Different published GTFS timetable editions on the same day type.'),
		).toBeTruthy();
		expect(view.getAllByText('-80').length).toBeGreaterThan(0);
		expect(view.getAllByText('Baseline').length).toBeGreaterThan(0);
		expect(view.getAllByText('88').length).toBeGreaterThan(0);
		await fireEvent.click(view.getByRole('button', { name: 'Download' }));
		const csvLink = view.getByRole('link', { name: /CSV/i });
		expect(csvLink.getAttribute('href')).toContain('/schedule-changes/record.csv');
		expect(csvLink.getAttribute('href')).toContain('before=2026-10-29');
	});

	it('renders line departure headway shifts with Not scheduled for removed departures and headsigns', () => {
		const lineDiff: ScheduleDiff = {
			...measuredNetworkDiff,
			cuts: { line: '88', direction: 0 },
			lines: [],
			departures: [
				{
					direction_id: 0,
					first_stop_id: 'STOP_A',
					departure_seconds: 28800,
					departure: '08:00:00',
					status: 'removed',
					before_count: 1,
					after_count: 0,
					delta: -1,
					before_gap_seconds: 600,
					after_gap_seconds: null,
				},
			],
		};

		const view = render(ScheduleChangesScreen, {
			props: {
				city: 'octranspo',
				provider,
				before: '2026-10-29',
				after: '2026-11-26',
				line: '88',
				direction: '0',
				diff: { kind: 'answer', answer: lineDiff },
				routes: [{ id: '88', short: '88', long: 'Baseline' }],
				routeDirections: { '88': [{ dir: 0, headsign: 'Hurdman' }] },
				locale: 'en',
			},
		});

		expect(view.getByText('Departures on line 88 · Baseline')).toBeTruthy();
		expect(view.getByText('10 min')).toBeTruthy();
		expect(view.getByText('Not scheduled')).toBeTruthy();
		expect(view.getAllByText(/Hurdman/).length).toBeGreaterThan(0);
	});

	it('names each direction after a normal headsign, never a short turn published first', () => {
		const view = render(ScheduleChangesScreen, {
			props: {
				city: 'octranspo',
				provider,
				before: '2026-10-29',
				after: '2026-11-26',
				line: '5',
				direction: null,
				diff: { kind: 'answer', answer: { ...measuredNetworkDiff, cuts: { line: '5' } } },
				routes: [{ id: '5', short: '5', long: 'Example' }],
				routeDirections: {
					'5': [
						{ dir: 0, headsign: 'East - 5 Example Short Turn towards Midway' },
						{ dir: 0, headsign: 'East - 5 Example towards Harbour Station' },
						{ dir: 1, headsign: 'Not In Service' },
						{ dir: 1, headsign: 'West - 5 Example towards Hill Loop' },
					],
				},
				locale: 'en',
			},
		});

		expect(view.getAllByText(/Harbour Station/).length).toBeGreaterThan(0);
		expect(view.getAllByText(/Hill Loop/).length).toBeGreaterThan(0);
		expect(view.queryByText(/Short Turn|Midway|Not In Service/)).toBeNull();
	});

	it.each(['constructor', 'toString', '__proto__'] as const)(
		'renders safely when line names an inherited Object property (%s)',
		(protoKey) => {
			const view = render(ScheduleChangesScreen, {
				props: {
					city: 'demo',
					provider,
					before: '2026-10-29',
					after: '2026-11-26',
					line: protoKey,
					direction: null,
					diff: { kind: 'answer', answer: { ...measuredNetworkDiff, cuts: { line: protoKey } } },
					routes: [{ id: '5', short: '5', long: 'Example' }],
					routeDirections: {},
					locale: 'en',
				},
			});

			expect(view.getAllByText('Direction 0').length).toBeGreaterThan(0);
			expect(view.getAllByText('Direction 1').length).toBeGreaterThan(0);
		},
	);

	it('renders unmeasured state honestly in French with translated receipt status', () => {
		const missingDiff: ScheduleDiff = {
			...measuredNetworkDiff,
			state: 'not_measured',
			state_text: { en: 'Not measured', fr: 'Non mesuré' },
			same_schedule_edition: null,
			before_day: {
				service_date: '2026-10-29',
				day_type: 'weekday',
				cleaning_version: '12',
				schedule_sha256: null,
				status: 'missing',
				reason: 'no_manifest',
			},
			summary: null,
			periods: [],
			lines: [],
			departures: [],
			evidence: {
				cleaning_version: '12',
				method_version: 'schedule-diff-v1',
				days_pending: 1,
				query_ms: 3,
			},
		};

		const view = render(ScheduleChangesScreen, {
			props: {
				city: 'octranspo',
				provider,
				before: '2026-10-29',
				after: '2026-11-26',
				line: null,
				direction: null,
				diff: { kind: 'answer', answer: missingDiff },
				routes: [],
				locale: 'fr',
			},
		});

		expect(view.getByText('OC Transpo, Ottawa')).toBeTruthy();
		expect(view.getByText('Comparaison indisponible')).toBeTruthy();
		expect(view.getByText(/aucun bilan de transitstats\.ca/i)).toBeTruthy();
	});

	it.each([
		[
			'fr',
			0,
			0,
			0,
			'29 oct. 2026 → 26 nov. 2026',
			'0 ligne ajoutée · 0 ligne supprimée',
			'0 trajet prévu modifié entre',
		],
		[
			'fr',
			1,
			1,
			1,
			'29 oct. 2026 → 26 nov. 2026',
			'1 ligne ajoutée · 1 ligne supprimée',
			'+1 trajet prévu modifié entre',
		],
		[
			'fr',
			2,
			2,
			-2,
			'29 oct. 2026 → 26 nov. 2026',
			'2 lignes ajoutées · 2 lignes supprimées',
			'trajets prévus modifiés entre',
		],
		[
			'en',
			0,
			0,
			0,
			'29 Oct 2026 → 26 Nov 2026',
			'0 lines added · 0 lines removed',
			'0 scheduled trips changed between',
		],
		[
			'en',
			1,
			1,
			-1,
			'29 Oct 2026 → 26 Nov 2026',
			'1 line added · 1 line removed',
			'scheduled trip changed between',
		],
		[
			'en',
			2,
			2,
			5,
			'29 Oct 2026 → 26 Nov 2026',
			'2 lines added · 2 lines removed',
			'+5 scheduled trips changed between',
		],
	] as const)(
		'formats the phone pill with short dates and agrees %s plurals for %i/%i/%i',
		(locale, added, removed, delta, expectedPill, expectedLines, expectedAnswer) => {
			let pillSummary: (() => string | undefined) | undefined;
			const register = (_rail: unknown, summary?: () => string | undefined) => {
				pillSummary = summary;
				return () => {};
			};
			const diff: ScheduleDiff = {
				...measuredNetworkDiff,
				summary: {
					...measuredNetworkDiff.summary!,
					trips_delta: delta,
					lines_added: added,
					lines_removed: removed,
				},
			};
			const view = render(ScheduleChangesScreen, {
				props: {
					city: 'octranspo',
					provider,
					before: '2026-10-29',
					after: '2026-11-26',
					line: null,
					direction: null,
					diff: { kind: 'answer', answer: diff },
					routes: [{ id: '88', short: '88', long: 'Baseline' }],
					locale,
				},
				context: new Map([[frameSurfaceRailContext, register]]),
			});
			expect(pillSummary?.()).toBe(expectedPill);
			const text = view.container.textContent!.replace(/\s+/g, ' ');
			expect(text).toContain(expectedLines);
			expect(text).toContain(expectedAnswer);
		},
	);
});
