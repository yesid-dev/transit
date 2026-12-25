import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import { yesidProjects } from '@yesid/config/playwright';
import { verifyInstalledBrowserArtifact } from '../scripts/browser-toolchain.mjs';

// The @yesid packages ship TypeScript source; Playwright never transforms node_modules.
const yesidSource = /\/node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?@yesid\/[^/]+\/src\//;
registerHooks({
	resolve(specifier, context, nextResolve) {
		const relativeJs = specifier.startsWith('.') && specifier.endsWith('.js');
		return relativeJs && yesidSource.test(context.parentURL ?? '')
			? nextResolve(specifier.replace(/\.js$/, '.ts'), context)
			: nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (!yesidSource.test(url) || !url.endsWith('.ts')) return nextLoad(url, context);
		const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'));
		return { format: 'module', source, shortCircuit: true };
	},
});

// Lives in e2e/ so Playwright resolves this folder's tsconfig, not the app's (its extends is hoisted).
// CI runs the pinned Chromium from the browser toolchain; locally Playwright's own.
const executablePath = process.env.TRANSIT_BROWSER_ROOT
	? (await verifyInstalledBrowserArtifact()).paths.executablePath
	: undefined;

const port = process.env.TRANSIT_E2E_PORT ?? '4317';
const dataPort = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
const baseURL = `http://127.0.0.1:${port}`;
const dataURL = `http://127.0.0.1:${dataPort}`;

const httpSpecs = /(?:^|[\\/])(?:head-ssr|health|favicon|finder-fixture-isolation)\.spec\.ts$/;
const lineRecordEditionSpec = /(?:^|[\\/])line-record-edition\.spec\.ts$/;
const jsonReporter: ['json'][] = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ? [['json']] : [];

export default defineConfig({
	testDir: '.',
	// One tsconfig for every file the specs import, including app modules under src/.
	tsconfig: './tsconfig.json',
	outputDir: '../test-results',
	forbidOnly: Boolean(process.env.CI),
	// Leave CI's shard sizing alone; keep local browser runs from saturating shared hosts.
	workers: process.env.CI ? undefined : 2,
	reporter: process.env.CI
		? [['line'], ['html', { open: 'never', outputFolder: '../playwright-report' }], ...jsonReporter]
		: 'list',
	use: {
		baseURL,
		// Content-interaction specs use a returning expanded visitor; fresh-storage specs override this.
		storageState: {
			cookies: [],
			origins: [
				{
					origin: new URL(baseURL).origin,
					localStorage: [{ name: 'sections-choice', value: 'expanded' }],
				},
			],
		},
		contextOptions: { reducedMotion: 'reduce' },
		serviceWorkers: 'block',
		trace: 'retain-on-failure',
		launchOptions: { executablePath },
	},
	projects: [
		{
			name: 'http',
			testMatch: httpSpecs,
			use: { baseURL, storageState: { cookies: [], origins: [] } },
		},
		...yesidProjects(baseURL).map((project) => ({
			...project,
			testIgnore: [
				/layout.*\.spec\.ts/,
				httpSpecs,
				// CI runs line-record-edition in its own single-worker pass: December's 320 px tile-raster
				// freezes all overlapped a second worker loading /lines/24, strongly suggesting contention.
				...(process.env.TRANSIT_E2E_EXCLUDE_LINE_RECORD_EDITION === '1'
					? [lineRecordEditionSpec]
					: []),
			],
		})),
		...(['chromium', 'webkit'] as const).flatMap((browserName) =>
			(
				(browserName === 'chromium'
					? [
							[360, 800],
							[390, 844],
							[768, 1024],
							[1280, 900],
							[1440, 900],
							[1920, 1080],
							[844, 390],
						]
					: [
							[1440, 900],
							[390, 844],
							[844, 390],
							[1280, 900],
						]) satisfies [number, number][]
			).flatMap(([width, height]) =>
				(['light', 'dark'] as const)
					.filter(
						(colorScheme) =>
							colorScheme === 'light' ||
							width === 390 ||
							width === 1440 ||
							(browserName === 'chromium' && width === 1280),
					)
					.map((colorScheme) => ({
						name: `layout-${browserName}-${width}-${colorScheme}`,
						// Shard individual cases, so large matrix files cannot unbalance jobs.
						fullyParallel: true,
						testMatch: /layout.*\.spec\.ts/,
						testIgnore: [
							// These specs own their viewport matrices in Chromium.
							...(browserName === 'chromium' && width === 1440 && colorScheme === 'light'
								? []
								: [/layout-(?:design-pass|steady-first-screen)\.spec\.ts/]),
							// Route lifecycle depends on the engine, not viewport or theme.
							...(width === 1440 && colorScheme === 'light'
								? []
								: [/layout-(?:route-(?:lifecycle|close|forward)|input-evidence)\.spec\.ts/]),
							// These specs own every size/container boundary they exercise.
							// Keep both engines and themes; project viewport adds no coverage.
							...(width === 1440
								? []
								: [
										/layout-(?:cohesion|detail-navigation|sheet-scroll|cards|panel-sizes|record-header|record-loading|stop-pages|stop-notice|header-hydration|shell|frame)\.spec\.ts/,
									]),
							// Polish owns a phone matrix or a desktop matrix, selected by width.
							...(width === 390 || width === 1440 ? [] : [/layout-map-polish\.spec\.ts/]),
							...(width === 390 || width === 1440 ? [] : [/layout-map-record\.spec\.ts/]),
							// Only the phone header has the compact network picker.
							...(width === 390 ? [] : [/layout-network-picker\.spec\.ts/]),
							// The large-text map menu sets its own 320 px width and 200% text, so one
							// phone project covers it.
							...(browserName === 'chromium' && width === 390 && colorScheme === 'light'
								? []
								: [/layout-map-large-text\.spec\.ts/]),
							// The footer brand owns its narrow and desktop matrix in every case; a
							// project viewport would only run each case again.
							...(width === 1440 ? [] : [/layout-footer-brand\.spec\.ts/]),
							// Status chart contrast: one phone and one desktop width in each theme.
							...(width === 390 || width === 1280 ? [] : [/layout-chart-contrast\.spec\.ts/]),
							// Forced colours: only Chromium emulates them; the 1280 projects supply
							// the saved light and dark themes.
							...(browserName === 'chromium' && width === 1280
								? []
								: [/layout-chart-contrast-forced\.spec\.ts/]),
							// Panel sizes also needs rich server-boot fixtures.
							...(process.env.TRANSIT_E2E_PANEL_SIZES === '1'
								? []
								: [/layout-panel-sizes\.spec\.ts/]),
							// The framing spec owns its laptop viewport matrix; run it once per theme.
							...(browserName === 'chromium' &&
							((width === 1920 && colorScheme === 'light') ||
								(width === 1280 && colorScheme === 'dark'))
								? []
								: [/layout-map-center\.spec\.ts/]),
							// The Search column spec owns its width matrix; run it once per theme.
							...(browserName === 'chromium' && width === 1440
								? []
								: [/layout-search-column\.spec\.ts/]),
							// The Rankings rows spec owns its desktop width and 200% text matrix.
							...(browserName === 'chromium' && width === 1440 && colorScheme === 'light'
								? []
								: [/layout-rankings-rows\.spec\.ts/]),
						],
						use: {
							browserName,
							viewport: { width, height },
							colorScheme,
							storageState: {
								cookies: [],
								origins: [
									{
										origin: baseURL,
										localStorage: [
											{ name: 'theme', value: colorScheme },
											{ name: 'sections-choice', value: 'expanded' },
										],
									},
								],
							},
							bypassCSP: true,
							// Keep a lean trace only for unexpected failures: the action log records
							// route fetch/fulfill/abort calls with timing and stacks. Playwright records
							// network entries only with DOM snapshots, which stay off with screenshots
							// because findings already attach text and geometry and recording them is
							// costly.
							trace: {
								mode: 'retain-on-failure' as const,
								snapshots: false,
								screenshots: false,
								sources: false,
							},
							launchOptions: {
								executablePath: browserName === 'chromium' ? executablePath : undefined,
							},
						},
					})),
			),
		),
	],
	webServer: [
		{
			command: 'node data.mjs',
			url: `${dataURL}/v2/cities`,
			env: {
				TRANSIT_E2E_DATA_PORT: dataPort,
			},
			reuseExistingServer: !process.env.CI,
		},
		// Serve the built Worker directly so encoded response chunks reach the browser.
		{
			command: 'node worker.mjs',
			url: baseURL,
			reuseExistingServer: !process.env.CI,
		},
	],
});
