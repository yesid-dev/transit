import { fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { goto, pushState, replaceState } from '$app/navigation';
import { searchTransit } from '#lib/search/transitSearch.ts';
import SearchSheet from './SearchSheet.svelte';

// What the router does to page.state when the reader goes Back or Forward between two entries.
const kit = vi.hoisted(() => ({ popState: () => {}, forward: () => {} }));
vi.mock('$app/state', async () => {
	const { createPageState } = await import('../../../tests/pageState.svelte.ts');
	const page = createPageState<{ state: App.PageState }>({ state: {} });
	kit.popState = () => page.set({ state: {} });
	kit.forward = () => page.set({ state: { searchSheet: true } });
	return { page: page.page };
});
vi.mock('$app/navigation', async () => {
	const { page } = await import('$app/state');
	return {
		goto: vi.fn(),
		pushState: vi.fn((_url: string, state: App.PageState) => {
			page.state = state;
		}),
		replaceState: vi.fn((_url: string, state: App.PageState) => {
			page.state = state;
		}),
	};
});

let back: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	back = vi.spyOn(history, 'back').mockImplementation(() => kit.popState());
});
afterEach(() => {
	kit.popState();
	vi.restoreAllMocks();
	vi.clearAllMocks();
	document.body.replaceChildren();
});

const routes = [{ id: '161', short: '161', long: 'Van Horne', type: 3 }];
const stops = [{ id: 's1', code: '5001', name: 'Van Horne / Querbes', lat: 0, lon: 0 }];

// The shell as the layout renders it: the page beside the header that holds the trigger.
function open(query = 'van') {
	const shell = document.createElement('div');
	shell.dataset.slot = 'app-shell';
	const header = shell.appendChild(document.createElement('div'));
	const behind = shell.appendChild(document.createElement('main'));
	document.body.append(shell);
	const list = searchTransit({ query }, { routes, stops, vehicles: [] });
	const view = render(
		SearchSheet,
		{
			target: header,
			props: {
				locale: 'en',
				providerId: 'stm',
				url: new URL('https://transit.local/'),
				list,
				query,
				label: 'Search the network',
			},
		},
		{ baseElement: document.body },
	);
	const trigger = view.getByRole('button', { name: 'Search the network' });
	return { ...view, trigger, behind };
}

async function show(view: ReturnType<typeof open>) {
	await fireEvent.click(view.trigger);
	const dialog = await view.findByRole('dialog', { name: 'Search' });
	return { dialog, field: within(dialog).getByRole('combobox', { name: 'Search the network' }) };
}

it('opens a search dialog over an inert page; Escape closes it, keeps the text and returns focus', async () => {
	const view = open();
	expect(view.trigger).toHaveAttribute('aria-haspopup', 'dialog');
	const { dialog, field } = await show(view);
	await waitFor(() => expect(field).toHaveFocus());
	expect(pushState).toHaveBeenCalledWith('', { searchSheet: true });
	expect(view.behind).toHaveAttribute('inert');
	expect(view.trigger.closest('[inert]')).not.toBeNull();
	expect(within(dialog).getByRole('option', { name: 'Line 161 · Van Horne' })).toBeVisible();

	await fireEvent.keyDown(field, { key: 'Escape' });
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(back).toHaveBeenCalledOnce();
	expect(view.behind).not.toHaveAttribute('inert');
	await waitFor(() => expect(view.trigger).toHaveFocus());

	const again = await show(view);
	expect(again.field).toHaveValue('van');
});

it('the back gesture closes the sheet and returns focus to the trigger', async () => {
	const view = open();
	await show(view);
	kit.popState();
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(back).not.toHaveBeenCalled();
	await waitFor(() => expect(view.trigger).toHaveFocus());
});

// The record must be an ordinary navigation from the page the search began on: SvelteKit
// treats Back between two entries with one navigation index as shallow and renders nothing.
it("a chosen row leaves the sheet's own entry first, then opens the record", async () => {
	const view = open();
	const { dialog } = await show(view);
	const row = within(dialog).getByRole('option', { name: 'Line 161 · Van Horne' });
	expect(row).not.toHaveAttribute('data-sveltekit-replacestate');
	expect(await fireEvent.click(row)).toBe(false); // the sheet leads the way, not the link
	await waitFor(() => expect(goto).toHaveBeenCalledOnce());
	expect(back).toHaveBeenCalledOnce();
	expect(back.mock.invocationCallOrder[0]).toBeLessThan(
		vi.mocked(goto).mock.invocationCallOrder[0]!,
	);
	expect(vi.mocked(goto).mock.calls[0]).toEqual([expect.stringMatching(/^\/lines\/161/)]);
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(view.trigger).not.toHaveFocus();
	expect(view.behind).not.toHaveAttribute('inert');
	expect((await show(view)).field).toHaveValue('');
});

it('Enter with nothing highlighted leaves the sheet, then opens the search page', async () => {
	const view = open();
	const { field } = await show(view);
	await fireEvent.keyDown(field, { key: 'Enter' });
	await waitFor(() => expect(goto).toHaveBeenCalledOnce());
	expect(back).toHaveBeenCalledOnce();
	expect(vi.mocked(goto).mock.calls[0]).toEqual([expect.stringMatching(/^\/search\?q=van/)]);
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
});

it('Forward onto the sheet reopens it with the field focused; Close goes back once', async () => {
	const view = open();
	await show(view);
	kit.popState();
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	kit.forward();
	const dialog = await view.findByRole('dialog', { name: 'Search' });
	const field = within(dialog).getByRole('combobox', { name: 'Search the network' });
	await waitFor(() => expect(field).toHaveFocus());
	expect(field).toHaveValue('van');
	expect(view.behind).toHaveAttribute('inert');
	expect(pushState).toHaveBeenCalledOnce();

	await fireEvent.click(within(dialog).getByRole('button', { name: 'Close search' }));
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(back).toHaveBeenCalledOnce();
	await waitFor(() => expect(view.trigger).toHaveFocus());
});

it('Forward onto the sheet with the button hidden (a wide header) drops the flag, never a hidden sheet', async () => {
	const view = open();
	await show(view);
	kit.popState();
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	view.trigger.style.display = 'none';
	kit.forward();
	await waitFor(() => expect(replaceState).toHaveBeenCalledWith('', { searchSheet: undefined }));
	expect(view.queryByRole('dialog')).toBeNull();
	expect(view.behind).not.toHaveAttribute('inert');
});

// From 1024 to 1279 px the phone trigger is hidden and an icon button beside the page links
// opens the same sheet; focus and the history entry follow that button.
it('opens from the icon button beside the page links and gives focus back to it', async () => {
	const view = open();
	const header = view.trigger.parentElement!;
	header.dataset.slot = 'site-header';
	const beside = header.appendChild(document.createElement('button'));
	beside.dataset.slot = 'nav-search-button';
	beside.setAttribute('aria-label', 'Search the network');
	view.trigger.style.display = 'none';
	beside.addEventListener('click', () => view.component.show());

	await fireEvent.click(beside);
	const dialog = await view.findByRole('dialog', { name: 'Search' });
	const field = within(dialog).getByRole('combobox', { name: 'Search the network' });
	await waitFor(() => expect(field).toHaveFocus());
	expect(pushState).toHaveBeenCalledWith('', { searchSheet: true });
	await fireEvent.keyDown(field, { key: 'Escape' });
	await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
	expect(back).toHaveBeenCalledOnce();
	await waitFor(() => expect(beside).toHaveFocus());

	kit.forward();
	await view.findByRole('dialog', { name: 'Search' });
	expect(replaceState).not.toHaveBeenCalled();
});

it('pads cleanly for overlay keyboards and avoids double-padding when the layout viewport resizes', async () => {
	const target = new EventTarget();
	let height = 800;
	let offsetTop = 0;
	let innerHeight = 800;
	const viewport = Object.defineProperties(target, {
		height: { get: () => height },
		offsetTop: { get: () => offsetTop },
		scale: { value: 1 },
	});
	const originalViewport = window.visualViewport;
	const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
	Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
	Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => innerHeight });
	try {
		const view = open();
		const { dialog } = await show(view);
		expect(dialog.style.getPropertyValue('--search-sheet-top')).toBe('0px');
		expect(dialog.style.getPropertyValue('--search-sheet-bottom')).toBe('0px');

		// Overlay keyboard (iOS Safari): layout viewport stays 800 px while visualViewport shrinks and shifts.
		height = 460;
		offsetTop = 24;
		target.dispatchEvent(new Event('resize'));
		await waitFor(() => {
			expect(dialog.style.getPropertyValue('--search-sheet-top')).toBe('24px');
			expect(dialog.style.getPropertyValue('--search-sheet-bottom')).toBe('316px');
		});

		// Visual viewport scroll moves the visible band back to the top.
		offsetTop = 0;
		target.dispatchEvent(new Event('scroll'));
		await waitFor(() => {
			expect(dialog.style.getPropertyValue('--search-sheet-top')).toBe('0px');
			expect(dialog.style.getPropertyValue('--search-sheet-bottom')).toBe('340px');
		});

		// Native layout-resizing keyboard (interactive-widget=resizes-content): zero extra bottom padding.
		innerHeight = 460;
		window.dispatchEvent(new Event('resize'));
		await waitFor(() => {
			expect(dialog.style.getPropertyValue('--search-sheet-top')).toBe('0px');
			expect(dialog.style.getPropertyValue('--search-sheet-bottom')).toBe('0px');
		});
	} finally {
		Object.defineProperty(window, 'visualViewport', {
			configurable: true,
			value: originalViewport,
		});
		if (originalInnerHeight) {
			Object.defineProperty(window, 'innerHeight', originalInnerHeight);
		}
	}
});
