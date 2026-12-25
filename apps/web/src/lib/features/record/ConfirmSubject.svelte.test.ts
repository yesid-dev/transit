import { render, screen } from '@testing-library/svelte';
import { createRawSnippet, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IdentityReading } from '#lib/server/lateIdentity.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import ConfirmSubjectHarness from './ConfirmSubjectHarness.svelte';

const { language, refreshAll } = vi.hoisted(() => ({
	language: { value: 'en' as 'en' | 'fr' },
	refreshAll: vi.fn<() => Promise<void>>(),
}));
vi.mock('#lib/i18n/index.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/i18n/index.ts')>()),
	getLocale: () => language.value,
}));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), refreshAll }));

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
		heading: { title: 'Line 41' },
		children: createRawSnippet(() => ({ render: () => '<p>The page itself</p>' })),
	};
}

beforeEach(() => {
	language.value = 'en';
	vi.useFakeTimers();
	vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
	vi.stubGlobal('fetch', fetcher);
	fetcher.mockReset().mockImplementation(async () => Response.json({}));
	refreshAll.mockReset().mockReturnValue(new Promise(() => {}));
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
	expect(refreshAll).not.toHaveBeenCalled();
});

it('loads the page again when what it was built without has arrived, and stops at last', async () => {
	const { rerender } = render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	expect(refreshAll).toHaveBeenCalledTimes(1);
	expect(screen.queryByText('The page itself')).toBeNull();
	// Each new answer comes from a server that had no timetable either.
	for (let lap = 0; lap < 4; lap += 1) {
		await rerender(subject(Promise.resolve(available(true))));
		await vi.advanceTimersByTimeAsync(1);
	}
	expect(refreshAll).toHaveBeenCalledTimes(3);
	expect(screen.getByText('Transit could not load this line right now.')).toBeInTheDocument();
	screen.getByRole('button', { name: 'Try again' }).click();
	await vi.advanceTimersByTimeAsync(1);
	expect(refreshAll).toHaveBeenCalledTimes(4);
	expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('says so in place when loading the page again brings nothing new', async () => {
	refreshAll.mockResolvedValue();
	render(ConfirmSubjectHarness, subject(Promise.resolve(available(true))));
	await vi.advanceTimersByTimeAsync(1);
	expect(refreshAll).toHaveBeenCalledTimes(1);
	expect(screen.getByText('Transit could not load this line right now.')).toBeInTheDocument();
	expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it.each([
	['en', 'Transit could not load this line right now.', 'Try again'],
	['fr', 'Transit n’a pas pu charger cette ligne pour le moment.', 'Réessayer'],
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
		expect(refreshAll).toHaveBeenCalledTimes(1);
		expect(screen.queryByText(sentence)).toBeNull();
		expect(noindex()).toBeNull();
	},
);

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
