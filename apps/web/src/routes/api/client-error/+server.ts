import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { admitTelemetry, readTelemetryJson } from '#lib/server/telemetry.ts';
import { validCityId } from '#lib/engine/cityId.ts';

export const prerender = false;

const MAX_CLIENT_ERROR_BODY_BYTES = 1024;
const NO_CONTENT = () =>
	new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });

const clientErrorSchema = z.object({
	kind: z.enum(['unknown', 'framework', 'app', 'retry']),
	status: z.number().int().min(400).max(599).optional(),
	name: z.string().regex(/^[A-Za-z_]{1,40}$/),
	route: z
		.string()
		.regex(/^\/\[\[lang=locale\]\](?:\/(?:[a-z]{1,24}(?:-[a-z]{1,24}){0,3}|\[[a-z]{1,24}\])){0,6}$/)
		.nullable()
		.optional()
		.default(null),
	where: z
		.string()
		.regex(/^\/_app\/immutable\/[\w./-]{1,120}\.js:\d{1,7}:\d{1,7}$/)
		.nullable()
		.optional()
		.default(null),
	city: z.string().refine(validCityId).optional(),
	version: z
		.string()
		.regex(/^[\w.-]{0,32}$/)
		.optional()
		.default(''),
});

export const POST: RequestHandler = async ({ request }) => {
	const denied = await admitTelemetry('error', request.headers.get('cf-connecting-ip'));
	if (denied) return denied;

	const body = await readTelemetryJson(request, MAX_CLIENT_ERROR_BODY_BYTES);
	if ('error' in body)
		return json(body, { status: body.error === 'payload_too_large' ? 413 : 400 });

	const parsed = clientErrorSchema.safeParse(body.value);
	if (!parsed.success) {
		return json({ error: 'invalid_shape' }, { status: 400 });
	}

	const { kind, status, name, route, where, city, version } = parsed.data;
	console.error({
		event: 'client_error',
		kind,
		...(status === undefined ? {} : { status }),
		name,
		route,
		where,
		...(city === undefined ? {} : { city }),
		version,
	});
	return NO_CONTENT();
};
