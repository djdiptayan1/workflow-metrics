import { redirect, error, isHttpError } from '@sveltejs/kit';
import * as env from '$app/env/private';
import { waitUntil } from '@vercel/functions';
import {
	createOctokit,
	buildWorkflowDetailData,
	fetchIncrementalSingleWorkflowRuns,
	isGitHubUnauthorizedError
} from '$lib/server/github';
import { AI_PROVIDER_LABELS, AI_PROVIDER_MODELS, type AIProvider } from '$lib/server/mistral';
import { getGitHubAccessToken, hasAiApiKey } from '$lib/server/secrets';
import {
	acquireSyncLock,
	getAllTimeImportCheckpoint,
	getWorkflowDetailSnapshot,
	getWorkflowRuns,
	releaseSyncLock,
	setWorkflowDetailSnapshot,
	storeSingleWorkflowRuns,
	getWorkflowIndexRevision,
	type ActionsLookback
} from '$lib/server/workflow-runs-cache';
import type { PageServerLoad } from './$types';
import type { AverageDurationWindow, WorkflowDetailData } from '$lib/types/metrics';
import { calculateActionsCostEstimate } from '$lib/actions-cost';
import { getGitHubOwnerPlan } from '$lib/server/github-billing-context';
import { sampleDurationTrend } from '$lib/components/dashboard/chart-data';

const compactDetailData = (detailData: WorkflowDetailData) => ({
	...detailData,
	durationTrendOriginalCount:
		detailData.durationTrendOriginalCount ?? detailData.durationTrend.length,
	durationTrend: sampleDurationTrend(detailData.durationTrend),
	recentRuns: []
});

export const load: PageServerLoad = async ({ locals, url, params }) => {
	const { user } = await locals.safeGetSession();
	if (!user) throw redirect(303, '/auth/login');

	const workflowId = parseInt(params.id, 10);
	if (isNaN(workflowId)) throw error(400, 'Invalid workflow ID');

	const ownerParam = url.searchParams.get('owner');
	const repoParam = url.searchParams.get('repo');
	if (!ownerParam || !repoParam) throw redirect(303, '/dashboard');

	const { data: connection } = await locals.supabase
		.from('github_connections')
		.select('id')
		.eq('user_id', user.id)
		.single();
	const accessToken = await getGitHubAccessToken(user.id);

	if (!connection || !accessToken) throw redirect(303, '/auth/login');

	// Check user has access to this repo
	const { data: repo } = await locals.supabase
		.from('repositories')
		.select('id, is_private')
		.eq('user_id', user.id)
		.eq('owner', ownerParam)
		.eq('name', repoParam)
		.single();

	if (!repo) throw error(403, 'Repository not found or access denied');

	const [{ data: settings }, hasAiKey] = await Promise.all([
		locals.supabase
			.from('user_settings')
			.select(
				'ai_provider, ai_model, actions_lookback, average_duration_window, dashboard_refresh_interval'
			)
			.eq('user_id', user.id)
			.single(),
		hasAiApiKey(user.id)
	]);
	const actionsLookback = (settings?.actions_lookback ?? '30') as ActionsLookback;
	const averageDurationWindow: AverageDurationWindow =
		settings?.average_duration_window === 'recent_14_days' ? 'recent_14_days' : 'recent_150';
	const averageDurationDescription =
		averageDurationWindow === 'recent_14_days'
			? 'runs started in the last 14 days'
			: 'the most recent 150 completed runs';
	const refreshInterval = settings?.dashboard_refresh_interval ?? '5';
	const freshnessMs = refreshInterval === 'realtime' ? 0 : Number(refreshInterval) * 60_000;
	const lookbackDays = actionsLookback === 'all' ? undefined : Number(actionsLookback);
	const lookbackLabel = lookbackDays ? `Last ${lookbackDays} days` : 'All available history';
	const lookbackDescription = lookbackDays
		? `the last ${lookbackDays} days`
		: 'all available history';

	const octokit = createOctokit(accessToken);

	try {
		const provider = (settings?.ai_provider ?? 'openai') as AIProvider;
		const aiModelLabel = `${AI_PROVIDER_LABELS[provider]} · ${settings?.ai_model ?? AI_PROVIDER_MODELS[provider]}`;
		const snapshot = await getWorkflowDetailSnapshot(
			user.id,
			ownerParam,
			repoParam,
			actionsLookback,
			workflowId,
			averageDurationWindow,
			freshnessMs
		);
		const response = (detailData: WorkflowDetailData) => ({
			detailData: compactDetailData(detailData),
			owner: ownerParam,
			repo: repoParam,
			hasAiKey,
			aiModelLabel,
			lookbackLabel,
			lookbackDescription,
			averageDurationDescription,
			actionsLookback
		});
		if (actionsLookback === 'all') {
			try {
				if (await getAllTimeImportCheckpoint(user.id, ownerParam, repoParam)) {
					if (snapshot) return response(snapshot.data);
					throw error(503, 'Workflow cache is refreshing. Please retry.');
				}
			} catch (cause) {
				if (snapshot) return response(snapshot.data);
				throw cause;
			}
		}
		if (snapshot && !snapshot.isStale) return response(snapshot.data);

		const buildAndCache = async (token: string) => {
			const sourceUpdatedAt = new Date().toISOString();
			const expectedRevision = await getWorkflowIndexRevision(
				user.id,
				ownerParam,
				repoParam,
				actionsLookback,
				workflowId
			);
			const plan = await getGitHubOwnerPlan(octokit, ownerParam);
			const cachedRuns = await getWorkflowRuns(
				user.id,
				ownerParam,
				repoParam,
				actionsLookback,
				workflowId
			);
			const created = lookbackDays
				? `>=${new Date(Date.now() - lookbackDays * 86_400_000).toISOString()}`
				: undefined;
			let fetchedRuns =
				cachedRuns.length > 0
					? await fetchIncrementalSingleWorkflowRuns(
							octokit,
							ownerParam,
							repoParam,
							workflowId,
							cachedRuns,
							created
						)
					: cachedRuns;
			const detailData = await buildWorkflowDetailData(octokit, ownerParam, repoParam, workflowId, {
				days: lookbackDays,
				cachedRuns: cachedRuns.length > 0 ? fetchedRuns : undefined,
				cacheUserId: user.id,
				averageDurationWindow,
				onRunsFetched: (runs) => {
					fetchedRuns = runs;
				}
			});
			detailData.actionsCostEstimate = calculateActionsCostEstimate(
				detailData.minutesByJob,
				repo.is_private ? 'private' : 'public',
				plan,
				'sampled-jobs',
				{
					sampledRuns: detailData.jobMinutesSampleRunCount,
					projectedRuns: detailData.completedRunCount
				}
			);
			if (
				actionsLookback === 'all' &&
				(await getAllTimeImportCheckpoint(user.id, ownerParam, repoParam))
			) {
				if (snapshot) return compactDetailData(snapshot.data);
				throw error(503, 'Workflow cache is refreshing. Please retry.');
			}
			const revision = await storeSingleWorkflowRuns(
				user.id,
				ownerParam,
				repoParam,
				actionsLookback,
				workflowId,
				fetchedRuns,
				token,
				expectedRevision
			);
			const compactDetail = compactDetailData(detailData);
			await setWorkflowDetailSnapshot(
				user.id,
				ownerParam,
				repoParam,
				actionsLookback,
				workflowId,
				averageDurationWindow,
				compactDetail,
				sourceUpdatedAt,
				token,
				revision
			);
			return compactDetail;
		};
		const scope = `workflow-${workflowId}`;
		if (snapshot?.isStale) {
			const token = await acquireSyncLock(
				user.id,
				ownerParam,
				repoParam,
				actionsLookback,
				scope
			).catch(() => null);
			if (token) {
				const refresh = buildAndCache(token)
					.catch((cause) => console.warn('[workflow-detail] Background refresh failed', cause))
					.finally(() =>
						releaseSyncLock(user.id, ownerParam, repoParam, actionsLookback, token, scope).catch(
							() => {}
						)
					);
				if (env.VERCEL) waitUntil(refresh);
				else void refresh;
			}
			return response(snapshot.data);
		}

		const token = await acquireSyncLock(user.id, ownerParam, repoParam, actionsLookback, scope);
		if (!token) throw error(503, 'Workflow cache is refreshing. Please retry.');
		let detailData;
		try {
			detailData = await buildAndCache(token);
		} finally {
			await releaseSyncLock(user.id, ownerParam, repoParam, actionsLookback, token, scope).catch(
				() => {}
			);
		}
		return {
			...response(detailData)
		};
	} catch (e: unknown) {
		if (isHttpError(e)) throw e;
		if (isGitHubUnauthorizedError(e)) {
			throw redirect(
				303,
				'/auth/login?error=' +
					encodeURIComponent('GitHub token expired. Please sign in again to reconnect.')
			);
		}
		console.error('Failed to fetch workflow detail:', e);
		throw error(500, 'Failed to fetch workflow data');
	}
};
