<script lang="ts">
	import type { Locale } from '#lib/i18n/index.ts';
	import type { Alert } from '#lib/schemas/index.ts';
	import { alertDisplayText, alertLanguageNotice } from '#lib/features/alerts/alertDisplay.ts';
	import type { MapSelectionDetailCopy } from './mapSelectionDetail.copy';

	interface Props {
		alerts: readonly Alert[] | null;
		locale: Locale;
		t: MapSelectionDetailCopy;
	}

	let { alerts, locale, t }: Props = $props();
	const PEEK_ALERT_CAP = 1;

	function displayAlert(alert: Alert) {
		return alertDisplayText(alert, locale);
	}
	function severityGlyph(severity: Alert['severity']): string {
		return severity === 'critical' ? '◆' : severity === 'high' ? '▲' : '●';
	}
</script>

<!-- One passive line for the hover card: the first alert, clamped, plus a count. -->
{#if alerts && alerts.length > 0}
	{@const alert = alerts[0]!}
	{@const display = displayAlert(alert)}
	{@const marker = alertLanguageNotice(display, locale)}
	<section class="map-alerts map-alerts-peek" aria-label={t.alerts}>
		<p class="map-alert map-peek-alert" data-severity={alert.severity}>
			<span class="map-alert-severity" aria-hidden="true">{severityGlyph(alert.severity)}</span
			><span class="map-peek-alert-text"
				><span lang={display.lang ?? ''}>{display.text}</span>{#if marker}<span
						class="alert-language-marker">{marker}</span
					>{/if}</span
			>{#if alerts.length > PEEK_ALERT_CAP}<span class="map-peek-alerts-more"
					>+{alerts.length - PEEK_ALERT_CAP} {t.more}</span
				>{/if}
		</p>
	</section>
{/if}

<style>
	:global(.map-alerts) {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		min-width: 0;
	}
	:global(.map-alerts .map-alert) {
		--alert-tone: var(--dataviz-severity-high);
		min-width: 0;
		margin: 0;
		font-size: var(--text-small);
		color: var(--foreground);
	}
	:global(.map-alerts .map-alert[data-severity='critical']) {
		--alert-tone: var(--dataviz-severity-critical);
	}
	:global(.map-alerts .map-alert[data-severity='watch']) {
		--alert-tone: var(--dataviz-severity-watch);
	}
	/* The hover card's one alert line: severity mark, two lines of text, a count. */
	:global(.map-alerts .map-peek-alert) {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		align-items: baseline;
		column-gap: 0.5rem;
		padding-block-start: 0.5rem;
		line-height: 1.35;
	}
	:global(.map-peek-alert .map-alert-severity) {
		margin: 0;
		font-family: var(--font-mono);
		color: var(--alert-tone);
	}
	:global(.map-peek-alert-text) {
		display: -webkit-box;
		min-width: 0;
		overflow: hidden;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
	}
	:global(.map-peek-alerts-more) {
		white-space: nowrap;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		color: var(--muted-foreground);
	}
	:global(.map-peek-alert-text .alert-language-marker) {
		margin-inline-start: 0.375rem;
		color: var(--muted-foreground);
		font-size: var(--text-caption);
		font-weight: 400;
	}
</style>
