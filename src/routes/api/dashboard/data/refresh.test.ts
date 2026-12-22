import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	cache: Object.fromEntries(
		[
			'getDashboardSnapshot',
			'getWorkflowRuns',
			'getWorkflowSourceUpdatedAt',
			'setWorkflowSourceUpdatedAt',
			'getDashboardRefreshState',
			'setDashboardRefreshFailed',
			'acquireSyncLock',
			'releaseSyncLock',
			'reconciliationDue',
			'markReconciled',
			'setDashboardSnapshot',
			'storeWorkflowRuns',
			'getAllTimeImportCheckpoint',
			'clearWorkflowRunIndexes',
			'renewSyncLock',
			'appendWorkflowRuns',
			'setAllTimeImportCheckpoint',
			'clearAllTimeImportCheckpoint',
			'publishWorkflowRunImport',
			'getWorkflowIndexRevision',
			'recoverAllTimeImport'
		].map((name) => [name, vi.fn()])
	),
	build: vi.fn(),
	incremental: vi.fn(),
	chunk: vi.fn(),
	plan: vi.fn(),
	token: vi.fn(),
	waitUntil: vi.fn()
}));
vi.mock('$lib/server/workflow-runs-cache', () => mocks.cache);
vi.mock('$lib/server/github', () => ({
	buildDashboardData: mocks.build,
	createOctokit: vi.fn(() => ({})),
	fetchIncrementalWorkflowRunsForRepo: mocks.incremental,
	fetchWorkflowRunPageChunk: mocks.chunk,
	isGitHubUnauthorizedError: () => false
}));
vi.mock('$lib/server/secrets', () => ({ getGitHubAccessToken: mocks.token }));
vi.mock('$lib/server/github-billing-context', () => ({ getGitHubOwnerPlan: mocks.plan }));
vi.mock('$lib/actions-cost', () => ({
	calculateActionsCostEstimate: vi.fn(() => ({ grossCostUsd: 0 }))
}));
vi.mock('$app/env/private', () => ({ VERCEL: '1' }));
vi.mock('@vercel/functions', () => ({ waitUntil: mocks.waitUntil }));
import { GET } from './+server';

const sourceAt = '2026-12-22T00:00:00.000Z';
const dashboard = { totalRuns: 1, minutesByWorkflow: [] };
function event(query = 'days=30') {
	const queryResult = {
		data: { id: 'repo-id', is_private: false, dashboard_refresh_interval: '5' }
	};
	const builder = {
		select: vi.fn(),
		eq: vi.fn(),
		single: vi.fn(async () => queryResult),
		then: (resolve: (value: unknown) => void) => resolve({ data: [] })
	};
	builder.select.mockReturnValue(builder);
	builder.eq.mockReturnValue(builder);
	const url = new URL(`https://app.test/api/dashboard/data?owner=acme&repo=app&${query}`);
	return {
		url,
		request: new Request(url),
		locals: {
			safeGetSession: async () => ({ user: { id: 'u1' } }),
			supabase: { from: () => builder }
		}
	} as unknown as Parameters<typeof GET>[0];
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.token.mockResolvedValue('token');
	mocks.plan.mockResolvedValue('unknown');
	mocks.cache.getWorkflowRuns.mockResolvedValue([{ id: 1 }]);
	mocks.cache.getWorkflowIndexRevision.mockResolvedValue('previous-revision');
	mocks.cache.storeWorkflowRuns.mockResolvedValue('published-revision');
	mocks.cache.publishWorkflowRunImport.mockResolvedValue('published-revision');
	mocks.cache.getWorkflowSourceUpdatedAt.mockResolvedValue(sourceAt);
	mocks.cache.recoverAllTimeImport.mockImplementation((...args) =>
		mocks.cache.getAllTimeImportCheckpoint(...args)
	);
	mocks.cache.reconciliationDue.mockResolvedValue(false);
	mocks.cache.acquireSyncLock.mockResolvedValue('lock');
	mocks.cache.releaseSyncLock.mockResolvedValue(undefined);
	mocks.cache.setDashboardRefreshFailed.mockResolvedValue(undefined);
	mocks.cache.renewSyncLock.mockResolvedValue(true);
	mocks.cache.getDashboardRefreshState.mockResolvedValue('idle');
	mocks.incremental.mockResolvedValue([{ id: 2 }]);
	mocks.build.mockImplementation(async () => ({ ...dashboard }));
});

describe('dashboard refresh lifecycle', () => {
	it('serves an authorized fresh snapshot without billing or ingestion requests', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: false,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		const response = await GET(event());
		expect(await response.json()).toEqual(dashboard);
		expect(mocks.plan).not.toHaveBeenCalled();
		expect(mocks.incremental).not.toHaveBeenCalled();
	});
	it('observes realtime stale data without starting another refresh', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		mocks.cache.getDashboardRefreshState.mockResolvedValue('failed');
		const response = await GET(event('days=30&refresh=observe'));
		expect(response.headers.get('X-Data-Refresh')).toBe('failed');
		expect(response.headers.get('X-Data-Snapshot-At')).toBe(sourceAt);
		expect(mocks.cache.acquireSyncLock).not.toHaveBeenCalled();
		expect(mocks.plan).not.toHaveBeenCalled();
	});
	it.each(['30', 'all'])(
		'refreshes existing %s history incrementally when a snapshot expires',
		async (days) => {
			mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
			mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue(null);
			const response = await GET(event(`days=${days}`));
			expect(response.status).toBe(200);
			expect(mocks.incremental).toHaveBeenCalled();
			expect(mocks.cache.clearWorkflowRunIndexes).not.toHaveBeenCalled();
			expect(mocks.chunk).not.toHaveBeenCalled();
			expect(mocks.cache.setWorkflowSourceUpdatedAt).toHaveBeenCalled();
		}
	);
	it('reads refresh state before the snapshot to avoid an idle/old-publication race', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		await GET(event('days=30&refresh=observe'));
		expect(mocks.cache.getDashboardRefreshState.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.cache.getDashboardSnapshot.mock.invocationCallOrder[0]
		);
	});

	it('returns pending to an observer without a snapshot and never starts ingestion', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
		const response = await GET(event('days=all&refresh=observe'));
		expect(response.status).toBe(202);
		expect(mocks.cache.acquireSyncLock).not.toHaveBeenCalled();
		expect(mocks.plan).not.toHaveBeenCalled();
	});

	it('keeps completed empty all-time history incremental and decides once under the lock', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
		mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue(null);
		mocks.cache.getWorkflowRuns.mockResolvedValue([]);
		await GET(event('days=all'));
		expect(mocks.incremental).toHaveBeenCalledWith(
			expect.anything(),
			'acme',
			'app',
			[],
			undefined,
			undefined
		);
		expect(mocks.cache.reconciliationDue).toHaveBeenCalledTimes(1);
		expect(mocks.cache.getAllTimeImportCheckpoint).toHaveBeenCalledTimes(1);
		expect(mocks.cache.acquireSyncLock.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.cache.reconciliationDue.mock.invocationCallOrder[0]
		);
	});

	it('routes due all-time reconciliation through resumable chunks', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
		mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue(null);
		mocks.cache.reconciliationDue.mockResolvedValue(true);
		mocks.chunk.mockResolvedValue({ runs: [], nextPage: 76, expectedRuns: 26000 });
		mocks.cache.appendWorkflowRuns.mockResolvedValue(7500);
		const response = await GET(event('days=all'));
		expect(response.status).toBe(202);
		expect(mocks.incremental).not.toHaveBeenCalled();
		expect(mocks.cache.setWorkflowSourceUpdatedAt).not.toHaveBeenCalled();
	});

	it('serves stale metrics even when reconciliation metadata fails', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		mocks.cache.getAllTimeImportCheckpoint.mockRejectedValue(new Error('metadata unavailable'));
		const response = await GET(event('days=all'));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(dashboard);
		await mocks.waitUntil.mock.calls[0][0];
		expect(mocks.cache.setDashboardRefreshFailed).toHaveBeenCalled();
	});

	it('persists bootstrap intent before clearing indexes and rejects lost ownership', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
		mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue(null);
		mocks.cache.getWorkflowSourceUpdatedAt.mockResolvedValue(null);
		mocks.cache.renewSyncLock.mockResolvedValue(false);
		await expect(GET(event('days=all'))).rejects.toMatchObject({ status: 500 });
		expect(mocks.cache.setAllTimeImportCheckpoint).not.toHaveBeenCalled();
		expect(mocks.cache.clearWorkflowRunIndexes).not.toHaveBeenCalled();
		expect(mocks.cache.appendWorkflowRuns).not.toHaveBeenCalled();
		expect(mocks.cache.setDashboardSnapshot).not.toHaveBeenCalled();
	});

	it('keeps stale all-time metrics visible when reconciliation fails', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue(null);
		mocks.cache.reconciliationDue.mockResolvedValue(true);
		mocks.chunk.mockRejectedValue(new Error('GitHub unavailable'));
		const response = await GET(event('days=all'));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(dashboard);
		await mocks.waitUntil.mock.calls[0][0];
		expect(mocks.cache.setDashboardRefreshFailed).toHaveBeenCalledWith(
			'u1',
			'acme',
			'app',
			'all',
			'lock'
		);
		expect(mocks.cache.setDashboardSnapshot).not.toHaveBeenCalled();
	});

	it('does not publish routine refresh results after losing the lease', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		mocks.cache.renewSyncLock.mockResolvedValue(false);
		await GET(event());
		await mocks.waitUntil.mock.calls[0][0];
		expect(mocks.cache.storeWorkflowRuns).not.toHaveBeenCalled();
		expect(mocks.cache.setDashboardSnapshot).not.toHaveBeenCalled();
		expect(mocks.cache.setWorkflowSourceUpdatedAt).not.toHaveBeenCalled();
	});

	it.each([1, 2])('stops publication if cancellation occurs during renewal %i', async (abortAt) => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		const controller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
		let renewals = 0;
		mocks.cache.renewSyncLock.mockImplementation(async () => {
			if (++renewals === abortAt) controller.abort();
			return true;
		});
		try {
			await GET(event());
			await mocks.waitUntil.mock.calls[0][0];
			expect(mocks.cache.setDashboardSnapshot).not.toHaveBeenCalled();
			if (abortAt === 1) expect(mocks.cache.storeWorkflowRuns).not.toHaveBeenCalled();
		} finally {
			timeout.mockRestore();
		}
	});

	it('does not publish when enrichment completes after the background deadline', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		const controller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
		mocks.build.mockImplementation(async () => {
			controller.abort();
			return { ...dashboard };
		});
		try {
			await GET(event());
			await mocks.waitUntil.mock.calls[0][0];
			expect(mocks.cache.storeWorkflowRuns).not.toHaveBeenCalled();
			expect(mocks.cache.setDashboardSnapshot).not.toHaveBeenCalled();
		} finally {
			timeout.mockRestore();
		}
	});

	it('settles detached refreshes even when failure-marker ownership has expired', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		mocks.incremental.mockRejectedValue(new Error('GitHub unavailable'));
		mocks.cache.setDashboardRefreshFailed.mockRejectedValue(new Error('Sync lock ownership lost'));
		const response = await GET(event());
		expect(await response.json()).toEqual(dashboard);
		await expect(mocks.waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
	});

	it('marks a failed background refresh without discarding stale data', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue({
			dashboardData: dashboard,
			isStale: true,
			fetchedAt: sourceAt,
			sourceUpdatedAt: sourceAt
		});
		mocks.incremental.mockRejectedValue(new Error('GitHub unavailable'));
		const response = await GET(event());
		expect(await response.json()).toEqual(dashboard);
		await mocks.waitUntil.mock.calls[0][0];
		expect(mocks.cache.setDashboardRefreshFailed).toHaveBeenCalledWith(
			'u1',
			'acme',
			'app',
			'30',
			'lock'
		);
		expect(mocks.cache.setWorkflowSourceUpdatedAt).not.toHaveBeenCalled();
	});
	it('restarts an import rather than publishing incomplete hydrated history', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
		mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue({
			nextPage: 1,
			expectedRuns: 2,
			importedRuns: 2,
			startedAt: sourceAt,
			passes: 0
		});
		mocks.chunk.mockResolvedValue({
			runs: [{ id: 1 }, { id: 2 }],
			nextPage: null,
			expectedRuns: 2
		});
		mocks.cache.appendWorkflowRuns.mockResolvedValue(2);
		mocks.cache.getWorkflowRuns.mockResolvedValue([{ id: 1 }]);
		const response = await GET(event('days=all'));
		expect(response.status).toBe(202);
		expect(mocks.cache.recoverAllTimeImport).toHaveBeenCalledWith(
			'u1',
			'acme',
			'app',
			'lock',
			true
		);
		expect(mocks.cache.setDashboardSnapshot).not.toHaveBeenCalled();
		expect(mocks.cache.setWorkflowSourceUpdatedAt).not.toHaveBeenCalled();
	});

	it('does not publish partial all-time imports as complete history', async () => {
		mocks.cache.getDashboardSnapshot.mockResolvedValue(null);
		mocks.cache.getAllTimeImportCheckpoint.mockResolvedValue({
			nextPage: 76,
			importedRuns: 7500,
			expectedRuns: 26000,
			startedAt: sourceAt,
			passes: 0
		});
		mocks.chunk.mockResolvedValue({ runs: [], nextPage: 151, expectedRuns: 26000 });
		mocks.cache.appendWorkflowRuns.mockResolvedValue(15000);
		const response = await GET(event('days=all'));
		expect(response.status).toBe(202);
		expect(mocks.build).not.toHaveBeenCalled();
		expect(mocks.cache.setWorkflowSourceUpdatedAt).not.toHaveBeenCalled();
	});
});
