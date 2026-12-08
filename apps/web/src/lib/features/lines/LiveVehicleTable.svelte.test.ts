import { render, within } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import LiveVehicleTable from './LiveVehicleTable.svelte';

const now = Date.parse('2026-12-08T12:00:00Z');
const rows = [
	{
		id: 'v1',
		label: '8539',
		vehicleId: 'v1',
		delay: 60,
		status: 'late' as const,
		toward: null,
		stop: 's1',
		reportedAt: now - 30_000,
		nextStop: { name: 'Alpha', href: '/stop/s1' },
	},
	{
		id: 'v2',
		label: '8540',
		vehicleId: 'v2',
		delay: 0,
		status: 'on_time' as const,
		toward: null,
		stop: null,
		reportedAt: null,
	},
];

it.each([
	['en', 'Not in Example Transit’s feed'],
	['fr', 'Absent du flux d’Example Transit'],
] as const)(
	'says whose feed left out a vehicle’s next stop and report time, never "Unknown" (%s)',
	(locale, notGiven) => {
		const { container } = render(LiveVehicleTable, {
			rows,
			locale,
			now,
			title: 'Vehicles',
			agency: { name: 'Example Transit' },
		});
		const view = within(container);
		const row = view.getAllByRole('row').find((element) => element.textContent?.includes('8540'));
		expect(row).toBeDefined();
		// Its next stop and its report time: both missing from the feed, both say so.
		expect(within(row!).getAllByText(notGiven)).toHaveLength(2);
		expect(view.queryByText(/^(Unknown|Inconnu)$/u)).toBeNull();
	},
);
