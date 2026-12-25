import { fireEvent, render, within } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import {
	FeedValidationReportSchema,
	type FeedValidationReport,
} from '#lib/schemas/feed_validation.ts';
import RecordDataHealth from '../record/RecordDataHealth.svelte';
import FeedValidationCard from './FeedValidationCard.svelte';
import { feedValidationPayload } from './feedValidation.fixture.ts';
import { defined } from '../../../tests/defined.ts';

type Payload = ReturnType<typeof feedValidationPayload>;

/** The audit as the page receives it, after an optional change to what the engine sent. */
function report(change?: (payload: Payload) => void): FeedValidationReport {
	const payload = feedValidationPayload();
	change?.(payload);
	return FeedValidationReportSchema.parse(payload);
}
const draw = (validation: FeedValidationReport | null, locale: 'en' | 'fr' = 'en') =>
	render(FeedValidationCard, {
		props: {
			validation,
			locale,
			timeZone: 'America/Toronto',
			agency: { name: 'Example Transit' },
		},
	});
const part = (container: HTMLElement, name: 'schedule' | 'realtime') =>
	container.querySelector<HTMLElement>(`[data-audit="${name}"]`)!;

describe('FeedValidationCard', () => {
	it('draws nothing for a city without an audit, or while the audit is on its way', () => {
		expect(draw(null).container.querySelector('*')).toBeNull();
		const pending = render(FeedValidationCard, {
			props: { validation: new Promise<null>(() => {}), locale: 'en' },
		});
		expect(pending.container.querySelector('*')).toBeNull();
	});

	it('draws a streamed audit once it arrives', async () => {
		const view = render(FeedValidationCard, {
			props: { validation: Promise.resolve(report()), locale: 'en' },
		});
		expect(
			await view.findByRole('heading', { level: 2, name: 'Feed specification audit' }),
		).toBeVisible();
	});

	it('sets the audit apart from service and shows both checks with their counts', () => {
		const { container, getByRole } = draw(report());
		expect(getByRole('heading', { level: 2 })).toHaveTextContent('Feed specification audit');
		expect(container).toHaveTextContent(
			'This is about file format, not about whether vehicles ran on time.',
		);
		expect(container.querySelector('time[datetime="2026-12-05"]')).not.toBeNull();
		const card = container.querySelector('[data-slot="card"]')!;
		expect(card).toHaveAttribute('data-interactive', 'true');

		const schedule = part(container, 'schedule');
		expect(within(schedule).getByRole('heading', { level: 3 }).textContent?.trim()).toBe(
			'Timetable',
		);
		const validator = within(schedule).getByRole('link', {
			name: 'MobilityData GTFS Schedule Validator (opens in a new tab)',
		});
		expect(validator).toHaveAttribute('href', 'https://github.com/MobilityData/gtfs-validator');
		expect(validator).toHaveAttribute('target', '_blank');
		expect(validator).toHaveAttribute('rel', 'noopener noreferrer');
		expect(schedule).not.toHaveTextContent('version');
		expect(schedule).not.toHaveTextContent('7.1.0');
		expect(schedule.querySelector('time[datetime="2026-12-01"]')).not.toBeNull();
		expect(schedule.querySelector('[data-count="ERROR"]')).toHaveTextContent('21');
		expect(schedule.querySelector('[data-count="WARNING"]')).toHaveTextContent('1,449');
		expect(schedule.querySelector('[data-count="INFO"]')).toHaveTextContent('2');
		expect(schedule).toHaveTextContent('in 2 rules');
		expect(schedule).toHaveTextContent('in 1 rule');
		expect(schedule.querySelector('[data-slot="feed-audit-clean"]')).toBeNull();
		expect(schedule.querySelector('[data-slot="feed-audit-system-errors"]')).toBeNull();
		// One published file needs no note about combined files.
		expect(schedule).not.toHaveTextContent('Combined from');

		const realtime = part(container, 'realtime');
		expect(within(realtime).getByRole('heading', { level: 3 }).textContent?.trim()).toBe(
			'Live feeds',
		);
		expect(realtime.querySelector('[data-count="ERROR"]')).toHaveTextContent('12');
		expect(realtime.querySelector('[data-count="WARNING"]')).toHaveTextContent('2');
		expect(realtime.querySelector('[data-count="INFO"]')).toBeNull();
		const feeds = [
			...realtime.querySelectorAll<HTMLElement>('[data-slot="feed-audit-endpoints"] > li'),
		];
		expect(feeds.map((feed) => feed.dataset.state)).toEqual(['ok', 'ok', 'unavailable']);
		expect(feeds[0]).toHaveTextContent('Trip updates: Checked');
		expect(feeds[0]).toHaveTextContent('3 received files checked');
		expect(feeds[0]?.querySelector('time')).toHaveAttribute('datetime', '2026-12-05T09:10:00Z');
		// The capture time is told in the city's own time zone.
		// The same date style as the card's other dates.
		expect(feeds[0]?.querySelector('time')).toHaveTextContent('5 December 2026, 04:10');
		expect(feeds[1]).toHaveTextContent('1 received file checked');
		expect(feeds[2]).toHaveTextContent('Service alerts: Unavailable');
		expect(feeds[2]).toHaveTextContent(
			'No file received in the last 24 hours was available to check.',
		);
		// One feed per family needs no internal name beside it.
		expect(realtime.querySelector('[data-slot="feed-audit-endpoints"] code')).toBeNull();
	});

	it('never shows validator version numbers or build commit hashes on Data health', () => {
		const { container } = draw(
			report((payload) => {
				payload.schedule.validator.version = '9.0.1';
				payload.realtime.validator.version = '7041fa3f';
			}),
		);
		expect(
			part(container, 'schedule').querySelector('[data-slot="feed-audit-validator"]'),
		).toHaveTextContent('Checked with MobilityData GTFS Schedule Validator (opens in a new tab).');
		expect(
			part(container, 'realtime').querySelector('[data-slot="feed-audit-validator"]'),
		).toHaveTextContent('Checked with MobilityData GTFS Realtime Validator (opens in a new tab).');
		expect(container).not.toHaveTextContent('9.0.1');
		expect(container).not.toHaveTextContent('7041fa3f');
		expect(container).not.toHaveTextContent('version');
	});

	it('keeps the rules closed until asked, then shows each rule with its samples and link', async () => {
		const { container } = draw(report());
		const details = container.querySelectorAll('details');
		const scheduleRules = defined(details[0], 'the timetable rules');
		const liveRules = defined(details[1], 'the live feed rules');
		expect(scheduleRules.open).toBe(false);
		expect(liveRules.open).toBe(false);
		const summary = scheduleRules.querySelector('summary')!;
		expect(summary).toHaveTextContent('Timetable rules reported · 5');
		expect(liveRules.querySelector('summary')).toHaveTextContent('Live feed rules reported · 2');
		// The browser's own disclosure marker stays: the summary is never a flex box, and holds
		// no heading and no control of its own.
		for (const name of summary.className.split(/\s+/)) expect(name).not.toMatch(/^(inline-)?flex$/);
		expect(summary.querySelector('a, button, h1, h2, h3, h4')).toBeNull();

		await fireEvent.click(summary);
		expect(scheduleRules.open).toBe(true);
		expect(liveRules.open).toBe(false);
		const rules = [...scheduleRules.querySelectorAll<HTMLElement>('li[data-rule]')];
		expect(rules.map((rule) => [rule.dataset.rule, rule.dataset.severity])).toEqual([
			['decreasing_or_equal_stop_time_distance', 'ERROR'],
			['foreign_key_violation', 'ERROR'],
			['missing_recommended_field', 'WARNING'],
			['expired_calendar', 'WARNING'],
			['unknown_column', 'INFO'],
		]);
		const missingField = defined(rules[2], 'the missing field rule');
		expect(missingField.querySelector('[data-slot="badge"]')).toHaveTextContent('Warning');
		expect(missingField.querySelector('code')).toHaveTextContent('missing_recommended_field');
		expect(missingField).toHaveTextContent('Missing recommended field');
		expect(missingField).toHaveTextContent('1,412 occurrences');
		const samples = [...missingField.querySelectorAll('ul li')];
		expect(samples).toHaveLength(3);
		expect(samples[0]).toHaveTextContent(
			'filename: stops.txt · csv row number: 2 · field name: stop_desc',
		);
		expect(missingField.textContent).not.toMatch(/[{}"]/);
		const link = within(missingField).getByRole('link', {
			name: 'About rule missing_recommended_field (opens in a new tab)',
		});
		expect(link).toHaveAttribute(
			'href',
			'https://gtfs-validator.mobilitydata.org/rules.html#missing_recommended_field-rule',
		);
		expect(link).toHaveAttribute('target', '_blank');
		expect(link).toHaveAttribute('rel', 'noopener noreferrer');
		// Long codes and sample values wrap instead of widening the card.
		expect(rules[0]?.className).toContain('[overflow-wrap:anywhere]');
		expect(rules[0]?.className).toContain('min-w-0');

		const liveRuleItems = liveRules.querySelectorAll<HTMLElement>('li[data-rule]');
		const missingUpdates = defined(liveRuleItems[0], 'the missing updates rule');
		const refresh = liveRuleItems[1];
		expect(missingUpdates.querySelector('[data-slot="badge"]')).toHaveTextContent('Error');
		expect(missingUpdates).toHaveTextContent('E041');
		expect(missingUpdates).toHaveTextContent('trip doesn’t have any stop time updates');
		expect(missingUpdates).toHaveTextContent('12 occurrences · Trip updates');
		expect(missingUpdates).toHaveTextContent('trip_id 4411 does not have any stop_time_updates');
		expect(refresh).toHaveTextContent('2 occurrences · Trip updates, Service alerts');
	});

	it('says that a refresh warning reflects Transit’s own capture interval, only where it does', () => {
		const { container } = draw(report());
		const notes = container.querySelectorAll('[data-slot="feed-audit-interval-note"]');
		expect(notes).toHaveLength(1);
		expect(notes[0]?.closest('li')).toHaveAttribute('data-rule', 'W007');
		expect(notes[0]).toHaveTextContent(
			'transitstats.ca waits more than 35 seconds between requests for this feed, to respect the agency’s usage limits. This warning reflects how often transitstats.ca asks for it, not necessarily a slow feed.',
		);

		const agencyFeedIsSlow = draw(
			report((payload) => (defined(payload.realtime.notices[1]).capture_interval_note = false)),
		);
		expect(
			agencyFeedIsSlow.container.querySelector('[data-slot="feed-audit-interval-note"]'),
		).toBeNull();
	});

	it('never shows zeros for a check that failed or could not run', () => {
		const { container } = draw(
			report((payload) => {
				payload.schedule = {
					...payload.schedule,
					status: 'failed',
					counts: null,
					system_error_count: null,
					notices: [],
					error: 'validator_timeout',
				};
				payload.realtime = {
					...payload.realtime,
					status: 'unavailable',
					endpoints: [],
					counts: null,
					notices: [],
					error: 'no_realtime_feeds',
				};
			}),
		);
		const schedule = part(container, 'schedule');
		expect(schedule.querySelector('[data-audit-state]')).toHaveAttribute(
			'data-audit-state',
			'failed',
		);
		expect(schedule).toHaveTextContent('Failed');
		expect(schedule).toHaveTextContent('The validator ran out of time before it finished.');
		const realtime = part(container, 'realtime');
		expect(realtime).toHaveTextContent('Unavailable');
		expect(realtime).toHaveTextContent('Example Transit publishes no live feed to check.');
		expect(container.querySelector('[data-count]')).toBeNull();
		expect(container.querySelector('[data-slot="feed-audit-clean"]')).toBeNull();
		expect(container.querySelector('details')).toBeNull();
		expect(container).not.toHaveTextContent(/\b0 (errors?|warnings?)/i);
		// The timetable the failed check was given is still named.
		expect(schedule.querySelector('time[datetime="2026-12-01"]')).not.toBeNull();
	});

	it('treats counts that arrive with a check that did not run as no result', () => {
		const { container } = draw(
			report((payload) => {
				payload.realtime.status = 'failed';
				payload.realtime.error = 'validator_failed';
				payload.realtime.counts = { error_types: 0, errors: 0, warning_types: 0, warnings: 0 };
			}),
		);
		const realtime = part(container, 'realtime');
		expect(realtime).toHaveTextContent('Failed');
		expect(realtime.querySelector('[data-count]')).toBeNull();
		expect(realtime.querySelector('[data-slot="feed-audit-clean"]')).toBeNull();
	});

	it('praises a check with no errors and no warnings, and only then', () => {
		const { container } = draw(
			report((payload) => {
				payload.schedule.counts = {
					error_types: 0,
					errors: 0,
					warning_types: 0,
					warnings: 0,
					info_types: 1,
					infos: 2,
				};
				payload.schedule.notices = payload.schedule.notices.filter(
					({ severity }) => severity === 'INFO',
				);
			}),
		);
		const schedule = part(container, 'schedule');
		expect(schedule.querySelector('[data-slot="feed-audit-clean"]')).toHaveTextContent(
			'0 errors, 0 warnings. The timetable files pass the validator’s checks.',
		);
		expect(schedule.querySelector('[data-count="ERROR"]')).toBeNull();
		expect(schedule.querySelector('[data-count="INFO"]')).toHaveTextContent('2');
		expect(part(container, 'realtime').querySelector('[data-slot="feed-audit-clean"]')).toBeNull();
	});

	it('does not praise a zero-finding check when system errors or an unchecked endpoint leave it incomplete', () => {
		const { container } = draw(
			report((payload) => {
				payload.schedule.counts = {
					error_types: 0,
					errors: 0,
					warning_types: 0,
					warnings: 0,
					info_types: 0,
					infos: 0,
				};
				payload.schedule.notices = [];
				payload.schedule.system_error_count = 1;
				payload.realtime.counts = { error_types: 0, errors: 0, warning_types: 0, warnings: 0 };
				payload.realtime.notices = [];
			}),
		);
		const schedule = part(container, 'schedule');
		expect(schedule.querySelector('[data-slot="feed-audit-clean"]')).toBeNull();
		expect(schedule.querySelector('[data-count="ERROR"]')).toHaveTextContent('0');
		expect(schedule.querySelector('[data-slot="feed-audit-system-errors"]')).not.toBeNull();

		const realtime = part(container, 'realtime');
		expect(realtime.querySelector('[data-slot="feed-audit-clean"]')).toBeNull();
		expect(realtime.querySelector('[data-count="ERROR"]')).toHaveTextContent('0');

		const allEndpointsOk = draw(
			report((payload) => {
				payload.realtime.counts = { error_types: 0, errors: 0, warning_types: 0, warnings: 0 };
				payload.realtime.notices = [];
				payload.realtime.endpoints = payload.realtime.endpoints.filter(
					({ status }) => status === 'ok',
				);
			}),
		);
		expect(
			part(allEndpointsOk.container, 'realtime').querySelector('[data-slot="feed-audit-clean"]'),
		).toHaveTextContent('0 errors, 0 warnings. The live feeds pass the validator’s checks.');
	});

	it('renders nothing when a streamed audit promise rejects', async () => {
		const rejected = Promise.reject(new Error('stream aborted'));
		const { container } = render(FeedValidationCard, {
			props: { locale: 'en', timeZone: 'America/Toronto', validation: rejected },
		});
		await rejected.catch(() => {});
		await Promise.resolve();
		expect(container.querySelector('[data-slot="feed-validation"]')).toBeNull();
		expect(container.querySelectorAll('*')).toHaveLength(0);
	});

	it('notes a timetable combined from several published files and the validator’s own errors', () => {
		const { container } = draw(
			report((payload) => {
				payload.schedule.edition!.merged_parts = 2;
				payload.schedule.system_error_count = 1;
			}),
		);
		const schedule = part(container, 'schedule');
		expect(schedule.querySelector('[data-slot="feed-audit-edition"]')).toHaveTextContent(
			'Combined from 2 timetable files the agency publishes.',
		);
		expect(schedule.querySelector('[data-slot="feed-audit-system-errors"]')).toHaveTextContent(
			'The validator also reported 1 internal error of its own, so this check may be incomplete.',
		);
	});

	it('never draws a link the audit did not give as a web address', () => {
		const { container } = draw(
			report((payload) => {
				payload.schedule.validator.source_url = 'javascript:alert(1)';
				defined(payload.schedule.notices[0]).rules_url = 'javascript:alert(2)';
			}),
		);
		const hrefs = [...container.querySelectorAll('a')].map((link) => link.getAttribute('href'));
		expect(hrefs.length).toBeGreaterThan(0);
		for (const href of hrefs) expect(href).toMatch(/^https:\/\//);
		const schedule = part(container, 'schedule');
		expect(schedule.querySelector('[data-slot="feed-audit-validator"]')).toHaveTextContent(
			'Checked with MobilityData GTFS Schedule Validator.',
		);
		expect(schedule.querySelector('[data-slot="feed-audit-validator"] a')).toBeNull();
		const unlinked = schedule.querySelector(
			'li[data-rule="decreasing_or_equal_stop_time_distance"]',
		)!;
		expect(unlinked.querySelector('a')).toBeNull();
	});

	it('is a plain card when it holds no link and no rule to open', () => {
		const { container } = draw(
			report((payload) => {
				for (const check of [payload.schedule, payload.realtime]) {
					check.validator.source_url = '';
					check.notices = [];
				}
			}),
		);
		expect(container.querySelector('a, summary, button')).toBeNull();
		expect(container.querySelector('[data-slot="card"]')).not.toHaveAttribute('data-interactive');
	});

	it('tells two feeds of one family apart by their own names', () => {
		const { container } = draw(
			report((payload) => {
				payload.realtime.endpoints[2] = {
					...defined(payload.realtime.endpoints[0]),
					endpoint: 'trip_updates_rail',
				};
			}),
		);
		const feeds = container.querySelectorAll('[data-slot="feed-audit-endpoints"] > li');
		expect(feeds[0]?.querySelector('code')).toHaveTextContent('trip_updates');
		expect(defined(feeds[1], 'the second feed').querySelector('code')).toBeNull();
		expect(feeds[2]?.querySelector('code')).toHaveTextContent('trip_updates_rail');
	});

	it('speaks Québec French, with its spacing and its words', () => {
		const { container, getByRole } = draw(
			report((payload) => (payload.schedule.edition!.merged_parts = 2)),
			'fr',
		);
		expect(getByRole('heading', { level: 2 })).toHaveTextContent('Audit de conformité des flux');
		const text = container.textContent ?? '';
		expect(text).toContain(
			'Il s’agit du format des fichiers, et non de la ponctualité des véhicules.',
		);
		expect(text).toContain('société de transport');
		expect(text).not.toMatch(/agence|voyage/i);
		// No long dash anywhere in the copy.
		expect(text).not.toContain(String.fromCharCode(0x2014));
		// No breaking space before a colon, and no straight apostrophe in the French copy.
		expect(text).not.toMatch(/\S :|^ :/);
		expect(text).not.toMatch(/\p{L}'\p{L}/u);

		const schedule = part(container, 'schedule');
		expect(within(schedule).getByRole('heading', { level: 3 }).textContent?.trim()).toBe('Horaire');
		expect(schedule).toHaveTextContent('Vérifié avec MobilityData GTFS Schedule Validator');
		expect(
			within(schedule).getByRole('link', {
				name: 'MobilityData GTFS Schedule Validator (s’ouvre dans un nouvel onglet)',
			}),
		).toHaveAttribute('rel', 'noopener noreferrer');
		expect(schedule).toHaveTextContent('Horaire en vigueur depuis le');
		expect(schedule).toHaveTextContent(
			'Regroupe 2 fichiers d’horaire publiés par la société de transport.',
		);
		expect(schedule).toHaveTextContent('Erreurs');
		expect(schedule).toHaveTextContent('Avertissements');
		expect(schedule.querySelector('[data-count="WARNING"]')?.textContent).toMatch(/^1\s449$/u);
		expect(schedule).toHaveTextContent('dans 2 règles');
		expect(schedule).toHaveTextContent('dans 1 règle');
		expect(schedule.querySelector('summary')).toHaveTextContent(
			'Règles signalées pour l’horaire · 5',
		);
		const sample = schedule.querySelector('li[data-rule="missing_recommended_field"] ul li')!;
		expect(sample.textContent).toContain('filename\u00a0: stops.txt');
		expect(schedule.textContent).toContain('Exemples fournis par le validateur\u00a0:');
		// The validator's own English is marked as English for a screen reader.
		expect(sample.closest('ul')).toHaveAttribute('lang', 'en');

		const realtime = part(container, 'realtime');
		expect(within(realtime).getByRole('heading', { level: 3 }).textContent?.trim()).toBe(
			'Flux en direct',
		);
		const feeds = realtime.querySelectorAll('[data-slot="feed-audit-endpoints"] > li');
		expect(feeds[0]?.textContent).toContain('Mises à jour des trajets\u00a0:');
		expect(feeds[0]).toHaveTextContent('Vérifié');
		expect(feeds[0]).toHaveTextContent('3 fichiers reçus vérifiés');
		expect(feeds[0]?.textContent).toContain('dernière réception\u00a0:');
		expect(feeds[1]).toHaveTextContent('1 fichier reçu vérifié');
		expect(feeds[0]?.querySelector('time')).toHaveTextContent('5 décembre 2026, 4 h 10');
		// Date and clock time must wrap at large text instead of overflowing narrow cards.
		for (const time of container.querySelectorAll('time')) {
			expect(time.className).not.toContain('whitespace-nowrap');
		}
		expect(feeds[2]?.textContent).toContain('Avis de service\u00a0:');
		expect(feeds[2]).toHaveTextContent('Indisponible');
		expect(realtime).toHaveTextContent('12 occurrences · Mises à jour des trajets');
		expect(realtime.querySelector('[data-slot="feed-audit-interval-note"]')).toHaveTextContent(
			'transitstats.ca attend plus de 35 secondes entre deux demandes de ce flux pour respecter les limites d’utilisation de la société de transport. Cet avertissement reflète la fréquence des demandes de transitstats.ca, et pas nécessairement un flux lent.',
		);
		expect(
			within(realtime).getByRole('link', {
				name: 'À propos de la règle W007 (s’ouvre dans un nouvel onglet)',
			}),
		).toHaveAttribute('target', '_blank');
	});

	it('says why one feed failed while the live check as a whole is checked', () => {
		const { container } = draw(
			report((payload) => {
				payload.realtime.endpoints[2] = {
					...defined(payload.realtime.endpoints[2]),
					status: 'failed',
					error:
						'validator_rejected_input: MissingRequiredFieldException: missing required field: wkt',
				};
				payload.realtime.endpoints[1] = {
					...defined(payload.realtime.endpoints[1]),
					status: 'failed',
					error: 'validator_out_of_memory_6144m',
				};
			}),
		);
		const realtime = part(container, 'realtime');
		expect(realtime.querySelector('[data-count="ERROR"]')).not.toBeNull();
		const feeds = realtime.querySelectorAll('[data-slot="feed-audit-endpoints"] > li');
		expect(feeds[0]).toHaveAttribute('data-state', 'ok');
		expect(feeds[1]).toHaveAttribute('data-state', 'failed');
		expect(feeds[1]).toHaveTextContent(
			'The checker ran out of memory on these files. This is a limit of transitstats.ca, not a fault in the feed.',
		);
		expect(feeds[2]).toHaveAttribute('data-state', 'failed');
		expect(feeds[2]).toHaveTextContent(
			'The validator could not read one of the published files, so this check has no result.',
		);
		expect(container).not.toHaveTextContent('MissingRequiredFieldException');
		expect(container).not.toHaveTextContent('validator_');
	});

	it('names a failed check in French without any zero', () => {
		const { container } = draw(
			report((payload) => {
				payload.realtime = {
					...payload.realtime,
					status: 'failed',
					counts: null,
					notices: [],
					error: 'validator_failed',
				};
			}),
			'fr',
		);
		const realtime = part(container, 'realtime');
		expect(realtime).toHaveTextContent('Échec');
		expect(realtime).toHaveTextContent('Le validateur s’est arrêté avant de terminer.');
		expect(realtime.querySelector('[data-count]')).toBeNull();
	});
});

describe('the feed audit on Data health in Record', () => {
	const url = new URL('https://transit1.yesid.dev/status');
	const audit = () => document.querySelector('[data-slot="feed-validation"]');

	it('has its own date, so it is drawn without a record for the period', () => {
		render(RecordDataHealth, {
			props: { locale: 'en', url, record: null, feedValidation: report() },
		});
		expect(audit()).toHaveTextContent('Feed specification audit');
		expect(audit()!.closest('[data-slot="page-section"]')).not.toBeNull();
	});

	it('adds nothing to the screen for a city without an audit', () => {
		const withAudit = render(RecordDataHealth, {
			props: { locale: 'en', url, record: null, feedValidation: null },
		});
		const without = render(RecordDataHealth, { props: { locale: 'en', url, record: null } });
		expect(audit()).toBeNull();
		expect(withAudit.container.querySelectorAll('*')).toHaveLength(
			without.container.querySelectorAll('*').length,
		);
	});

	it('prints each flagged GPS reading once per row without duplicating it under the date', async () => {
		const unreachable = { kind: 'unreachable' as const };
		const view = render(RecordDataHealth, {
			props: {
				locale: 'en',
				url,
				record: {
					city: 'demo',
					period: { from: '2026-11-30', to: '2026-12-06' },
					coverage: unreachable,
					accessibility: unreachable,
					alertEffects: null,
					deliveryDays: unreachable,
					scorecard: {
						live_trip_coverage: unreachable,
						vehicle_field_completeness: unreachable,
						prediction_error: unreachable,
						poll_success: unreachable,
						feed_age_at_capture: unreachable,
					},
					health: unreachable,
					methods: unreachable,
					gpsIntegrity: {
						kind: 'answer',
						answer: {
							city: 'demo',
							from: '2026-11-30',
							to: '2026-12-06',
							cleaning_version: '13',
							method_version: 'gps-integrity-v1',
							state: 'measured',
							bounds: [-74.1, 45.3, -73.3, 45.8],
							summary: {
								days_in_range: 7,
								days_measured: 7,
								days_not_measured: 0,
								days_missing: 0,
								total_positions: 10000,
								with_coords: 10000,
								missing_coords: 0,
								null_island: 0,
								out_of_bounds: 0,
								teleport_jumps: 1,
								flagged_positions: 1,
								flagged_share: 0.0001,
								affected_vehicles: 1,
								affected_routes: 1,
							},
							days: [],
							weeks: [],
							examples: [
								{
									service_date: '2026-12-01',
									kind: 'teleport_jump',
									vehicle_id: '37033',
									route_id: '470',
									observed_at_utc: '2026-12-01T10:00:00+00:00',
									latitude: 45.5,
									longitude: -73.6,
									prev_latitude: 45.4,
									prev_longitude: -73.6,
									distance_m: 13300,
									elapsed_seconds: 8,
									implied_speed_kmh: 5975,
								},
							],
							evidence: {
								city: 'demo',
								start_date: '2026-11-30',
								end_date: '2026-12-06',
								cleaning_version: '13',
								method_version: 'gps-integrity-v1',
								max_plausible_speed_kmh: 130,
								min_jump_metres: 500,
								days_pending: 0,
								query_ms: 5,
							},
						},
					},
				},
			},
		});
		const gpsSection = view.container.querySelector('#gps-integrity')!;
		const tables = [...gpsSection.querySelectorAll('table')];
		expect(tables).toHaveLength(2);
		const desktopRow = tables[0]!.querySelector('tbody tr')!;
		const desktopReadingMatches = (desktopRow.textContent ?? '').match(/5,975 km\/h/g) ?? [];
		expect(desktopReadingMatches).toHaveLength(1);
		const desktopDateHeader = desktopRow.querySelector('th[scope="row"]')!;
		expect(desktopDateHeader.textContent).not.toContain('5,975 km/h');

		const phoneRow = tables[1]!.querySelector('tbody tr')!;
		const phoneText = (phoneRow.textContent ?? '').replace(/\s+/g, ' ').trim();
		expect(phoneText.match(/5,975 km\/h/g) ?? []).toHaveLength(1);
		expect(phoneText).toContain('Vehicle 37033 · Line 470 · 13.3 km in 8 s (5,975 km/h)');
	});
});
