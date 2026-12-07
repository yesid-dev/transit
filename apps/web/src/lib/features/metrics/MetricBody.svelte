<script module lang="ts">
	import type { MetricKey } from './metrics.content';

	export type MetricSqlHtml = Readonly<Record<MetricKey, string>>;
</script>

<script lang="ts">
	import type { Locale } from '#lib/i18n/index.ts';
	import { TypedInfoCard } from '@yesid/ui/dashboard';
	import type { MetricEntry } from './metrics.content';
	import { metricsCopy } from './metrics.copy';

	let {
		entry,
		locale,
		sqlHtml,
	}: {
		entry: MetricEntry;
		locale: Locale;
		sqlHtml?: string;
	} = $props();
	const t = $derived(metricsCopy[locale]);
</script>

<div class="metric__static-information" data-slot="metric-static-information">
	<TypedInfoCard plain kind="definition" label={t.sections.definition}>
		<p class="metric__prose">{entry.definition[locale]}</p>
	</TypedInfoCard>

	<TypedInfoCard plain kind="formula" label={t.sections.math}>
		<p class="metric__prose">{entry.math[locale]}</p>
	</TypedInfoCard>

	<TypedInfoCard
		kind="code"
		label={t.sections.sql}
		language={entry.codeLanguage === 'python' ? 'Python' : 'SQL'}
		code={entry.sql}
	>
		<!-- eslint-disable svelte/no-at-html-tags -- sqlHtml is escaped token markup from @yesid/seo-kit/highlight. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<pre
			class="metric__code"
			tabindex="0"
			role="region"
			aria-label={`${t.sqlAria}${locale === 'fr' ? '\u00a0: ' : ': '}${entry.sciName}`}><code
				>{#if sqlHtml}{@html sqlHtml}{:else}{entry.sql}{/if}</code
			></pre>
		<!-- eslint-enable svelte/no-at-html-tags -->
	</TypedInfoCard>

	<div class="metric__paired-information">
		<TypedInfoCard plain kind="exclusion" label={t.sections.notReally}>
			<p class="metric__prose">{entry.notReally[locale]}</p>
		</TypedInfoCard>

		<TypedInfoCard plain kind="caveat" label={t.sections.caveats}>
			<ul class="metric__caveats">
				{#each entry.caveats[locale] as caveat, i (i)}
					<li>{caveat}</li>
				{/each}
			</ul>
		</TypedInfoCard>
	</div>
</div>

<style>
	.metric__static-information {
		display: contents;
	}

	.metric__paired-information {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		min-width: 0;
	}

	.metric__prose {
		margin: 0;
		color: var(--foreground);
	}

	.metric__prose,
	.metric__caveats {
		font-size: inherit;
		line-height: inherit;
	}

	/* Long lines wrap inside the panel: no statement ends past its edge at any width. */
	.metric__code {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.metric__caveats {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		margin: 0;
		padding-inline-start: 1.1rem;
	}
</style>
