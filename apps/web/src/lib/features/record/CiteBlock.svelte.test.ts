import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import CiteBlock from './CiteBlock.svelte';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it.each([
	['en', 'Copy', 'Copied', 'Citation copied.', 'Copy the citation below.', 'Citation'],
	['fr', 'Copier', 'Copié', 'Citation copiée.', 'Copiez la citation ci-dessous.', 'Citation'],
] as const)(
	'renders tactile CopyButton in %s with Copy -> Copied feedback and clipboard-denied fallback',
	async (locale, label, copiedLabel, announcement, failedLabel, fallbackLabel) => {
		const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
		const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText },
		});
		const citationText = 'Transit record, STM, https://transit.yesid.dev/network?provider=stm';
		try {
			const view = render(CiteBlock, { locale, text: citationText });
			const copyBtn = view.getByRole('button', { name: label });
			expect(copyBtn).toHaveAttribute('data-slot', 'action-button');

			await fireEvent.click(copyBtn);
			await waitFor(() => expect(writeText).toHaveBeenCalledWith(citationText));
			await waitFor(() => expect(copyBtn).toHaveAttribute('data-copy-state', 'copied'));
			expect(view.getByRole('button', { name: copiedLabel })).toBe(copyBtn);
			expect(view.getByRole('status')).toHaveTextContent(announcement);

			writeText.mockRejectedValueOnce(new Error('denied'));
			await fireEvent.click(copyBtn);
			const fallback = await view.findByLabelText(fallbackLabel);
			expect(fallback).toHaveValue(citationText);
			expect(view.getByRole('status')).toHaveTextContent(failedLabel);
		} finally {
			if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
			else Reflect.deleteProperty(navigator, 'clipboard');
		}
	},
);
