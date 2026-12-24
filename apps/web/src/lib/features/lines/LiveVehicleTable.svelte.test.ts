import { render, within } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import LiveVehicleTable from './LiveVehicleTable.svelte';

const now = Date.parse('2026-12-08T12:00:00Z');
const vehicle = (id: string, stop: string | null, named: boolean) => ({
	id,
	label: id,
	vehicleId: id,
	delay: 0,
	status: 'on_time' as const,
	toward: null,
	stop,
	reportedAt: named ? now - 30_000 : null,
	lon: 0,
	lat: 0,
	...(named && stop ? { nextStop: { name: 'Alpha', href: `/stop/${stop}` } } : {}),
});
// 8539 has a named next stop; 8540 has none; 8541 names a stop the timetable does not list.
const rows = [
	vehicle('8539', 's1', true),
	vehicle('8540', null, false),
	vehicle('8541', 's9', false),
];

function cells(locale: 'en' | 'fr', unpublished: readonly string[] = []) {
	const { container } = render(LiveVehicleTable, {
		rows,
		locale,
		now,
		title: 'Vehicles',
		agency: { name: 'Example Transit' },
		unpublished,
	});
	const view = within(container);
	const row = (id: string) =>
		view.getAllByRole('row').find((element) => element.textContent?.includes(id))!;
	return { view, row };
}

it.each([
	['en', 'No next stop in the live data', 'Stop not in the timetable', 'No report time available'],
	[
		'fr',
		'Aucun prochain arrêt dans les données en direct',
		'Arrêt absent de l’horaire',
		'Heure de signalement non disponible',
	],
] as const)(
	'says what is missing without blaming the agency when nothing declares it (%s)',
	(locale, noNextStop, notInTimetable, noReportTime) => {
		const { view, row } = cells(locale);
		expect(within(row('8540')).getByText(noNextStop)).toBeVisible();
		expect(within(row('8540')).getByText(noReportTime)).toBeVisible();
		expect(within(row('8541')).getByText(notInTimetable)).toBeVisible();
		expect(view.queryByText(/Example Transit/u)).toBeNull();
		expect(view.queryByText(/^(Unknown|Inconnu)$/u)).toBeNull();
	},
);

it.each([
	['en', 'Not in Example Transit’s feed'],
	['fr', 'Absent du flux d’Example Transit'],
] as const)(
	'names the agency’s feed for a missing next stop when its declaration says so (%s)',
	(locale, notInFeed) => {
		const { row } = cells(locale, ['stop']);
		expect(within(row('8540')).getByText(notInFeed)).toBeVisible();
		// A stop the vehicle did name is not the feed's gap, whatever the declaration says.
		expect(within(row('8541')).queryByText(notInFeed)).toBeNull();
	},
);
