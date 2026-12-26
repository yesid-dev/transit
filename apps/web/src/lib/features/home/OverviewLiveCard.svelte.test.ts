import { render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { observePhoneSwitch } from '#lib/features/record/__fixtures__/observePhoneSwitch.ts';
import { healthFrom, type HealthShape } from '#lib/live/__fixtures__/feedHealth.ts';
import { ManifestSchema } from '#lib/schemas/index.ts';
import { overviewCopy } from './overviewRecord.copy';
import { lateLines } from './overviewRecord';
import OverviewLiveCard from './OverviewLiveCard.svelte';
import { defined } from '../../../tests/defined.ts';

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
	const family = { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) };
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
		const rows = table.getAllByRole('row');
		const first = defined(rows[1], 'the first line row');
		const second = defined(rows[2], 'the second line row');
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

it.each([
	[
		'en',
		'source-unreadable',
		'Live · unreadable file from Example Transit',
		'Example Transit published a live file that could not be read. Showing the last readable data, updated 5\u00a0minutes ago.',
	],
	[
		'fr',
		'source-unreadable',
		'En direct · données illisibles de la Société Exemple',
		'La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles, mises à jour il y a 5\u00a0minutes, restent affichées.',
	],
	[
		'en',
		'unknown',
		'Live · late',
		'Live data is late. Showing data last updated 5\u00a0minutes ago.',
	],
	[
		'fr',
		'unknown',
		'En direct · en retard',
		'Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
	],
] as const)(
	'speaks the shared late notice and stamp on the Live now card (%s, %s)',
	(locale, gap, expectedStamp, expectedNotice) => {
		const healthShape: HealthShape = { state: 'stale', ageSeconds: 300, gap };
		const alertHealthShape: HealthShape = { state: 'stale', ageSeconds: 600, gap };
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			familyStates: {
				network: { phase: 'ready', health: healthFrom(healthShape) },
				alerts: { phase: 'ready', health: healthFrom(alertHealthShape) },
			},
			alerts: { alerts: [{ id: 'a1' }] },
			network: {
				generated_utc: generated,
				vehicles_in_service: 5,
				status_dist: { early: 1, on_time: 1, late: 3, unknown: 0 },
				non_responding: 2,
				scheduled_now: 10,
				late_lines: [],
			},
		});
		render(OverviewLiveCard, {
			props: {
				locale,
				manifest,
				alertsAvailable: true,
				operator: locale === 'fr' ? 'Société Exemple' : 'Example Transit',
				operatorOf: locale === 'fr' ? 'de la Société Exemple' : undefined,
				link: (path) => path,
			},
		});
		expect(document.querySelector('[data-slot="stamp"]')?.textContent?.trim()).toBe(expectedStamp);
		expect(screen.getByText(expectedNotice, { collapseWhitespace: false })).toBeVisible();
	},
);

it.each([
	['en', 'Live numbers unavailable'],
	['fr', 'Chiffres en direct indisponibles'],
] as const)(
	'keeps an unloaded failed feed as unavailable without a late notice in %s',
	(locale, unavailable) => {
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			familyStates: {
				network: { phase: 'failed', health: healthFrom({ state: 'failed-no-data' }) },
				alerts: { phase: 'failed', health: healthFrom({ state: 'failed-no-data' }) },
			},
			alerts: null,
			network: null,
		});
		render(OverviewLiveCard, {
			props: {
				locale,
				manifest,
				alertsAvailable: false,
				operator: 'Example Transit',
				link: (path) => path,
			},
		});
		expect(screen.getByText(unavailable)).toBeVisible();
		expect(document.body.textContent).not.toMatch(
			/Live data is late|Les données en direct sont en retard/,
		);
	},
);

const network = {
	generated_utc: generated,
	vehicles_in_service: 5,
	status_dist: { early: 1, on_time: 1, late: 3, unknown: 0 },
	late_lines: [],
};

it.each(['source-unreadable', 'unknown', 'transit'] as const)(
	'keeps a late reading to itself, where its late stamp explains it (%s)',
	(gap) => {
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			familyStates: {
				network: { phase: 'ready', health: healthFrom({ state: 'stale', ageSeconds: 300, gap }) },
				alerts: { phase: 'idle', health: healthFrom({ state: 'live', ageSeconds: 10 }) },
			},
			alerts: null,
			network,
		});
		const onNetwork = vi.fn();
		render(OverviewLiveCard, {
			props: {
				locale: 'en',
				manifest,
				alertsAvailable: false,
				operator: 'STM',
				link: (path) => path,
				onNetwork,
			},
		});
		expect(screen.queryByText(overviewCopy.en.reporting)).toBeNull();
		expect(screen.getByText(overviewCopy.en.reportingLast)).toBeVisible();
		expect(onNetwork.mock.calls).toEqual([[null]]);
	},
);

it('shares its reading with the page and keeps only the notices link in its foot', () => {
	const family = { phase: 'ready', health: healthFrom({ state: 'live', ageSeconds: 10 }) };
	createLiveStore.mockReturnValue({
		start: vi.fn(),
		stop: vi.fn(),
		familyStates: { network: family, alerts: family },
		alerts: { alerts: [] },
		network,
	});
	const onNetwork = vi.fn();
	const props = { locale: 'en' as const, manifest, operator: 'STM', link: (path: string) => path };
	const withNotices = render(OverviewLiveCard, {
		props: { ...props, alertsAvailable: true, onNetwork },
	});
	expect(onNetwork).toHaveBeenLastCalledWith(network);
	const foot = withNotices.container.querySelector('footer')!;
	expect(
		within(foot)
			.getAllByRole('link')
			.map((link) => link.getAttribute('href')),
	).toEqual(['/alerts']);
	withNotices.unmount();
	const { container } = render(OverviewLiveCard, { props: { ...props, alertsAvailable: false } });
	expect(container.querySelector('footer')).toBeNull();
});

it.each([
	[
		'en',
		'Live · paused until 4 a.m.',
		'Live data for this network pauses from 2 to 4 a.m. It resumes at 4 a.m.',
		'Paused until 4 a.m.',
	],
	[
		'fr',
		'En direct · en pause jusqu’à 4\u00a0h',
		'Les données en direct de ce réseau font une pause de 2\u00a0h à 4\u00a0h. Elles reprennent à 4\u00a0h.',
		'En pause jusqu’à 4\u00a0h',
	],
] as const)(
	'shows the planned night pause without counting stale vehicles on Overview (%s)',
	(locale, expectedStamp, expectedMessage, expectedAlertStatus) => {
		const pause = {
			from: '2026-12-26T02:00:00-07:00',
			until: '2026-12-26T04:00:00-07:00',
		};
		const pausedHealth = healthFrom({ state: 'paused', ageSeconds: 840, pause });
		createLiveStore.mockReturnValue({
			start: vi.fn(),
			stop: vi.fn(),
			familyStates: {
				network: { phase: 'ready', health: pausedHealth },
				alerts: { phase: 'ready', health: pausedHealth },
			},
			alerts: { alerts: [{ id: 'a1' }] },
			network: {
				generated_utc: generated,
				vehicles_in_service: 81,
				status_dist: { early: 10, on_time: 50, late: 21, unknown: 0 },
				non_responding: 5,
				scheduled_now: 90,
				late_lines: [{ id: '99', late: 4, total: 10 }],
			},
		});
		const onNetwork = vi.fn();
		render(OverviewLiveCard, {
			props: {
				locale,
				manifest,
				alertsAvailable: true,
				operator: 'TransLink',
				link: (path) => path,
				onNetwork,
			},
		});
		expect(document.querySelector('[data-slot="stamp"]')?.textContent?.trim()).toBe(expectedStamp);
		expect(screen.getByText(expectedMessage, { collapseWhitespace: false })).toBeVisible();
		expect(screen.getByText(expectedAlertStatus, { collapseWhitespace: false })).toBeVisible();
		expect(document.body.textContent).not.toContain('81');
		expect(document.body.textContent).not.toMatch(/reporting now|transmettent leur position/iu);
		expect(document.body.textContent).not.toMatch(
			/Live data is late|Les données en direct sont en retard/iu,
		);
		expect(onNetwork).toHaveBeenLastCalledWith(null);
	},
);
