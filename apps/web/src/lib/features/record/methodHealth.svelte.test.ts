import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type {
	DataHealthAnswer,
	EngineResult,
	GpsIntegrityAnswer,
	MeasureAnswer,
	MethodEntry,
	RecordMeasure,
	RecordSeries,
	ScorecardAnswer,
} from '#lib/server/engine.ts';
import health from '../../../../e2e/clean-table-health.json';
import catalog from '../../../../e2e/method-catalog.json';
import MethodCatalog from './MethodCatalog.svelte';
import RecordDataHealth from './RecordDataHealth.svelte';
import { recordDate } from '#lib/site/presenter.ts';
import { recordState, recordStateFor } from './recordStates';
import { defined } from '../../../tests/defined.ts';

afterEach(() => vi.unstubAllGlobals());

const period = { from: health.from, to: health.to };
// The agency's figures stay pending so these tests read the days in the record alone.
const agencyWaiting = () => {
	const waiting = <T>() => new Promise<EngineResult<T>>(() => {});
	return {
		coverage: waiting<MeasureAnswer>(),
		accessibility: waiting<RecordMeasure>(),
		alertEffects: null,
		deliveryDays: waiting<RecordSeries>(),
		scorecard: {
			vehicle_field_completeness: waiting<ScorecardAnswer>(),
			live_trip_coverage: waiting<ScorecardAnswer>(),
			prediction_error: waiting<ScorecardAnswer>(),
			poll_success: waiting<ScorecardAnswer>(),
			feed_age_at_capture: waiting<ScorecardAnswer>(),
		},
	};
};
const fixtureDelay = catalog.find(({ id }) => id === 'fixture_delay')!;

it.each([
	['en', 'In use since', /(method|cleaning) v\d/iu],
	['fr', 'En vigueur depuis', /(méthode|nettoyage) v\d/iu],
] as const)('dates each method without version codes in %s', async (locale, since, code) => {
	render(MethodCatalog, {
		locale,
		url: new URL('https://transit1.yesid.dev/metrics'),
		city: 'stm',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: catalog }),
	});
	const labels = await screen.findAllByText(since, { exact: true });
	const dates = new Set(catalog.map((entry) => entry.since));
	const dated = labels.map((label) => label.parentElement!.querySelector('dd time'));
	expect(dated.some((time) => time && dates.has(time.getAttribute('datetime')!))).toBe(true);
	for (const time of dated.filter(Boolean))
		expect(time!.parentElement).toHaveTextContent(/^\d{1,2} \S+ \d{4}$|^\S+ \d{1,2}, \d{4}$/u);
	expect(document.body.textContent).not.toMatch(code);
});

it('renders localized registry content and marks a last-good catalog', async () => {
	const url = new URL('https://transit1.yesid.dev/fr/metrics');
	render(MethodCatalog, {
		locale: 'fr',
		url,
		city: 'octranspo',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({
			kind: 'answer',
			answer: catalog,
			lastGood: true,
		}),
	});
	const heading = await screen.findByRole('heading', {
		name: /^Retard typique aux arrêts observés/u,
		level: 3,
	});
	const entry = heading.closest('section')!;
	expect(entry).toBeVisible();
	expect(entry).toHaveTextContent(fixtureDelay.text.fr.exclusions);
	expect(entry).toHaveTextContent(fixtureDelay.text.fr.limits);
	expect(entry).toHaveTextContent(/45/);
	expect(screen.getByText(/calcul précédent/)).toBeVisible();
});

it('reads an Engine "no information" state apart from "not published" and "unknown"', () => {
	expect(recordStateFor('no_information')).toBe('no_information');
	expect(recordState('no_information').glyph).not.toBe(recordState('not_published').glyph);
	expect(recordState('no_information').en).toBe('No information');
	expect(recordState('no_information').fr).toBe('Non précisé');
});

it.each(['en', 'fr'] as const)('uses the shared state marks in %s', async (locale) => {
	render(MethodCatalog, {
		locale,
		url: new URL('https://transit1.yesid.dev/metrics'),
		city: 'stm',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: catalog }),
	});
	const card = await screen.findByRole('region', {
		name: locale === 'fr' ? 'Signification des états' : 'What the status labels mean',
	});
	const states = [
		'no_live_data',
		'not_measured',
		'not_published',
		'no_information',
		'too_few_to_judge',
		'delay_unknown',
		'not_reporting',
		'not_tracked',
	] as const;
	expect(card).toHaveTextContent(
		locale === 'fr'
			? 'Inconnu. transitstats.ca n’a pas de relevé pour ce chiffre.'
			: 'Unknown. transitstats.ca has no reading for this figure.',
	);
	// "No information" says how it differs from "Not published".
	expect(card).toHaveTextContent(
		locale === 'fr'
			? /«\s*Non publié\s*»\s*: champ absent\./u
			: 'Not published means there is no field.',
	);
	const marks = card.querySelectorAll('[data-record-state]');
	expect(marks).toHaveLength(states.length);
	states.forEach((state, index) => {
		expect(marks[index]).toHaveAttribute('data-record-state', state);
		expect(marks[index]).toHaveTextContent(recordState(state)[locale]);
		expect(marks[index]?.querySelector('[aria-hidden]')).toHaveTextContent(
			recordState(state).glyph,
		);
	});
});

it.each(['en', 'fr'] as const)(
	'explains live vehicle positions under #live-positions in %s',
	async (locale) => {
		render(MethodCatalog, {
			locale,
			url: new URL(
				locale === 'fr'
					? 'https://transit1.yesid.dev/fr/metrics#live-positions'
					: 'https://transit1.yesid.dev/metrics#live-positions',
			),
			city: 'stm',
			period,
			catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: catalog }),
		});
		const title = locale === 'fr' ? 'Positions des véhicules en direct' : 'Live vehicle positions';
		const card = await screen.findByRole('region', { name: title });
		expect(card).toBeVisible();
		expect(document.getElementById('live-positions')).toBeVisible();
		expect(card).toHaveTextContent(
			locale === 'fr' ? 'Suspendre les mises à jour' : 'Pause live updates',
		);
	},
);

it('puts shared family prose in one reading and links to it from its siblings', async () => {
	const first = { ...fixtureDelay, id: 'on_time' };
	const second = { ...fixtureDelay, id: 'early' };
	render(MethodCatalog, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/metrics'),
		city: 'stm',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({
			kind: 'answer',
			answer: [second, first],
		}),
	});
	expect(await screen.findAllByText(/Each stop with a reading counts once\./)).toHaveLength(1);
	const early = (await screen.findByRole('heading', { name: 'Early share', level: 3 })).closest(
		'section',
	)!;
	expect(early).toHaveTextContent('The same as the on-time share.');
	for (const link of within(early).getAllByRole('link', { name: 'the on-time share' })) {
		expect(link).toHaveAttribute('href', '#on_time');
	}
});

it.each([
	['en', 'For data users', 'The method registry does not specify this.'],
	['fr', 'Pour les utilisateurs de données', 'Le registre des méthodes ne le précise pas.'],
] as const)(
	'routes histograms to %s "For data users", and hides empty fields',
	async (locale, notesTitle, placeholder) => {
		const entries: MethodEntry[] = [
			{
				...fixtureDelay,
				id: 'on_time',
				minimum_sample: 30,
				text: {
					en: {
						...fixtureDelay.text.en,
						histogram: undefined,
					},
					fr: {
						...fixtureDelay.text.fr,
						histogram: undefined,
					},
				},
			},
			{
				...fixtureDelay,
				id: 'median_delay',
				minimum_sample: 30,
			},
			{
				...fixtureDelay,
				id: 'p90_delay',
				minimum_sample: 30,
			},
			{
				...fixtureDelay,
				id: 'crowding_empty',
				family: 'crowding',
				family_text: { en: 'Crowding', fr: 'Occupation des véhicules' },
				minimum_sample: 1,
				text: {
					en: {
						definition: 'Share of vehicle time when vehicles reported being empty.',
						unit: 'Share',
						counts:
							'Divides vehicle time at each level by total vehicle time. Extra technical note.',
						exclusions: '',
						limits: 'Cannot count riders on board.',
					},
					fr: {
						definition: 'Part du temps-véhicule pendant laquelle les véhicules étaient vides.',
						unit: 'Part',
						counts: 'Divise le temps-véhicule par niveau. Note technique supplémentaire.',
						exclusions: '',
						limits: 'Ne compte pas les usagers à bord.',
					},
				},
			},
			{
				...fixtureDelay,
				id: 'crowding_full',
				family: 'crowding',
				family_text: { en: 'Crowding', fr: 'Occupation des véhicules' },
				minimum_sample: 1,
				text: {
					en: {
						definition: 'Share of vehicle time when vehicles reported being full.',
						unit: 'Share',
						counts:
							'Divides vehicle time at each level by total vehicle time. Extra technical note.',
						exclusions: '',
						limits: 'Cannot count riders on board.',
					},
					fr: {
						definition: 'Part du temps-véhicule pendant laquelle les véhicules étaient pleins.',
						unit: 'Part',
						counts: 'Divise le temps-véhicule par niveau. Note technique supplémentaire.',
						exclusions: '',
						limits: 'Ne compte pas les usagers à bord.',
					},
				},
			},
		];
		render(MethodCatalog, {
			locale,
			url: new URL(
				locale === 'fr'
					? 'https://transit1.yesid.dev/fr/metrics'
					: 'https://transit1.yesid.dev/metrics',
			),
			city: 'stm',
			period,
			catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: entries }),
		});
		expect(await screen.findAllByText(notesTitle, { selector: 'button *' })).not.toHaveLength(0);
		expect(document.body.textContent).not.toContain(placeholder);

		const percentiles = document
			.getElementById('delay-percentiles')!
			.closest<HTMLElement>('[data-method-disclosure]')!;
		expect(percentiles).toHaveTextContent(
			locale === 'fr' ? 'Comme pour la part à l’heure.' : 'The same as the on-time share.',
		);
		const percentilesNotes = document
			.getElementById('delay-percentiles-notes')!
			.closest<HTMLElement>('[data-method-disclosure]')!;
		expect(percentilesNotes).toHaveTextContent(locale === 'fr' ? 'tranches de 15' : '15-s steps');
		expect(percentilesNotes).toHaveTextContent(locale === 'fr' ? 'Calcul' : 'How it is calculated');

		const onTime = document
			.getElementById('on_time')!
			.closest<HTMLElement>('[data-method-disclosure]')!;
		for (const [label, value] of [
			[locale === 'fr' ? 'Échantillon minimal' : 'Minimum sample', '30'],
			[
				locale === 'fr'
					? 'Échantillon minimal pour les classements'
					: 'Minimum sample for rankings',
				'45',
			],
		] as const) {
			const field = within(onTime).getByText(label, { exact: true, selector: 'dt' }).parentElement!;
			expect(within(field).getByText(value, { exact: true, selector: 'dd' })).toBeVisible();
			expect(field).not.toHaveTextContent(
				locale === 'fr' ? 'Ce que la mesure ne peut pas dire' : 'What it cannot tell',
			);
		}

		const rankingNotes = document
			.getElementById('ranking-range-notes')!
			.closest<HTMLElement>('[data-method-disclosure]')!;
		expect(rankingNotes).toHaveTextContent(
			locale === 'fr' ? 'Ordre du classement' : 'How rows are ordered',
		);
		expect(rankingNotes).toHaveTextContent(locale === 'fr' ? 'Mise en garde' : 'Caveat');
		for (const riderLabel of locale === 'fr'
			? ['Ce que la mesure compte', 'Ce que la mesure exclut', 'Ce que la mesure ne peut pas dire']
			: ['What it counts', 'What it leaves out', 'What it cannot tell']) {
			expect(percentilesNotes).not.toHaveTextContent(riderLabel);
			expect(rankingNotes).not.toHaveTextContent(riderLabel);
		}

		const crowding = document
			.getElementById('family-crowding')!
			.closest<HTMLElement>('[data-method-disclosure]')!;
		expect(crowding).not.toHaveTextContent(
			locale === 'fr' ? 'Ce que la mesure exclut' : 'What it leaves out',
		);
		expect(crowding.querySelectorAll('#family-crowding-notes')).toHaveLength(1);
		// Both crowding measures have a minimum of 1, which tells the reader nothing.
		expect(
			within(crowding).queryByText(locale === 'fr' ? 'Échantillon minimal' : 'Minimum sample', {
				exact: true,
				selector: 'dt',
			}),
		).toBeNull();
	},
);

it('describes article families and keeps the measures at their existing anchors', async () => {
	const entries = ['early', 'late', 'vehicle_early', 'vehicle_late'].map((id) => ({
		...fixtureDelay,
		id,
		family: id.startsWith('vehicle_') ? 'vehicles' : fixtureDelay.family,
	}));
	render(MethodCatalog, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/metrics'),
		city: 'stm',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: entries }),
	});
	await screen.findByText(/Early is more than 1 minute ahead.*Late is more than 5 minutes/);
	const family = document
		.getElementById('family-vehicles')!
		.closest<HTMLElement>('[data-method-disclosure]')!;
	const more = document.getElementById('more-methods')!.closest('[data-slot="card"].section-card');
	expect(more).not.toBeNull();
	expect(more).not.toHaveAttribute('data-record-group');
	expect(more).not.toHaveAttribute('data-interactive');
	expect(family.closest('[data-slot="card"].section-card')).toBe(more);
	for (const card of document.querySelectorAll('[data-slot="card"]')) {
		expect(card).not.toHaveAttribute('data-interactive');
		expect(card).not.toHaveAttribute('data-record-group');
	}
	const trigger = within(family).getByRole('button', {
		description: 'The on-time, early, late and delay measures, counted for one vehicle.',
	});
	expect(trigger).toHaveAttribute('aria-expanded', 'true');
	const measure = within(family).getByRole('heading', { level: 3, name: /early/iu });
	expect(measure).toHaveAttribute('id', 'vehicle_early');
	await fireEvent.click(trigger);
	expect(trigger).toHaveAttribute('aria-expanded', 'false');
	expect(document.getElementById('vehicle_early')).toBeInTheDocument();
});

it('renders an honest empty catalog', async () => {
	render(MethodCatalog, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/metrics'),
		city: 'stm',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: [] }),
	});
	expect(await screen.findByText('No measures are listed yet.')).toBeVisible();
	expect(screen.queryByRole('button', { name: /More measures/ })).toBeNull();
	expect(screen.queryByRole('link', { name: 'More measures' })).toBeNull();
});

it.each([
	['en', 'Line ranking floor', '100 stop arrivals, 20 trips'],
	['fr', 'Classement d’une ligne', '100 passages, 20 trajets'],
] as const)(
	'shows explicit units for the line ranking floor in %s and ignores unrelated ranking_minimum_sample values',
	async (locale, label, expected) => {
		const { unmount } = render(MethodCatalog, {
			locale,
			url: new URL(
				locale === 'fr'
					? 'https://transit1.yesid.dev/fr/metrics'
					: 'https://transit1.yesid.dev/metrics',
			),
			city: 'stm',
			period,
			catalog: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: catalog }),
		});
		const rightGlance = defined((await screen.findAllByText(label))[0], label).closest('dl')!;
		expect(rightGlance).toHaveTextContent(expected);
		expect(rightGlance).not.toHaveTextContent(/\b45\b/);
		unmount();

		const withoutLineFloor: MethodEntry[] = [
			{ ...defined(catalog[0]), ranking_floors: undefined },
			{ ...fixtureDelay, id: 'vehicle_reporting_gaps_per_100_hours', ranking_minimum_sample: 10 },
		];
		render(MethodCatalog, {
			locale,
			url: new URL(
				locale === 'fr'
					? 'https://transit1.yesid.dev/fr/metrics'
					: 'https://transit1.yesid.dev/metrics',
			),
			city: 'stm',
			period,
			catalog: Promise.resolve<EngineResult<MethodEntry[]>>({
				kind: 'answer',
				answer: withoutLineFloor,
			}),
		});
		const withoutFloorGlance = defined(
			(await screen.findAllByText(locale === 'fr' ? '30 passages' : '30 stop arrivals'))[0],
			'the stop arrival floor',
		).closest('dl')!;
		expect(screen.queryByText(label)).toBeNull();
		expect(withoutFloorGlance).not.toHaveTextContent(/\b10\b/);
	},
);

it.each([
	['answer', { kind: 'answer', answer: catalog } as EngineResult<MethodEntry[]>],
	['unreachable', { kind: 'unreachable' } as EngineResult<MethodEntry[]>],
] as const)('keeps the archive link while the catalog loads (%s)', async (_label, settled) => {
	let finish!: (result: EngineResult<MethodEntry[]>) => void;
	const pending = new Promise<EngineResult<MethodEntry[]>>((resolve) => {
		finish = resolve;
	});
	render(MethodCatalog, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/metrics?provider=octranspo'),
		city: 'octranspo',
		period,
		catalog: pending,
	});
	expect(document.querySelector('[data-record-pending][aria-busy="true"]')).not.toBeNull();
	expect(
		screen
			.getAllByRole('link', { name: 'The method of the first Transit site, until November 2026' })
			.at(-1),
	).toBeVisible();
	finish(settled);
	const links = await screen.findAllByRole('link', {
		name: 'The method of the first Transit site, until November 2026',
	});
	const archive = links.at(-1);
	expect(archive).toHaveAttribute('href', '/metrics/archive?provider=octranspo');
	expect(
		document.querySelector(
			'[data-slot="detail-shell-center"] a[href="/metrics/archive?provider=octranspo"]',
		),
	).toHaveTextContent('The method of the first Transit site, until November 2026');
});

it('renders absent readings and both not-measured reasons while methods can fail independently', async () => {
	const url = new URL('https://transit1.yesid.dev/status');
	const answer = health as DataHealthAnswer;
	let finish!: (result: EngineResult<DataHealthAnswer>) => void;
	render(RecordDataHealth, {
		locale: 'en',
		url,
		record: {
			...agencyWaiting(),
			city: health.city,
			period,
			health: new Promise<EngineResult<DataHealthAnswer>>((resolve) => {
				finish = resolve;
			}),
			methods: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'busy' }),
		},
	});
	expect(
		(await screen.findAllByText('Waiting for a turn. This card asks again in a few seconds.'))[0],
	).toBeVisible();
	expect(document.querySelector('[data-record-pending][aria-busy="true"]')).not.toBeNull();
	finish({ kind: 'answer', answer });
	const table = await screen.findByRole('table');
	for (const label of [
		'Present',
		'transitstats.ca did not track this',
		'Missing (File size differs from the file list)',
	]) {
		expect(within(table).getAllByRole('cell', { name: label })[0]).toBeVisible();
	}
	for (const reason of ['transitstats.ca received no source data', 'No schedule edition']) {
		expect(within(table).getAllByRole('cell', { name: `Not measured (${reason})` })).toHaveLength(
			2,
		);
	}
	expect(within(table).queryByRole('cell', { name: '0' })).toBeNull();
	expect(screen.getByText('Present', { exact: true })).toBeVisible();
	expect(screen.getByText('3 of 4 days have a gap.')).toBeVisible();
	expect(document.body).not.toHaveTextContent(/table days|clean tables?/iu);
	expect(screen.getByText('transitstats.ca did not track this', { exact: true })).toBeVisible();
	expect(screen.queryByText('Incomplete', { exact: true })).not.toBeInTheDocument();
	expect(screen.getByRole('list', { name: 'Day states' })).not.toHaveTextContent('Unknown');
});

it.each([
	['en', '/status', 'Not measured (transitstats.ca could not read the archived timetable)'],
	['fr', '/fr/status', 'Non mesuré (transitstats.ca n’a pas pu lire l’horaire archivé)'],
] as const)('renders the unreadable schedule archive reason in %s', async (locale, path, label) => {
	const answer: DataHealthAnswer = {
		city: health.city,
		...period,
		cleaning_version: '9',
		days: [
			{
				service_date: period.from,
				cleaning_version: '9',
				status: 'not_measured',
				reason: 'schedule_archive_unreadable',
				tables: { stop_events: { status: 'not_measured' } },
			},
		],
	};
	render(RecordDataHealth, {
		locale,
		url: new URL(path, 'https://transit1.yesid.dev'),
		record: {
			...agencyWaiting(),
			city: answer.city,
			period,
			health: Promise.resolve<EngineResult<DataHealthAnswer>>({ kind: 'answer', answer }),
			methods: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: [] }),
		},
	});
	const table = await screen.findByRole('table');
	const readings = within(table).getAllByRole('cell', { name: label });
	expect(readings).toHaveLength(1);
	for (const reading of readings) expect(reading).toBeVisible();
});

it('keeps all 400 dates and distinguishes the same date in different years', async () => {
	const fixture = health as DataHealthAnswer;
	const kinds = [
		'stop_events',
		'trip_days',
		'scheduled_stop_times',
		'vehicle_positions',
		'feed_polls',
		'alerts',
		'prediction_samples',
		'segment_runs',
	];
	const days = Array.from({ length: 400 }, (_, index) => {
		const sample = defined(fixture.days[index % fixture.days.length]);
		return {
			...sample,
			service_date: new Date(Date.UTC(2026, 9, 13 + index)).toISOString().slice(0, 10),
			tables: Object.fromEntries(
				kinds.map((kind) => [kind, defined(sample.tables[kind] ?? sample.tables.stop_events)]),
			),
		};
	});
	const dates = { from: defined(days[0]).service_date, to: defined(days.at(-1)).service_date };
	render(RecordDataHealth, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/status'),
		record: {
			...agencyWaiting(),
			city: fixture.city,
			period: dates,
			health: { kind: 'answer', answer: { ...fixture, ...dates, days } },
			methods: { kind: 'answer', answer: [] },
		},
	});
	const rendered = await screen.findByRole('table', { name: 'Days in the record' });
	const table = within(rendered);
	expect(table.getAllByRole('columnheader').map((header) => header.textContent)).toEqual(
		days.map(({ service_date }) => recordDate(service_date, 'en')),
	);
	expect(table.getAllByRole('rowheader')).toHaveLength(kinds.length);
	expect(rendered.querySelectorAll('tbody td[aria-label]')).toHaveLength(
		days.length * kinds.length,
	);
	const stops = within(table.getByRole('rowheader', { name: 'Stop arrivals' }).closest('tr')!);
	expect(stops.getAllByRole('cell')).toHaveLength(days.length);
	expect(stops.getAllByRole('cell').at(-1)).toHaveAccessibleName(
		'Not measured (No schedule edition)',
	);
});

it.each([
	[
		'en',
		'65.1%',
		'of scheduled stop arrivals have a reading.',
		'What OC Transpo publishes',
		'OC Transpo does not publish its service alerts as open data. It posts them on its website.',
		'Check the official notices',
		undefined,
	],
	[
		'fr',
		/^65,1\s%$/u,
		'des passages prévus aux arrêts ont un relevé.',
		'Ce que publie OC Transpo',
		'OC Transpo ne publie pas ses avis de service en données ouvertes. Ils sont affichés sur son site Web.',
		'Consulter les avis officiels',
		undefined,
	],
	[
		'fr',
		/^65,1\s%$/u,
		'des passages prévus aux arrêts ont un relevé.',
		'Ce que publient les Transports Exemple',
		'Les Transports Exemple ne publient pas leurs avis de service en données ouvertes. Ils sont affichés sur leur site Web.',
		'Consulter les avis officiels',
		'des Transports Exemple',
	],
] as const)(
	'leads with the agency in %s',
	async (locale, value, sentence, publishes, notCollected, official, operatorOf) => {
		const waiting = agencyWaiting();
		render(RecordDataHealth, {
			locale,
			url: new URL('https://transit1.yesid.dev/status'),
			operator: 'OC Transpo',
			operatorOf,
			subject: 'OC Transpo, Ottawa',
			alerts: { tracked: false, officialUrl: 'https://example.test/alerts' },
			record: {
				...waiting,
				city: 'octranspo',
				period,
				coverage: Promise.resolve<EngineResult<MeasureAnswer>>({
					kind: 'answer',
					answer: {
						form: 'measure',
						measure: 'punctuality',
						state: 'measured',
						state_text: { en: '', fr: '' },
						value: { on_time: 0.8 },
						coverage_note: null,
						evidence: {
							start_date: period.from,
							end_date: period.to,
							days_included: [period.from],
							days_measured: [period.from],
							days_not_measured: [],
							method_version: 'punctuality-v3',
							cleaning_versions: [12],
							query_ms: 1,
							share_observed: 0.651,
							counts: { scheduled: 1000, classified: 651 },
							excluded: {},
						},
					},
				}),
				accessibility: Promise.resolve<EngineResult<RecordMeasure>>({ kind: 'unreachable' }),
				scorecard: {
					...waiting.scorecard,
					vehicle_field_completeness: Promise.resolve<EngineResult<ScorecardAnswer>>({
						kind: 'unreachable',
					}),
				},
				health: Promise.resolve<EngineResult<DataHealthAnswer>>({
					kind: 'answer',
					answer: health as DataHealthAnswer,
				}),
				methods: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: [] }),
			},
		});
		expect(await screen.findByText(value)).toBeVisible();
		expect(screen.getByText(sentence)).toBeVisible();
		expect(screen.getByRole('heading', { name: publishes })).toBeVisible();
		expect(await screen.findByText(notCollected)).toBeVisible();
		expect(screen.getByRole('link', { name: official })).toHaveAttribute(
			'href',
			'https://example.test/alerts',
		);
		// Transit's own files come last, in plain words.
		const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
		expect(headings.indexOf(publishes)).toBeLessThan(
			headings.indexOf(locale === 'fr' ? 'Jours dans le bilan' : 'Days in the record'),
		);
		expect(document.body).not.toHaveTextContent(/feed diagnostics|diagnostic des flux/iu);
		if (operatorOf) {
			// A plural agency takes plural verbs and "leurs" wherever Data health speaks of it.
			expect(document.body).toHaveTextContent('et leurs flux en direct');
			expect(document.body).not.toHaveTextContent(/Exemple ne (le )?publie |et ses flux/u);
		}
	},
);

it('renders operational diagnostics without broken /measure CSV links', async () => {
	const diagnostic: MethodEntry = {
		id: 'blocks',
		family: 'operational_diagnostics',
		family_text: { en: 'Operational diagnostics', fr: 'Diagnostics d’exploitation' },
		method_version: 'blocks-v1',
		since: '2026-12-04',
		minimum_sample: 0,
		csv_columns: {
			en: ['Block', 'Vehicle ID', 'Vehicle number'],
			fr: ['Bloc', 'Identifiant du véhicule', 'Numéro de véhicule'],
		},
		text: {
			en: {
				definition: 'Traces the consecutive scheduled trips in one published service block.',
				unit: 'Trips',
				counts: 'Every scheduled trip linked to the requested block.',
				exclusions: 'Days before block IDs were recorded are marked Not tracked.',
				limits: 'Shows vehicle assignments rather than driver shifts.',
			},
			fr: {
				definition: 'Retrace les trajets prévus consécutifs d’un même bloc de service.',
				unit: 'Trajets',
				counts: 'Chaque trajet prévu lié au bloc demandé.',
				exclusions: 'Les jours antérieurs sont marqués Non suivi.',
				limits: 'Montre les affectations de véhicules plutôt que les conducteurs.',
			},
		},
	};
	render(MethodCatalog, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/metrics'),
		city: 'stm',
		period,
		catalog: Promise.resolve<EngineResult<MethodEntry[]>>({
			kind: 'answer',
			answer: [...catalog, diagnostic],
		}),
	});
	expect(
		await screen.findByRole('heading', { name: 'Blocks and vehicle shifts', level: 3 }),
	).toBeVisible();
	const downloadButtons = screen.getAllByRole('button', { name: 'Download' });
	await fireEvent.click(defined(downloadButtons[0], 'the download button'));
	await screen.findByText('Download the CSV files');
	const fileList = document.querySelector<HTMLElement>('[data-slot="download-files"]')!;
	expect(fileList).not.toBeNull();
	expect(within(fileList).queryByRole('link', { name: 'Blocks and vehicle shifts' })).toBeNull();
	expect(within(fileList).getByText('Blocks and vehicle shifts', { selector: 'p' })).toBeVisible();
});

it.each([
	[
		'en',
		'/status',
		'Example Transit',
		undefined,
		'The files transitstats.ca keeps are present for every day in this period. Example Transit does not publish its service alerts as open data.',
	],
	[
		'fr',
		'/fr/status',
		'Exemple',
		'des Transports Exemple',
		'Les fichiers que transitstats.ca conserve sont présents pour chaque jour de cette période. Les Transports Exemple ne publient pas leurs avis de service en données ouvertes.',
	],
] as const)(
	'explains unpublished alerts in the %s days summary when kept files are complete',
	async (locale, path, operator, operatorOf, expected) => {
		// Every kept file present, so the days summary speaks of the feed the agency leaves out.
		const complete = structuredClone(health) as unknown as DataHealthAnswer;
		for (const day of complete.days)
			for (const table of Object.values(day.tables)) table.status = 'present';
		const waiting = agencyWaiting();
		render(RecordDataHealth, {
			locale,
			url: new URL(path, 'https://transit1.yesid.dev'),
			operator,
			operatorOf,
			subject: operator,
			alerts: { tracked: false, officialUrl: undefined },
			record: {
				...waiting,
				city: 'demo',
				period,
				health: Promise.resolve<EngineResult<DataHealthAnswer>>({
					kind: 'answer',
					answer: complete,
				}),
				methods: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: [] }),
			},
		});
		await vi.waitFor(() => expect(document.body).toHaveTextContent(expected));
	},
);

it('names the missing data card in the app’s words: vehicle, never bus', () => {
	render(RecordDataHealth, {
		locale: 'en',
		url: new URL('https://transit1.yesid.dev/status'),
		operator: 'Example Transit',
		subject: 'Example Transit',
		alerts: { tracked: true, officialUrl: undefined },
		record: {
			...agencyWaiting(),
			city: 'octranspo',
			period,
			missingData: new Promise<never>(() => {}),
			health: new Promise<never>(() => {}),
			methods: new Promise<never>(() => {}),
		},
	});
	expect(
		screen.getByRole('heading', { name: 'Missing data: vehicle silent vs. feed down' }),
	).toBeInTheDocument();
});

it.each([
	['en', 'Method changes', '27 Nov 2026', '27 November 2026'],
	['fr', 'Mises à jour des méthodes', '27 nov. 2026', '27 novembre 2026'],
] as const)(
	'uses short dates in the %s Method changes table',
	async (locale, heading, shortDate, longDate) => {
		const methods: MethodEntry[] = [
			{ ...fixtureDelay, id: 'on_time', family: 'punctuality', since: '2026-11-22' },
			{
				...fixtureDelay,
				id: 'delivery',
				family: 'service_delivery',
				family_text: { en: 'Service delivery', fr: 'Service effectué' },
				since: '2026-11-22',
			},
			{
				...fixtureDelay,
				id: 'blocks',
				family: 'operational_diagnostics',
				family_text: { en: 'Operational diagnostics', fr: 'Diagnostics d’exploitation' },
				since: '2026-11-27',
			},
		];
		render(RecordDataHealth, {
			locale,
			url: new URL(
				locale === 'fr'
					? 'https://transit1.yesid.dev/fr/status'
					: 'https://transit1.yesid.dev/status',
			),
			record: {
				...agencyWaiting(),
				city: 'stm',
				period,
				health: Promise.resolve<EngineResult<DataHealthAnswer>>({
					kind: 'answer',
					answer: health as DataHealthAnswer,
				}),
				methods: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: methods }),
			},
		});
		const tables = await screen.findAllByRole('table', { name: heading });
		expect(tables.length).toBeGreaterThan(0);
		for (const table of tables) {
			const time = table.querySelector('time[datetime="2026-11-27"]');
			expect(time).not.toBeNull();
			expect(time).toHaveTextContent(shortDate);
			expect(time).not.toHaveTextContent(longDate);
		}
	},
);

it.each([
	[
		'en',
		'Example Transit',
		undefined,
		'Not published: Example Transit does not publish it',
		'Example Transit does not publish a vehicle positions feed for these dates.',
	],
	[
		'fr',
		'Société Exemple',
		'de la Société Exemple',
		'Non publié\u00a0: la Société Exemple ne le publie pas',
		'La Société Exemple ne publie pas de flux de positions de véhicules pour ces dates.',
	],
	[
		'fr',
		'Exemple',
		'des Transports Exemple',
		'Non publié\u00a0: les Transports Exemple ne le publient pas',
		'Les Transports Exemple ne publient pas de flux de positions de véhicules pour ces dates.',
	],
] as const)(
	'asks gaps.ts for Data health not-published legend and vehicle positions feed gap (%s, %s)',
	async (locale, operator, operatorOf, legend, gpsSentence) => {
		const untrackedGps: GpsIntegrityAnswer = {
			city: 'demo',
			from: period.from,
			to: period.to,
			cleaning_version: '13',
			method_version: 'gps-integrity-v1',
			state: 'not_tracked',
			bounds: null,
			summary: {
				days_in_range: 4,
				days_measured: 0,
				days_not_measured: 4,
				days_missing: 0,
				total_positions: 0,
				with_coords: 0,
				missing_coords: 0,
				null_island: 0,
				out_of_bounds: 0,
				teleport_jumps: 0,
				flagged_positions: 0,
				flagged_share: null,
				affected_vehicles: 0,
				affected_routes: 0,
			},
			days: [],
			weeks: [],
			examples: [],
			evidence: {
				city: 'demo',
				start_date: period.from,
				end_date: period.to,
				cleaning_version: '13',
				method_version: 'gps-integrity-v1',
				max_plausible_speed_kmh: 130,
				min_jump_metres: 500,
				days_pending: 0,
				query_ms: 1,
			},
		};
		render(RecordDataHealth, {
			locale,
			url: new URL(
				locale === 'fr'
					? 'https://transit1.yesid.dev/fr/status'
					: 'https://transit1.yesid.dev/status',
			),
			operator,
			operatorOf,
			subject: operator,
			alerts: { tracked: false, officialUrl: undefined },
			record: {
				...agencyWaiting(),
				city: 'demo',
				period,
				gpsIntegrity: Promise.resolve<EngineResult<GpsIntegrityAnswer>>({
					kind: 'answer',
					answer: untrackedGps,
				}),
				health: Promise.resolve<EngineResult<DataHealthAnswer>>({
					kind: 'answer',
					answer: health as DataHealthAnswer,
				}),
				methods: Promise.resolve<EngineResult<MethodEntry[]>>({ kind: 'answer', answer: [] }),
			},
		});
		expect(await screen.findByText(legend, { collapseWhitespace: false })).toBeVisible();
		expect(await screen.findByText(gpsSentence, { collapseWhitespace: false })).toBeVisible();
	},
);
