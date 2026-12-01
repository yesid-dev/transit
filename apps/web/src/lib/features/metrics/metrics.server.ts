import { METRIC_SQL_HTML } from 'virtual:metric-sql-html';
import type { MetricSqlHtml } from './MetricBody.svelte';

/** Pre-highlighted archive SQL snippets generated at build time so shiki never enters the Worker. */
export function getMetricSqlHtml(): Promise<MetricSqlHtml> {
	return Promise.resolve(METRIC_SQL_HTML);
}
