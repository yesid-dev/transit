<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import ConfirmSubject from '#lib/features/record/ConfirmSubject.svelte';
	import AppShell from '../AppShell.svelte';

	let { path, subject }: { path: string; subject: ComponentProps<typeof ConfirmSubject> } =
		$props();
	const navigation = createNavigationLifecycle({
		beforeNavigate: () => {},
		onNavigate: () => {},
		afterNavigate: () => {},
	});
</script>

<AppShell
	{navigation}
	locale="en"
	url={new URL(`https://transit.example${path}?provider=city-a`)}
	providerId="city-a"
	provider={null}
>
	{#snippet main()}<ConfirmSubject {...subject} />{/snippet}
</AppShell>
