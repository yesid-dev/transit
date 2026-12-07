<script module lang="ts">
	export type Reading = string | { value: string; detail?: string };
	/** `phone` replaces the generic phone row (first value, then the others as one sentence). */
	export type LineReadingRow = {
		label: string;
		detail?: string;
		href?: string | null;
		values: Reading[];
		phone?: { value: string; line: string | null };
	};
</script>

<script lang="ts">
	import type { DataTableColumn } from '@yesid/ui/table';
	import type { Locale } from '#lib/i18n/index.ts';
	import { rowSentence } from '#lib/site/presenter.ts';
	import RecordDataTable from '#lib/features/record/RecordDataTable.svelte';

	let {
		title,
		headers,
		rows,
		locale,
		pageSize = 8,
		numeric = true,
		fonts,
		fitReadings = false,
	}: {
		title: string;
		headers: string[];
		rows: LineReadingRow[];
		locale: Locale;
		pageSize?: number;
		numeric?: boolean;
		/** Each value column's font: figures, times and codes mono, words the body font. */
		fonts?: readonly ('mono' | 'body')[];
		fitReadings?: boolean;
	} = $props();
	type Row = LineReadingRow & { id: string; href?: string };
	const tableRows = $derived<Row[]>(
		rows.map((row, index) => ({
			...row,
			id: row.label + '/' + index,
			href: row.href ?? undefined,
		})),
	);
	const columns = $derived<DataTableColumn<Row>[]>(
		headers.slice(1).flatMap((header, index) => {
			const cell = [first, second, third, fourth][index];
			return cell
				? [
						{
							key: String(index),
							header,
							numeric,
							font: fonts?.[index] ?? (numeric ? 'mono' : 'body'),
							cell,
						},
					]
				: [];
		}),
	);
	const text = (item: Reading | undefined) =>
		item === undefined ? '' : typeof item === 'string' ? item : item.value;
	function phoneLine(row: Row) {
		if (row.phone) return row.phone.line;
		const first = row.values[0];
		return rowSentence(
			[
				row.detail,
				typeof first === 'object' && first.detail,
				...row.values
					.slice(1)
					.map((item, index) =>
						text(item)
							? `${headers[index + 2]?.toLocaleLowerCase(locale) ?? ''} ${text(item)}`
							: null,
					),
			],
			locale,
		);
	}
</script>

{#snippet first(row: Row)}{@render reading(row.values[0])}{/snippet}
{#snippet second(row: Row)}{@render reading(row.values[1])}{/snippet}
{#snippet third(row: Row)}{@render reading(row.values[2])}{/snippet}
{#snippet fourth(row: Row)}{@render reading(row.values[3])}{/snippet}
{#snippet phoneValue(row: Row)}{row.phone?.value ?? text(row.values[0])}{/snippet}
{#snippet reading(item: Reading | undefined)}
	<span class:fit-reading={fitReadings}>
		{#if item === undefined}{:else if typeof item === 'string'}{item}{:else}
			{item.value}
			{#if item.detail}<span class="reading-detail block font-sans text-small text-muted-foreground"
					>{item.detail}</span
				>{/if}
		{/if}
	</span>
{/snippet}
<RecordDataTable
	{locale}
	{title}
	rowHeader={headers[0] ?? ''}
	rows={tableRows}
	{columns}
	value="0"
	pageSize={rows.length > pageSize ? pageSize : undefined}
	scrollMinWidth={headers.length > 4 ? '35rem' : '15rem'}
	phone={{ value: phoneValue, line: phoneLine }}
/>

<style>
	@container (inline-size >= 40rem) {
		.fit-reading {
			white-space: nowrap;
		}
		.fit-reading .reading-detail {
			display: inline;
		}
		.fit-reading .reading-detail::before {
			content: ' · ';
		}
	}
</style>
