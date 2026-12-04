<script lang="ts">
	import { createRawSnippet } from 'svelte';
	import { Button } from '@yesid/ui/button';
	import { LoadingSpinner } from '@yesid/ui/dashboard';
	import { StateNotice } from '@yesid/ui/feedback';
	import { DataTable, type DataTableColumn } from '@yesid/ui/table';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { DownloadListing } from '#lib/server/downloads.ts';
	import {
		BROWSER_STARTER_QUERIES,
		buildOpenDataTableUrls,
		explorerCopy,
		serializeResultsCsv,
	} from './openDataSnippets.ts';
	import type { SqlQueryResult } from './duckdbBrowser.ts';

	let {
		locale,
		listings,
		city,
	}: {
		locale: Locale;
		listings: readonly DownloadListing[];
		city: string;
	} = $props();

	const copy = $derived(explorerCopy(locale));
	const tableUrls = $derived(buildOpenDataTableUrls(listings));
	const availableTables = $derived(Object.keys(tableUrls));

	let activeStarterId = $state(BROWSER_STARTER_QUERIES[0].id);
	let sql = $state(BROWSER_STARTER_QUERIES[0].sql);
	let phase = $state<'idle' | 'loading' | 'running'>('idle');
	let errorMessage = $state<string | null>(null);
	let result = $state<SqlQueryResult | null>(null);
	let copied = $state(false);
	let engineBooted = false;

	function selectStarter(id: string) {
		const starter = BROWSER_STARTER_QUERIES.find((item) => item.id === id);
		if (!starter) return;
		activeStarterId = starter.id;
		sql = starter.sql;
		errorMessage = null;
	}

	async function executeQuery() {
		if (!availableTables.length || !sql.trim()) return;
		errorMessage = null;
		phase = engineBooted ? 'running' : 'loading';
		try {
			const { runBrowserSql } = await import('./duckdbBrowser.ts');
			const output = await runBrowserSql(sql, tableUrls);
			engineBooted = true;
			result = output;
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		} finally {
			phase = 'idle';
		}
	}

	async function copySql() {
		if (typeof navigator === 'undefined' || !navigator.clipboard) return;
		await navigator.clipboard.writeText(sql);
		copied = true;
		setTimeout(() => {
			copied = false;
		}, 1800);
	}

	function triggerDownload(filename: string, content: string, mimeType: string) {
		const blob = new Blob([content], { type: mimeType });
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = filename;
		document.body.appendChild(link);
		link.click();
		link.remove();
		URL.revokeObjectURL(url);
	}

	function downloadCsv() {
		if (!result) return;
		triggerDownload(
			`transit-${city}-query.csv`,
			serializeResultsCsv(result.columns, result.rows),
			'text/csv; charset=utf-8',
		);
	}

	function downloadJson() {
		if (!result) return;
		triggerDownload(
			`transit-${city}-query.json`,
			JSON.stringify(result.rows, null, 2) + '\n',
			'application/json; charset=utf-8',
		);
	}

	function escapeHtml(text: string): string {
		return text
			.replaceAll('&', '&amp;')
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;')
			.replaceAll('"', '&quot;')
			.replaceAll("'", '&#39;');
	}

	const resultColumns = $derived<DataTableColumn<Record<string, string>>[]>(
		(result?.columns ?? []).map((col) => ({
			key: col,
			header: col,
			cell: createRawSnippet<[Record<string, string>]>((getRow) => ({
				render: () => `<span>${escapeHtml(getRow()[col] ?? '')}</span>`,
			})),
		})),
	);

	function handleKeydown(event: KeyboardEvent) {
		if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
			event.preventDefault();
			void executeQuery();
		}
	}
</script>

<div class="mt-3 grid min-w-0 max-w-full grid-cols-1 gap-4">
	<p class="text-sm text-muted-foreground">{copy.sectionLead}</p>

	{#if availableTables.length}
		<p
			class="explorer-tables flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-small text-muted-foreground"
		>
			<span>{copy.availableViews}</span>
			{#each availableTables as table (table)}
				<code class="max-w-full rounded border border-border px-1.5 py-0.5 text-foreground"
					>{#each table.split(/(?<=_)/u) as part, index (index)}{#if index}<wbr
							/>{/if}{part}{/each}</code
				>
			{/each}
		</p>
	{:else}
		<StateNotice presentation="row" tone="neutral" title={copy.noFiles} role="status" />
	{/if}

	<div class="grid min-w-0 grid-cols-1 gap-2">
		<p class="text-small font-semibold">{copy.startersLabel}</p>
		<div class="flex min-w-0 flex-wrap gap-2">
			{#each BROWSER_STARTER_QUERIES as starter (starter.id)}
				<Button
					type="button"
					size="sm"
					wrap
					variant={activeStarterId === starter.id ? 'default' : 'outline'}
					class="text-start"
					onclick={() => selectStarter(starter.id)}
				>
					{starter.title[locale]}
				</Button>
			{/each}
		</div>
	</div>

	<div class="grid min-w-0 grid-cols-1 gap-2">
		<label class="text-small font-semibold" for="sql-explorer-input">{copy.editorLabel}</label>
		<textarea
			id="sql-explorer-input"
			bind:value={sql}
			onkeydown={handleKeydown}
			rows={8}
			spellcheck="false"
			class="w-full min-w-0 max-w-full rounded-md border border-border bg-background p-3 font-mono text-small text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
		></textarea>
	</div>

	<div class="flex min-w-0 flex-wrap items-center gap-2">
		<Button
			type="button"
			wrap
			disabled={!availableTables.length || phase !== 'idle' || !sql.trim()}
			onclick={executeQuery}
		>
			{#if phase === 'loading'}
				<LoadingSpinner />
				<span>{copy.loadingEngine}</span>
			{:else if phase === 'running'}
				<LoadingSpinner />
				<span>{copy.running}</span>
			{:else}
				{copy.run}
			{/if}
		</Button>
		<Button type="button" variant="outline" wrap onclick={() => selectStarter(activeStarterId)}>
			{copy.reset}
		</Button>
		<Button type="button" variant="outline" wrap onclick={copySql}>
			{copied ? copy.copied : copy.copySql}
		</Button>
		{#if result && result.rows.length}
			<Button type="button" variant="outline" wrap onclick={downloadCsv}>
				{copy.downloadCsv}
			</Button>
			<Button type="button" variant="outline" wrap onclick={downloadJson}>
				{copy.downloadJson}
			</Button>
		{/if}
	</div>

	{#if errorMessage}
		<StateNotice presentation="card" tone="error" title={errorMessage} role="alert" />
	{/if}

	{#if result}
		<div class="grid min-w-0 gap-2">
			<p class="text-small text-muted-foreground tabular-nums" role="status">
				{copy.queryStats(result.totalRows, result.durationMs)}
				{#if result.truncated}
					· {copy.rowCapNote(result.rows.length, result.totalRows)}
				{/if}
			</p>
			{#if result.rows.length}
				<DataTable
					frame="card"
					caption={copy.sectionTitle}
					rows={result.rows}
					columns={resultColumns}
					key={(_, index) => String(index)}
					responsive={{ mode: 'scroll', minWidth: '32rem' }}
					pageSize={result.rows.length > 25 ? 25 : undefined}
				/>
			{:else}
				<p class="text-small text-muted-foreground">{copy.emptyResult}</p>
			{/if}
		</div>
	{/if}
</div>

<style>
	.explorer-tables {
		container-type: inline-size;
	}
	.explorer-tables code {
		max-inline-size: 100%;
		font-size: min(1em, 11cqi);
		overflow-wrap: normal;
		word-break: normal;
	}
</style>
