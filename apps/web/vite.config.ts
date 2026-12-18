import kitConfig from './kit.config.js';
import globalData from '@csstools/postcss-global-data';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import customMedia from 'postcss-custom-media';
import { defineConfig } from 'vitest/config';
import tailwindcss from '@tailwindcss/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { svelteTesting } from '@testing-library/svelte/vite';
import type { Plugin, UserConfig } from 'vite';
import { visualizer } from 'rollup-plugin-visualizer';

const METRIC_SQL_VIRTUAL_ID = 'virtual:metric-sql-html';
const RESOLVED_METRIC_SQL_VIRTUAL_ID = `\0${METRIC_SQL_VIRTUAL_ID}`;
const metricSqlSourcesPath = fileURLToPath(
	new URL('./src/lib/features/metrics/metrics.sql.ts', import.meta.url),
);

const ROADMAP_NETWORKS_VIRTUAL_ID = 'virtual:roadmap-networks';
const RESOLVED_ROADMAP_NETWORKS_VIRTUAL_ID = `\0${ROADMAP_NETWORKS_VIRTUAL_ID}`;
const providerConfigDir = fileURLToPath(new URL('../db/config/providers', import.meta.url));

function roadmapNetworksPlugin(): Plugin {
	return {
		name: 'transit-roadmap-networks',
		resolveId(id) {
			if (id === ROADMAP_NETWORKS_VIRTUAL_ID) return RESOLVED_ROADMAP_NETWORKS_VIRTUAL_ID;
		},
		async load(id) {
			if (id !== RESOLVED_ROADMAP_NETWORKS_VIRTUAL_ID) return;
			for (const file of readdirSync(providerConfigDir)) {
				if (file.endsWith('.yaml')) this.addWatchFile(join(providerConfigDir, file));
			}
			const { readRoadmapNetworks } = await import('./tools/readRoadmapNetworks.ts');
			return `export const ROADMAP_NETWORKS = Object.freeze(${JSON.stringify(readRoadmapNetworks(providerConfigDir))});`;
		},
	};
}

function metricSqlHighlightPlugin(): Plugin {
	return {
		name: 'transit-metric-sql-highlight',
		resolveId(id) {
			if (id === METRIC_SQL_VIRTUAL_ID) return RESOLVED_METRIC_SQL_VIRTUAL_ID;
		},
		async load(id) {
			if (id !== RESOLVED_METRIC_SQL_VIRTUAL_ID) return;
			this.addWatchFile(metricSqlSourcesPath);
			const [{ highlightMetricSql }, { METRIC_SQL_SOURCES }] = await Promise.all([
				import('./tools/highlightMetricSql.ts'),
				import('./src/lib/features/metrics/metrics.sql.ts'),
			]);
			const entries = await Promise.all(
				Object.entries(METRIC_SQL_SOURCES).map(async ([key, source]) => [
					key,
					await highlightMetricSql(
						source.sql,
						'codeLanguage' in source ? source.codeLanguage : 'sql',
					),
				]),
			);
			return `export const METRIC_SQL_HTML = Object.freeze(${JSON.stringify(Object.fromEntries(entries))});`;
		},
	};
}

const designTokensCss = fileURLToPath(import.meta.resolve('@yesid/tokens/tokens.css'));
const ssrDataTests = ['src/lib/live/healthPresentation.ssr.test.ts'];
const ssrContractTests = [
	'src/routes/**/page.svelte.test.ts',
	'src/lib/features/metrics/MetricBody.svelte.test.ts',
	'src/lib/features/metrics/MetricsExplainer.methodology.svelte.test.ts',
	'src/lib/components/map/MapStage.ssr.test.ts',
];

function isMapRuntimeModule(id: string): boolean {
	const normalized = id.replaceAll('\\', '/');
	return (
		!normalized.endsWith('.css') &&
		normalized.includes('/node_modules/') &&
		/\/(maplibre-gl|pmtiles)\//.test(normalized)
	);
}

// svelteTesting() only activates under VITEST, so it is safe to include always.
export default defineConfig(
	(): UserConfig => ({
		// Relocate Vitest's cache out of node_modules/.vite so CI can cache it safely.
		css: {
			postcss: {
				plugins: [globalData({ files: [designTokensCss] }), customMedia({ preserve: false })],
			},
		},
		cacheDir: process.env.VITEST ? '.vitest/cache' : undefined,
		resolve: process.env.VITEST
			? {
					alias: {
						'cloudflare:workers': fileURLToPath(
							new URL('./src/tests/cloudflareWorkers.ts', import.meta.url),
						),
					},
				}
			: undefined,
		build: {
			chunkSizeWarningLimit: 1100,
			// Preserve Vite 7's browser floor during the bundler migration.
			target: ['chrome107', 'edge107', 'firefox104', 'safari16'],
		},
		...(process.env.VITEST
			? {}
			: {
					environments: {
						client: {
							build: {
								rollupOptions: {
									output: {
										// Merged groups move modules across chunks; run every module body in
										// source order so a module never reads an import that has not run yet.
										strictExecutionOrder: true,
										codeSplitting: {
											minSize: 1_500,
											groups: [
												// Keep the map runtime out of the shell.
												{
													name: 'vendor-maplibre',
													test: isMapRuntimeModule,
												},
												// Code shared by two or more pages loads as a few mid-size chunks
												// instead of about a hundred small ones (a Line page: 110 scripts → 52).
												{
													name: 'shared-libs',
													test: /node_modules[\\/]/,
													minShareCount: 2,
													minSize: 20_000,
													maxSize: 120_000,
													priority: -1,
												},
												{
													name: 'shared-app',
													minShareCount: 2,
													minSize: 20_000,
													maxSize: 120_000,
													priority: -2,
												},
											],
										},
									},
								},
							},
						},
					},
				}),

		plugins: [
			metricSqlHighlightPlugin(),
			roadmapNetworksPlugin(),
			tailwindcss(),
			// Component SSR tests use Node; worker integration is covered by the real build and Wrangler.
			sveltekit(process.env.VITEST ? { ...kitConfig, adapter: undefined } : kitConfig),
			svelteTesting(),
			// Bundle visualizer emits dist/stats.html on production build (build-only).
			visualizer({
				filename: 'dist/stats.html',
				gzipSize: true,
				brotliSize: true,
				template: 'treemap',
				open: false,
			}),
		],
		ssr: {
			// bits-ui ships .svelte files in dist/, so Vite SSR must run them through
			// the Svelte compiler instead of treating them as native ESM.
			noExternal: ['@yesid/tokens', '@yesid/seo-kit', '@yesid/ui', 'bits-ui'],
		},
		test: {
			// Data and DOM projects run together; the compiler-heavy SSR contract runs afterward.
			projects: [
				{
					extends: true,
					test: {
						name: 'data',
						include: [
							'src/lib/**/*.test.ts',
							'src/params.test.ts',
							'src/tests/**/*.test.ts',
							'tools/**/*.test.ts',
						],
						exclude: [
							'src/lib/components/**',
							'src/lib/stores/**',
							'src/lib/**/*.svelte.test.ts',
							...ssrDataTests,
						],
						environment: 'node',
						globals: true,
						// forks (process-per-file), NOT threads: under threads this project intermittently
						// reported a spurious "1 failed file" while every test passed due to cross-file state
						// leaking inside a shared worker. Process isolation removes the contamination at the
						// source, so the suite runs file-parallel again (no more --no-file-parallelism crutch).
						pool: 'forks',
						sequence: { groupOrder: 0 },
						setupFiles: ['./src/tests/setup.data.ts'],
					},
				},
				{
					extends: true,
					test: {
						name: 'dom',
						include: [
							'src/lib/components/**/*.test.ts',
							'src/lib/stores/**/*.test.ts',
							'src/lib/**/*.svelte.test.ts',
							'src/routes/**/*.test.ts',
						],
						exclude: ssrContractTests,
						environment: 'happy-dom',
						globals: true,
						pool: 'threads',
						sequence: { groupOrder: 0 },
						setupFiles: ['./src/tests/setup.dom.ts'],
					},
				},
				{
					extends: true,
					test: {
						name: 'ssr-contract',
						globalSetup: ['./src/tests/ssr-contract.setup.ts'],
						include: ssrContractTests,
						environment: 'happy-dom',
						globals: true,
						pool: 'threads',
						maxWorkers: 1,
						sequence: { groupOrder: 1 },
						setupFiles: ['./src/tests/setup.dom.ts'],
					},
				},
				{
					extends: true,
					test: {
						name: 'ssr-data',
						include: ssrDataTests,
						environment: 'node',
						globals: true,
						pool: 'forks',
						maxWorkers: 1,
						sequence: { groupOrder: 1 },
						setupFiles: ['./src/tests/setup.data.ts'],
					},
				},
			],
		},
	}),
);
