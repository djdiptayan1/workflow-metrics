import { defineEnvVars } from '@sveltejs/kit/env';

const optional = (value: string | undefined) => value;

export const variables = defineEnvVars({
	PUBLIC_SUPABASE_URL: { public: true },
	PUBLIC_SUPABASE_ANON_KEY: { public: true },
	PUBLIC_APP_URL: { public: true, schema: optional },
	SUPABASE_INTERNAL_URL: { schema: optional },
	SUPABASE_SERVICE_ROLE_KEY: { schema: optional },
	REDIS_URL: { schema: optional },
	SECRETS_ENCRYPTION_KEY: { schema: optional },
	AI_OPTIMIZATION_MODEL: { schema: optional },
	VERCEL: { schema: optional }
});
