import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { footerCopy } from './footer.copy.ts';

const README = resolve(import.meta.dirname, '../../../../../../README.md');

it('the README says who wrote the code in the same words as the footer', () => {
	const { before, link, after } = footerCopy.en.aiNote;
	const readme = readFileSync(README, 'utf8').replace(/\s+/g, ' ');
	expect(readme.split(before + link + after)).toHaveLength(2);
});
