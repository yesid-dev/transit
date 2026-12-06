<script lang="ts">
	import { getContext, untrack, type Snippet } from 'svelte';
	import { Surface, type SurfaceRailContext } from '@yesid/ui/layout';
	import {
		frameSurfaceRailContext,
		type RegisterFrameSurfaceRail,
	} from '#lib/components/shell/shellContext.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import type { DateWindow } from '#lib/record/window.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import { agencyName, dateRange, recordStamp, type AgencyName } from '#lib/site/presenter.ts';
	import { providerDisplayNames } from '#lib/site/providerDisplay.ts';
	import { overviewCopy } from '#lib/features/home/overviewRecord.copy.ts';
	import AboutFigures from './AboutFigures.svelte';
	import RecordCard from './RecordCard.svelte';
	import RecordGroup from './RecordGroup.svelte';
	import RecordScreen from './RecordScreen.svelte';
	import ScreenTitle from './ScreenTitle.svelte';

	export interface RecordToolBodyContext {
		agency: AgencyName;
		stamp: { kind: 'record'; label: string } | undefined;
	}

	let {
		title,
		city,
		provider,
		locale,
		controlsTitle,
		controls,
		inlineControls,
		railSummary,
		period,
		periodKey = 'date',
		countedText,
		children,
	}: {
		title: string;
		city: string;
		provider: PublicCity | null | undefined;
		locale: Locale;
		controlsTitle: string;
		controls: Snippet<[SurfaceRailContext]>;
		inlineControls: Snippet;
		railSummary?: string;
		period: DateWindow | null;
		periodKey?: 'date' | 'dates';
		countedText: string;
		children: Snippet<[RecordToolBodyContext]>;
	} = $props();

	const about = $derived(overviewCopy[locale]);
	const names = $derived(providerDisplayNames(provider, locale, city));
	const agency = $derived(agencyName(names.short, provider));
	const stamp = $derived(
		period ? { kind: 'record' as const, label: recordStamp(period, locale) } : undefined,
	);
	const methodHref = $derived(localizeHref('/metrics', locale, city));
	const register = getContext<RegisterFrameSurfaceRail | undefined>(frameSurfaceRailContext);
	$effect(() => untrack(() => register?.(controls, () => railSummary)));
</script>

<Surface>
	<RecordScreen class="min-w-0">
		<RecordGroup>
			<ScreenTitle {title} subtitle={names.operatorCity} />

			<div class="grid min-w-0 grid-cols-1 gap-(--space-card-gap)" data-slot="screen-content">
				{#if !register}
					<RecordCard interactive title={controlsTitle}>
						{@render inlineControls()}
					</RecordCard>
				{/if}

				{@render children({ agency, stamp })}
			</div>
		</RecordGroup>

		<RecordGroup>
			<AboutFigures
				title={about.about}
				compact
				fields={[
					{
						key: periodKey,
						label: about.period,
						text: period ? dateRange(period, locale) : null,
					},
					{
						key: 'counted',
						label: about.counted,
						text: countedText,
					},
					{
						key: 'method',
						label: about.methodRow,
						text: null,
						links: [
							{ href: methodHref, label: about.method },
							{ href: `${methodHref}#about-transit`, label: about.errorRow },
						],
					},
					{
						key: 'source',
						label: about.source,
						text: about.feeds(agency),
					},
				]}
			/>
		</RecordGroup>
	</RecordScreen>
</Surface>
