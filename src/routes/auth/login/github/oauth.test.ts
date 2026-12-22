import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './+server';

vi.mock('$app/env/public', () => ({
	PUBLIC_SUPABASE_URL: 'https://auth.example.com',
	PUBLIC_APP_URL: 'https://app.example.com'
}));

afterEach(() => vi.clearAllMocks());

describe('GitHub OAuth login', () => {
	it.each(['https://app.example.com', 'http://localhost:5173'])(
		'redirects through the trusted public auth origin from %s',
		async (origin) => {
			const signInWithOAuth = vi.fn().mockResolvedValue({
				data: { url: 'http://internal:54321/auth/v1/authorize?provider=github' },
				error: null
			});
			const set = vi.fn();
			const event = {
				url: new URL(`${origin}/auth/login/github?next=/dashboard`),
				locals: { supabase: { auth: { signInWithOAuth } } },
				cookies: { set }
			} as unknown as Parameters<typeof GET>[0];

			await expect(GET(event)).rejects.toMatchObject({
				status: 302,
				location: 'https://auth.example.com/auth/v1/authorize?provider=github'
			});
			expect(signInWithOAuth).toHaveBeenCalledWith({
				provider: 'github',
				options: { scopes: 'repo read:org', redirectTo: `${origin}/auth/callback` }
			});
			expect(set).toHaveBeenCalledWith(
				'auth_next',
				'/dashboard',
				expect.objectContaining({
					httpOnly: true,
					secure: origin.startsWith('https:')
				})
			);
		}
	);

	it.each([
		{
			data: null,
			error: { message: 'Access denied' },
			location: '/auth/login?error=Access%20denied'
		},
		{ data: { url: null }, error: null, location: '/auth/login?error=oauth_failed' }
	])('returns a local error redirect: $location', async ({ data, error, location }) => {
		const event = {
			url: new URL('https://app.example.com/auth/login/github'),
			locals: {
				supabase: { auth: { signInWithOAuth: vi.fn().mockResolvedValue({ data, error }) } }
			},
			cookies: { set: vi.fn() }
		} as unknown as Parameters<typeof GET>[0];

		await expect(GET(event)).rejects.toMatchObject({ status: 303, location });
	});
});
