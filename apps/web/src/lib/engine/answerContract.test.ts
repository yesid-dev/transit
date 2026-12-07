// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import {
	blockShifts,
	dataHealth,
	delayDistribution,
	departureRanking,
	finderSeries,
	fleetSupply,
	gpsIntegrity,
	measureAnswer,
	methodCatalog,
	missingData,
	rankingAnswer,
	rankingsRecord,
	recordMeasure,
	recordSeries,
	scheduleDiff,
	scorecardAnswer,
	vehicleDayBundle,
	type RecordMeasure,
	type RecordSeries,
} from '#lib/server/engineSchemas.ts';
import contract from './answer-contract.json' with { type: 'json' };
import { MEASURE_FAMILIES, MEASURE_FAMILY } from './measureFamilies.ts';

vi.mock('cloudflare:workers', () => ({ env: {} }));

type Node = {
	$ref?: string;
	type?: string | string[];
	properties?: Record<string, Node>;
	required?: string[];
	additionalProperties?: boolean | Node;
	items?: Node;
	anyOf?: Node[];
	enum?: unknown[];
	const?: unknown;
	default?: unknown;
};

const defs = contract.$defs as Record<string, Node>;
const deref = (node: Node): Node => (node.$ref ? deref(defs[node.$ref.split('/').at(-1)!]!) : node);
const isNull = (node: Node) => node.type === 'null';
const options = (node: Node): Node[] =>
	(node.anyOf ?? [node])
		.map(deref)
		.flatMap((option) => (option.anyOf ? options(option) : [option]));
const values = (node: Node) => node.enum ?? ('const' in node ? [node.const] : undefined);
const kind = (node: Node) =>
	node.type ?? (node.properties || node.additionalProperties ? 'object' : undefined);

/**
 * Where a web schema would refuse what the Engine declares it may send: a field the Engine does
 * not declare (a rename), a field the web requires and the Engine may leave out, a null, a value
 * or a type the web does not accept. Fields the web leaves out are its own business.
 */
function refusals(web: Node, engine: Node, path: string, out: string[]): void {
	const engineOptions = options(engine);
	const webOptions = options(web);
	// A caught or defaulted field takes whatever arrives.
	if (web.default !== undefined || !Object.keys(web).length) return;
	if (engineOptions.some(isNull) && !webOptions.some(isNull)) out.push(`${path}: may be null`);
	const webBodies = webOptions.filter((option) => !isNull(option));
	const sentBodies = engineOptions.filter((option) => !isNull(option));
	// A set of values is read by any web option that takes each value.
	if (sentBodies.length && sentBodies.every((option) => values(option))) {
		const takes = (value: unknown) =>
			webBodies.some((accepted) => {
				const listed = values(accepted);
				const type = kind(accepted);
				return listed
					? listed.includes(value)
					: type === typeof value || (type === 'integer' && Number.isInteger(value));
			});
		const outside = sentBodies.flatMap((option) => values(option)!).filter((v) => !takes(v));
		if (outside.length) out.push(`${path}: may be ${outside.join(', ')}`);
		return;
	}
	for (const sent of engineOptions.filter((option) => !isNull(option))) {
		if (!Object.keys(sent).length) continue;
		const trials = webBodies.map((accepted) => {
			const found: string[] = [];
			compare(accepted, sent, path, found);
			return found;
		});
		if (!trials.some((found) => !found.length)) out.push(...(trials[0] ?? [`${path}: refused`]));
	}
}

function compare(web: Node, sent: Node, path: string, out: string[]) {
	const accepted = values(web);
	const offered = values(sent);
	if (accepted) {
		const outside = offered
			? offered.filter((value) => !accepted.includes(value))
			: [`any ${kind(sent)}`];
		if (outside.length) out.push(`${path}: may be ${outside.join(', ')}`);
		return;
	}
	const [webKind, sentKind] = [kind(web), kind(sent) ?? (offered ? typeof offered[0] : undefined)];
	const numeric = (k: unknown) => k === 'number' || k === 'integer';
	if (webKind === 'integer' && sentKind === 'number') out.push(`${path}: may be fractional`);
	else if (webKind && sentKind && webKind !== sentKind && !(numeric(webKind) && numeric(sentKind)))
		out.push(`${path}: is ${String(sentKind)}, read as ${String(webKind)}`);
	if (web.items && sent.items) refusals(web.items, sent.items, `${path}[]`, out);
	const sentFields = sent.properties;
	const sentMap = typeof sent.additionalProperties === 'object' ? sent.additionalProperties : null;
	for (const [name, field] of Object.entries(web.properties ?? {})) {
		const child = `${path}.${name}`;
		if (sentFields) {
			const declared = sentFields[name];
			if (!declared) out.push(`${child}: not in the Engine's answer`);
			else {
				if (web.required?.includes(name) && !sent.required?.includes(name))
					out.push(`${child}: the Engine may leave it out`);
				refusals(field, declared, child, out);
			}
		} else if (sentMap) refusals(field, sentMap, child, out);
	}
	if (typeof web.additionalProperties === 'object') {
		const each = web.additionalProperties;
		if (sentMap) refusals(each, sentMap, `${path}{}`, out);
		for (const [name, declared] of Object.entries(sentFields ?? {}))
			if (!web.properties?.[name]) refusals(each, declared, `${path}.${name}`, out);
	}
}

const asJson = (schema: z.ZodType) =>
	z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Node;

function drift(schema: z.ZodType, answer: string): string[] {
	const out: string[] = [];
	const declared = answer.endsWith('[]')
		? { type: 'array', items: { $ref: `#/$defs/${answer.slice(0, -2)}` } }
		: { $ref: `#/$defs/${answer}` };
	refusals(asJson(schema), declared, '', out);
	return out;
}

// States the web reads no answer in, because only measures it never asks can carry them: one
// service-offered measure asked alone (no_evening_or_weekend_periods), accessibility and the
// scorecard (not_published), waiting (no_frequent_periods).
const unasked = 'not_published, no_frequent_periods, no_evening_or_weekend_periods';
const evening = 'no_evening_or_weekend_periods';
// The Daily report counts its notices after reading the answer; the Engine never sends it.
const reportCount = (at: string) => `${at}.notice_total: not in the Engine's answer`;
const figure = (at: string) => [
	`${at}.evidence.measure_states{}: may be ${evening}`,
	reportCount(`${at}.evidence`),
	`${at}.state: may be ${evening}`,
];
// The question a schema reads fixes these: its measure and kind, a share ranking's bounds, a
// count as its sample, and a departure for each departure row. Punctuality rankings carry no
// top-level state, so rankingAnswer and departureRanking never see low_coverage there.
const askedRanking = (measure: boolean, kinds: string) => [
	`.state: may be ${unasked}, low_coverage`,
	...(measure ? ['.measure: may be any string'] : []),
	`.kind: may be ${kinds}`,
	'.rows[].sample: may be fractional',
	'.rows[].range.lower: may be null',
	'.rows[].range.upper: may be null',
];

/**
 * Each web schema with the Engine answer it reads, and every difference between them, with why
 * it is safe. Anything else fails: a field the Engine renames or stops sending, a null or a value
 * the web would refuse, or a line here that is no longer true.
 */
const mirrors: { schema: string; read: z.ZodType; answer: string; differs: string[] }[] = [
	{
		schema: 'measureAnswer',
		read: measureAnswer,
		answer: 'MeasureAnswer',
		// The Overview asks on time, trips run or punctuality only.
		differs: [`.state: may be ${unasked}`, '.measure: may be any string'],
	},
	{ schema: 'recordMeasure', read: recordMeasure, answer: 'MeasureAnswer', differs: figure('') },
	{
		schema: 'recordSeries',
		read: recordSeries,
		answer: 'SeriesAnswer',
		differs: [
			`.state: may be ${unasked}`,
			`.cells[].state: may be ${evening}`,
			`.cells[].evidence.measure_states{}: may be ${evening}`,
			reportCount('.cells[].evidence'),
		],
	},
	{
		schema: 'vehicleDayBundle',
		read: vehicleDayBundle,
		answer: 'SeriesAnswer',
		differs: [
			`.state: may be ${unasked}`,
			`.cells[].state: may be ${evening}`,
			`.cells[].evidence.measure_states{}: may be ${evening}`,
			reportCount('.cells[].evidence'),
			...figure('.overall'),
		],
	},
	{
		schema: 'finderSeries',
		read: finderSeries,
		answer: 'StopSeriesAnswer',
		differs: [`.cells[].state: may be ${evening}`],
	},
	{
		schema: 'finderSeries by line',
		read: finderSeries,
		answer: 'SeriesAnswer',
		differs: [`.cells[].state: may be ${evening}`],
	},
	{
		schema: 'delayDistribution',
		read: delayDistribution,
		answer: 'DistributionAnswer',
		differs: [`.state: may be ${unasked}`],
	},
	{
		schema: 'rankingAnswer',
		read: rankingAnswer,
		answer: 'RankingAnswer',
		// The Overview ranks lines or stops by on time share.
		differs: [
			...askedRanking(true, 'departure, vehicle, segment'),
			'.excluded[].reason: may be not_published, no_evening_or_weekend_periods',
			'.excluded[].sample: may be fractional',
		],
	},
	{
		schema: 'departureRanking',
		read: departureRanking,
		answer: 'RankingAnswer',
		// A line ranks its departures by late share.
		differs: [
			...askedRanking(true, 'line, stop, vehicle, segment'),
			'.rows[].departure: the Engine may leave it out',
			'.rows[].direction: the Engine may leave it out',
			'.excluded[].reason: may be not_published, no_evening_or_weekend_periods',
			'.excluded[].sample: may be fractional',
		],
	},
	{
		schema: 'rankingsRecord',
		read: rankingsRecord,
		answer: 'RankingAnswer',
		// Rankings never ranks segments, and ranks no measure that is not published or that needs
		// evening or weekend periods.
		differs: [
			`.state: may be not_published, ${evening}`,
			'.kind: may be segment',
			...figure('.reference'),
			'.excluded[].reason: may be not_published, no_evening_or_weekend_periods',
		],
	},
	{
		schema: 'scorecardAnswer',
		read: scorecardAnswer,
		answer: 'ScorecardAnswer',
		// An ungrouped scorecard answer always carries its dimensions and capture gaps.
		differs: [
			'.evidence.dimension_states: the Engine may leave it out',
			`.evidence.dimension_states{}{}: may be no_frequent_periods, ${evening}`,
			'.evidence.capture_gap_days: the Engine may leave it out',
			`.state: may be no_frequent_periods, ${evening}`,
		],
	},
	{ schema: 'methodCatalog', read: methodCatalog, answer: 'CatalogueMethod[]', differs: [] },
	{ schema: 'dataHealth', read: dataHealth, answer: 'DataHealthAnswer', differs: [] },
	{ schema: 'blockShifts', read: blockShifts, answer: 'BlockShiftsAnswer', differs: [] },
	{ schema: 'fleetSupply', read: fleetSupply, answer: 'FleetSupplyAnswer', differs: [] },
	{ schema: 'scheduleDiff', read: scheduleDiff, answer: 'ScheduleDiffAnswer', differs: [] },
	{ schema: 'missingData', read: missingData, answer: 'MissingDataAnswer', differs: [] },
	{ schema: 'gpsIntegrity', read: gpsIntegrity, answer: 'GpsIntegrityAnswer', differs: [] },
];

describe("the web reads the Engine's Answer contract", () => {
	it.each(mirrors)(
		'$schema reads every $answer the Engine declares',
		({ read, answer, differs }) => {
			expect(drift(read, answer).toSorted()).toEqual(differs.toSorted());
		},
	);

	it('names a field the Engine renames', () => {
		const renamed = structuredClone(defs);
		const fields = renamed.WindowEvidence!.properties!;
		fields.cleaning_releases = fields.cleaning_versions!;
		delete fields.cleaning_versions;
		const out: string[] = [];
		const saved = { ...defs };
		Object.assign(defs, renamed);
		try {
			refusals(asJson(recordMeasure), { $ref: '#/$defs/MeasureAnswer' }, '', out);
		} finally {
			Object.assign(defs, saved);
		}
		expect(out).toContain(".evidence.cleaning_versions: not in the Engine's answer");
	});

	it('keys figures by the names their measure declares', () => {
		type Figure = RecordMeasure<'on_time'>;
		type Cell = RecordSeries<'punctuality'>['cells'][number];
		// Every value asked arrives, null when there is none; counts depend on the question.
		expectTypeOf<Figure['value']>().toEqualTypeOf<{ on_time: number | null }>();
		expectTypeOf<Figure['evidence']['counts']['observed_trips']>().toEqualTypeOf<
			number | null | undefined
		>();
		expectTypeOf<Cell['evidence']['counts']>().not.toHaveProperty('clasified');
		expectTypeOf<Cell['evidence']['counts']>().toHaveProperty('classified');
		// A figure's longest silent date is read out of its counts.
		expectTypeOf<RecordMeasure<'vehicles'>['evidence']['counts']>().not.toHaveProperty(
			'longest_silent_date',
		);
		expectTypeOf<RecordMeasure<'vehicles'>['evidence']>().toHaveProperty('longest_silent_date');
	});

	it('keeps the measure families the Engine declares', () => {
		expect(MEASURE_FAMILIES).toEqual(contract.families);
		expect(MEASURE_FAMILY).toEqual(contract.measures);
	});
});
