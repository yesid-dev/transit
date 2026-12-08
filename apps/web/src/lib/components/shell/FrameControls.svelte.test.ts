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

it('keeps the shared view and period cards whether or not the map registers its controls', async () => {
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
	// Period stays its own card when the map adds its View controls.
	expect(within(screen.getByRole('group', { name: 'Period' })).queryByText('Layer')).toBeNull();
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

it.each(['desktop', 'mobile'] as const)(
	'renders top-level Days, Time of day, and expandable custom hours on the Record map (%s) and hides them in Live mode',
	async (presentation) => {
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		const recordUrl = new URL(
			'https://transit.example/map?frameMode=record&mapLayer=stops&dayType=weekend&timeOfDay=22-6',
		);
		const extension = {
			between: createRawSnippet(() => ({ render: () => '<p>Layer</p>' })),
		};
		const { rerender } = render(FrameControls, {
			props: {
				locale: 'en',
				url: recordUrl,
				clock,
				frame: frameControlsState(recordUrl, clock),
				context: { presentation, closeSheet: vi.fn() },
				extension,
			},
		});

		const days = screen.getByRole('group', { name: 'Days' });
		const timeOfDay = screen.getByRole('group', { name: 'Time of day' });
		expect(within(days).getByRole('radio', { name: 'Weekends' })).toBeChecked();
		// Custom hours leave named bands unchecked and display the active range.
		expect(within(timeOfDay).getByRole('radio', { name: 'All day' })).not.toBeChecked();
		expect(within(timeOfDay).getByText('22:00 – 06:00')).toBeVisible();

		await fireEvent.click(within(days).getByRole('radio', { name: 'Weekdays' }));
		await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(1));
		const dayTarget = new URL(String(navigation.goto.mock.calls[0]![0]), recordUrl);
		expect(dayTarget.searchParams.get('day_type')).toBe('weekday');
		expect(dayTarget.searchParams.has('dayType')).toBe(false);
		expect(navigation.goto.mock.calls[0]![1]).toMatchObject({ shallow: true });

		await fireEvent.click(within(timeOfDay).getByRole('radio', { name: 'Morning' }));
		await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(2));
		const bandTarget = new URL(String(navigation.goto.mock.calls[1]![0]), recordUrl);
		expect(bandTarget.searchParams.get('time_band')).toBe('morning');
		expect(bandTarget.searchParams.has('timeOfDay')).toBe(false);
		expect(navigation.goto.mock.calls[1]![1]).toMatchObject({ shallow: true });

		// Expand custom hours, pick a span, and apply.
		const customTrigger = within(timeOfDay).getByRole('button', { name: 'Choose other hours' });
		expect(customTrigger).toHaveAttribute('aria-expanded', 'false');
		await fireEvent.click(customTrigger);
		expect(customTrigger).toHaveAttribute('aria-expanded', 'true');
		await fireEvent.change(within(timeOfDay).getByRole('combobox', { name: 'From' }), {
			target: { value: '7' },
		});
		await fireEvent.change(within(timeOfDay).getByRole('combobox', { name: 'Until' }), {
			target: { value: '10' },
		});
		await fireEvent.click(within(timeOfDay).getByRole('button', { name: 'Show these hours' }));
		await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(3));
		const customTarget = new URL(String(navigation.goto.mock.calls[2]![0]), recordUrl);
		expect(customTarget.searchParams.get('timeOfDay')).toBe('7-10');
		expect(customTarget.searchParams.has('time_band')).toBe(false);
		expect(customTrigger).toHaveAttribute('aria-expanded', 'false');

		// Live mode hides both Days and Time of day on the map.
		const liveUrl = new URL('https://transit.example/map?frameMode=live');
		await rerender({ url: liveUrl, frame: frameControlsState(liveUrl, clock) });
		expect(screen.queryByRole('group', { name: 'Days' })).toBeNull();
		expect(screen.queryByRole('group', { name: 'Time of day' })).toBeNull();
	},
);

it('hides the Mode slicer on single-mode cities and renders bilingual options on multi-mode cities', async () => {
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	const url = new URL('https://transit.example/rankings?class=3:frequent');

	const { rerender } = render(FrameControls, {
		props: {
			locale: 'en',
			url,
			clock,
			frame: frameControlsState(url, clock, false, [3]),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
		},
	});
	expect(screen.queryByRole('group', { name: 'Mode' })).toBeNull();

	await rerender({
		frame: frameControlsState(url, clock, false, [3, 1, 0, 2, 4]),
	});
	const modeGroup = screen.getByRole('group', { name: 'Mode' });
	expect(within(modeGroup).getByRole('radio', { name: 'All' })).toBeChecked();
	for (const label of ['Bus', 'Metro', 'Light rail', 'Rail', 'Ferry']) {
		expect(within(modeGroup).getByRole('radio', { name: label })).toBeVisible();
	}

	await fireEvent.click(within(modeGroup).getByRole('radio', { name: 'Metro' }));
	await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(1));
	const target = new URL(String(navigation.goto.mock.calls[0]![0]), url);
	expect(target.searchParams.get('route_type')).toBe('1');
	// Switching mode clears an incompatible service class cut.
	expect(target.searchParams.has('class')).toBe(false);

	await rerender({
		locale: 'fr',
		url: new URL('https://transit.example/fr/lines?route_type=1'),
		frame: frameControlsState(
			new URL('https://transit.example/fr/lines?route_type=1'),
			clock,
			false,
			[3, 1, 0, 2, 4],
		),
	});
	const frGroup = screen.getByRole('group', { name: 'Mode' });
	expect(within(frGroup).getByRole('radio', { name: 'Métro' })).toBeChecked();
	for (const label of ['Tous', 'Autobus', 'Métro', 'Train léger', 'Train', 'Traversier']) {
		expect(within(frGroup).getByRole('radio', { name: label })).toBeVisible();
	}

	await fireEvent.click(within(frGroup).getByRole('radio', { name: 'Tous' }));
	await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledTimes(2));
	const cleared = new URL(
		String(navigation.goto.mock.calls[1]![0]),
		new URL('https://transit.example/fr/lines?route_type=1'),
	);
	expect(cleared.searchParams.has('route_type')).toBe(false);
});

it.each(['desktop', 'mobile'] as const)(
	'shows the Mode rail card on /map in Live and Record (%s) and replaces legacy vehicleType',
	async (presentation) => {
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		const liveMapUrl = new URL('https://transit.example/map?frameMode=live&vehicleType=3');
		const recordMapUrl = new URL(
			'https://transit.example/map?frameMode=record&mapLayer=stops&vehicleType=3',
		);
		const extension = {
			between: createRawSnippet(() => ({ render: () => '<p>Layer</p>' })),
		};
		const { rerender } = render(FrameControls, {
			props: {
				locale: 'en',
				url: liveMapUrl,
				clock,
				frame: frameControlsState(liveMapUrl, clock, false, [3, 1]),
				context: { presentation, closeSheet: vi.fn() },
				extension,
			},
		});
		// Live: Mode uses the same collapsible rail card as every other page, never an inline select.
		expect(screen.queryByRole('combobox', { name: 'Mode' })).toBeNull();
		const liveMode = screen.getByRole('group', { name: 'Mode' });
		expect(within(liveMode).getByRole('radio', { name: 'Bus' })).toBeChecked();
		await fireEvent.click(within(liveMode).getByRole('radio', { name: 'Metro' }));
		await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledOnce());
		const liveNext = new URL(String(navigation.goto.mock.calls[0]![0]), liveMapUrl);
		expect(liveNext.searchParams.get('route_type')).toBe('1');
		expect(liveNext.searchParams.has('vehicleType')).toBe(false);
		expect(navigation.goto.mock.calls[0]![1]).toMatchObject({ shallow: true });
		navigation.goto.mockClear();

		await rerender({
			url: recordMapUrl,
			frame: frameControlsState(recordMapUrl, clock, false, [3, 1]),
		});
		const modeGroup = screen.getByRole('group', { name: 'Mode' });
		expect(within(modeGroup).getByRole('radio', { name: 'Bus' })).toBeChecked();
		await fireEvent.click(within(modeGroup).getByRole('radio', { name: 'Metro' }));
		await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledOnce());
		const next = new URL(String(navigation.goto.mock.calls[0]![0]), recordMapUrl);
		expect(next.searchParams.get('route_type')).toBe('1');
		expect(next.searchParams.has('vehicleType')).toBe(false);
		expect(navigation.goto.mock.calls[0]![1]).toMatchObject({ shallow: true });
	},
);

function railCards(container: HTMLElement) {
	return [...container.querySelectorAll('[data-frame-controls] > [data-slot="controls-rail"]')].map(
		(card) => ({
			label: card.getAttribute('aria-label'),
			toggle: card.querySelector(':scope > .rail-card__header > button[aria-expanded]'),
		}),
	);
}

const mapExtension = {
	between: createRawSnippet(() => ({ render: () => '<p>Layer</p>' })),
	extra: createRawSnippet(() => ({ render: () => '<p>Map tools</p>' })),
};

it.each([
	['en', 'desktop'],
	['en', 'mobile'],
	['fr', 'desktop'],
	['fr', 'mobile'],
] as const)(
	'the %s map menu (%s) is the same menu as every page, with only View holding map controls',
	(locale, presentation) => {
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		const copy = frameCopy[locale];
		const prefix = locale === 'fr' ? '/fr' : '';
		const menu = (path: string, extension?: typeof mapExtension) => {
			const url = new URL(`https://transit.example${prefix}${path}`);
			const { container, unmount } = render(FrameControls, {
				props: {
					locale,
					url,
					clock,
					frame: frameControlsState(url, clock, false, [3, 1]),
					context: { presentation, closeSheet: vi.fn() },
					extension,
				},
			});
			const cards = railCards(container);
			const view = within(container).getByRole('group', { name: copy.view });
			const mapOnly = [...container.querySelectorAll('p')]
				.filter((node) => ['Layer', 'Map tools'].includes(node.textContent ?? ''))
				.map((node) => node.closest('[data-slot="controls-rail"]') === view);
			unmount();
			return {
				labels: cards.map((card) => card.label),
				toggles: cards.map((card) => card.toggle),
				mapOnly,
			};
		};

		const record = [copy.view, copy.period, copy.mode, copy.days, copy.timeOfDay];
		const mapRecord = menu('/map?frameMode=record&mapLayer=stops', mapExtension);
		const pageRecord = menu('/?frameMode=record');
		expect(mapRecord.labels).toEqual(record);
		expect(pageRecord.labels).toEqual(record);
		// Every section is its own collapsible card.
		for (const toggle of mapRecord.toggles) expect(toggle).toHaveAttribute('aria-expanded', 'true');
		// The map's own controls sit only inside View.
		expect(mapRecord.mapOnly).toEqual([true, true]);

		const live = [copy.view, copy.mode];
		const mapLive = menu('/map?frameMode=live', mapExtension);
		const pageLive = menu('/?frameMode=live');
		expect(mapLive.labels).toEqual(live);
		expect(pageLive.labels).toEqual(live);
		expect(mapLive.mapOnly).toEqual([true, true]);
	},
);

it('the map Period card shows the same presets, dates and note as every other page', async () => {
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	const card = (path: string, extension?: typeof mapExtension) => {
		const url = new URL(`https://transit.example${path}`);
		const { unmount } = render(FrameControls, {
			props: {
				locale: 'en',
				url,
				clock,
				frame: frameControlsState(url, clock),
				context: { presentation: 'desktop', closeSheet: vi.fn() },
				extension,
			},
		});
		const period = screen.getByRole('group', { name: 'Period' });
		const shape = {
			presets: within(period)
				.getByRole('radiogroup', { name: 'Period' })
				.querySelectorAll('[role="radio"]').length,
			custom: within(period).getAllByRole('button', { name: 'Choose other dates' }).length,
			note: /Record starts/.test(period.textContent ?? ''),
		};
		unmount();
		return shape;
	};
	const map = card('/map?frameMode=record&mapLayer=stops&period=7-days', mapExtension);
	expect(map).toEqual(card('/?frameMode=record&period=7-days'));
	expect(map.presets).toBeGreaterThan(0);
	expect(map.note).toBe(true);

	const url = new URL('https://transit.example/map?frameMode=record&mapLayer=stops');
	render(FrameControls, {
		props: {
			locale: 'en',
			url,
			clock,
			frame: frameControlsState(url, clock),
			context: { presentation: 'desktop', closeSheet: vi.fn() },
			extension: mapExtension,
		},
	});
	await fireEvent.click(
		within(screen.getByRole('radiogroup', { name: 'Period' })).getByRole('radio', {
			name: '28 days',
		}),
	);
	await vi.waitFor(() => expect(navigation.goto).toHaveBeenCalledOnce());
	const target = new URL(String(navigation.goto.mock.calls[0]![0]), url);
	expect(target.searchParams.get('period')).toBe('28-days');
	expect(target.searchParams.get('mapLayer')).toBe('stops');
});

it('opens the map View even when View is closed on the other pages', async () => {
	localStorage.setItem('transit:rail-view', 'false');
	localStorage.removeItem('transit:rail-map-view');
	try {
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		const url = new URL('https://transit.example/map?frameMode=live');
		const { rerender } = render(FrameControls, {
			props: {
				locale: 'en',
				url,
				clock,
				frame: frameControlsState(url, clock),
				context: { presentation: 'desktop', closeSheet: vi.fn() },
			},
		});
		// Before the map registers its controls, the card reads the shared View choice.
		const view = () =>
			within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name: /^View/ });
		expect(view()).toHaveAttribute('aria-expanded', 'false');
		await rerender({ extension: mapExtension });
		expect(view()).toHaveAttribute('aria-expanded', 'true');
		expect(localStorage.getItem('transit:rail-view')).toBe('false');
	} finally {
		localStorage.removeItem('transit:rail-view');
	}
});

it.each(['desktop', 'mobile'] as const)(
	'the map View card takes the same edges as the cards under it (%s)',
	(presentation) => {
		const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
		for (const query of ['frameMode=record&mapLayer=stops', 'frameMode=live']) {
			const url = new URL(`https://transit.example/map?${query}`);
			const { container, unmount } = render(FrameControls, {
				props: {
					locale: 'en',
					url,
					clock,
					frame: frameControlsState(url, clock, false, [3, 1]),
					context: { presentation, closeSheet: vi.fn() },
					extension: mapExtension,
				},
			});
			const paddings = [
				...container.querySelectorAll<HTMLElement>(
					'[data-frame-controls] > [data-slot="controls-rail"]',
				),
			].map((card) => card.style.padding);
			expect(paddings.length).toBeGreaterThan(1);
			expect(new Set(paddings).size, query).toBe(1);
			unmount();
		}
	},
);

it('uses the standard 12 px card stack gap on mobile map and keeps the compact 8 px gap on desktop map', () => {
	const clock = frameClock(null, new Date('2026-11-25T12:00:00Z'));
	const url = new URL('https://transit.example/map?frameMode=record&mapLayer=stops');
	const stackClasses = (presentation: 'desktop' | 'mobile', extension?: typeof mapExtension) => {
		const { container, unmount } = render(FrameControls, {
			props: {
				locale: 'en',
				url,
				clock,
				frame: frameControlsState(url, clock, false, [3, 1]),
				context: { presentation, closeSheet: vi.fn() },
				extension,
			},
		});
		const stack = container.querySelector('[data-frame-controls]')!;
		const classes = [...stack.classList];
		unmount();
		return classes;
	};

	expect(stackClasses('desktop', mapExtension)).toContain('gap-2');
	expect(stackClasses('desktop', mapExtension)).not.toContain('gap-3');
	expect(stackClasses('mobile', mapExtension)).toContain('gap-3');
	expect(stackClasses('mobile', mapExtension)).not.toContain('gap-2');
	expect(stackClasses('mobile')).toContain('gap-3');
	expect(stackClasses('desktop')).toContain('gap-3');
});
