<script lang="ts">
	import ConfirmSubject from '#lib/features/record/ConfirmSubject.svelte';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import { getLocale } from '#lib/i18n/index.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = getLocale();
</script>

<!-- A trip's address leads to its vehicle or its departure. This page only waits for the feeds. -->
<ConfirmSubject
	kind="trip"
	id={data.id}
	city={data.providerId}
	confirming={data.confirming}
	view="live"
	waiting={{ shape: 'answer', live: true }}
>
	{#snippet heading()}
		<ScreenTitle title={locale === 'fr' ? `Trajet ${data.id}` : `Trip ${data.id}`} dot={false} />
	{/snippet}
</ConfirmSubject>
