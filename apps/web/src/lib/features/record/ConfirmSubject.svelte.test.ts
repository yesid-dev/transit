import { render, screen } from '@testing-library/svelte';
import { createRawSnippet, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IdentityReading } from '#lib/server/lateIdentity.ts';
import { parseCityId } from '#lib/engine/cityId.ts';

import ConfirmSubjectCutHarness from './ConfirmSubjectCutHarness.svelte';
import ConfirmSubjectHarness from './ConfirmSubjectHarness.svelte';

const { language, reloadPage, navigating, page, reportClientError } = vi.hoisted(() => ({
	navigating: { to: null as { url: URL } | null, complete: null as Promise<void> | null },
	page: {
		url: new URL('https://transit.test/lines/41?provider=demo'),
		route: { id: '/[[lang=locale]]/lines/[id]' },
	},
	reportClientError: vi.fn(),
	language: { value: 'en' as 'en' | 'fr' },
	reloadPage:
		vi.fn<(href: string, stillWanted: () => boolean, pressed?: boolean) => Promise<boolean>>(),
}));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn() }));
vi.mock('$app/state', () => ({
	navigating,
	page,
}));
vi.mock('#lib/site/pageReload.ts', () => ({ reloadPage }));
vi.mock('#lib/site/clientReport.ts', () => ({ reportClientError }));

const fetcher = vi.fn(async (_url: string) => Response.json({}));
const available = (refresh?: true): IdentityReading => ({
	kind: 'answer',
	answer: { state: 'available', ...(refresh ? { refresh } : {}) },
});
const noindex = () => document.head.querySelector('meta[name="robots"][content="noindex"]');

type Props = ComponentProps<typeof ConfirmSubjectHarness>;
function subject(identity: Promise<IdentityReading>): Props {
	return {
		locale: language.value,
		kind: 'line',
		id: '41',
		city: parseCityId('demo'),
		confirming: { from: '2026-11-08', to: '2026-11-14', identity },
		heading: createRawSnippet(() => ({ render: () => '<h1>Line 41</h1>' })),
		view: 'record',
		waiting: { shape: 'answer' },
		children: createRawSnippet(() => ({ render: () => '<p>The page itself</p>' })),
	};
}

beforeEach(() => {
	language.value = 'en';
	vi.useFakeTimers();
	vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
	vi.stubGlobal('fetch', fetcher);
	fetcher.mockReset().mockImplementation(async () => Response.json({}));
	navigating.to = navigating.complete = null;
	page.url = new URL('https://transit.test/lines/41?provider=demo');
	reportClientError.mockReset();
	reloadPage.mockReset().mockReturnValue(new Promise(() => {}));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it('keeps the title and the waiting state until the subject is confirmed', async () => {
	const identity = Promise.withResolvers<IdentityReading>();
	const { container } = render(ConfirmSubjectHarness, subject(identity.promise));
	expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Line 41');
	expect(container.querySelector('[data-record-pending]')).toBeInTheDocument();
	// Still waiting is not an answer: a crawler must not drop a real page for it.
	expect(noindex()).toBeNull();
	expect(screen.queryByText('The page itself')).toBeNull();

	identity.resolve(available());
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByText('The page itself')).toBeInTheDocument();
	expect(noindex()).toBeNull();
	expect(reloadPage).not.toHaveBeenCalled();
});

it('loads the page again when what it was built without has arrived, and stops at last', async () => {
	const { rerender } = render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(1);
	expect(screen.queryByText('The page itself')).toBeNull();
	// Each new answer comes from a server that had no timetable either.
	for (let lap = 0; lap < 4; lap += 1) {
		await rerender(subject(Promise.resolve(available(true))));
		await vi.advanceTimersByTimeAsync(1);
	}
	expect(reloadPage).toHaveBeenCalledTimes(3);
	expect(screen.getByText('This line could not be loaded right now.')).toBeInTheDocument();
	screen.getByRole('button', { name: 'Try again' }).click();
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(4);
	expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('starts a new count for the other view of the same line', async () => {
	const { rerender } = render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	for (let lap = 0; lap < 4; lap += 1) {
		await vi.advanceTimersByTimeAsync(1);
		await rerender(subject(Promise.resolve(available(true))));
	}
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(3);
	await rerender({ ...subject(Promise.resolve(available(true))), view: 'live' });
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(4);
});

it('shows no failure to a visitor who is leaving while the page reloads', async () => {
	const leaving = Promise.withResolvers<void>();
	navigating.complete = leaving.promise;
	reloadPage.mockResolvedValue(false);
	const { unmount } = render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.queryByText('This line could not be loaded right now.')).toBeNull();
	unmount();
	leaving.resolve();
	await vi.advanceTimersByTimeAsync(1);
	expect(reportClientError).not.toHaveBeenCalled();
});

it('drops its reload once the visitor is on the way elsewhere or the address has changed', async () => {
	render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	const [href, stillWanted] = reloadPage.mock.lastCall!;
	expect(href).toBe('https://transit.test/lines/41?provider=demo');
	expect(stillWanted()).toBe(true);
	navigating.to = { url: new URL('https://transit.test/lines') };
	expect(stillWanted()).toBe(false);
	navigating.to = null;
	page.url = new URL('https://transit.test/lines/41?provider=demo&direction=1');
	expect(stillWanted()).toBe(false);
});

it('loads the page again when the visitor stayed after all, once the last click is over', async () => {
	const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	reloadPage.mockImplementationOnce(async () => {
		navigating.to = { url: new URL('https://transit.test/lines') };
		navigating.complete = first.promise;
		return false;
	});
	render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	// A second click replaces the first, which ends as aborted.
	navigating.complete = second.promise;
	first.reject(new Error('navigation aborted'));
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(1);
	navigating.to = navigating.complete = null;
	second.reject(new Error('navigation cancelled'));
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(2);
	expect(screen.queryByText('This line could not be loaded right now.')).toBeNull();
	expect(reportClientError).not.toHaveBeenCalled();
});

it('says so at once when what could answer is known to be hours late', async () => {
	const late: IdentityReading = {
		kind: 'answer',
		answer: { state: 'available', refresh: true, late: true },
	};
	const { rerender } = render(ConfirmSubjectHarness, subject(Promise.resolve(late)));
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByText('This line could not be loaded right now.')).toBeInTheDocument();
	expect(reloadPage).not.toHaveBeenCalled();
	expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ name: 'detail_page_unanswered' }),
	);
	screen.getByRole('button', { name: 'Try again' }).click();
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(1);
	expect(screen.queryByText('This line could not be loaded right now.')).toBeNull();
	// Still late: it says so again, with its Try again.
	await rerender(subject(Promise.resolve({ ...late })));
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByText('This line could not be loaded right now.')).toBeInTheDocument();
	expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
	expect(reloadPage).toHaveBeenCalledTimes(1);
});

it.each([
	['en', 'record', 'The record is temporarily unavailable.'],
	['fr', 'record', 'Le bilan est temporairement indisponible.'],
	['en', 'live', 'Live reports are temporarily unavailable.'],
	['fr', 'live', 'Les signalements en direct sont temporairement indisponibles.'],
] as const)(
	'names what is unavailable beside Try again (%s, %s)',
	async (locale, view, sentence) => {
		language.value = locale;
		reloadPage.mockResolvedValue(false);
		render(ConfirmSubjectHarness, { ...subject(Promise.resolve(available(true))), view });
		await vi.advanceTimersByTimeAsync(1);
		expect(screen.getByText(sentence)).toBeInTheDocument();
	},
);

it.each([
	['en', '404 · This line could not be found'],
	['fr', '404 · Cette ligne est introuvable'],
] as const)('names the page as not found once that is certain (%s)', async (locale, expected) => {
	language.value = locale;
	const identity = Promise.withResolvers<IdentityReading>();
	render(ConfirmSubjectHarness, subject(identity.promise));
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByTestId('page-title')).toHaveTextContent(/^$/);
	identity.resolve({ kind: 'answer', answer: { state: 'missing' } });
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByTestId('page-title')).toHaveTextContent(expected);
});

const missing: IdentityReading = { kind: 'answer', answer: { state: 'missing' } };
const hoursLate: IdentityReading = {
	kind: 'answer',
	answer: { state: 'available', refresh: true, late: true },
};
it.each([
	['record', 'turns out not to exist', missing, []],
	['live', 'turns out not to exist', missing, []],
	['record', 'gets no answer', { kind: 'unreachable' }, ['The record is temporarily unavailable.']],
	['live', 'gets no answer', { kind: 'busy' }, ['Live reports are temporarily unavailable.']],
	['live', 'is hours late', hoursLate, ['Live reports are temporarily unavailable.']],
] as const)('says one true thing when a %s page %s', async (view, _, answer, spoken) => {
	fetcher.mockImplementation(async () => Response.json({ identity: answer }));
	render(ConfirmSubjectHarness, { ...subject(Promise.resolve({ kind: 'busy' })), view });
	await vi.advanceTimersByTimeAsync(20_001);
	expect(screen.queryAllByRole('status').map((region) => region.textContent?.trim())).toEqual(
		spoken.map((words) => expect.stringContaining(words)),
	);
	expect(screen.queryByText(/on screen/)).toBeNull();
});

it.each([
	['record', 'The record is on screen.'],
	['live', 'Live reports are on screen.'],
] as const)('says so once a %s page that had to wait its turn is drawn', async (view, words) => {
	fetcher.mockImplementation(async () => Response.json({ identity: available(true) }));
	const props = { ...subject(Promise.resolve({ kind: 'busy' })), view };
	const { rerender } = render(ConfirmSubjectHarness, props);
	await vi.advanceTimersByTimeAsync(5_001);
	expect(screen.getByRole('status')).not.toHaveTextContent(words);
	await rerender({ ...props, confirming: undefined as never });
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByRole('status')).toHaveTextContent(words);
});

it('still says that it waits beside the time of its next attempt', async () => {
	render(ConfirmSubjectHarness, subject(Promise.resolve({ kind: 'busy', retryAfterMs: 8_000 })));
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getAllByRole('status').map((region) => region.textContent?.trim())).toEqual([
		expect.stringContaining('Still calculating the record.'),
		expect.stringContaining('Next attempt available at'),
	]);
});

it('tells a press on Try again from its own reloads', async () => {
	reloadPage.mockResolvedValue(false);
	render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage.mock.lastCall?.[2]).toBeFalsy();
	screen.getByRole('button', { name: 'Try again' }).click();
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(2);
	expect(reloadPage.mock.lastCall?.[2]).toBe(true);
});

it('gives way to the loaded page while the layout still reads its title', async () => {
	const { rerender } = render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	await rerender({ ...subject(new Promise(() => {})), confirming: undefined as never });
	expect(screen.getByText('The loaded page')).toBeInTheDocument();
	expect(screen.getByTestId('page-title')).toHaveTextContent(/^$/);
});

it('leaves no timer behind once it has its answer or is gone', async () => {
	const { unmount } = render(ConfirmSubjectHarness, subject(new Promise(() => {})));
	await vi.advanceTimersByTimeAsync(3_001);
	unmount();
	expect(vi.getTimerCount()).toBe(0);
});

it('keeps the shell waiting while it waits for a turn, and says so without scripts', async () => {
	const { container } = render(ConfirmSubjectHarness, subject(Promise.resolve({ kind: 'busy' })));
	await vi.advanceTimersByTimeAsync(1);
	expect(container.querySelector('[data-record-busy]')).toBeInTheDocument();
	expect(container.querySelector('[data-record-pending]')).toBeInTheDocument();
});

it.each([
	['offline, cut or refused', false],
	['answered with nothing new', true],
])('says so in place when loading the page again is %s', async (_, loaded) => {
	reloadPage.mockResolvedValue(loaded);
	render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	expect(reloadPage).toHaveBeenCalledTimes(1);
	expect(screen.getByText('This line could not be loaded right now.')).toBeInTheDocument();
	expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
	expect(reportClientError).toHaveBeenCalledExactlyOnceWith({
		kind: 'app',
		name: 'detail_page_reload_failed',
		route: '/[[lang=locale]]/lines/[id]',
		city: 'demo',
	});
});

it.each([
	['en', 'This line could not be loaded right now.', 'Try again'],
	['fr', 'Cette ligne n’a pas pu être chargée pour le moment.', 'Réessayer'],
] as const)(
	'asks again after 5 s, then 15 s, then says so in place with one Try again (%s)',
	async (locale, sentence, retry) => {
		language.value = locale;
		const { container } = render(ConfirmSubjectHarness, subject(Promise.resolve({ kind: 'busy' })));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(fetcher).toHaveBeenCalledTimes(1);
		const asked = new URL(String(fetcher.mock.calls[0]?.[0]), location.origin);
		expect(Object.fromEntries(asked.searchParams)).toEqual({
			screen: 'line',
			city: 'demo',
			id: '41',
			from: '2026-11-08',
			to: '2026-11-14',
			readings: 'identity',
		});
		expect(screen.queryByText(sentence)).toBeNull();
		expect(noindex()).toBeNull();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(screen.getByText(sentence)).toBeInTheDocument();
		expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Line 41');
		expect(container.querySelector('[data-slot="error-page"]')).toBeNull();
		expect(noindex()).toBeInTheDocument();

		fetcher.mockImplementation(async () => Response.json({ identity: available(true) }));
		screen.getByRole('button', { name: retry }).click();
		await vi.advanceTimersByTimeAsync(1);
		expect(reloadPage).toHaveBeenCalledTimes(1);
		expect(screen.queryByText(sentence)).toBeNull();
		expect(noindex()).toBeNull();
	},
);

it('leaves the page’s cards their own direction and days when they ask', async () => {
	const { locale: _locale, children: _children, ...props } = subject(Promise.resolve(available()));
	render(ConfirmSubjectCutHarness, props);
	await vi.advanceTimersByTimeAsync(1);
	screen.getByRole('button', { expanded: false }).click();
	await vi.advanceTimersByTimeAsync(1);
	const asked = new URL(String(fetcher.mock.calls[0]?.[0]), location.origin).searchParams;
	expect(asked.get('readings')).toBe('delayDistribution');
	expect(asked.get('page')).toBe('direction=1&day_type=weekday');
});

it('asks again when the stream never brings an answer', async () => {
	render(ConfirmSubjectHarness, subject(new Promise(() => {})));
	await vi.advanceTimersByTimeAsync(20_000);
	expect(fetcher).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(5_000);
	expect(fetcher).toHaveBeenCalledTimes(1);
});

it('shows the not-found state in place when the subject turns out not to exist', async () => {
	render(
		ConfirmSubjectHarness,
		subject(Promise.resolve({ kind: 'answer', answer: { state: 'missing' } })),
	);
	await vi.advanceTimersByTimeAsync(1);
	expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
		'This line could not be found',
	);
	expect(screen.getByRole('link', { name: 'Find a line' })).toHaveAttribute('href', '/lines');
	expect(noindex()).toBeInTheDocument();
	expect(fetcher).not.toHaveBeenCalled();
});
