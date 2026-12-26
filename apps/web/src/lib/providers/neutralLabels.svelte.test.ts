import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
	NAV_ITEMS,
	NEUTRAL_NAV_LABELS,
	mainLandmarkLabel,
	navItemLabel,
	visibleNav,
} from '#lib/content/nav.ts';
import NavPill from '#lib/components/shell/__fixtures__/NavPillHarness.svelte';
import { parseCityId } from '#lib/engine/cityId.ts';
import { recordPeekReading } from '#lib/features/map/recordMap.ts';
import { METRICS } from '#lib/features/metrics/metrics.content.ts';
import Rankings from '#lib/features/rankings/Rankings.svelte';
import {
	neutralRankingCardTitle,
	rankingKinds,
	rankingLists,
	rankingMeasures,
	rankingTitle,
	reporting,
} from '#lib/features/rankings/rankingSelection.ts';
import { methodCopy } from '#lib/features/record/methodCatalog.copy.ts';
import { ROADMAP_ENTRIES } from '#lib/features/roadmap/roadmap.copy.ts';
import { navPillCopy } from '#lib/i18n/messages.ts';
import { sitePages } from '#lib/search/sitePages.ts';
import { resolveRouteSeo } from '#lib/seo/routeSeo.ts';
import type { RankingsRecord, RecordMeasure } from '#lib/server/engine.ts';
import { NEUTRAL_LABEL_PROVIDERS, usesNeutralLabels } from './neutralLabels.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://transit.yesid.dev/rankings?provider=sto'), data: {}, state: {} },
}));

/**
 * Words and phrases that must never appear on any ranking surface when STO or RTL is selected.
 */
const BANNED_RANKING_WORDS =
	/\b(?:worst|worse|pire|pires|récidivistes?|repeat-offender|weak stops|do worst)\b|fail most often|least reliable|moins fiable|moins bien que/iu;

const NEUTRAL_PROVIDERS = ['sto', 'rtl'] as const;
const STANDARD_PROVIDERS = ['stm', 'octranspo'] as const;
const LOCALES = ['en', 'fr'] as const;

const IDENTITIES = {
	sto: { id: 'sto', shortName: 'STO', city: 'Gatineau' },
	rtl: { id: 'rtl', shortName: 'RTL', city: 'Longueuil' },
	stm: { id: 'stm', shortName: 'STM', city: 'Montréal' },
	octranspo: { id: 'octranspo', shortName: 'OC Transpo', city: 'Ottawa' },
} as const;

function sampleRankingRecord(
	kind: (typeof rankingKinds)[number],
	measure: (typeof rankingMeasures)[(typeof rankingKinds)[number]][number],
	rowsCount = 2,
	rankedCount = 25,
): RankingsRecord {
	const isReporting = measure === reporting;
	const rowValue = measure === 'on_time' ? 0.45 : isReporting ? 24.4 : 0.48;
	return {
		form: 'ranking',
		kind,
		measure,
		class: kind === 'line' ? 'all' : null,
		available_classes: kind === 'line' ? ['3:frequent', '3:regular'] : [],
		ranked_count: rankedCount,
		rows: Array.from({ length: rowsCount }, (_, index) => ({
			id: kind === 'stop' ? `S${index + 1}` : kind === 'vehicle' ? `V${index + 1}` : `${index + 1}`,
			rank: index + 1,
			value: rowValue,
			classes: kind === 'line' ? ['3:regular'] : [],
			...(kind === 'departure' ? { line: '24', direction: 0, departure: '07:15:00' } : {}),
			sample: isReporting ? 20.5 : 100,
			counts: (isReporting
				? { reporting_gaps: 5, silent_hours: 0.1 }
				: { early: 4, late: 48, on_time: 48, classified: 100, observed_trips: 12 }) as Record<
				string,
				number | null
			>,
			range: {
				method: isReporting ? 'vehicle_reporting_uncertainty_unknown' : 'wilson_95',
				lower: isReporting ? null : measure === 'on_time' ? 0.35 : 0.38,
				upper: isReporting ? null : measure === 'on_time' ? 0.55 : 0.58,
			},
			...(isReporting ? {} : { ranking_bound: 0.55 }),
		})),
		excluded: [],
		coverage_note: null,
		range_notes: { wilson_95: { en: '95% Wilson interval.', fr: 'Intervalle de Wilson à 95 %.' } },
		info: [
			{
				minimum_sample: 30,
				text: {
					en: { definition: 'Calculated from the observed service.' },
					fr: { definition: 'Calculé à partir du service observé.' },
				},
			},
		],
		evidence: {
			start_date: '2026-11-12',
			end_date: '2026-11-18',
			days_included: ['2026-11-12'],
			days_measured: ['2026-11-12'],
			days_not_measured: [],
			method_version: 'v1',
			cleaning_versions: [12],
			query_ms: 4,
		},
	};
}

function sampleReference(measure: string): RecordMeasure {
	const value = measure === 'on_time' ? 0.8 : 0.15;
	return {
		form: 'measure',
		state: 'measured',
		state_text: { en: 'Measured', fr: 'Mesuré' },
		value: { [measure]: value },
		coverage_note: null,
		evidence: {
			start_date: '2026-11-12',
			end_date: '2026-11-18',
			days_included: ['2026-11-12'],
			days_measured: ['2026-11-12'],
			days_not_measured: [],
			method_version: 'v1',
			cleaning_versions: [12],
			query_ms: 2,
			counts: { classified: 250 },
			share_observed: 0.8,
		},
	};
}

describe('neutral ranking label policy', () => {
	it('follows the declarations, today STO and RTL, and leaves other networks standard', () => {
		const directory = resolve(process.cwd(), '../db/config/providers');
		const declared = readdirSync(directory)
			.filter((name) => name.endsWith('.yaml'))
			.map((name) => parse(readFileSync(resolve(directory, name), 'utf8')))
			.filter(({ licence }) => licence?.neutral_wording_required === true)
			.map(({ id }) => id)
			.sort();
		expect(declared).toEqual(['rtl', 'sto']);
		expect([...NEUTRAL_LABEL_PROVIDERS]).toEqual(declared);
		for (const id of NEUTRAL_PROVIDERS) expect(usesNeutralLabels(id)).toBe(true);
		for (const id of [...STANDARD_PROVIDERS, 'rtc', '', null, undefined]) {
			expect(usesNeutralLabels(id)).toBe(false);
		}
	});
});

describe('no banned words appear for STO or RTL across any ranking surface', () => {
	for (const providerId of NEUTRAL_PROVIDERS) {
		for (const locale of LOCALES) {
			it(`${providerId} (${locale}): nav, footer, landmark, search results and share cards contain no banned words`, () => {
				for (const item of NAV_ITEMS) {
					expect(navItemLabel(item, providerId)[locale]).not.toMatch(BANNED_RANKING_WORDS);
				}
				for (const item of visibleNav({ alerts: true, providerId })) {
					expect(item.label[locale]).not.toMatch(BANNED_RANKING_WORDS);
				}
				expect(mainLandmarkLabel('/rankings', providerId)?.[locale] ?? '').not.toMatch(
					BANNED_RANKING_WORDS,
				);
				const pages = sitePages({ alerts: true, providerId });
				for (const entry of pages) {
					expect(entry.label[locale]).not.toMatch(BANNED_RANKING_WORDS);
				}
				// No heading stands above these two, so the name itself says it is a ranking.
				const says = locale === 'fr' ? /^Classement des / : / rankings$/;
				expect(mainLandmarkLabel('/rankings', providerId)?.[locale]).toMatch(says);
				for (const entry of pages.filter(({ href }) => href.startsWith('/rankings'))) {
					expect(entry.label[locale]).toMatch(says);
				}

				expect(neutralRankingCardTitle[locale]).not.toMatch(BANNED_RANKING_WORDS);
				for (const kind of rankingKinds) {
					for (const measure of rankingMeasures[kind]) {
						const title = rankingTitle(kind, measure, locale, providerId);
						expect(title.trim().length, `${kind}/${measure}`).toBeGreaterThan(0);
						expect(title, `${kind}/${measure}`).not.toMatch(BANNED_RANKING_WORDS);

						const seo = resolveRouteSeo(
							`/rankings?provider=${providerId}&kind=${kind}&measure=${measure}`,
							locale,
							IDENTITIES[providerId],
						);
						expect(seo.title, `seo.title ${kind}/${measure}`).toBe(title);
						expect(seo.title).not.toMatch(BANNED_RANKING_WORDS);
						expect(seo.description).not.toMatch(BANNED_RANKING_WORDS);
						expect(seo.imageAlt).not.toMatch(BANNED_RANKING_WORDS);
						expect(seo.imagePath).toMatch(
							new RegExp(`^/og/pages/rankings-neutral\\.${locale}\\.png\\?v=[a-f0-9]{16}$`),
						);
					}
				}
			});

			it(`${providerId} (${locale}): Record map foot bar, roadmap, method catalog and archived metrics contain no banned words`, () => {
				for (const layer of ['stops', 'waits', 'speed', 'clear-run'] as const) {
					for (const compact of [false, true]) {
						expect(recordPeekReading(layer, '57.1%', locale, compact, true)).not.toMatch(
							BANNED_RANKING_WORDS,
						);
					}
				}
				expect(recordPeekReading('stops', '48,0\u00a0%', 'fr', false, true)).toBe(
					'Plus forte part en retard en vue\u00a0: 48,0\u00a0%',
				);
				expect(recordPeekReading('clear-run', '4,6 min', 'fr', false, true)).toBe(
					'Plus grand temps perdu en vue\u00a0: 4,6 min',
				);

				for (const entry of ROADMAP_ENTRIES) {
					expect(entry.description[locale]).not.toMatch(BANNED_RANKING_WORDS);
				}

				expect(methodCopy[locale].range.dataUsers.ordering).not.toMatch(BANNED_RANKING_WORDS);

				for (const metric of METRICS) {
					const fields = [
						metric.name[locale],
						metric.oneLiner[locale],
						metric.definition[locale],
						metric.math[locale],
						metric.notReally[locale],
						...metric.caveats[locale],
					];
					for (const text of fields) {
						expect(text, `archive metric ${metric.key}`).not.toMatch(BANNED_RANKING_WORDS);
					}
				}
			});

			it(`${providerId} (${locale}): rendered NavPill menu shows neutral ranking links`, async () => {
				const view = render(NavPill, { props: { locale, providerId } });
				await fireEvent.click(view.getByRole('button', { name: navPillCopy[locale].openMenu }));
				const dialog = view.getByRole('dialog');
				const text = dialog.textContent ?? '';
				expect(text).not.toMatch(BANNED_RANKING_WORDS);
				// Short on screen under the menu's rankings heading, the full name for a screen reader.
				expect(
					within(dialog).getByRole('link', { name: NEUTRAL_NAV_LABELS.hotspots![locale] }),
				).toHaveTextContent(locale === 'fr' ? /^Lignes et arrêts$/ : /^Line and stop rankings$/);
				expect(
					within(dialog).getByRole('link', { name: NEUTRAL_NAV_LABELS.repeatOffenders![locale] }),
				).toHaveTextContent(
					locale === 'fr' ? /^Trajets et véhicules$/ : /^Trip and vehicle rankings$/,
				);
				view.unmount();
			});

			it(`${providerId} (${locale}): rendered Rankings page shows factual titles and zero banned words`, async () => {
				const cases = [
					['line', 'on_time'],
					['line', 'late'],
					['stop', 'on_time'],
					['stop', 'median_delay'],
					['departure', 'on_time'],
					['vehicle', reporting],
				] as const;
				for (const [kind, measure] of cases) {
					const answer = sampleRankingRecord(kind, measure, 2, 25);
					const ref = measure === reporting ? null : sampleReference(measure);
					const view = render(Rankings, {
						props: {
							locale,
							operator: IDENTITIES[providerId].shortName,
							url: new URL(
								`https://transit.yesid.dev/rankings?provider=${providerId}&kind=${kind}&measure=${measure}`,
							),
							record: {
								selection: { kind, measure, serviceClass: null },
								period: { preset: '7-days', from: '2026-11-12', to: '2026-11-18' },
								city: parseCityId(providerId),
								notTracked: false,
								answer: Promise.resolve({
									kind: 'answer' as const,
									answer,
									identities: { stops: { S1: { name: 'Stop 1', code: '1001' } }, headsigns: {} },
								}),
								reference: ref ? Promise.resolve({ kind: 'answer' as const, answer: ref }) : null,
							},
						},
					});
					const expectedTitle = rankingTitle(kind, measure, locale, providerId);
					await waitFor(() => {
						expect(view.getByRole('heading', { level: 1 })).toHaveTextContent(expectedTitle);
						expect(view.container.querySelector('#ranking table')).not.toBeNull();
					});
					expect(
						view.container.textContent ?? '',
						`${providerId}/${locale}/${kind}/${measure}`,
					).not.toMatch(BANNED_RANKING_WORDS);
					// Every sample row lies on one side of the network, so the list says so once, by the figure.
					if (measure !== reporting) {
						const side =
							measure === 'on_time'
								? { en: 'a lower figure', fr: 'une valeur plus basse' }
								: { en: 'a higher figure', fr: 'une valeur plus élevée' };
						expect(view.container).toHaveTextContent(
							locale === 'fr'
								? `Chaque entrée de cette liste a ${side.fr} que celle du réseau dans son ensemble.`
								: `Every entry in this list has ${side.en} than the network as a whole.`,
						);
					}
					view.unmount();
				}
			});
		}
	}
});

describe('other networks keep their existing labels', () => {
	for (const providerId of STANDARD_PROVIDERS) {
		it(`${providerId} keeps standard nav, ranking titles, share card, map peek and method wording`, async () => {
			expect(
				visibleNav({ alerts: true, providerId }).find((i) => i.key === 'hotspots')?.label,
			).toEqual({
				en: 'Worst lines and stops',
				fr: 'Pires lignes et arrêts',
			});
			expect(
				visibleNav({ alerts: true, providerId }).find((i) => i.key === 'repeatOffenders')?.label,
			).toEqual({
				en: 'Worst trips and vehicles',
				fr: 'Pires trajets et véhicules',
			});
			expect(mainLandmarkLabel('/rankings', providerId)).toEqual({
				en: 'Worst lines and stops',
				fr: 'Pires lignes et arrêts',
			});

			for (const locale of LOCALES) {
				for (const kind of rankingKinds) {
					for (const measure of rankingMeasures[kind]) {
						expect(rankingTitle(kind, measure, locale, providerId)).toBe(
							rankingLists[kind].title[locale],
						);
					}
				}
				const seo = resolveRouteSeo(
					`/rankings?provider=${providerId}`,
					locale,
					IDENTITIES[providerId],
				);
				expect(seo.title).toBe(rankingLists.line.title[locale]);
				expect(seo.imageAlt).toBe(rankingLists.line.title[locale]);
				expect(seo.imagePath).toMatch(
					new RegExp(`^/og/pages/rankings\\.${locale}\\.png\\?v=[a-f0-9]{16}$`),
				);
			}

			expect(recordPeekReading('stops', '57.1%', 'en', false, false)).toBe(
				'Worst stop in view: 57.1% late',
			);
			expect(recordPeekReading('stops', '57,1\u00a0%', 'fr', false, false)).toBe(
				'Pire arrêt en vue\u00a0: 57,1\u00a0% en retard',
			);

			const view = render(Rankings, {
				props: {
					locale: 'en',
					operator: IDENTITIES[providerId].shortName,
					url: new URL(`https://transit.yesid.dev/rankings?provider=${providerId}`),
					record: {
						selection: { kind: 'line', measure: 'on_time', serviceClass: null },
						period: { preset: '7-days', from: '2026-11-12', to: '2026-11-18' },
						city: parseCityId(providerId),
						notTracked: false,
						answer: Promise.resolve({
							kind: 'answer' as const,
							answer: sampleRankingRecord('line', 'on_time', 2, 25),
							identities: { stops: {}, headsigns: {} },
						}),
						reference: Promise.resolve({
							kind: 'answer' as const,
							answer: sampleReference('on_time'),
						}),
					},
				},
			});
			await waitFor(() => {
				expect(view.getByRole('heading', { level: 1 })).toHaveTextContent('Worst lines');
				expect(view.container.textContent).toContain('Showing 2 of the 2 worst');
				expect(view.container.textContent).toContain('did worse than the network as a whole.');
			});
			view.unmount();
		});
	}
});
