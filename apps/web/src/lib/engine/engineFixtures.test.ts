// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ZodType } from 'zod';
import { questionUrl } from '#lib/server/engineQuestion.ts';
import { lineIdSchema, stopIdSchema } from '#lib/schemas/types.ts';
import { scorecardAnswer } from '#lib/server/engineSchemas.ts';
import { lineRecordQueries, lineScreenQuery, type LineSection } from '#lib/server/lineQuestions.ts';
import { answerSchema } from '#lib/server/recordAnswer.ts';
import { stopRecordQueries, stopRecordQuery, type StopSection } from '#lib/server/stopRecord.ts';
import type { RecordQuery } from '#lib/server/engineQuestion.ts';

vi.mock('cloudflare:workers', () => ({ env: {} }));

// The browser tests answer the web's Engine questions from these plain JavaScript fixtures. Each
// one is read here with the schema the web reads the real answer with, so a fixture that drifts
// from the web's answer contract fails here, not as an unreachable card in a browser run.
type FixtureEngine = (url: URL) => { status?: number; body: unknown } | null | undefined;
async function fixture(file: string, name: string): Promise<FixtureEngine> {
	const module: Record<string, FixtureEngine> = await import(
		/* @vite-ignore */ new URL(`../../../e2e/${file}`, import.meta.url).href
	);
	return module[name]!;
}

const period = { from: '2026-11-10', to: '2026-11-16' };

/** The fixture's answer to a question, read as the web reads it; the reasons it is refused. */
function read(engine: FixtureEngine, query: RecordQuery, schema: ZodType = answerSchema(query)) {
	const url = questionUrl({ path: query.path, parameters: { ...period, ...query.parameters } });
	url.pathname = query.path;
	url.searchParams.set('city', 'fixture-north');
	const answer = engine(url);
	if (!answer || (answer.status ?? 200) !== 200) return [`${url.search}: no answer`];
	const parsed = schema.safeParse(answer.body);
	return parsed.success
		? []
		: parsed.error.issues.map((issue) => `${url.search}: ${issue.path.join('.')} ${issue.message}`);
}

describe('the Engine fixtures the browser tests serve', () => {
	it('answer every Line record question in the form the web reads', async () => {
		const lineEngine = await fixture('line-engine.mjs', 'lineEngine');
		const sections = Object.keys(lineRecordQueries) as LineSection[];
		const refused = sections.flatMap((section) =>
			read(lineEngine, lineScreenQuery(section, lineIdSchema().parse('10'), null, period)),
		);
		expect(refused).toEqual([]);
	});

	it('answer every Stop record question in the form the web reads', async () => {
		const stopEngine = await fixture('stop-engine.mjs', 'stopEngine');
		const sections = Object.keys(stopRecordQueries) as StopSection[];
		const refused = sections.flatMap((section) =>
			read(stopEngine, stopRecordQuery(section, stopIdSchema().parse('S1'))),
		);
		expect(refused).toEqual([]);
	});

	it('answer every open data scorecard question in the form the web reads', async () => {
		const networkEngine = await fixture('network-engine.mjs', 'networkEngine');
		const { networkFixtures } = await import(
			/* @vite-ignore */ new URL('../../../e2e/network-engine.mjs', import.meta.url).href
		);
		const refused = Object.keys(networkFixtures as object).flatMap((measure) =>
			read(networkEngine, { path: '/measure', parameters: { measure } }, scorecardAnswer),
		);
		expect(refused).toEqual([]);
	});
});
