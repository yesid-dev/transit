import { render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { observePhoneSwitch } from '#lib/features/record/__fixtures__/observePhoneSwitch.ts';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { overviewCopy } from './overviewRecord.copy';
import { lateLines } from './overviewRecord';
import OverviewLiveCard from './OverviewLiveCard.svelte';

const { createLiveStore } = vi.hoisted(() => ({ createLiveStore: vi.fn() }));
vi.mock('#lib/live/store.svelte.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/live/store.svelte.ts')>()),
	createLiveStore,
}));
afterEach(() => vi.unstubAllGlobals());

const generated = '2026-11-25T04:05:00Z';
const manifest = ManifestSchema.parse({
	provider: 'fixture-network',
	display_name: 'Fixture network',
	bbox: [],
	attribution: '',
	dataset_version: 'demo',
	labels: {},
	surfaces: [],
	capabilities: { live_map: 'enabled' },
	files: { live: { generated_utc: generated, ttl_s: 30 } },
});

function renderLive(
	locale: 'en' | 'fr',
	counts: { non_responding: number | null; scheduled_now?: number },
	noticePublications?: readonly string[],
) {
	const family = { phase: 'ready', health: { state: 'live', retained: true } };
	createLiveStore.mockReturnValue({
		start: vi.fn(),
		stop: vi.fn(),
		familyStates: { network: family, alerts: family },
		alerts: noticePublications ? { alerts: noticePublications.map((id) => ({ id })) } : null,
		network: {
			generated_utc: generated,
			vehicles_in_service: 5,
			status_dist: { early: 1, on_time: 1, late: 3, unknown: 0 },
			...counts,
			late_lines: lateLines([
				{ route: '51', status: 'late' },
				{ route: '24', status: 'late' },
				{ route: '51', status: 'on_time' },
				{ route: '51', status: 'late' },
				{ route: '90', status: 'early' },
			]),
		},
	});
	render(OverviewLiveCard, {
		props: {
			locale,
			manifest,
			alertsAvailable: noticePublications != null,
			operator: 'STM',
			link: (path) => path,
		},
	});
	return within(screen.getByText(overviewCopy[locale].silent).parentElement!);
}

it('drops the ticking Live stamp while the chosen vehicle type has no real-time positions', () => {
	renderLive('en', { non_responding: 44, scheduled_now: 1306 });
	expect(document.querySelector('[data-slot="stamp"]')).not.toBeNull();
	document.body.innerHTML = '';
	render(OverviewLiveCard, {
		props: {
			locale: 'en',
			manifest,
			alertsAvailable: false,
			operator: 'Calgary Transit',
			link: (path) => path,
			routeType: 0,
			modeNotice: { short: 'CTrain: real-time not available', long: 'No CTrain positions.' },
		},
	});
	expect(screen.getByText('CTrain: real-time not available')).toBeVisible();
	expect(document.querySelector('[data-slot="stamp"]')).toBeNull();
});

it.each([
	['en', 'Notices in effect now'],
	['fr', 'Avis en vigueur en ce moment'],
] as const)('labels the count of notices in effect now in %s', (locale, label) => {
	renderLive(locale, { non_responding: null }, ['original', 'reissue', 'future']);
	const row = within(screen.getByText(label).parentElement!);
	expect(row.getByText('3')).toBeVisible();
});

it.each([
	['en', 'of 1,306 trips scheduled now', '2 of 3', 'Line', 'Late'],
	['fr', /^sur 1\s?306 trajets prévus en ce moment$/u, '2 sur 3', 'Ligne', 'En retard'],
] as const)(
	'renders the localized silent trips and late lines in %s',
	async (locale, detail, ratio, line, late) => {
		observePhoneSwitch(640);
		const row = renderLive(locale, { non_responding: 44, scheduled_now: 1306 });
		await tick();
		expect(row.getByText('44')).toBeVisible();
		expect(row.getByText(detail)).toHaveClass('text-muted-foreground');
		expect(screen.getByRole('heading', { name: overviewCopy[locale].lateLines })).toBeVisible();
		const table = within(screen.getByRole('table', { name: overviewCopy[locale].lateLines }));
		expect(table.getAllByRole('columnheader').map(({ textContent }) => textContent)).toEqual([
			line,
			late,
		]);
		const [, first, second] = table.getAllByRole('row');
		expect(within(first).getByRole('link')).toHaveAttribute('href', '/lines/51');
		expect(within(first).getByRole('cell')).toHaveTextContent(ratio);
		expect(within(second).getByRole('link')).toHaveAttribute('href', '/lines/24');
		expect(table.getAllByRole('row')).toHaveLength(3);
	},
);

it.each([
	['en', 'Not measured', { non_responding: null }],
	['fr', 'Non mesuré', { non_responding: 44 }],
] as const)(
	'keeps the absence state when the pair is incomplete in %s',
	(locale, missing, counts) => {
		const row = renderLive(locale, counts);
		expect(row.getByText(missing)).toBeVisible();
	},
);
