import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { recordPageStampContext } from '#lib/site/recordPageStampContext.ts';
import RecordActionGroup from './RecordActionGroup.svelte';
import { defined } from '../../../tests/defined.ts';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	document.querySelectorAll('[role="dialog"]').forEach((element) => element.remove());
});

it('creates the direct export only when Download is pressed and releases the anchor', async () => {
	const createDownload = vi.fn(() => ({
		href: 'data:text/csv;charset=utf-8,vehicle_id',
		filename: 'map-reports-stm-en.csv',
	}));
	const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		expect(this.href).toBe('data:text/csv;charset=utf-8,vehicle_id');
		expect(this.download).toBe('map-reports-stm-en.csv');
		expect(this.isConnected).toBe(true);
	});
	const view = render(RecordActionGroup, {
		locale: 'en',
		href: 'https://transit.example/map',
		files: [],
		citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
		createDownload,
	});
	expect(view.getByRole('button', { name: 'Copy link' })).toBeVisible();
	expect(view.getByRole('button', { name: 'Cite' })).toBeVisible();
	expect(createDownload).not.toHaveBeenCalled();

	await fireEvent.click(view.getByRole('button', { name: 'Download' }));
	expect(createDownload).toHaveBeenCalledOnce();
	expect(click).toHaveBeenCalledOnce();
	expect(document.querySelector('a[download]')).toBeNull();
});

it.each([
	['en', false, 'Cite', 'Cite this record', 'Close'],
	['en', true, 'Cite', 'Cite this record', 'Close'],
	['fr', false, 'Citer', 'Citer ce bilan', 'Fermer'],
	['fr', true, 'Citer', 'Citer ce bilan', 'Fermer'],
] as const)(
	'renders %s Cite and Download (window: %s)',
	async (locale, wide, trigger, title, close) => {
		vi.spyOn(window, 'matchMedia').mockImplementation(
			(query) =>
				Object.assign(new EventTarget(), {
					matches: wide && query === '(min-width: 768px)',
				}) as MediaQueryList,
		);
		const view = render(RecordActionGroup, {
			locale,
			href: 'https://transit.example/record',
			files: [{ href: '/record.csv', label: 'CSV fixture', columns: ['date'] }],
			citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
		});
		await fireEvent.click(view.getByRole('button', { name: trigger }));
		const dialog = await view.findByRole('dialog', { name: title });
		const closeButtons = within(dialog).getAllByRole('button', { name: close });
		expect(closeButtons).toHaveLength(1);
		expect(dialog.querySelector('[data-slot="sheet-footer"]')).toBeNull();
		if (!wide) expect(dialog).toHaveClass('overscroll-contain');
		await fireEvent.click(defined(closeButtons[0], 'the close button'));

		const fr = locale === 'fr';
		await fireEvent.click(view.getByRole('button', { name: fr ? 'Télécharger' : 'Download' }));
		const download = await view.findByRole('dialog', {
			name: fr ? 'Télécharger les fichiers CSV' : 'Download the CSV files',
		});
		expect(within(download).getAllByRole('button', { name: close })).toHaveLength(1);
		expect(download.querySelector('[data-slot="sheet-footer"]')).toBeNull();
		if (!wide) expect(download).toHaveClass('overscroll-contain');
		expect(within(download).getByRole('link', { name: 'CSV fixture' })).toBeVisible();
		if (wide) {
			const columns = within(download).getByRole('button', {
				name: fr ? /^Colonnes du CSV/ : /^CSV columns/,
			});
			await fireEvent.click(columns);
			expect(columns).toHaveAttribute('aria-expanded', 'true');
			expect(within(download).getByText('date')).toBeVisible();
		}
	},
);

it.each([
	[
		'en',
		'/download?provider=stm&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14#daily-files',
	],
	[
		'fr',
		'/fr/download?provider=stm&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14#daily-files',
	],
] as const)(
	'links Download to the same dates on the Download page, and opens the window on a click (%s)',
	async (locale, page) => {
		const view = render(RecordActionGroup, {
			locale,
			href: `https://transit.example${locale === 'fr' ? '/fr' : ''}/lines/24?provider=stm&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14`,
			files: [{ href: '/record.csv?section=daily', label: 'CSV fixture' }],
			citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
		});
		const name = locale === 'fr' ? 'Télécharger' : 'Download';
		const trigger = view.getByRole('button', { name }) as HTMLButtonElement;
		// Before the page hydrates, pressing it submits a form that leads to the files.
		expect(trigger.type).toBe('submit');
		const form = trigger.form!;
		const target = new URL(form.action);
		for (const [field, value] of new FormData(form))
			target.searchParams.append(field, String(value));
		expect(target.pathname + target.search + target.hash).toBe(page);
		// Once hydrated, a click opens the window in place and submits nothing.
		const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
		trigger.dispatchEvent(click);
		expect(click.defaultPrevented).toBe(true);
		expect(await view.findByRole('dialog')).toBeVisible();
	},
);

it.each([
	['a Record page reached by a bare link', 'Record · 20 to 26 Nov 2026', true],
	['a Live page', undefined, false],
] as const)('offers Print on %s', (_, stamp, printable) => {
	const view = render(RecordActionGroup, {
		props: {
			locale: 'en',
			href: 'https://transit.example/network?provider=stm',
			files: [],
			citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
		},
		context: recordPageStampContext(stamp),
	});
	expect(view.queryAllByRole('button', { name: 'Print' })).toHaveLength(printable ? 1 : 0);
});

it('reveals the disabled Print note on mobile touch tap and dismisses on Escape', async () => {
	const note = 'Printing is available when all sections have loaded.';
	const view = render(RecordActionGroup, {
		props: {
			locale: 'en',
			href: 'https://transit.example/receipt?provider=stm',
			files: [],
			citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
			print: vi.fn(),
			printDisabled: true,
			printNote: note,
		},
	});
	const printButton = view.getByRole('button', { name: 'Print' });
	expect(printButton).toBeDisabled();
	expect(printButton).toHaveClass('flex-1');
	const wrapper = printButton.parentElement!;

	await fireEvent(
		wrapper,
		new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
	);
	await fireEvent(
		wrapper,
		new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
	);
	await fireEvent(wrapper, new PointerEvent('click', { bubbles: true, pointerType: '' }));

	const dialog = await screen.findByRole('dialog', { name: 'Print' });
	expect(dialog).toHaveTextContent(note);

	await fireEvent.keyDown(document, { key: 'Escape' });
	await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

	// Re-open, then enable Print: the stale disabled-note popover closes immediately.
	await fireEvent(
		wrapper,
		new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, pointerType: 'touch' }),
	);
	await fireEvent(
		wrapper,
		new PointerEvent('pointerup', { bubbles: true, pointerId: 2, pointerType: 'touch' }),
	);
	await fireEvent(wrapper, new PointerEvent('click', { bubbles: true, pointerType: '' }));
	expect(await screen.findByRole('dialog', { name: 'Print' })).toBeInTheDocument();

	await view.rerender({
		locale: 'en',
		href: 'https://transit.example/receipt?provider=stm',
		files: [],
		citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
		print: vi.fn(),
		printDisabled: false,
		printNote: note,
	});
	await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it('renders tactile ActionBar, ActionButton, and CopyButton with Copy -> Copied feedback and clipboard fallback', async () => {
	const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
	const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
	Object.defineProperty(navigator, 'clipboard', {
		configurable: true,
		value: { writeText },
	});
	try {
		const view = render(RecordActionGroup, {
			locale: 'en',
			href: 'https://transit.example/network?provider=stm',
			files: [{ href: '/record.csv', label: 'CSV fixture' }],
			citation: createRawSnippet(() => ({ render: () => '<p>Citation</p>' })),
			print: vi.fn(),
		});
		const bar = view.getByRole('group', { name: 'Record actions' });
		expect(bar).toHaveAttribute('data-slot', 'action-bar');
		expect(bar).toHaveAttribute('data-layout', 'even-mobile');
		expect(bar.querySelectorAll('[data-slot="action-button"]')).toHaveLength(4);
		expect(bar.querySelector('[data-slot="copy-button"]')).not.toBeNull();

		const copyBtn = within(bar).getByRole('button', { name: 'Copy link' });
		await fireEvent.click(copyBtn);
		await waitFor(() =>
			expect(writeText).toHaveBeenCalledWith('https://transit.example/network?provider=stm'),
		);
		await waitFor(() => expect(copyBtn).toHaveAttribute('data-copy-state', 'copied'));
		expect(within(bar).getByRole('button', { name: 'Copied' })).toBe(copyBtn);
		expect(within(bar).getByRole('status')).toHaveTextContent('Link copied.');

		writeText.mockRejectedValueOnce(new Error('denied'));
		await fireEvent.click(copyBtn);
		const fallback = await within(bar).findByLabelText('Link to this view');
		expect(fallback).toHaveValue('https://transit.example/network?provider=stm');
		expect(within(bar).getByRole('status')).toHaveTextContent('Copy the link below.');
	} finally {
		if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
		else Reflect.deleteProperty(navigator, 'clipboard');
	}
});
