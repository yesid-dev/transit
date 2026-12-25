import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parse } from 'svelte/compiler';
import { describe, expect, it } from 'vitest';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

/** The one module that spells the name. */
const brandModule = 'lib/site/deployment.ts';

/** "Transit" as the ordinary noun: public transport in general, not this product. */
const ordinaryNouns = [
	'lib/components/map/MapStage.svelte: Transit map',
	'lib/i18n/messages.ts: Transit network',
	'lib/site/frameRoutes.ts: Transit network overview',
];

// Tests and fixtures quote rendered text and made-up agency names ("New City Transit").
const testOnly = /(?:^|\/)(?:tests|__fixtures__)\/|\.test\.ts$|fixture/i;

/** The first name of the product and its current one, each as a whole word. */
const namesProduct = new RegExp(`(?<![\\p{L}\\d])(?:Transit|${PRODUCT_NAME})(?![\\p{L}\\d])`, 'u');

/** Every string in TypeScript source, with a template's fixed parts read one by one. */
function scriptStrings(source: string): string[] {
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isStringLiteralLike(node) ||
			ts.isTemplateHead(node) ||
			ts.isTemplateMiddleOrTemplateTail(node)
		)
			found.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true));
	return found;
}

/** Every string a component holds: its scripts, its markup text, its attributes and expressions. */
function componentStrings(source: string): string[] {
	const found: string[] = [];
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) return node.forEach(visit);
		if (node === null || typeof node !== 'object') return;
		const { type, value, data } = node as { type?: string; value?: unknown; data?: unknown };
		if (type === 'Comment') return;
		if (type === 'Literal' && typeof value === 'string') found.push(value);
		if (type === 'Text' && typeof data === 'string') found.push(data.trim());
		if (type === 'TemplateElement') found.push((value as { cooked: string }).cooked);
		Object.values(node).forEach(visit);
	};
	const { module, instance, fragment } = parse(source, { modern: true });
	visit([module?.content, instance?.content, fragment]);
	return found;
}

const productStrings = (path: string, source: string) =>
	(path.endsWith('.svelte') ? componentStrings(source) : scriptStrings(source)).filter((text) =>
		namesProduct.test(text),
	);

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(root + path, 'utf8');
const files = readdirSync(root, { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile() && /\.(?:ts|js|svelte)$/.test(entry.name))
	.map((entry) => `${entry.parentPath}/${entry.name}`.slice(root.length).replaceAll('\\', '/'))
	.filter((path) => path !== brandModule && !testOnly.test(path))
	.sort();
const literals = files.flatMap((path) =>
	productStrings(path, read(path)).map((text) => `${path}: ${text}`),
);

describe('the product name', () => {
	it('is written in the brand module only', () => {
		expect(
			literals,
			`Copy names the product with \${PRODUCT_NAME} from ${brandModule}, never with a literal.`,
		).toEqual(ordinaryNouns);
	});

	it('reaches the page template through a placeholder', () => {
		expect(read('app.html')).not.toMatch(namesProduct);
	});

	it('is found in every place a string can sit, and not in comments', () => {
		const component = `<script lang="ts">
			// Transit in a comment.
			const plain: string = 'Transit has no record';
			const built = \`\${plain} · Transit\`;
		</script>
		<!-- Transit in a comment. -->
		<svelte:head><title>{built} · Transit</title></svelte:head>
		<ProductBrand product="Transit" label={plain ? 'About Transit' : \`\${built} de Transit\`} />
		<p>Source: Transit.</p>`;
		expect(productStrings('Example.svelte', component)).toEqual([
			'Transit has no record',
			' · Transit',
			'· Transit',
			'Transit',
			'About Transit',
			' de Transit',
			'Source: Transit.',
		]);
		expect(
			productStrings('example.ts', "/** Transit */ export const t = ['Transit’s', 'transit'];"),
		).toEqual(['Transit’s']);
	});
});
