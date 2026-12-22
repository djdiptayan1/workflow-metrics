import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubWorkflowRun } from '$lib/types/github';
import type { DashboardData, WorkflowDetailData } from '$lib/types/metrics';

vi.mock('$lib/server/redis', () => ({ getRedisClient: vi.fn() }));

import { getRedisClient } from '$lib/server/redis';
import {
	acquireSyncLock,
	appendWorkflowRuns,
	getAllTimeImportCheckpoint,
	getCachedWorkflowFile,
	getDashboardSnapshot,
	getDashboardRefreshState,
	getPaginatedRuns,
	getWorkflowDetailSnapshot,
	getWorkflowRuns,
	getWorkflowSourceUpdatedAt,
	markReconciled,
	reconciliationDue,
	releaseSyncLock,
	renewSyncLock,
	setAllTimeImportCheckpoint,
	setCachedWorkflowFile,
	setDashboardSnapshot,
	setDashboardRefreshFailed,
	setWorkflowDetailSnapshot,
	setWorkflowSourceUpdatedAt,
	storeWorkflowRuns
} from './workflow-runs-cache';

class FakeRedis {
	strings = new Map<string, { value: string; expires?: number }>();
	hashes = new Map<string, Map<string, string>>();
	zsets = new Map<string, Map<string, number>>();

	async get(key: string) {
		const entry = this.strings.get(key);
		if (entry?.expires && entry.expires <= Date.now()) {
			this.strings.delete(key);
			return null;
		}
		return entry?.value ?? null;
	}

	async set(key: string, value: string, options: { NX?: boolean; PX?: number; EX?: number } = {}) {
		if (options.NX && (await this.get(key)) !== null) return null;
		this.strings.set(key, {
			value,
			expires: options.PX
				? Date.now() + options.PX
				: options.EX
					? Date.now() + options.EX * 1000
					: undefined
		});
		return 'OK';
	}

	async hSet(key: string, values: Record<string, string>) {
		const hash = this.hashes.get(key) ?? new Map<string, string>();
		for (const [field, value] of Object.entries(values)) hash.set(field, value);
		this.hashes.set(key, hash);
	}

	async hmGet(key: string, fields: string[]) {
		const hash = this.hashes.get(key);
		return fields.map((field) => hash?.get(field) ?? null);
	}

	async del(keys: string | string[]) {
		for (const key of Array.isArray(keys) ? keys : [keys]) {
			this.strings.delete(key);
			this.hashes.delete(key);
			this.zsets.delete(key);
		}
	}

	async zAdd(key: string, entries: Array<{ score: number; value: string }>) {
		const set = this.zsets.get(key) ?? new Map<string, number>();
		for (const entry of entries) set.set(entry.value, entry.score);
		this.zsets.set(key, set);
	}

	async zRange(key: string, start: number, end: number, options: { REV?: boolean } = {}) {
		let entries = [...(this.zsets.get(key)?.entries() ?? [])].sort(
			(a, b) => a[1] - b[1] || a[0].localeCompare(b[0])
		);
		if (options.REV) entries = entries.reverse();
		const finalEnd = end < 0 ? entries.length : end + 1;
		return entries.slice(start, finalEnd).map(([value]) => value);
	}

	async zRemRangeByScore(key: string, min: string, max: string) {
		const lower = min === '-inf' ? -Infinity : Number(min.replace(/^\(/, ''));
		const upper = max === '+inf' ? Infinity : Number(max.replace(/^\(/, ''));
		const set = this.zsets.get(key);
		let removed = 0;
		for (const [value, score] of set ?? []) {
			if (
				(min.startsWith('(') ? score > lower : score >= lower) &&
				(max.startsWith('(') ? score < upper : score <= upper)
			) {
				set!.delete(value);
				removed++;
			}
		}
		return removed;
	}

	async zCard(key: string) {
		return this.zsets.get(key)?.size ?? 0;
	}

	async eval(_script: string, args: { keys: string[]; arguments: string[] }) {
		const [key] = args.keys;
		if ((await this.get(key)) !== args.arguments[0]) return 0;
		if (_script.includes('pexpire')) {
			const entry = this.strings.get(key);
			if (entry) entry.expires = Date.now() + Number(args.arguments[1]);
			return 1;
		}
		this.strings.delete(key);
		return 1;
	}
}

function run(id: number, workflowId = 1): GitHubWorkflowRun {
	const started = new Date(Date.UTC(2026, 0, 1, 0, id % 60)).toISOString();
	return {
		id,
		name: 'Build',
		workflow_id: workflowId,
		status: 'completed',
		conclusion: 'success',
		head_branch: 'main',
		head_sha: String(id),
		run_number: id,
		run_attempt: 1,
		event: 'push',
		created_at: started,
		updated_at: new Date(Date.parse(started) + 60_000).toISOString(),
		run_started_at: started,
		effective_completed_at: new Date(Date.parse(started) + 60_000).toISOString(),
		timing_quality: 'original',
		html_url: `https://github.test/runs/${id}`,
		actor: null
	};
}

const dashboard = {
	owner: 'acme',
	repo: 'app',
	totalRuns: 1,
	doraWorkflowIds: [],
	timingDataQuality: { repairedRuns: 0, excludedRuns: 0 },
	actionsCostEstimate: { grossCostUsd: 0 }
} as unknown as DashboardData;

describe('Redis workflow cache', () => {
	let redis: FakeRedis;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
		redis = new FakeRedis();
		vi.mocked(getRedisClient).mockResolvedValue(redis as never);
	});

	afterEach(() => vi.useRealTimers());

	it('serves fresh snapshots and rejects a different DORA selection', async () => {
		await setDashboardSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			'recent_150',
			dashboard,
			[],
			new Date().toISOString()
		);
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
		).toMatchObject({
			isStale: false,
			dashboardData: dashboard
		});
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [7])
		).toBeNull();
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_14_days', 300_000, [])
		).toBeNull();
	});

	it('marks snapshots stale after the configured freshness without discarding them', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		await setDashboardSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			'recent_150',
			dashboard,
			[],
			new Date().toISOString()
		);
		vi.advanceTimersByTime(301_000);
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
		).toMatchObject({ isStale: true });
	});

	it('keeps recomputed dashboard snapshots stale until the source is refreshed', async () => {
		const sourceUpdatedAt = new Date(Date.now() - 301_000).toISOString();
		await setDashboardSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			'recent_150',
			dashboard,
			[],
			sourceUpdatedAt
		);
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
		).toMatchObject({ isStale: true, fetchedAt: new Date().toISOString() });
		vi.advanceTimersByTime(60_000);
		await setDashboardSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			'recent_150',
			dashboard,
			[],
			sourceUpdatedAt
		);
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
		).toMatchObject({ isStale: true, fetchedAt: new Date().toISOString() });
		await setDashboardSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			'recent_150',
			dashboard,
			[],
			new Date().toISOString()
		);
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
		).toMatchObject({ isStale: false });
	});

	it('uses source age for detail freshness without renewing it on recomputation', async () => {
		const data = {
			actionsCostEstimate: { basis: 'sampled-jobs', projectedRuns: 1 }
		} as unknown as WorkflowDetailData;
		const sourceUpdatedAt = new Date(Date.now() - 301_000).toISOString();
		await setWorkflowDetailSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			1,
			'recent_150',
			data,
			sourceUpdatedAt
		);
		expect(
			await getWorkflowDetailSnapshot('u1', 'acme', 'app', '30', 1, 'recent_150', 300_000)
		).toEqual({ data, isStale: true });
		vi.advanceTimersByTime(60_000);
		await setWorkflowDetailSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			1,
			'recent_150',
			data,
			sourceUpdatedAt
		);
		expect(
			await getWorkflowDetailSnapshot('u1', 'acme', 'app', '30', 1, 'recent_150', 300_000)
		).toEqual({ data, isStale: true });
		await setWorkflowDetailSnapshot(
			'u1',
			'acme',
			'app',
			'30',
			1,
			'recent_150',
			data,
			new Date().toISOString()
		);
		expect(
			await getWorkflowDetailSnapshot('u1', 'acme', 'app', '30', 1, 'recent_150', 300_000)
		).toEqual({ data, isStale: false });
	});

	it.each([undefined, null, '', 'invalid'])(
		'rejects unknown snapshot source time %s',
		async (sourceUpdatedAt) => {
			const fetchedAt = new Date().toISOString();
			await redis.set(
				'workflow-metrics:v1:u1:acme:app:snapshot:30:avg:recent_150',
				JSON.stringify({
					dashboardData: dashboard,
					fetchedAt,
					doraWorkflowIds: [],
					sourceUpdatedAt
				})
			);
			await redis.set(
				'workflow-metrics:v1:u1:acme:app:snapshot:30:avg:recent_150:workflow:1',
				JSON.stringify({
					data: { actionsCostEstimate: { basis: 'sampled-jobs', projectedRuns: 1 } },
					fetchedAt,
					sourceUpdatedAt
				})
			);
			expect(
				await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
			).toBeNull();
			expect(
				await getWorkflowDetailSnapshot('u1', 'acme', 'app', '30', 1, 'recent_150', 300_000)
			).toBeNull();
		}
	);

	it('rejects snapshots generated more than 24 hours ago even with fresh sources', async () => {
		const fetchedAt = new Date(Date.now() - 86_400_001).toISOString();
		const sourceUpdatedAt = new Date().toISOString();
		await redis.set(
			'workflow-metrics:v1:u1:acme:app:snapshot:30:avg:recent_150',
			JSON.stringify({
				dashboardData: dashboard,
				fetchedAt,
				doraWorkflowIds: [],
				sourceUpdatedAt
			})
		);
		await redis.set(
			'workflow-metrics:v1:u1:acme:app:snapshot:30:avg:recent_150:workflow:1',
			JSON.stringify({
				data: { actionsCostEstimate: { basis: 'sampled-jobs', projectedRuns: 1 } },
				fetchedAt,
				sourceUpdatedAt
			})
		);
		expect(
			await getDashboardSnapshot('u1', 'acme', 'app', '30', 'recent_150', 300_000, [])
		).toBeNull();
		expect(
			await getWorkflowDetailSnapshot('u1', 'acme', 'app', '30', 1, 'recent_150', 300_000)
		).toBeNull();
	});

	it('persists source times independently by user, repository, lookback and scope', async () => {
		const timestamp = new Date().toISOString();
		expect(await getWorkflowSourceUpdatedAt('u1', 'acme', 'app', '30')).toBeNull();
		await setWorkflowSourceUpdatedAt('u1', 'acme', 'app', '30', timestamp);
		await setWorkflowSourceUpdatedAt(
			'u1',
			'acme',
			'app',
			'30',
			'2026-01-01T00:00:00Z',
			'workflow:1'
		);
		expect(await getWorkflowSourceUpdatedAt('U1', 'ACME', 'APP', '30')).toBe(timestamp);
		expect(await getWorkflowSourceUpdatedAt('u1', 'acme', 'app', '30', 'workflow:1')).toBe(
			'2026-01-01T00:00:00Z'
		);
		expect(await getWorkflowSourceUpdatedAt('u2', 'acme', 'app', '30')).toBeNull();
		expect(await getWorkflowSourceUpdatedAt('u1', 'other', 'app', '30')).toBeNull();
		expect(await getWorkflowSourceUpdatedAt('u1', 'acme', 'other', '30')).toBeNull();
		expect(await getWorkflowSourceUpdatedAt('u1', 'acme', 'app', '7')).toBeNull();
		expect(await getWorkflowSourceUpdatedAt('u1', 'acme', 'app', '30', 'workflow:2')).toBeNull();
		vi.advanceTimersByTime(86_400_001);
		expect(await getWorkflowSourceUpdatedAt('u1', 'acme', 'app', '30')).toBe(timestamp);
	});

	it('reports repo refresh locks before failures and clears failures only on repo source success', async () => {
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('idle');
		const workflowToken = await acquireSyncLock('u1', 'acme', 'app', '30', 'workflow:1');
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('idle');
		await setDashboardRefreshFailed('u1', 'acme', 'app', '30');
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('failed');
		expect(await getDashboardRefreshState('u2', 'acme', 'app', '30')).toBe('idle');
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '7')).toBe('idle');
		const token = await acquireSyncLock('u1', 'acme', 'app', '30');
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('running');
		await releaseSyncLock('u1', 'acme', 'app', '30', token!);
		await setWorkflowSourceUpdatedAt(
			'u1',
			'acme',
			'app',
			'30',
			new Date().toISOString(),
			'workflow:1'
		);
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('failed');
		await setWorkflowSourceUpdatedAt('u1', 'acme', 'app', '30', new Date().toISOString());
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('idle');
		await releaseSyncLock('u1', 'acme', 'app', '30', workflowToken!, 'workflow:1');
		await setDashboardRefreshFailed('u1', 'acme', 'app', '30');
		vi.advanceTimersByTime(59_999);
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('failed');
		vi.advanceTimersByTime(1);
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('idle');
	});

	it.each(['7', '30', '90'] as const)(
		'prunes %s-day reads and pagination while retaining the exact boundary and all-time data',
		async (lookback) => {
			const cutoff = Date.now() - Number(lookback) * 86_400_000;
			const runs = [-1, 0, 1].map((offset, index) => ({
				...run(index + 1),
				created_at: new Date(cutoff + offset).toISOString()
			}));
			await storeWorkflowRuns('u1', 'acme', 'app', 'all', runs);
			await storeWorkflowRuns('u1', 'acme', 'app', lookback, runs);
			// Repo pagination and workflow reads must both maintain their own indexes.
			expect(await getPaginatedRuns('u1', 'acme', 'app', lookback, 2, 1)).toMatchObject({
				total: 2,
				items: [{ id: 2 }]
			});
			expect(
				(await getWorkflowRuns('u1', 'acme', 'app', lookback, 1)).map((item) => item.id)
			).toEqual([3, 2]);
			vi.advanceTimersByTime(1);
			expect((await getWorkflowRuns('u1', 'acme', 'app', lookback)).map((item) => item.id)).toEqual(
				[3]
			);
			expect(await getPaginatedRuns('u1', 'acme', 'app', lookback, 1, 10, 1)).toMatchObject({
				total: 1,
				items: [{ id: 3 }]
			});
			expect((await getWorkflowRuns('u1', 'acme', 'app', 'all')).map((item) => item.id)).toEqual([
				3, 2, 1
			]);
			expect(await getPaginatedRuns('u1', 'acme', 'app', 'all', 1, 10, 1)).toMatchObject({
				total: 3
			});
			expect([...redis.hashes.values()][0].size).toBe(3);
		}
	);

	it('isolates lookbacks and paginates 26k runs without a bulk response', async () => {
		const runs = Array.from({ length: 26_000 }, (_, index) => run(index + 1, index % 3));
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', runs);
		await storeWorkflowRuns('u1', 'acme', 'app', '7', runs.slice(0, 7));
		const page = await getPaginatedRuns('u1', 'acme', 'app', 'all', 2, 50);
		const workflowPage = await getPaginatedRuns('u1', 'acme', 'app', 'all', 1, 50, 1);
		expect(page.items).toHaveLength(50);
		expect(page.total).toBe(26_000);
		expect(workflowPage.items).toHaveLength(50);
		expect(workflowPage.total).toBe(8_667);
		expect(workflowPage.items.every((item) => item.workflowId === 1)).toBe(true);
		expect(await getWorkflowRuns('u1', 'acme', 'app', '7')).toHaveLength(7);
		expect(await getWorkflowRuns('u2', 'acme', 'app', 'all')).toEqual([]);
	}, 15_000);

	it('uses token-safe single-flight locks', async () => {
		const token = await acquireSyncLock('u1', 'acme', 'app', '30');
		expect(token).toBeTruthy();
		expect(await acquireSyncLock('u1', 'acme', 'app', '30')).toBeNull();
		await releaseSyncLock('u1', 'acme', 'app', '30', 'wrong-token');
		expect(await acquireSyncLock('u1', 'acme', 'app', '30')).toBeNull();
		await releaseSyncLock('u1', 'acme', 'app', '30', token!);
		expect(await acquireSyncLock('u1', 'acme', 'app', '30')).toBeTruthy();
	});

	it('renews a lock only when the caller still owns its token', async () => {
		const token = await acquireSyncLock('u1', 'acme', 'app', 'all');
		expect(await renewSyncLock('u1', 'acme', 'app', 'all', token!)).toBe(true);
		expect(await renewSyncLock('u1', 'acme', 'app', 'all', 'wrong-token')).toBe(false);
	});

	it('persists resumable checkpoints and deduplicates overlapping import chunks', async () => {
		await setAllTimeImportCheckpoint('u1', 'acme', 'app', {
			nextPage: 76,
			expectedRuns: 26_000,
			importedRuns: 7_500,
			startedAt: '2026-07-19T00:00:00.000Z',
			passes: 0
		});
		expect(await getAllTimeImportCheckpoint('u1', 'acme', 'app')).toMatchObject({
			nextPage: 76,
			expectedRuns: 26_000
		});
		expect(await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(1), run(2)])).toBe(2);
		expect(await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(2), run(3)])).toBe(3);
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all')).toHaveLength(3);
	});

	it('keeps observers waiting between resumable all-time chunks', async () => {
		await setAllTimeImportCheckpoint('u1', 'acme', 'app', {
			nextPage: 76,
			expectedRuns: 26000,
			importedRuns: 7500,
			startedAt: new Date().toISOString(),
			passes: 0
		});
		expect(await getDashboardRefreshState('u1', 'acme', 'app', 'all')).toBe('running');
		expect(await getDashboardRefreshState('u1', 'acme', 'app', '30')).toBe('idle');
		await setDashboardRefreshFailed('u1', 'acme', 'app', 'all');
		expect(await getDashboardRefreshState('u1', 'acme', 'app', 'all')).toBe('failed');
	});

	it('tracks reconciliation and caches missing workflow files', async () => {
		expect(await reconciliationDue('u1', 'acme', 'app', '30')).toBe(true);
		await markReconciled('u1', 'acme', 'app', '30');
		expect(await reconciliationDue('u1', 'acme', 'app', '30')).toBe(false);
		await setCachedWorkflowFile('u1', 'acme', 'app', '.github/workflows/deleted.yml', null);
		expect(
			await getCachedWorkflowFile('u1', 'acme', 'app', '.github/workflows/deleted.yml')
		).toEqual({ hit: true, content: null });
	});

	it('prunes workflow indexes during a full reconciliation', async () => {
		await storeWorkflowRuns('u1', 'acme', 'app', '30', [run(1, 10), run(2, 20)]);
		await storeWorkflowRuns('u1', 'acme', 'app', '30', [run(3, 10)]);
		expect(await getWorkflowRuns('u1', 'acme', 'app', '30', 20)).toEqual([]);
		expect(await getWorkflowRuns('u1', 'acme', 'app', '30', 10)).toHaveLength(1);
	});

	it('propagates Redis outages so routes can return 503', async () => {
		vi.mocked(getRedisClient).mockRejectedValueOnce(new Error('offline'));
		await expect(getWorkflowRuns('u1', 'acme', 'app', 'all')).rejects.toThrow('offline');
	});
});
