import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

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

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readNonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function readLabel(value: unknown): RoadmapNetworkLabel | null {
	const record = asRecord(value);
	if (!record) return null;
	const city = readNonEmptyString(record.city);
	const operator = readNonEmptyString(record.operator);
	return city && operator ? { city, operator } : null;
}

export function parseProviderSummary(text: string, filename: string) {
	let parsed: unknown;
	try {
		parsed = parse(text);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`${filename}: invalid YAML (${message})`, { cause: error });
	}

	const root = asRecord(parsed);
	const id = readNonEmptyString(root?.id);
	const stage = readNonEmptyString(root?.stage);
	if (!id || !stage) {
		throw new Error(`${filename}: missing id or stage`);
	}

	const review = readNonEmptyString(asRecord(root?.licence)?.review);
	if (stage !== 'candidate') {
		const labels = asRecord(root?.labels);
		const en = readLabel(labels?.en);
		const fr = readLabel(labels?.fr);
		if (!en || !fr || !review) {
			throw new Error(`${filename}: missing labels or licence.review for stage ${stage}`);
		}
		return {
			id,
			stage,
			review,
			labels: { en, fr },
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
