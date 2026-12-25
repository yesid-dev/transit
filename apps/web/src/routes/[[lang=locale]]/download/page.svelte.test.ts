import { render, screen, waitFor, within } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import { downloadLayouts, downloadTables } from '#lib/features/record/downloadTables.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { tableName } from '#lib/features/record/dataHealthText.ts';
import Page from './+page.svelte';
import { defined } from '../../../tests/defined.ts';

const OCTRANSPO = parseCityId('octranspo');
const STM = parseCityId('stm');
const DEMO = parseCityId('demo');

const { language } = vi.hoisted(() => ({ language: { value: 'en' as 'en' | 'fr' } }));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));

const day = '2026-11-20';
const source = 'https://ottawa.ca/licence';
const downloadPath = `https://data.yesid.dev/v2/octranspo/download/${day}`;
const attribution = {
	en: 'Contains information licensed under the Open Government Licence – City of Ottawa.',
	fr: 'Contient de l’information visée par la Licence du gouvernement ouvert – Ville d’Ottawa.',
};
const licence = {
	name: {
		en: 'Open Government Licence, City of Ottawa, v2.0',
		fr: 'Licence du gouvernement ouvert, Ville d’Ottawa, version 2.0',
	},
	checked_on: '2026-11-22',
	attribution,
	url: { en: source, fr: source },
	changes: { en: 'Transit modified the data.', fr: 'Transit a modifié les données.' },
	non_endorsement: { en: 'Transit is independent.', fr: 'Transit est indépendant.' },
	limits: { en: 'Provided as is.', fr: 'Fournies telles quelles.' },
	contact: 'contact@yesid.dev',
};

const cases = [
	['en', '11'],
	['fr', '11'],
	['en', '12'],
	['fr', '12'],
] as const;

it.each(cases)(
	'renders the %s download page for cleaning version %s with a confirmed file and licence',
	async (locale, version) => {
		language.value = locale;
		const city = { city: 'Ottawa', operator: 'OC Transpo' };
		const filename = version === '12' ? 'segment_runs.parquet' : 'stop_events.parquet';
		const file = `${downloadPath}/${filename}?version=${version}`;
		render(Page, {
			props: {
				data: {
					providerId: OCTRANSPO,
					city,
					period: { from: '2026-11-19', to: day, preset: null },
					window: { from: '2026-11-19', to: day },
					methods: null,
					listing: Promise.resolve({
						kind: 'answer' as const,
						unavailable: false,
						busy: false,
						listings: [
							{
								city: OCTRANSPO,
								service_date: day,
								cleaning_version: version,
								status: 'complete' as const,
								files: [{ name: filename, byte_size: 4800000, sha256: '1'.repeat(64), url: file }],
								readme_url: `${downloadPath}/README.txt?version=${version}`,
								alerts_not_tracked: true,
								licence,
							},
							{
								city: OCTRANSPO,
								service_date: '2026-11-19',
								cleaning_version: version,
								status: 'missing' as const,
								files: [],
								readme_url: null,
								alerts_not_tracked: true,
								licence,
							},
						],
					}),
				},
			},
		});
		const key = version === '12' ? 'segment_runs' : 'stop_events';
		const chosen = downloadLayouts[key];
		// The card shell is already present while the file listing is pending.
		await screen.findByRole('link', { name: attribution[locale] });
		// Download names each table as Data health does.
		const card = await screen.findByRole('article', { name: tableName(key, locale) });
		const trigger = within(card).getByRole('button', {
			name: locale === 'en' ? 'See the layout and files' : 'Voir la structure et les fichiers',
		});
		expect(trigger).toHaveAttribute('aria-expanded', 'false');
		const content = document.getElementById(trigger.getAttribute('aria-controls')!);
		expect(content).toHaveTextContent(defined(chosen.columns[0]));
		expect(content).toHaveAttribute('hidden', 'until-found');
		trigger.click();
		expect(await screen.findByRole('link', { name: new RegExp(filename) })).toHaveAttribute(
			'href',
			file,
		);
		expect(trigger).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getByRole('link', { name: attribution[locale] })).toHaveAttribute('href', source);
		expect(
			screen.getByText(locale === 'en' ? '22 November 2026' : '22 novembre 2026'),
		).toHaveAttribute('datetime', licence.checked_on);
		expect(screen.queryByRole('combobox')).toBeNull();
		expect(
			screen
				.getAllByText(locale === 'en' ? /4\.8 MB/ : /4,8\sMo/)
				.every((node) => node.checkVisibility()),
		).toBe(true);
		expect(screen.queryByRole('link', { name: /19 Nov|19 nov/ })).toBeNull();
		expect(
			within(card).getByRole('list', {
				name: locale === 'en' ? 'Dates without files' : 'Dates sans fichier',
			}),
		).toHaveTextContent(locale === 'en' ? /19 Nov.*Missing/i : /19 nov.*Manquant/i);
		expect(card.querySelector('[data-record-state="not_measured"]')).toBeVisible();
		// The licence asks to say what changed: once, in plain words, above the tables.
		const changes = document.querySelector('[data-slot="source-changes"]')!;
		expect(changes).toHaveTextContent(
			locale === 'en'
				? /transitstats\.ca cleaned and joined the agency’s files: .*The data was modified and is unofficial\./
				: /transitstats\.ca a nettoyé et joint les fichiers de la société de transport\s: .*Les données ont été modifiées et sont non officielles\./,
		);
		expect(changes.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		// The licence and the cleaning version are not repeated on each table's card.
		expect(card).not.toHaveTextContent(/CC BY|Cleaning|Nettoyage|v1[12]/);
		expect(
			screen.getByText(
				locale === 'en'
					? 'transitstats.ca has no record of notices for some or all of these dates.'
					: 'Les archives de transitstats.ca ne contiennent pas les avis de certaines de ces dates ou de toutes ces dates.',
			),
		).toBeInTheDocument();
		// Data health's words for the same things; the file names stay in the files.
		expect(document.body).not.toHaveTextContent(
			/\bagence\b|version du nettoyage|tables? nettoyées?|clean tables?|cleaning version|Trip days|Feed polls|Prediction samples|Segment runs/iu,
		);
		if (version === '12') {
			const description = await screen.findByText(downloadTables.segment_runs[locale]);
			expect(description).toBeVisible();
			expect(description).not.toHaveTextContent(/\b(?:seconds|secondes)\b/i);
		} else {
			expect(screen.queryByText('segment_runs')).toBeNull();
		}
	},
);

it.each([
	['en', 0, 'files cover these dates: 8 tables, one file for each of the 7 days.'],
	['fr', 0, 'fichiers couvrent ces dates : 8 tables, un fichier par jour sur 7 jours.'],
	['en', 3, 'files cover these dates; 3 are missing, see the cards.'],
	['fr', 3, 'fichiers couvrent ces dates ; il en manque 3, consultez les fiches.'],
] as const)('describes the %s grid with %i missing files', async (locale, missing, sentence) => {
	language.value = locale;
	const dates = [
		'2026-11-14',
		'2026-11-15',
		'2026-11-16',
		'2026-11-17',
		'2026-11-18',
		'2026-11-19',
		day,
	];
	const period = { from: defined(dates[0]), to: day, preset: null };
	const { container } = render(Page, {
		props: {
			data: {
				providerId: STM,
				city: null,
				period,
				window: { from: period.from, to: period.to },
				methods: null,
				listing: Promise.resolve({
					kind: 'answer' as const,
					unavailable: false,
					busy: false,
					listings: dates.map((date, i) => ({
						city: STM,
						service_date: date,
						cleaning_version: '12',
						status: 'complete' as const,
						files: Object.keys(downloadLayouts)
							.slice(i === 0 ? missing : 0)
							.map((table) => ({
								name: table + '.parquet',
								byte_size: 4800000,
								sha256: '1'.repeat(64),
								url: `https://data.yesid.dev/v2/stm/download/${date}/${table}.parquet?version=12`,
							})),
						readme_url: null,
						alerts_not_tracked: false,
						licence,
					})),
				}),
			},
		},
	});
	expect(await screen.findByText(sentence)).toBeVisible();
	expect(container.querySelector('[data-slot="screen-answer"]')).toHaveTextContent(
		String(56 - missing),
	);
	expect(container.querySelectorAll('article [data-record-state]')).toHaveLength(missing);
});

it.each([
	['en', 'Waiting for a turn. This card asks again in a few seconds.'],
	['fr', 'En attente. Cette carte redemande dans quelques secondes.'],
] as const)(
	'uses the shared pending line for a busy download answer in %s',
	async (locale, pending) => {
		language.value = locale;
		const { container } = render(Page, {
			props: {
				data: {
					providerId: OCTRANSPO,
					city: { city: 'Ottawa', operator: 'OC Transpo' },
					period: { from: day, to: day, preset: null },
					window: { from: day, to: day },
					methods: null,
					listing: Promise.resolve({
						kind: 'busy' as const,
						unavailable: true,
						busy: true,
						listings: [],
					}),
				},
			},
		});
		expect(await screen.findByText(pending)).toBeVisible();
		expect(container.querySelector('[data-slot="screen-answer"]')).toHaveTextContent(pending);
		expect(container.querySelector('[data-slot="answer-lead"]')).toBeNull();
	},
);

it.each([
	[
		'en',
		0,
		false,
		'files cover these dates: 8 tables, one file for each of the 14 days.',
		'Download 112 file addresses (.txt)',
	],
	[
		'fr',
		0,
		false,
		'fichiers couvrent ces dates : 8 tables, un fichier par jour sur 14 jours.',
		'Télécharger les 112 adresses (.txt)',
	],
	[
		'en',
		2,
		false,
		'files cover these dates; 2 are missing, see the cards.',
		'Download 110 file addresses (.txt)',
	],
	[
		'fr',
		2,
		false,
		'fichiers couvrent ces dates ; il en manque 2, consultez les fiches.',
		'Télécharger les 110 adresses (.txt)',
	],
	[
		'en',
		0,
		true,
		'files are confirmed for the dates shown. Some dates could not be checked.',
		'Download 112 file addresses (.txt)',
	],
	[
		'fr',
		0,
		true,
		'fichiers sont confirmés pour les dates affichées. Certaines dates n’ont pas pu être vérifiées.',
		'Télécharger les 112 adresses (.txt)',
	],
] as const)(
	'lists all days in a multi-week selection without 7-day pagination in %s (missing=%i, unavailable=%s)',
	async (locale, missing, unavailable, sentence, linkLabel) => {
		language.value = locale;
		const dates = Array.from(
			{ length: 14 },
			(_, i) => `2026-11-${String(14 + i).padStart(2, '0')}`,
		);
		render(Page, {
			props: {
				data: {
					providerId: STM,
					city: { city: 'Montréal', operator: 'STM' },
					period: { from: defined(dates[0]), to: defined(dates.at(-1)), preset: null },
					window: { from: defined(dates[0]), to: defined(dates.at(-1)) },
					methods: null,
					listing: Promise.resolve({
						kind: 'answer' as const,
						unavailable,
						busy: false,
						listings: dates.map((date, i) => ({
							city: STM,
							service_date: date,
							cleaning_version: '12',
							status: 'complete' as const,
							files: Object.keys(downloadLayouts)
								.slice(i === 0 ? missing : 0)
								.map((table) => ({
									name: table + '.parquet',
									byte_size: 4800000,
									sha256: '1'.repeat(64),
									url: `https://data.yesid.dev/v2/stm/download/${date}/${table}.parquet?version=12`,
								})),
							readme_url: null,
							alerts_not_tracked: false,
							licence,
						})),
					}),
				},
			},
		});
		expect(await screen.findByText(sentence)).toBeVisible();
		expect(screen.getByRole('link', { name: linkLabel })).toBeVisible();
		expect(screen.queryByRole('link', { name: /Earlier dates|Dates précédentes/ })).toBeNull();
	},
);

it('waits for its turn, never says unavailable, when the method list is busy', async () => {
	language.value = 'en';
	const listing = {
		kind: 'answer' as const,
		unavailable: false,
		busy: false,
		listings: [
			{
				city: STM,
				service_date: day,
				cleaning_version: '12',
				status: 'complete' as const,
				files: [],
				readme_url: null,
				alerts_not_tracked: false,
				licence,
			},
		],
	};
	const page = (methods: { kind: 'busy' } | { kind: 'unreachable' }) =>
		render(Page, {
			props: {
				data: {
					providerId: STM,
					city: null,
					period: { from: day, to: day, preset: null },
					window: { from: day, to: day },
					methods: Promise.resolve(methods),
					listing: Promise.resolve(listing),
				},
			},
		});
	const busy = page({ kind: 'busy' });
	await screen.findByRole('link', { name: attribution.en });
	await waitFor(() => expect(busy.container.querySelector('[data-record-busy]')).not.toBeNull());
	expect(busy.container.textContent).not.toMatch(/temporarily unavailable/);
	busy.unmount();
	const unreachable = page({ kind: 'unreachable' });
	await waitFor(() =>
		expect(unreachable.container.textContent).toMatch(/The record is temporarily unavailable\./),
	);
	expect(unreachable.container.querySelector('[data-record-busy]')).toBeNull();
});

it('renders the DuckLake archive coverage summary from the openDataCatalog answer', async () => {
	language.value = 'en';
	const view = render(Page, {
		props: {
			data: {
				providerId: DEMO,
				city: { city: 'Demo', operator: 'Demo Transit' },
				period: { from: '2026-12-05', to: '2026-12-06', preset: null },
				window: { from: '2026-12-05', to: '2026-12-06' },
				methods: null,
				openDataCatalog: Promise.resolve({
					kind: 'answer' as const,
					answer: {
						format_version: 1,
						generated_at_utc: '2026-12-07T16:27:50.440492+00:00',
						cleaning_version: '13',
						builder_git_commit: 'e0b68a9004cab6c2188206cb51d1f6ad3304ccc0',
						ducklake: {
							url: 'https://data.yesid.dev/v2/open-data/catalog.ducklake',
							snapshot_url:
								'https://data.yesid.dev/v2/open-data/snapshots/transit-d7726492dbb513ce.ducklake',
							sha256: 'd'.repeat(64),
							byte_size: 6_565_888,
							duckdb_min_version: '1.3.0',
							attach_sql: 'SELECT 1;',
						},
						files_base_url: 'https://data.yesid.dev/v2/open-data/files/',
						live_api: {
							snapshot_url_template: 'https://data.yesid.dev/v2/{city}/live',
							trips_url_template: 'https://data.yesid.dev/v2/{city}/live-trips?stop={stop_id}',
							arrivals_url_template:
								'https://data.yesid.dev/v2/{city}/live-arrivals?stops={stop_ids}&limit=10',
						},
						summary: { providers: 1, days: 2, files: 16, total_bytes: 4_800_000 },
						providers: [
							{
								id: DEMO,
								name: 'Demo Transit',
								timezone: 'America/Toronto',
								labels: {
									en: { city: 'Demo', operator: 'Demo Transit' },
									fr: { city: 'Demo', operator: 'Demo Transit' },
								},
								record_from: '2026-12-05',
								record_through: '2026-12-06',
								days_measured: 2,
								latest_source_date: null,
								alerts_tracked: true,
								total_bytes: 4_800_000,
								total_rows: 100_000,
								licence: null,
								days: [],
							},
						],
						tables: [],
						starter_queries: [],
					},
				}),
				listing: Promise.resolve({
					kind: 'answer' as const,
					unavailable: false,
					busy: false,
					listings: [
						{
							city: DEMO,
							service_date: '2026-12-06',
							cleaning_version: '13',
							status: 'complete' as const,
							files: [],
							readme_url: null,
							alerts_not_tracked: false,
							licence,
						},
					],
				}),
			},
		},
	});
	await waitFor(() =>
		expect(view.container.textContent).toMatch(/Catalog covers 2 days .*4\.8 MB/),
	);
});

it.each(['en', 'fr'] as const)(
	'renders the transparent no-redistribution view in %s when a network has no published licence',
	(locale) => {
		language.value = locale;
		const { container } = render(Page, {
			props: {
				data: {
					providerId: parseCityId('sudbury'),
					city: {
						city: locale === 'fr' ? 'Grand Sudbury' : 'Greater Sudbury',
						operator: 'GOVA',
					},
					period: { from: '2026-12-19', to: '2026-12-25', preset: null },
					window: { from: '2026-12-19', to: '2026-12-25' },
					redistributionAllowed: false,
					listing: null,
					openDataCatalog: null,
					methods: null,
				},
			},
		});

		expect(
			screen.getByText(
				locale === 'en'
					? 'Daily data files are not redistributed for this network yet.'
					: 'Les fichiers quotidiens de ce réseau ne sont pas redistribués pour l’instant.',
			),
		).toBeVisible();
		const notice = container.querySelector('[data-slot="no-redistribution-notice"]');
		expect(notice).not.toBeNull();
		expect(notice).toHaveTextContent(
			locale === 'en'
				? /transitstats\.ca reads GOVA’s publicly reachable GTFS and GTFS-Realtime feeds.*claims no open-data licence or endorsement from GOVA\./
				: /transitstats\.ca lit les flux GTFS et GTFS-Realtime accessibles publiquement de GOVA.*ne revendique aucune licence ouverte ni approbation de GOVA\./,
		);
		expect(screen.getByRole('link', { name: 'contact@yesid.dev' })).toHaveAttribute(
			'href',
			'mailto:contact@yesid.dev',
		);
		expect(
			screen.getByRole('link', { name: locale === 'en' ? 'How we measure' : 'Comment on mesure' }),
		).toBeVisible();
		expect(
			screen.getByRole('link', { name: locale === 'en' ? 'Data health' : 'Santé des données' }),
		).toBeVisible();
		expect(
			screen.getByRole('link', { name: locale === 'en' ? 'Roadmap' : 'Feuille de route' }),
		).toBeVisible();
		// Never renders daily Parquet download cards, SQL Explorer, or DuckLake attach commands.
		expect(container.querySelector('#daily-files')).toBeNull();
		expect(container.querySelector('#reading-files')).toBeNull();
		expect(container.querySelector('#sql-explorer')).toBeNull();
		expect(container.querySelector('#ducklake')).toBeNull();
		expect(document.body).not.toHaveTextContent(
			/\bagence\b|version du nettoyage|tables? nettoyées?|clean tables?|cleaning version|\u2014/iu,
		);
	},
);
