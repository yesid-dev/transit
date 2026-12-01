import {
	createHighlighterCore,
	type HighlighterCore,
	type LanguageInput,
	type ThemedToken,
} from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

const grammars: Record<string, LanguageInput> = {
	python: () => import('shiki/langs/python.mjs'),
	sql: () => import('shiki/langs/sql.mjs'),
};

const scopes: Record<string, string[]> = {
	plain: ['variable', 'source.sql'],
	keyword: ['keyword', 'storage', 'entity.name.tag', 'punctuation.definition.tag'],
	string: [
		'string',
		'entity.name.type',
		'support.type',
		'entity.name.class',
		'meta.decorator',
		'punctuation.decorator',
	],
	comment: ['comment', 'punctuation.definition.comment'],
	function: [
		'entity.name.function',
		'support.function',
		'meta.function-call',
		'entity.other.attribute-name',
	],
	number: ['constant'],
	punctuation: ['keyword.operator', 'punctuation'],
};
const kinds = Object.keys(scopes);
const theme = {
	name: 'yesid-syntax',
	fg: '#000000',
	settings: kinds.map((kind, i) => ({
		scope: scopes[kind],
		settings: { foreground: `#00000${i}` },
	})),
};

let highlighter: Promise<HighlighterCore> | undefined;

const escapeHtml = (text: string) =>
	text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function renderLine(line: ThemedToken[]): string {
	let html = '';
	let kind = 'plain';
	for (const token of line) {
		const next = kinds[Number(token.color?.slice(1))] ?? 'plain';
		if (next !== kind) {
			html +=
				(kind === 'plain' ? '' : '</span>') +
				(next === 'plain' ? '' : `<span class="syn-${next}">`);
		}
		kind = next;
		html += escapeHtml(token.content);
	}
	return kind === 'plain' ? html : `${html}</span>`;
}

export async function highlightMetricSql(code: string, lang: 'sql' | 'python'): Promise<string> {
	const grammar = grammars[lang];
	if (!grammar) return escapeHtml(code);
	try {
		highlighter ??= createHighlighterCore({
			themes: [theme],
			langs: [],
			engine: createJavaScriptRegexEngine(),
		});
		const core = await highlighter;
		if (!core.getLoadedLanguages().includes(lang)) await core.loadLanguage(grammar);
		const { tokens } = core.codeToTokens(code, {
			lang,
			theme: theme.name,
			tokenizeTimeLimit: 0,
		});
		return tokens.map(renderLine).join('\n');
	} catch {
		return escapeHtml(code);
	}
}
