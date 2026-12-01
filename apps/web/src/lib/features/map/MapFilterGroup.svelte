<script lang="ts">
	import { MapFilterGroup as UiMapFilterGroup } from '#lib/components/map/chrome/index.ts';
	import type { Snippet } from 'svelte';
	import GaugeIcon from '@lucide/svelte/icons/gauge';
	import MapPinnedIcon from '@lucide/svelte/icons/map-pinned';
	import RouteIcon from '@lucide/svelte/icons/route';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import UsersRoundIcon from '@lucide/svelte/icons/users-round';

	export type MapFilterGroupKind = 'markers' | 'alerts' | 'active' | 'status' | 'crowding';

	interface Props {
		kind: MapFilterGroupKind;
		label: string;
		open: boolean;
		count?: number;
		/** One line of guidance shown above the group's rows. */
		help?: string;
		ontoggle: () => void;
		children?: Snippet;
	}

	let { kind, label, open, count = 0, help, ontoggle, children }: Props = $props();
</script>

<UiMapFilterGroup
	{label}
	{open}
	onOpenChange={(next) => {
		if (next !== open) ontoggle();
	}}
	{count}
	{help}
	separator={kind !== 'markers'}
	data-filter-group={kind}
>
	{#snippet icon()}
		<span class="mf-group-badge" data-icon={kind}>
			{#if kind === 'markers'}
				<MapPinnedIcon size={14} strokeWidth={2.25} />
			{:else if kind === 'alerts'}
				<TriangleAlertIcon size={14} strokeWidth={2.25} />
			{:else if kind === 'active'}
				<RouteIcon size={14} strokeWidth={2.25} />
			{:else if kind === 'status'}
				<GaugeIcon size={14} strokeWidth={2.25} />
			{:else}
				<UsersRoundIcon size={14} strokeWidth={2.25} />
			{/if}
		</span>
	{/snippet}
	{@render children?.()}
</UiMapFilterGroup>
