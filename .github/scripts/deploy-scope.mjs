#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { customDomainOwner, workerMissing } from './worker-rollback.mjs';

// A merge reaches staging only. Production changes when a person promotes a commit on main.
export const DEPLOY_TARGETS = Object.freeze({
	production: Object.freeze({
		origin: 'https://transitstats.ca',
		// The address before this one. The same Worker sends its pages to the origin above.
		retiredOrigin: 'https://transit.yesid.dev',
		service: 'transit1-web',
		worker: 'transit1-web',
		dataOrigin: 'https://data.yesid.dev',
	}),
	staging: Object.freeze({
		origin: 'https://transit1.yesid.dev',
		service: 'transit-web-staging',
		worker: 'transit-web-staging',
		// The staging proxy; the browser reads its map tiles there.
		dataOrigin: 'https://data1.yesid.dev',
	}),
});

export function deployTarget(name) {
	if (!Object.hasOwn(DEPLOY_TARGETS, name ?? ''))
		throw new Error('Invalid deployment target');
	return DEPLOY_TARGETS[name];
}

const DEPLOYABLE_PATHS = new Set([
	'.nvmrc',
	'.bun-version',
	'bun.lock',
	'package.json',
	'turbo.json',
]);
const DEPLOYABLE_PREFIXES = [
	'.github/actions/',
	'apps/data-proxy/',
	'apps/web/',
	'contracts/',
];
const NON_DEPLOYABLE_PATHS = new Set([
	'.github/scripts/deploy-scope.mjs',
	'.github/scripts/deploy-scope.test.mjs',
	'.github/workflows/web.yml',
	'apps/web/src/lib/features/lines/RouteDetail.svelte.test.ts',
]);

function matches(path, exact, prefixes) {
	return exact.has(path) || prefixes.some((prefix) => path.startsWith(prefix));
}

export function deploymentEligible({
	eventName,
	diffResolved,
	paths,
	sameRevision,
} = {}) {
	if (eventName === 'workflow_dispatch') return true;
	if (eventName === 'push' && sameRevision === true) return false;
	if (eventName !== 'push' || diffResolved !== true || !Array.isArray(paths))
		return true;
	if (paths.length === 0) return true;

	let onlyKnownNonDeployable = true;
	for (const path of paths) {
		if (typeof path !== 'string' || path.length === 0) return true;
		if (NON_DEPLOYABLE_PATHS.has(path)) continue;
		if (matches(path, DEPLOYABLE_PATHS, DEPLOYABLE_PREFIXES)) return true;
		onlyKnownNonDeployable = false;
	}
	return !onlyKnownNonDeployable;
}

function resolvePushDiff(before, after, cwd) {
	if (
		!/^[a-f\d]{40}$/u.test(before ?? '') ||
		!/^[a-f\d]{40}$/u.test(after ?? '') ||
		/^0+$/u.test(before) ||
		/^0+$/u.test(after)
	) {
		return { diffResolved: false, paths: [] };
	}

	try {
		const output = execFileSync(
			'git',
			['diff', '--name-only', '-z', before, after],
			{
				cwd,
				stdio: ['ignore', 'pipe', 'ignore'],
			},
		);
		return {
			diffResolved: true,
			paths: output
				.toString('utf8')
				.split('\0')
				.filter((path) => path.length > 0),
		};
	} catch {
		return { diffResolved: false, paths: [] };
	}
}

export function main(
	env = process.env,
	stdout = process.stdout,
	cwd = process.cwd(),
) {
	const eventName = env.TRANSIT_DEPLOY_EVENT;
	const diff =
		eventName === 'workflow_dispatch'
			? { diffResolved: true, paths: [] }
			: resolvePushDiff(
					env.TRANSIT_DEPLOY_LIVE_SHA,
					env.TRANSIT_DEPLOY_AFTER,
					cwd,
				);
	const sameRevision =
		diff.diffResolved &&
		env.TRANSIT_DEPLOY_LIVE_SHA === env.TRANSIT_DEPLOY_AFTER;
	const deployWeb = deploymentEligible({ eventName, ...diff, sameRevision });
	stdout.write(`deploy_web=${deployWeb ? 'true' : 'false'}\n`);
	return 0;
}

export async function liveSha(target, fetcher = fetch) {
	try {
		const response = await fetcher(`${target.origin}/health`, {
			redirect: 'error',
			signal: AbortSignal.timeout(5_000),
			// The public site challenges visitors outside Canada; Transit's own checks pass by this name.
			headers: { 'cache-control': 'no-cache', connection: 'close', 'user-agent': 'Transit-site-probe' },
		});
		const body = await response.json();
		return [200, 503].includes(response.status) &&
			body?.service === target.service &&
			/^[a-f0-9]{40}$/.test(body.commit ?? '')
			? body.commit
			: undefined;
	} catch {
		return undefined;
	}
}

export async function lockedDeploymentDecision(
	env,
	cwd = process.cwd(),
	fetcher = fetch,
	checkWorkerMissing = (worker) => workerMissing(env.CLOUDFLARE_API_TOKEN, fetch, worker),
	domainOwner = (hostname) => customDomainOwner(env.CLOUDFLARE_API_TOKEN, hostname),
) {
	if (!['push', 'workflow_dispatch'].includes(env.TRANSIT_DEPLOY_EVENT)) {
		throw new Error('Invalid locked deployment event');
	}
	const target = deployTarget(env.TRANSIT_DEPLOY_TARGET);
	const automatic = env.TRANSIT_DEPLOY_EVENT === 'push';
	if (automatic && target === DEPLOY_TARGETS.production)
		throw new Error('A push never deploys production; promote a commit instead');
	const candidate = env.TRANSIT_DEPLOY_AFTER;
	if (!/^[a-f0-9]{40}$/.test(candidate ?? ''))
		throw new Error('Invalid deployment candidate');
	const git = (...args) =>
		execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		}).trim();
	if (git('rev-parse', 'HEAD') !== candidate)
		throw new Error('Deployment checkout does not match candidate');
	git(
		'fetch',
		'--no-tags',
		'origin',
		'+refs/heads/main:refs/remotes/origin/main',
	);
	if (target === DEPLOY_TARGETS.production) {
		// A promotion names any commit already on main, usually the one staging serves.
		try {
			git('merge-base', '--is-ancestor', candidate, 'refs/remotes/origin/main');
		} catch {
			throw new Error('Only a commit on main can be promoted to production');
		}
	} else {
		if (git('rev-parse', 'refs/remotes/origin/main') !== candidate)
			return { deployWeb: false, bootstrap: false, recovery: false };
		// transit1.yesid.dev moves to staging once, when a person runs the cutover by dispatch.
		// Until then a merge must not take the address from the Worker that holds it.
		const hostname = new URL(target.origin).hostname;
		const owner = await domainOwner(hostname);
		if (owner !== undefined && owner !== target.worker && automatic)
			throw new Error(
				`${hostname} belongs to ${owner}; dispatch web.yml on main to move it to ${target.worker}`,
			);
	}
	const live = await liveSha(target, fetcher);
	if (!live) {
		if (await checkWorkerMissing(target.worker))
			return { deployWeb: true, bootstrap: true, recovery: false };
		if (automatic)
			throw new Error(`Cannot read the live SHA of existing ${target.worker}`);
		return { deployWeb: true, bootstrap: false, recovery: true };
	}
	if (automatic && live !== candidate) {
		try {
			git('cat-file', '-e', `${live}^{commit}`);
		} catch {
			git('fetch', '--no-tags', 'origin', live);
		}
		try {
			git('merge-base', '--is-ancestor', candidate, live);
			return { deployWeb: false, bootstrap: false, recovery: false };
		} catch (error) {
			if (error.status !== 1)
				throw new Error('Cannot establish live deployment ancestry', {
					cause: error,
				});
		}
	}
	let output = '';
	main(
		{ ...env, TRANSIT_DEPLOY_LIVE_SHA: live },
		{ write: (value) => (output += value) },
		cwd,
	);
	return { deployWeb: output === 'deploy_web=true\n', bootstrap: false, recovery: false };
}

/** The commit a promotion deploys: the one named, or the one staging serves now. */
export async function promotionCandidate(env, cwd = process.cwd(), fetcher = fetch) {
	const requested = env.TRANSIT_PROMOTE_REF ?? '';
	if (requested !== '' && !/^[a-f0-9]{40}$/.test(requested))
		throw new Error('Promote a full 40-character commit SHA, or leave it blank for staging');
	const sha = requested || (await liveSha(DEPLOY_TARGETS.staging, fetcher));
	if (!sha) throw new Error('Staging does not report its commit; name the commit to promote');
	const git = (...args) =>
		execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	git('fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main');
	try {
		git('merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main');
	} catch {
		throw new Error(`${sha} is not a commit on main`);
	}
	return sha;
}

if (
	process.argv[1] &&
	pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
	if (process.argv[2] === 'locked') {
		const { deployWeb, bootstrap, recovery } = await lockedDeploymentDecision(process.env);
		process.stdout.write(`deploy_web=${deployWeb}\nbootstrap=${bootstrap}\nrecovery=${recovery}\n`);
	} else if (process.argv[2] === 'preview-ready') {
		// Version upload can create a Worker; the staging deployment owns its creation.
		process.stdout.write(`ready=${Boolean(await liveSha(DEPLOY_TARGETS.staging))}\n`);
	} else if (process.argv[2] === 'promotion-candidate') {
		process.stdout.write(`sha=${await promotionCandidate(process.env)}\n`);
	} else {
		const live =
			process.env.TRANSIT_DEPLOY_EVENT === 'push'
				? await liveSha(deployTarget(process.env.TRANSIT_DEPLOY_TARGET))
				: undefined;
		process.exitCode = main({
			...process.env,
			TRANSIT_DEPLOY_LIVE_SHA: live,
		});
	}
}
