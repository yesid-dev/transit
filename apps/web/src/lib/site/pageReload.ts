import { version } from '$app/env';
import { preloadCode, refreshAll } from '$app/navigation';
import { match } from '$app/paths';
import { claimFreshnessReload, navigateDocument } from '#lib/pwa/appVersion.ts';
import { cancelBody, dropAnswers, prepareAnswers, type PageAnswers } from './pageDataFetch.ts';

/** Long enough for a cold server's first answer. Past it the visitor is told. */
const ANSWER_LIMIT_MS = 20_000;
/** A trip leads to its departure, and an old address to the current one. More is a loop. */
const HOP_LIMIT = 5;
/**
 * What SvelteKit asks for when it loads the root layout and the page again. Every page a waiting
 * page is or leads to has these two and no other layout.
 */
const LAYOUT_AND_PAGE = '11';

/** The address SvelteKit asks for a page's data. */
function dataAddress(page: URL): string {
	const url = new URL(page);
	url.hash = '';
	url.pathname = page.pathname.endsWith('.html')
		? `${page.pathname}__data.json`
		: `${page.pathname.replace(/\/$/, '')}/__data.json`;
	if (page.pathname.endsWith('/')) url.searchParams.append('x-sveltekit-trailing-slash', '1');
	url.searchParams.append('x-sveltekit-invalidated', LAYOUT_AND_PAGE);
	return url.href;
}

/** The first line of a page's data says whether it can be drawn; the rest are its late readings. */
async function firstLine(body: ReadableStream<Uint8Array>): Promise<string> {
	const reader = body.getReader();
	// SvelteKit refuses bytes that are not UTF-8, so they are refused here first.
	const decoder = new TextDecoder(undefined, { fatal: true });
	let text = '';
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			const part = decoder.decode(value, { stream: true });
			const end = part.indexOf('\n');
			if (end >= 0) return text + part.slice(0, end);
			text += part;
		}
	} finally {
		// The download goes on for the other copy, and stops once that one is cancelled too.
		cancelBody(reader);
	}
}

interface PageStart {
	type?: unknown;
	/** Where a redirect leads. */
	location?: unknown;
	nodes?: ({ type?: string; error?: { status?: number } } | null)[];
}

/** Where a usable start leads: null for a page that can be drawn. Undefined when it is not usable. */
function nextStop({ type, location, nodes }: PageStart, from: URL): URL | null | undefined {
	if (type === 'redirect')
		return typeof location === 'string' && location ? new URL(location, from) : undefined;
	const drawable =
		type === 'data' &&
		Array.isArray(nodes) &&
		!nodes.some((node) => node?.type === 'error' && (node.error?.status ?? 500) >= 500);
	return drawable ? null : undefined;
}

/** The data of the page at this address, already known to be usable, and where it leads. */
async function usableAnswer(page: URL, signal: AbortSignal) {
	let kept: ReadableStream<Uint8Array> | null = null;
	try {
		const response = await fetch(dataAddress(page), { signal });
		kept = response.body;
		if (response.ok && kept) {
			const [read, rest] = kept.tee();
			kept = rest;
			const next = nextStop(JSON.parse(await firstLine(read)) as PageStart, page);
			const { status, headers } = response;
			if (next !== undefined) return { next, response: new Response(rest, { status, headers }) };
		}
	} catch {
		// Offline, cut, late or not data.
	}
	cancelBody(kept);
	return null;
}

/** Whether the code of the page at this address is here, so that opening it needs no connection. */
async function codeLoaded(page: URL, signal: AbortSignal): Promise<boolean> {
	const cut = new Promise<false>((resolve) => {
		signal.addEventListener('abort', () => resolve(false), { once: true });
	});
	const load = async () => {
		const route = await match(page);
		if (route) await preloadCode(route.id);
		return true;
	};
	return !signal.aborted && (await Promise.race([load().catch(() => false), cut]));
}

/**
 * The page's data by its address, and that of each page it redirects to on this site: SvelteKit
 * follows a redirect with a request of its own, which must not fail either. Null when any of them
 * is not usable, or when the visitor has left.
 */
async function checkedAnswers(href: string, stillWanted: () => boolean) {
	const cut = new AbortController();
	const limit = setTimeout(() => cut.abort(), ANSWER_LIMIT_MS);
	const answers: PageAnswers = new Map();
	let newer = false;
	try {
		for (let page = new URL(href); answers.size < HOP_LIMIT && stillWanted(); ) {
			const address = dataAddress(page);
			const answer = answers.has(address) ? null : await usableAnswer(page, cut.signal);
			if (!answer) break;
			answers.set(address, answer.response);
			const served = answer.response.headers.get('x-sveltekit-version');
			newer ||= Boolean(served) && served !== version;
			if (answer.next?.origin === page.origin) {
				page = answer.next;
				continue;
			}
			// The code of a newer version is not this tab's: that page is opened as a document.
			const ready = newer || answers.size === 1 || (await codeLoaded(page, cut.signal));
			if (ready) return { answers, target: page.href, newer };
			break;
		}
	} finally {
		clearTimeout(limit);
	}
	dropAnswers(answers);
	return null;
}

/**
 * Loads the current page's data again without risking the page. SvelteKit draws the full error page
 * when a refresh gets no usable answer (the visitor is offline, the tab just woke, a 5xx). So the
 * answer is fetched and checked first, then prepared for SvelteKit's own request.
 * Returns false, with the page untouched, when there was no usable answer.
 *
 * This tab never draws the data of a newer version: that page is opened as a document. A page that
 * reloads by itself may do so once a minute; when the visitor `pressed` for it, always.
 */
export async function reloadPage(
	href: string,
	stillWanted: () => boolean,
	pressed = false,
): Promise<boolean> {
	const checked = await checkedAnswers(href, stillWanted);
	if (!checked) return false;
	const { answers, target, newer } = checked;
	if (!stillWanted()) {
		dropAnswers(answers);
		return false;
	}
	if (newer) {
		dropAnswers(answers);
		if (!pressed && !claimFreshnessReload(target)) return false;
		navigateDocument(target, 'replace');
		// This page ends when the document arrives. If it never does, the visitor is told.
		await new Promise((resolve) => setTimeout(resolve, ANSWER_LIMIT_MS));
		return false;
	}
	prepareAnswers(answers);
	try {
		await refreshAll();
	} finally {
		dropAnswers(answers);
	}
	return true;
}
