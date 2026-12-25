import { describe, expect, it } from 'vitest';
import {
	FeedValidationReportSchema,
	FeedValidationResponseSchema,
	safeHttpUrl,
} from '#lib/schemas/feed_validation.ts';
import {
	FEED_AUDIT_STATES,
	feedAuditReason,
	feedFamilyName,
	realtimeAuditNotices,
	ruleCodeLabel,
	scheduleAuditNotices,
	scheduleSampleText,
} from './feedValidation.ts';
import { feedValidationPayload } from './feedValidation.fixture.ts';
import { defined } from '../../../tests/defined.ts';

describe('the feed audit contract', () => {
	it('reads a published audit and an unaudited city', () => {
		const report = FeedValidationReportSchema.parse(feedValidationPayload());
		expect(report.schedule.counts).toMatchObject({ errors: 21, error_types: 2, infos: 2 });
		expect(report.realtime.endpoints.map(({ family }) => family)).toEqual([
			'trip_updates',
			'vehicle_positions',
			'service_alerts',
		]);
		expect(FeedValidationResponseSchema.parse({ city: 'example', validation: null })).toEqual({
			city: 'example',
			validation: null,
		});
	});

	it('reads a check that did not run: no counts, no rules, its reason', () => {
		const payload = feedValidationPayload();
		payload.schedule = {
			...payload.schedule,
			status: 'unavailable',
			edition: null,
			counts: null,
			system_error_count: null,
			notices: [],
			error: 'no_schedule_edition',
		};
		const { schedule } = FeedValidationReportSchema.parse(payload);
		expect(schedule).toMatchObject({ status: 'unavailable', counts: null, notices: [] });
	});

	it.each([
		['another schema version', (p: Record<string, unknown>) => (p.schema_version = 2)],
		[
			'a status outside the contract',
			(p: Record<string, unknown>) => (p.schedule = { status: 'x' }),
		],
		[
			'a service date that is not a day',
			(p: Record<string, unknown>) => (p.service_date = 'today'),
		],
	])('refuses %s', (_, change) => {
		const payload = feedValidationPayload() as unknown as Record<string, unknown>;
		change(payload);
		expect(FeedValidationReportSchema.safeParse(payload).success).toBe(false);
	});

	it('keeps only plain web links', () => {
		expect(
			safeHttpUrl('https://gtfs-validator.mobilitydata.org/rules.html#expired_calendar-rule'),
		).toBe('https://gtfs-validator.mobilitydata.org/rules.html#expired_calendar-rule');
		expect(safeHttpUrl('http://example.org/rules')).toBe('http://example.org/rules');
		for (const unsafe of [
			'javascript:alert(1)',
			' JaVaScRiPt:alert(1)',
			'data:text/html,<script>alert(1)</script>',
			'vbscript:msgbox(1)',
			'file:///etc/passwd',
			'//example.org/rules',
			'/rules.html',
			'',
		])
			expect(safeHttpUrl(unsafe), unsafe).toBeNull();
	});

	it('drops an unsafe link and keeps the rest of the audit', () => {
		const payload = feedValidationPayload();
		payload.schedule.validator.source_url = 'javascript:alert(1)';
		defined(payload.schedule.notices[0]).rules_url = 'javascript:alert(2)';
		defined(payload.realtime.notices[0]).rules_url = 'data:text/html,x';
		const report = FeedValidationReportSchema.parse(payload);
		expect(report.schedule.validator.source_url).toBeNull();
		expect(defined(report.schedule.notices[0]).rules_url).toBeNull();
		expect(defined(report.realtime.notices[0]).rules_url).toBeNull();
		expect(report.schedule.notices[1]?.rules_url).toMatch(/^https:\/\//);
		expect(report.schedule.notices).toHaveLength(5);
	});
});

describe('the feed audit wording', () => {
	it('says the agency publishes no live feed to check, by name', () => {
		const agency = { name: 'Example Transit', frenchOf: 'de la Société Exemple' };
		expect(feedAuditReason('no_realtime_feeds', 'en', agency)).toBe(
			'Example Transit publishes no live feed to check.',
		);
		expect(feedAuditReason('no_realtime_feeds', 'fr', agency)).toBe(
			'La Société Exemple ne publie aucun flux en direct à vérifier.',
		);
	});

	it('names each state with a word in both languages', () => {
		expect(FEED_AUDIT_STATES.unavailable).toMatchObject({ en: 'Unavailable', fr: 'Indisponible' });
		expect(FEED_AUDIT_STATES.failed).toMatchObject({ en: 'Failed', fr: 'Échec' });
	});

	it.each([
		['no_schedule_edition', 'transitstats.ca has no timetable file to check for this date.'],
		['no_recent_polls', 'No file received in the last 24 hours was available to check.'],
		['skipped', 'This part of the audit was not run.'],
		['validator_timeout', 'The validator ran out of time before it finished.'],
		['validator_failed', 'The validator stopped before it finished.'],
		['validator_exit_137', 'The validator stopped before it finished.'],
		['results_unreadable', 'The validator’s report could not be read.'],
		['schedule_archive_checksum_mismatch', 'The published timetable file could not be read.'],
	])('explains %s in plain words', (error, sentence) => {
		expect(feedAuditReason(error, 'en')).toBe(sentence);
		expect(feedAuditReason(error, 'fr')).not.toBe(sentence);
		expect(feedAuditReason(error, 'fr')).not.toContain(error);
	});

	it.each([
		[
			'validator_out_of_memory_6144m',
			'The checker ran out of memory on these files. This is a limit of transitstats.ca, not a fault in the feed.',
			'Le vérificateur de transitstats.ca a manqué de mémoire avec ces fichiers. C’est une limite de transitstats.ca, pas un défaut du flux.',
		],
		[
			'validator_rejected_input: MissingRequiredFieldException: missing required field: wkt',
			'The validator could not read one of the published files, so this check has no result.',
			'Le validateur n’a pas pu lire l’un des fichiers publiés\u00a0; cette vérification n’a donc pas de résultat.',
		],
	])('says whose limit it was for %s, in both languages, without the raw text', (error, en, fr) => {
		expect(feedAuditReason(error, 'en')).toBe(en);
		expect(feedAuditReason(error, 'fr')).toBe(fr);
		for (const sentence of [en, fr]) {
			expect(sentence).not.toContain(String.fromCharCode(0x2014));
			expect(sentence).not.toContain('MissingRequiredFieldException');
			expect(sentence).not.toContain('wkt');
			expect(sentence).not.toContain('6144');
			expect(sentence).not.toContain('validator_');
		}
	});

	it('does not match a reason that only resembles a new family', () => {
		for (const error of ['out_of_memory', 'validator_rejected', 'x_validator_rejected_input'])
			expect(feedAuditReason(error, 'en')).toBe('This check has no result for now.');
	});

	it('never shows a code it does not know', () => {
		for (const error of [null, 'brand_new_reason', 'constructor', '__proto__'])
			expect(feedAuditReason(error, 'en')).toBe('This check has no result for now.');
		expect(feedAuditReason('brand_new_reason', 'fr')).toBe(
			'Cette vérification n’a pas de résultat pour le moment.',
		);
	});

	it('names the feed families as the rest of Data health does', () => {
		expect(feedFamilyName('trip_updates', 'en')).toBe('Trip updates');
		expect(feedFamilyName('vehicle_positions', 'fr')).toBe('Positions des véhicules');
		expect(feedFamilyName('service_alerts', 'en')).toBe('Service alerts');
		expect(feedFamilyName('service_alerts', 'fr')).toBe('Avis de service');
		expect(feedFamilyName('something_else', 'en')).toBeNull();
	});

	it('reads a rule code as words', () => {
		expect(ruleCodeLabel('expired_calendar')).toBe('Expired calendar');
		expect(ruleCodeLabel('stop_time_with_only_no_predictions')).toBe(
			'Stop time with only no predictions',
		);
	});

	it('writes a sample as named values, not as JSON', () => {
		const sample = { filename: 'stops.txt', csvRowNumber: 2, fieldName: 'stop_desc', gone: null };
		expect(scheduleSampleText(sample, 'en')).toBe(
			'filename: stops.txt · csv row number: 2 · field name: stop_desc',
		);
		expect(scheduleSampleText(sample, 'fr')).toBe(
			'filename\u00a0: stops.txt · csv row number\u00a0: 2 · field name\u00a0: stop_desc',
		);
		expect(scheduleSampleText({}, 'en')).toBe('');
	});

	it('shows at most three samples of six fields for one rule', () => {
		const report = FeedValidationReportSchema.parse(feedValidationPayload());
		const [, foreignKey, missingField, expired] = scheduleAuditNotices(
			report.schedule.notices,
			'en',
		);
		expect(missingField).toMatchObject({ code: 'missing_recommended_field', total: 1412 });
		expect(defined(missingField, 'the missing field rule').samples).toHaveLength(3);
		expect(defined(foreignKey, 'the foreign key rule').samples[0]).toMatch(
			/csv row number: 90211 · …$/,
		);
		expect(defined(foreignKey, 'the foreign key rule').samples[0]).not.toContain('left out');
		expect(expired).toMatchObject({ title: 'Expired calendar', samples: [], intervalNote: false });
	});

	it('carries the live rules with their families and the capture interval note', () => {
		const report = FeedValidationReportSchema.parse(feedValidationPayload());
		const [missingUpdates, refresh] = realtimeAuditNotices(report.realtime.notices, 'fr');
		expect(missingUpdates).toMatchObject({
			code: 'E041',
			families: ['Mises à jour des trajets'],
			intervalNote: false,
		});
		expect(refresh).toMatchObject({
			code: 'W007',
			families: ['Mises à jour des trajets', 'Avis de service'],
			intervalNote: true,
		});
	});
});
