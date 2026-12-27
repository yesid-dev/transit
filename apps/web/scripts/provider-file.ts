import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { z } from 'zod';
import { PublicProviderSchema } from '../src/lib/schemas/providers';

const labels = PublicProviderSchema.shape.labels;
const declaration = z.object({
	declaration: z.literal(2),
	id: PublicProviderSchema.shape.id,
	name: z.string().min(1).optional(),
	stage: z.enum(['candidate', 'capturing', 'public']),
	labels: labels.optional(),
	feed_languages: z.array(z.string()).optional(),
});
const projection = z.object({
	id: PublicProviderSchema.shape.id,
	name: z.string().min(1).optional(),
	active: z.boolean(),
	publicEnabled: z.boolean(),
	labels: labels.optional(),
	feed_languages: z.array(z.string()).optional(),
});

export function readProviderFile(path: string): z.infer<typeof projection> {
	try {
		const payload = Bun.YAML.parse(readFileSync(path, 'utf8'));
		const config = declaration.parse(payload);
		if (config.id !== basename(path, extname(path))) throw new Error('filename mismatch');
		const result = projection.parse({
			id: config.id,
			...(config.name ? { name: config.name } : {}),
			active: config.stage !== 'candidate',
			publicEnabled: config.stage === 'public',
			labels: config.labels,
			...(config.feed_languages ? { feed_languages: config.feed_languages } : {}),
		});
		if (result.active && result.publicEnabled) labels.parse(result.labels);
		return result;
	} catch {
		throw new Error(`${basename(path)}: invalid provider file`);
	}
}
