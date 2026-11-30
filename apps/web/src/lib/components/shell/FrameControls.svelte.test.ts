import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import FrameControls from './FrameControls.svelte';
import { frameControlsState, frameCopy } from './frameControlsState';
import { frameClock } from '#lib/site/frameState.ts';

const navigation = vi.hoisted(() => ({
	goto: vi.fn(async (_href: string | URL, _options?: unknown) => {}),
}));
vi.mock('$app/navigation', async (importOriginal) => ({
	...(await importOriginal<typeof import('$app/navigation')>()),
	goto: navigation.goto,
}));

afterEach(() => {
	vi.restoreAllMocks();
	navigation.goto.mockClear();
});

it('keeps the shared view and period cards when no screen controls are registered', async () => {
	const url = new URL('https://transit.example/');
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	const { rerender } = render(FrameControls, {
		props: {
			locale: 'en',
			url,
			clock,
			frame: frameControlsState(url, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	const view = screen.getByRole('group', { name: 'View' });
	const period = screen.getByRole('group', { name: 'Period' });
	const before = [view, period].map((card) => card.innerHTML);
	await rerender({
		extension: { between: createRawSnippet(() => ({ render: () => '<p>Layer</p>' })) },
	});
	expect(within(screen.getByRole('group', { name: 'View' })).getByText('Layer')).toBeVisible();
	expect(screen.queryByRole('group', { name: 'Period' })).toBeNull();
	await rerender({ extension: undefined });
	const after = ['View', 'Period'].map((name) => screen.getByRole('group', { name }).innerHTML);
	expect(after.map(stripIds)).toEqual(before.map(stripIds));
});

function stripIds(markup: string) {
	return markup.replace(/(?:id|aria-controls)="[^"]*"/g, '');
}

it.each(['en', 'fr'] as const)('renders one selected View hint in %s', async (locale) => {
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	const live = new URL('https://transit.example/vehicles?frameMode=live');
	const record = new URL('https://transit.example/vehicles?frameMode=record');
	const copy = frameCopy[locale];
	const { rerender } = render(FrameControls, {
		props: {
			locale,
			clock,
			url: live,
			frame: frameControlsState(live, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	const view = within(screen.getByRole('group', { name: copy.view }));
	expect(view.getAllByText(copy.viewHint.live, { exact: true })).toHaveLength(1);
	expect(view.queryByText(copy.viewHint.record, { exact: true })).toBeNull();
	await rerender({ url: record, frame: frameControlsState(record, clock) });
	expect(view.getAllByText(copy.viewHint.record, { exact: true })).toHaveLength(1);
	expect(view.queryByText(copy.viewHint.live, { exact: true })).toBeNull();
});

it.each([
	['en', false, 'Choose dates', 'Close controls'],
	['en', true, 'Choose dates', 'Close'],
	['fr', false, 'Choisir des dates', 'Fermer les options'],
	['fr', true, 'Choisir des dates', 'Fermer'],
] as const)(
	'opens the %s custom date picker modal sheet on mobile (window: %s)',
	async (locale, wide, title, close) => {
		vi.spyOn(window, 'matchMedia').mockImplementation(
			(query) =>
				Object.assign(new EventTarget(), {
					matches: wide && query === '(min-width: 768px)',
				}) as MediaQueryList,
		);
		const url = new URL('https://transit.example/?frameMode=record');
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		render(FrameControls, {
			props: {
				locale,
				url,
				clock,
				frame: frameControlsState(url, clock),
				context: { presentation: 'mobile', closeSheet: vi.fn() },
			},
		});
		await fireEvent.click(screen.getByRole('button', { name: frameCopy[locale].custom }));
		const dialog = await screen.findByRole('dialog', { name: title });
		expect(within(dialog).getAllByRole('button', { name: close })).toHaveLength(1);
		expect(dialog.querySelector('[data-slot="sheet-footer"]')).toBeNull();
		expect(dialog).not.toHaveAttribute('data-lenis-prevent');
	},
);

it.each(['en', 'fr'] as const)(
	'toggles custom date inputs inline inside the desktop Period card in %s',
	async (locale) => {
		const url = new URL('https://transit.example/?frameMode=record');
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		const copy = frameCopy[locale];
		render(FrameControls, {
			props: {
				locale,
				url,
				clock,
				frame: frameControlsState(url, clock),
				context: { presentation: 'desktop', closeSheet: vi.fn() },
			},
		});
		const period = screen.getByRole('group', { name: copy.period });
		const trigger = within(period).getByRole('button', { name: copy.custom });
		expect(trigger).toHaveAttribute('aria-expanded', 'false');
		expect(within(period).queryByLabelText(copy.from)).toBeNull();
		await fireEvent.click(trigger);
		expect(trigger).toHaveAttribute('aria-expanded', 'true');
		expect(screen.queryByRole('dialog')).toBeNull();
		const fromInput = within(period).getByLabelText(copy.from) as HTMLInputElement;
		const toInput = within(period).getByLabelText(copy.to) as HTMLInputElement;
		await fireEvent.input(fromInput, { target: { value: '2026-11-10' } });
		await fireEvent.input(toInput, { target: { value: '2026-11-12' } });
		await fireEvent.click(within(period).getByRole('button', { name: copy.apply }));
		await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledOnce());
		const target = new URL(String(navigation.goto.mock.calls[0]![0]), url);
		expect(target.searchParams.get('recordFrom')).toBe('2026-11-10');
		expect(target.searchParams.get('recordTo')).toBe('2026-11-12');
		expect(trigger).toHaveAttribute('aria-expanded', 'false');
	},
);

it('renders Days and Time of day cuts on multi-day Record screens and navigates with day_type and time_band', async () => {
	const url = new URL('https://transit.example/lines?frameMode=record');
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	render(FrameControls, {
		props: {
			locale: 'en',
			url,
			clock,
			frame: frameControlsState(url, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	const days = screen.getByRole('group', { name: 'Days' });
	const timeOfDay = screen.getByRole('group', { name: 'Time of day' });
	await fireEvent.click(within(days).getByRole('radio', { name: 'Weekdays' }));
	await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(1));
	expect(new URL(String(navigation.goto.mock.calls[0]![0]), url).searchParams.get('day_type')).toBe(
		'weekday',
	);
	await fireEvent.click(within(timeOfDay).getByRole('radio', { name: 'Morning' }));
	await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(2));
	expect(
		new URL(String(navigation.goto.mock.calls[1]![0]), url).searchParams.get('time_band'),
	).toBe('morning');
});

it('shows Days only on daily-grain vehicle Record screens and hides both on receipt and live mode', () => {
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	const vehiclesUrl = new URL('https://transit.example/vehicles?frameMode=record');
	const { unmount } = render(FrameControls, {
		props: {
			locale: 'en',
			url: vehiclesUrl,
			clock,
			frame: frameControlsState(vehiclesUrl, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	expect(screen.getByRole('group', { name: 'Days' })).toBeVisible();
	expect(screen.queryByRole('group', { name: 'Time of day' })).toBeNull();
	unmount();

	const receiptUrl = new URL('https://transit.example/receipt?frameMode=record');
	render(FrameControls, {
		props: {
			locale: 'en',
			url: receiptUrl,
			clock,
			frame: frameControlsState(receiptUrl, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	expect(screen.queryByRole('group', { name: 'Days' })).toBeNull();
	expect(screen.queryByRole('group', { name: 'Time of day' })).toBeNull();
});

it.each([
	['/lines/51?provider=stm&recordFrom=2026-11-20&recordTo=2026-11-26', 'live'],
	['/stop/S1?provider=stm&tab=detail&frameMode=live', 'record'],
] as const)('switches %s with one navigation to the view address', async (path, mode) => {
	const url = new URL(`https://transit.example${path}`);
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	render(FrameControls, {
		props: {
			locale: 'en',
			url,
			clock,
			frame: frameControlsState(url, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	const choice = mode === 'live' ? frameCopy.en.live : frameCopy.en.record;
	await fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${choice}`) }));
	await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledOnce());
	const target = new URL(String(navigation.goto.mock.calls[0]![0]), url);
	// The pages redirect `tab=detail`; carrying it would load the page a second time.
	expect(target.searchParams.has('tab')).toBe(false);
	expect(target.searchParams.get('frameMode')).toBe(mode);
});
