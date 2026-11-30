import { createServer } from 'vite';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
	export interface ProvidedContext {
		methodologySsr: string;
	}
}

export default async function setup(project: TestProject) {
	async function prepareFixtures() {
		// The contracts exercise both the server and DOM builds. Reuse a single
		// SSR module graph for their HTML fixtures, with no browser mocks.
		const server = await createServer({
			configFile: 'vite.config.ts',
			appType: 'custom',
			logLevel: 'silent',
			optimizeDeps: { noDiscovery: true },
			server: { middlewareMode: true, ws: false, watch: null },
		});
		try {
			const { render } = (await server.ssrLoadModule(
				'svelte/server',
			)) as typeof import('svelte/server');

			const { default: MetricsExplainer } = await server.ssrLoadModule(
				'/src/lib/features/metrics/MetricsExplainer.svelte',
			);
			project.provide('methodologySsr', render(MetricsExplainer).body);
		} finally {
			await server.close();
		}
	}

	await prepareFixtures();
	project.onTestsRerun(prepareFixtures);
}
