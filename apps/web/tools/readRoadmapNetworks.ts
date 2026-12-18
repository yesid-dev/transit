import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RoadmapNetworkLabel {
	readonly city: string;
	readonly operator: string;
}

export interface RoadmapNetwork {
	readonly id: string;
	readonly labels: {
		readonly en: RoadmapNetworkLabel;
		readonly fr: RoadmapNetworkLabel;
	};
}

export interface RoadmapNetworks {
	readonly publicCount: number;
	readonly capturingLicensed: readonly RoadmapNetwork[];
	readonly capturingPending: readonly RoadmapNetwork[];
}

function unquoteYamlScalar(raw: string): string {
	const value = raw.trim();
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		return JSON.parse(value) as string;
	}
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1).replaceAll("''", "'");
	}
	return value;
}

function splitTopLevelPairs(inner: string): string[] {
	const parts: string[] = [];
	let current = '';
	let quote: '"' | "'" | null = null;
	let escaped = false;
	for (let i = 0; i < inner.length; i += 1) {
		const ch = inner[i]!;
		if (quote === '"') {
			current += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				quote = null;
			}
			continue;
		}
		if (quote === "'") {
			current += ch;
			if (ch === "'" && inner[i + 1] === "'") {
				current += "'";
				i += 1;
			} else if (ch === "'") {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (ch === ',') {
			parts.push(current);
			current = '';
		} else {
			current += ch;
		}
	}
	if (current.trim()) parts.push(current);
	return parts;
}

function parseInlineMapping(raw: string): Record<string, string> {
	const trimmed = raw.trim();
	if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return {};
	const out: Record<string, string> = {};
	for (const part of splitTopLevelPairs(trimmed.slice(1, -1))) {
		const colon = part.indexOf(':');
		if (colon <= 0) continue;
		const key = part.slice(0, colon).trim();
		const value = unquoteYamlScalar(part.slice(colon + 1));
		if (key) out[key] = value;
	}
	return out;
}

function stripYamlComment(line: string): string {
	let quote: '"' | "'" | null = null;
	let escaped = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i]!;
		if (quote === '"') {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') quote = null;
			continue;
		}
		if (quote === "'") {
			if (ch === "'" && line[i + 1] === "'") i += 1;
			else if (ch === "'") quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
			return line.slice(0, i).trimEnd();
		}
	}
	return line.trimEnd();
}

export function parseProviderSummary(text: string, filename: string) {
	let id: string | null = null;
	let stage: string | null = null;
	let review: string | null = null;
	const labels: Partial<Record<'en' | 'fr', { city?: string; operator?: string }>> = {};

	let section: 'labels' | 'licence' | null = null;
	let labelLocale: 'en' | 'fr' | null = null;

	for (const rawLine of text.split(/\r?\n/u)) {
		const line = stripYamlComment(rawLine);
		if (!line.trim()) continue;
		const indent = line.length - line.trimStart().length;
		const trimmed = line.trim();

		if (indent === 0) {
			section = null;
			labelLocale = null;
			if (trimmed.startsWith('id:')) {
				id = unquoteYamlScalar(trimmed.slice('id:'.length));
			} else if (trimmed.startsWith('stage:')) {
				stage = unquoteYamlScalar(trimmed.slice('stage:'.length));
			} else if (trimmed === 'labels:') {
				section = 'labels';
			} else if (trimmed === 'licence:') {
				section = 'licence';
			}
			continue;
		}

		if (section === 'licence' && indent === 2 && trimmed.startsWith('review:')) {
			review = unquoteYamlScalar(trimmed.slice('review:'.length));
			continue;
		}

		if (section === 'labels') {
			if (indent === 2) {
				labelLocale = null;
				const match = /^(en|fr):(.*)$/u.exec(trimmed);
				if (match) {
					const locale = match[1] as 'en' | 'fr';
					const rest = match[2]!.trim();
					if (rest) {
						const parsed = parseInlineMapping(rest);
						labels[locale] = { city: parsed.city, operator: parsed.operator };
					} else {
						labelLocale = locale;
						labels[locale] = {};
					}
				}
			} else if (indent === 4 && labelLocale) {
				if (trimmed.startsWith('city:')) {
					labels[labelLocale]!.city = unquoteYamlScalar(trimmed.slice('city:'.length));
				} else if (trimmed.startsWith('operator:')) {
					labels[labelLocale]!.operator = unquoteYamlScalar(trimmed.slice('operator:'.length));
				}
			}
		}
	}

	if (!id || !stage) {
		throw new Error(`${filename}: missing id or stage`);
	}
	if (stage !== 'candidate') {
		const en = labels.en;
		const fr = labels.fr;
		if (!en?.city || !en?.operator || !fr?.city || !fr?.operator || !review) {
			throw new Error(`${filename}: missing labels or licence.review for stage ${stage}`);
		}
		return {
			id,
			stage,
			review,
			labels: {
				en: { city: en.city, operator: en.operator },
				fr: { city: fr.city, operator: fr.operator },
			},
		};
	}
	return { id, stage, review, labels: null };
}

export function readRoadmapNetworks(providersDir: string): RoadmapNetworks {
	const files = readdirSync(providersDir)
		.filter((name) => name.endsWith('.yaml'))
		.sort();
	let publicCount = 0;
	const capturingLicensed: RoadmapNetwork[] = [];
	const capturingPending: RoadmapNetwork[] = [];

	for (const file of files) {
		const parsed = parseProviderSummary(readFileSync(join(providersDir, file), 'utf8'), file);
		if (parsed.stage === 'public') {
			publicCount += 1;
		} else if (parsed.stage === 'capturing' && parsed.labels) {
			const entry: RoadmapNetwork = { id: parsed.id, labels: parsed.labels };
			if (parsed.review === 'accepted') capturingLicensed.push(entry);
			else capturingPending.push(entry);
		}
	}

	return { publicCount, capturingLicensed, capturingPending };
}
