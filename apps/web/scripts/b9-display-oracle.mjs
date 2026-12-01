import { fileURLToPath } from 'node:url';
import rich from './__fixtures__/b9/rich.json' with { type: 'json' };
import sparse from './__fixtures__/b9/sparse.json' with { type: 'json' };

export const FIXTURES = Object.freeze({ rich, sparse });

const CLOCK_NORMALIZATION_ALLOWLIST = Object.freeze([
	{
		id: 'frozen-freshness-now',
		pattern: /(?<!\p{L})(?:just now|à l['’]instant)(?!\p{L})/gu,
		replacement: '<fresh-now>',
	},
	{
		id: 'ephemeral-loopback-port',
		pattern: /http:\/\/127\.0\.0\.1:\d+/gu,
		replacement: 'http://127.0.0.1:<port>',
	},
	{
		id: 'ssr-relative-freshness-minute',
		pattern: /\b(?:\d+ minutes? ago|il y a \d+ minutes?)\b/giu,
		replacement: '<fresh-minutes>',
	},
]);

function invariant(condition, message) {
	if (!condition) throw new Error(`B9 oracle invariant: ${message}`);
}

export function normalizeObservation(value) {
	let normalized = String(value)
		.replace(/[\t\n\r ]+/gu, ' ')
		.trim();
	for (const rule of CLOCK_NORMALIZATION_ALLOWLIST) {
		normalized = normalized.replace(rule.pattern, rule.replacement);
	}
	return normalized;
}

export function runOracleSelfCheck() {
	for (const [name, fixture] of Object.entries(FIXTURES)) {
		invariant(
			typeof fixture.frozen_utc === 'string' && fixture.frozen_utc.length > 0,
			`${name} frozen_utc`,
		);
		invariant(Array.isArray(fixture.not_found), `${name} not_found`);
		invariant(fixture.files?.['/v2/cities'] != null, `${name} /v2/cities`);
		invariant(fixture.files?.['/v2/stm/schedule-index'] != null, `${name} /v2/stm/schedule-index`);
		const live = fixture.files?.['live/network.json'];
		invariant(
			typeof live?.generated_utc === 'string' && Number.isFinite(live?.vehicles_in_service),
			`${name} live/network.json seed`,
		);
	}
	invariant(
		normalizeObservation('  Updated   just now at http://127.0.0.1:43210  ') ===
			'Updated <fresh-now> at http://127.0.0.1:<port>',
		'normalizeObservation English clock and loopback normalization',
	);
	invariant(
		normalizeObservation("Mis à jour à l'instant · il y a 3 minutes") ===
			'Mis à jour <fresh-now> · <fresh-minutes>',
		'normalizeObservation French clock normalization',
	);
	return {
		fixtures: Object.keys(FIXTURES).length,
		normalizationRules: CLOCK_NORMALIZATION_ALLOWLIST.length,
	};
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const result = runOracleSelfCheck();
	console.log(`B9 display oracle self-check PASS ${JSON.stringify(result)}`);
}
