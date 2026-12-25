import { render, screen, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { expect, it } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { IdentityReading } from '#lib/server/lateIdentity.ts';
import MissingSubjectHarness from './__fixtures__/MissingSubjectHarness.svelte';

/** The View controls: a rail beside the page, and the Controls button on a phone. */
const controls = () => document.querySelectorAll('.app-frame-controls-rail, .surface-rail-pill');

it.each([
	['line', '/lines/41', 'This line could not be found'],
	['stop', '/stop/41', 'This stop could not be found'],
	['departure', '/departure/41-0-0700', 'This departure could not be found'],
	['vehicle', '/vehicle/41', 'This vehicle could not be found'],
] as const)(
	'takes the view controls away with a %s that turns out not to exist',
	async (kind, path, words) => {
		const identity = Promise.withResolvers<IdentityReading>();
		const waitingFor = (id: string, answer: Promise<IdentityReading>) => ({
			path,
			subject: {
				kind,
				id,
				city: parseCityId('city-a'),
				confirming: { from: '2026-11-08', to: '2026-11-14', identity: answer },
				heading: createRawSnippet(() => ({ render: () => `<h1>${kind} ${id}</h1>` })),
				view: 'record' as const,
				waiting: { shape: 'answer' as const },
			},
		});
		const { rerender } = render(MissingSubjectHarness, waitingFor('41', identity.promise));
		expect(controls()).toHaveLength(2);

		identity.resolve({ kind: 'answer', answer: { state: 'missing' } });
		expect(await screen.findByRole('heading', { level: 1, name: words })).toBeInTheDocument();
		// In the same update: a page that is already read must not move afterwards.
		expect(controls()).toHaveLength(0);
		expect(within(screen.getByRole('main')).queryByRole('status')).toBeNull();

		await rerender(waitingFor('42', new Promise(() => {})));
		expect(controls()).toHaveLength(2);
	},
);
