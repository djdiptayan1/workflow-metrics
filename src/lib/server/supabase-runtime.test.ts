import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

describe('Supabase server runtime', () => {
	it('loads the CommonJS entry and round-trips auth cookies', () => {
		// Vercel loads the CommonJS entry without Vite transforming its dependencies.
		const require = createRequire(import.meta.url);
		const { parseCookieHeader, serializeCookieHeader } = require('@supabase/ssr');
		const serialized = serializeCookieHeader('sb-auth-token', 'session/value', {
			path: '/',
			httpOnly: true,
			secure: true
		});

		expect(serialized).toBe('sb-auth-token=session%2Fvalue; Path=/; HttpOnly; Secure');
		expect(parseCookieHeader('sb-auth-token=session%2Fvalue')).toEqual([
			{ name: 'sb-auth-token', value: 'session/value' }
		]);
	});
});
