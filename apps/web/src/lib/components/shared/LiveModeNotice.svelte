<!--
  Says that the agency publishes no real-time data (GTFS-RT) for the chosen vehicle type, where a
  Live view would otherwise show zero vehicles or a generic "no live data".
-->
<script lang="ts">
	import { StateNotice, type StateNoticePresentation } from '@yesid/ui/feedback';

	let {
		notice,
		presentation = 'responsive',
		class: className,
	}: {
		notice: { short: string; long: string };
		presentation?: StateNoticePresentation;
		class?: string;
	} = $props();
</script>

<StateNotice
	class={className}
	{presentation}
	title={notice.short}
	body={notice.long}
	glyph="□"
	role="status"
	data-live-mode-notice
/>
