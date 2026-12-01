<script lang="ts">
	import { CollapsibleSection, TocNav, FilterGroup, SectionsToggle } from '@yesid/ui/brand';
	import { getLocale } from '#lib/i18n/index.ts';
	import { sectionsToggleCopy } from '../sectionsToggle.copy';
	let { count = 2 }: { count?: number } = $props();
</script>

<SectionsToggle copy={sectionsToggleCopy[getLocale()]} />
<FilterGroup label="Filters" items={[]} allLabel="All" onSelect={() => {}} collapsible />
<TocNav heading="Contents" entries={[]} />
<CollapsibleSection independent title="Control panel"
	><p>Independent controls</p></CollapsibleSection
>
{#each Array.from({ length: count }, (_, i) => i) as i (i)}
	<CollapsibleSection title={`Section ${i + 1}`} anchor={`content-${i + 1}`} open={i === 0}>
		<button>Content {i + 1}</button>
	</CollapsibleSection>
{/each}
