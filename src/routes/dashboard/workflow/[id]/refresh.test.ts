import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
	snapshot: vi.fn(),
	checkpoint: vi.fn(),
	revision: vi.fn(),
	source: vi.fn(),
	plan: vi.fn(),
	build: vi.fn(),
	runs: vi.fn(),
	incremental: vi.fn(),
	store: vi.fn(),
	save: vi.fn(),
	lock: vi.fn(),
	release: vi.fn()
}));
vi.mock('$lib/server/workflow-runs-cache', () => ({
	getWorkflowDetailSnapshot: mocks.snapshot,
	getAllTimeImportCheckpoint: mocks.checkpoint,
	getWorkflowIndexRevision: mocks.revision,
	getWorkflowRuns: mocks.runs,
	acquireSyncLock: mocks.lock,
	releaseSyncLock: mocks.release,
	setWorkflowDetailSnapshot: mocks.save,
	storeSingleWorkflowRuns: mocks.store
}));
vi.mock('$lib/server/github', () => ({
	createOctokit: () => ({}),
	buildWorkflowDetailData: mocks.build,
	fetchIncrementalSingleWorkflowRuns: mocks.incremental,
	isGitHubUnauthorizedError: () => false
}));
vi.mock('$lib/server/secrets', () => ({
	getGitHubAccessToken: async () => 'token',
	hasAiApiKey: async () => false
}));
vi.mock('$lib/server/mistral', () => ({
	AI_PROVIDER_LABELS: { openai: 'OpenAI' },
	AI_PROVIDER_MODELS: { openai: 'model' }
}));
vi.mock('$lib/server/github-billing-context', () => ({ getGitHubOwnerPlan: mocks.plan }));
vi.mock('$lib/actions-cost', () => ({ calculateActionsCostEstimate: () => ({ grossCostUsd: 0 }) }));
import { load } from './+page.server';
function event(actionsLookback = '30') {
	const builder = {
		select: vi.fn(),
		eq: vi.fn(),
		single: async () => ({
			data: { id: 'repo', is_private: false, actions_lookback: actionsLookback }
		})
	};
	builder.select.mockReturnValue(builder);
	builder.eq.mockReturnValue(builder);
	return {
		url: new URL('https://app.test/dashboard/workflow/1?owner=acme&repo=app'),
		params: { id: '1' },
		locals: {
			safeGetSession: async () => ({ user: { id: 'u1' } }),
			supabase: { from: () => builder }
		}
	} as unknown as Parameters<typeof load>[0];
}
const detail = {
	durationTrendOriginalCount: 0,
	durationTrend: [],
	recentRuns: [],
	runs: [],
	minutesByJob: [],
	jobMinutesSampleRunCount: 1,
	completedRunCount: 1
};
beforeEach(() => {
	vi.resetAllMocks();
	mocks.plan.mockResolvedValue('unknown');
	mocks.revision.mockResolvedValue('previous-revision');
	mocks.store.mockResolvedValue('published-revision');
	mocks.checkpoint.mockResolvedValue(null);
	mocks.lock.mockResolvedValue('token');
	mocks.release.mockResolvedValue(undefined);
	mocks.runs.mockResolvedValue([{ id: 1 }]);
	mocks.incremental.mockResolvedValue([{ id: 2 }]);
	mocks.build.mockResolvedValue({ ...detail });
});
describe('workflow detail refresh', () => {
	it.each([false, true])(
		'keeps an all-time snapshot during import (stale: %s)',
		async (isStale) => {
			const previousDetail = { ...detail, completedRunCount: 7 };
			mocks.snapshot.mockResolvedValue({ data: previousDetail, isStale });
			mocks.checkpoint.mockResolvedValue({ nextPage: 2 });
			const result = (await load(event('all'))) as { detailData: typeof detail };
			expect(result.detailData).toEqual(previousDetail);
			expect(mocks.plan).not.toHaveBeenCalled();
			expect(mocks.runs).not.toHaveBeenCalled();
			expect(mocks.incremental).not.toHaveBeenCalled();
			expect(mocks.build).not.toHaveBeenCalled();
			expect(mocks.store).not.toHaveBeenCalled();
			expect(mocks.save).not.toHaveBeenCalled();
		}
	);
	it('retains a usable all-time snapshot if checkpoint metadata fails', async () => {
		mocks.snapshot.mockResolvedValue({ data: detail, isStale: true });
		mocks.checkpoint.mockRejectedValue(new Error('Redis metadata unavailable'));
		const result = (await load(event('all'))) as { detailData: typeof detail };
		expect(result.detailData).toEqual(detail);
		expect(mocks.plan).not.toHaveBeenCalled();
		expect(mocks.build).not.toHaveBeenCalled();
	});

	it('returns retryable 503 without a snapshot during all-time import', async () => {
		mocks.snapshot.mockResolvedValue(null);
		mocks.checkpoint.mockResolvedValue({ nextPage: 2 });
		await expect(load(event('all'))).rejects.toMatchObject({
			status: 503,
			body: { message: 'Workflow cache is refreshing. Please retry.' }
		});
		expect(mocks.plan).not.toHaveBeenCalled();
		expect(mocks.runs).not.toHaveBeenCalled();
		expect(mocks.incremental).not.toHaveBeenCalled();
		expect(mocks.build).not.toHaveBeenCalled();
		expect(mocks.store).not.toHaveBeenCalled();
		expect(mocks.save).not.toHaveBeenCalled();
	});
	it('does not publish when an all-time import starts during a cold build', async () => {
		mocks.snapshot.mockResolvedValue(null);
		mocks.checkpoint.mockResolvedValueOnce(null).mockResolvedValue({ nextPage: 2 });
		await expect(load(event('all'))).rejects.toMatchObject({ status: 503 });
		expect(mocks.build).toHaveBeenCalled();
		expect(mocks.store).not.toHaveBeenCalled();
		expect(mocks.save).not.toHaveBeenCalled();
		expect(mocks.release).toHaveBeenCalled();
	});
	it('keeps the previous snapshot when an all-time import starts during background refresh', async () => {
		const previousDetail = { ...detail, completedRunCount: 7 };
		mocks.snapshot.mockResolvedValue({ data: previousDetail, isStale: true });
		mocks.checkpoint.mockResolvedValueOnce(null).mockResolvedValue({ nextPage: 2 });
		const { promise: released, resolve } = Promise.withResolvers<void>();
		mocks.release.mockImplementation(async () => resolve());
		const result = (await load(event('all'))) as { detailData: typeof detail };
		await released;
		expect(result.detailData).toEqual(previousDetail);
		expect(mocks.build).toHaveBeenCalled();
		expect(mocks.store).not.toHaveBeenCalled();
		expect(mocks.save).not.toHaveBeenCalled();
	});
	it('returns a fresh detail snapshot without billing requests', async () => {
		mocks.snapshot.mockResolvedValue({ data: detail, isStale: false });
		const result = (await load(event())) as { detailData: typeof detail };
		expect(result.detailData.durationTrend).toEqual([]);
		expect(mocks.plan).not.toHaveBeenCalled();
		expect(mocks.incremental).not.toHaveBeenCalled();
	});
	it('bounds normal trend payloads while retaining failure evidence and original count', async () => {
		mocks.snapshot.mockResolvedValue(null);
		const trend = Array.from({ length: 1000 }, (_, i) => ({
			runId: i,
			runNumber: i,
			startedAt: new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString(),
			durationMs: i === 555 ? 900000 : 30000,
			conclusion: i === 555 ? 'failure' : 'success',
			branch: 'main'
		}));
		mocks.build.mockResolvedValue({
			...detail,
			durationTrend: trend,
			durationTrendOriginalCount: trend.length
		});
		const result = (await load(event())) as {
			detailData: { durationTrend: typeof trend; durationTrendOriginalCount: number };
		};
		expect(result.detailData.durationTrendOriginalCount).toBe(1000);
		expect(result.detailData.durationTrend.length).toBeLessThan(1000);
		expect(result.detailData.durationTrend.some((run) => run.runId === 555)).toBe(true);
	});

	it('refreshes source data before replacing a missing derived snapshot', async () => {
		mocks.snapshot.mockResolvedValue(null);
		await load(event());
		expect(mocks.incremental).toHaveBeenCalled();
		expect(mocks.save).toHaveBeenCalledWith(
			'u1',
			'acme',
			'app',
			'30',
			1,
			'recent_150',
			expect.any(Object),
			expect.any(String),
			'token',
			'published-revision'
		);
	});
});
