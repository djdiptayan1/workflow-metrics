import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from 'redis';
import { randomUUID } from 'node:crypto';
import type { GitHubWorkflowRun } from '$lib/types/github';
import type { DashboardData, WorkflowDetailData } from '$lib/types/metrics';

vi.mock('$lib/server/redis', () => ({ getRedisClient: vi.fn() }));

import { getRedisClient } from '$lib/server/redis';
import {
	acquireSyncLock,
	appendWorkflowRuns,
	clearAllTimeImportCheckpoint,
	clearWorkflowRunIndexes,
	publishWorkflowRunImport,
	recoverAllTimeImport,
	storeSingleWorkflowRuns,
	getAllTimeImportCheckpoint,
	getWorkflowIndexRevision,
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
	hashWrites: string[] = [];
	beforeEval?: (script: string) => void | Promise<void>;
	failPipeline = false;

	multi() {
		const queue: Array<() => Promise<unknown>> = [];
		const pipeline = {
			eval: (script: string, args: { keys: string[]; arguments: string[] }) => {
				queue.push(() => this.eval(script, args));
				return pipeline;
			},
			execAsPipeline: async () => {
				if (this.failPipeline) throw new Error('pipeline failed');
				const results = [];
				for (const command of queue) results.push(await command());
				return results;
			}
		};
		return pipeline;
	}

	async command(command: Array<string | number>) {
		const [name, key, ...args] = command;
		switch (name) {
			case 'SET':
				return this.set(
					String(key),
					String(args[0]),
					args[1] === 'PX' ? { PX: Number(args[2]) } : {}
				);
			case 'DEL':
				return this.del([key, ...args].map(String));
			case 'HSET-CAS': {
				const values: Record<string, string> = {};
				for (let i = 0; i < args.length; i += 3) values[String(args[i])] = String(args[i + 2]);
				return this.hSet(String(key), values);
			}
			case 'HSET': {
				const values: Record<string, string> = {};
				for (let i = 0; i < args.length; i += 2) values[String(args[i])] = String(args[i + 1]);
				return this.hSet(String(key), values);
			}
			case 'ZADD': {
				const entries = [];
				for (let i = 0; i < args.length; i += 2)
					entries.push({ score: Number(args[i]), value: String(args[i + 1]) });
				return this.zAdd(String(key), entries);
			}
			case 'COPY': {
				const set = this.zsets.get(String(key));
				if (!set) return 0;
				this.zsets.set(String(args[0]), new Map(set));
				return 1;
			}
			case 'PEXPIRE':
			case 'PERSIST':
				return 1;
			case 'RENAME': {
				const set = this.zsets.get(String(key));
				if (!set) throw new Error('ERR no such key');
				this.zsets.set(String(args[0]), set);
				this.zsets.delete(String(key));
				return 'OK';
			}
			default:
				throw new Error(`Unsupported Redis command ${name}`);
		}
	}

	async mGet(keys: string[]) {
		return Promise.all(keys.map((key) => this.get(key)));
	}

	async *scanIterator({ MATCH }: { MATCH: string; COUNT: number }) {
		const prefix = MATCH.slice(0, -1);
		yield [
			...new Set([...this.strings.keys(), ...this.zsets.keys(), ...this.hashes.keys()])
		].filter((key) => key.startsWith(prefix));
	}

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
		for (const [field, value] of Object.entries(values)) {
			this.hashWrites.push(field);
			hash.set(field, value);
		}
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
		await this.beforeEval?.(_script);
		const [key] = args.keys;
		if (_script.includes('workflow-cache-')) {
			if (args.arguments[0] && (await this.get(key)) !== args.arguments[0]) return 0;
			if (_script.includes('workflow-cache-mutate')) {
				if (
					args.arguments[2] !== undefined &&
					((await this.get(args.keys[1])) ?? '') !== args.arguments[2]
				)
					return -2;
				if (
					args.arguments[3] !== undefined &&
					((await this.get(args.keys[2])) ?? '') !== args.arguments[3]
				)
					return -2;
				const commands = JSON.parse(args.arguments[1]) as Array<Array<string | number>>;
				for (const command of commands) {
					if (
						command[0] === 'CHECK-STRING' &&
						((await this.get(String(command[1]))) ?? '') !== command[2]
					)
						return -3;
					if (command[0] === 'CHECK-ZCARD' && (await this.zCard(String(command[1]))) !== command[2])
						return -3;
					if (command[0] !== 'HSET-CAS') continue;
					for (let i = 2; i < command.length; i += 3) {
						if (
							(this.hashes.get(String(command[1]))?.get(String(command[i])) ?? '') !==
							command[i + 1]
						)
							return -1;
					}
				}
				for (const command of commands)
					if (!String(command[0]).startsWith('CHECK-')) await this.command(command);
			} else {
				if (((await this.get(args.keys[2])) ?? '') !== args.arguments[4]) return -2;
				if (
					args.arguments[8] === 'detail' &&
					((await this.get(args.keys[6])) ?? '') !== args.arguments[11]
				)
					return -2;
				const pairs = JSON.parse(args.arguments[3]) as Array<[string, string, number]>;
				for (const [source, , count] of pairs) {
					if ((await this.zCard(source)) !== count) return -3;
					for (const member of await this.zRange(source, 0, -1))
						if (!this.hashes.get(args.keys[8])?.has(member)) return -3;
				}
				if (
					args.arguments[6] &&
					((await this.get(args.keys[3])) !== args.arguments[6] ||
						!(await this.get(args.keys[4])) ||
						(await this.get(args.keys[5])) !== args.arguments[7])
				)
					return -3;
				const previous: number[] = JSON.parse((await this.get(args.keys[1])) ?? '[]');
				const next: number[] = JSON.parse(args.arguments[1]);
				if (args.arguments[8] !== 'detail')
					for (const id of previous)
						if (!next.includes(id)) await this.del(`${args.arguments[2]}${id}`);
				for (const [source, target] of JSON.parse(args.arguments[3])) {
					const set = this.zsets.get(source);
					if (set) this.zsets.set(target, new Map(set));
					else await this.del(target);
				}
				if (args.arguments[8] !== 'detail') await this.set(args.keys[1], args.arguments[1]);
				await this.set(args.keys[2], args.arguments[5]);
				await this.set(args.keys[args.arguments[8] === 'detail' ? 7 : 6], args.arguments[5]);
				if (args.arguments[6]) await this.set(args.keys[5], args.arguments[9]);
			}
			return 1;
		}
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
	analyticsVersion: 2,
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
			analyticsVersion: 2,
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
		await clearWorkflowRunIndexes('u1', 'acme', 'app', 'all', undefined, true);
		expect(
			await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(1), run(2)], undefined, true)
		).toBe(2);
		expect(
			await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(2), run(3)], undefined, true)
		).toBe(3);
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all')).toEqual([]);
		await publishWorkflowRunImport('u1', 'acme', 'app');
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

	it('writes only changed payloads including repaired timing fields', async () => {
		const runs = Array.from({ length: 1000 }, (_, id) => run(id + 1, id % 20));
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', runs);
		redis.hashWrites = [];
		const changed = runs.map((item, index) =>
			index < 10
				? {
						...item,
						timing_quality: 'repaired' as const,
						run_started_at: new Date(Date.parse(item.created_at) + 10_000).toISOString(),
						effective_completed_at: new Date(Date.parse(item.created_at) + 30_000).toISOString()
					}
				: item
		);
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', changed);
		expect(redis.hashWrites).toHaveLength(10);
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', runs);
		expect(redis.hashWrites).toHaveLength(10);
		expect(
			(await getWorkflowRuns('u1', 'acme', 'app', 'all')).find((item) => item.id === 1)
		).toMatchObject({
			timing_quality: 'repaired',
			run_started_at: changed[0].run_started_at,
			effective_completed_at: changed[0].effective_completed_at
		});
		expect(
			(await getPaginatedRuns('u1', 'acme', 'app', 'all', 1, 1000)).items.find(
				(item) => item.id === 1
			)?.durationMs
		).toBe(20_000);
	});

	it('keeps complete old indexes visible while staging and after a failed pipeline', async () => {
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1, 10)]);
		redis.beforeEval = async (script) => {
			if (script.includes('workflow-cache-publish')) {
				expect((await getWorkflowRuns('u1', 'acme', 'app', 'all')).map((item) => item.id)).toEqual([
					1
				]);
			}
		};
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(2, 20)]);
		redis.beforeEval = undefined;
		redis.failPipeline = true;
		await expect(storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(3)])).rejects.toThrow(
			'pipeline failed'
		);
		expect((await getWorkflowRuns('u1', 'acme', 'app', 'all')).map((item) => item.id)).toEqual([2]);
	});

	it('rejects an expired worker at payload, index, snapshot and metadata mutations', async () => {
		const token = (await acquireSyncLock('u1', 'acme', 'app', 'all'))!;
		vi.advanceTimersByTime(90_001);
		await acquireSyncLock('u1', 'acme', 'app', 'all');
		await expect(storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1)], token)).rejects.toThrow(
			'ownership lost'
		);
		await expect(
			setDashboardSnapshot(
				'u1',
				'acme',
				'app',
				'all',
				'recent_150',
				dashboard,
				[],
				new Date().toISOString(),
				token
			)
		).rejects.toThrow('ownership lost');
		await expect(
			setWorkflowSourceUpdatedAt(
				'u1',
				'acme',
				'app',
				'all',
				new Date().toISOString(),
				'repo',
				token
			)
		).rejects.toThrow('ownership lost');
		await expect(markReconciled('u1', 'acme', 'app', 'all', token)).rejects.toThrow(
			'ownership lost'
		);
		expect(redis.hashWrites).toEqual([]);
	});

	it('rejects ownership lost between staging and publication without changing live membership', async () => {
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1)]);
		const token = (await acquireSyncLock('u1', 'acme', 'app', 'all'))!;
		redis.beforeEval = async (script) => {
			if (!script.includes('workflow-cache-publish')) return;
			await redis.set('workflow-metrics:v1:u1:acme:app:lock:all:repo', 'replacement');
		};
		await expect(storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(2)], token)).rejects.toThrow(
			'ownership lost'
		);
		expect((await getWorkflowRuns('u1', 'acme', 'app', 'all')).map((item) => item.id)).toEqual([1]);
	});

	it('atomically appends new membership without dropping overlapping runs', async () => {
		await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(1), run(2)]);
		redis.beforeEval = async (script) => {
			if (script.includes('workflow-cache-publish')) {
				expect(await getWorkflowRuns('u1', 'acme', 'app', 'all')).toHaveLength(2);
			}
		};
		expect(await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(2), run(3)])).toBe(3);
		redis.beforeEval = undefined;
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all')).toHaveLength(3);
	});

	it('uses the workflow-specific token for detail publication', async () => {
		const token = (await acquireSyncLock('u1', 'acme', 'app', 'all', 'workflow-20'))!;
		await storeSingleWorkflowRuns('u1', 'acme', 'app', 'all', 20, [run(1, 20)], token);
		await expect(
			storeSingleWorkflowRuns('u1', 'acme', 'app', 'all', 21, [run(2, 21)], token)
		).rejects.toThrow('ownership lost');
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all', 20)).toHaveLength(1);
	});

	it('keeps bootstrap staging resumable after publication and resets without erasing live history', async () => {
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1)]);
		await setAllTimeImportCheckpoint('u1', 'acme', 'app', {
			nextPage: 1,
			expectedRuns: 1,
			importedRuns: 0,
			startedAt: new Date().toISOString(),
			passes: 0
		});
		await clearWorkflowRunIndexes('u1', 'acme', 'app', 'all', undefined, true);
		await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(2)], undefined, true);
		expect((await getWorkflowRuns('u1', 'acme', 'app', 'all')).map((item) => item.id)).toEqual([1]);
		await publishWorkflowRunImport('u1', 'acme', 'app');
		expect(await appendWorkflowRuns('u1', 'acme', 'app', 'all', [run(3)], undefined, true)).toBe(2);
		await publishWorkflowRunImport('u1', 'acme', 'app');
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all')).toHaveLength(2);
		await clearAllTimeImportCheckpoint('u1', 'acme', 'app');
	});

	it('keeps detail-only and other lookback payloads when replacing or emptying repository indexes', async () => {
		await storeSingleWorkflowRuns('u1', 'acme', 'app', 'all', 20, [run(1, 20)]);
		await storeWorkflowRuns('u1', 'acme', 'app', '7', [run(2, 10)]);
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', []);
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all', 20)).toHaveLength(1);
		expect(await getWorkflowRuns('u1', 'acme', 'app', '7')).toHaveLength(1);
		expect(await getWorkflowRuns('u1', 'acme', 'app', 'all')).toEqual([]);
	});

	it('does not overwrite a repair committed after its compare read', async () => {
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1)]);
		redis.beforeEval = async (script) => {
			if (!script.includes('workflow-cache-mutate')) return;
			redis.beforeEval = undefined;
			const repaired = { ...run(1), timing_quality: 'repaired' as const };
			await redis.hSet('workflow-metrics:v1:u1:acme:app:runs', { '1': JSON.stringify(repaired) });
		};
		await expect(
			storeWorkflowRuns('u1', 'acme', 'app', 'all', [{ ...run(1), conclusion: 'failure' }])
		).rejects.toThrow('Concurrent workflow run payload update');
		expect((await getWorkflowRuns('u1', 'acme', 'app', 'all'))[0].timing_quality).toBe('repaired');
	});

	it('rejects checkpoint eviction at the import mutation without changing live payloads', async () => {
		await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1)]);
		await setAllTimeImportCheckpoint('u1', 'acme', 'app', {
			nextPage: 1,
			expectedRuns: 1,
			importedRuns: 0,
			startedAt: new Date().toISOString(),
			passes: 0
		});
		await clearWorkflowRunIndexes('u1', 'acme', 'app', 'all', undefined, true);
		redis.beforeEval = async (script) => {
			if (!script.includes('workflow-cache-mutate')) return;
			redis.beforeEval = undefined;
			await redis.del('workflow-metrics:v1:u1:acme:app:import:all');
		};
		await expect(
			appendWorkflowRuns(
				'u1',
				'acme',
				'app',
				'all',
				[{ ...run(1), conclusion: 'failure' }],
				undefined,
				true
			)
		).rejects.toThrow('incomplete workflow run import stage');
		expect((await getWorkflowRuns('u1', 'acme', 'app', 'all'))[0].conclusion).toBe('success');
	});

	it.each(['repo', 'detail'] as const)(
		'rejects a competing %s writer and its stale metadata',
		async (loser) => {
			await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(1, 10)]);
			const revision = await getWorkflowIndexRevision('u1', 'acme', 'app', 'all');
			const detailRevision = await getWorkflowIndexRevision('u1', 'acme', 'app', 'all', 10);
			const repoToken = (await acquireSyncLock('u1', 'acme', 'app', 'all'))!;
			const detailToken = (await acquireSyncLock('u1', 'acme', 'app', 'all', 'workflow-10'))!;
			redis.beforeEval = async (script) => {
				if (!script.includes('workflow-cache-publish')) return;
				redis.beforeEval = undefined;
				if (loser === 'repo')
					await storeSingleWorkflowRuns(
						'u1',
						'acme',
						'app',
						'all',
						10,
						[run(3, 10)],
						detailToken,
						detailRevision
					);
				else await storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(3, 10)], repoToken, revision);
			};
			const publish =
				loser === 'repo'
					? storeWorkflowRuns('u1', 'acme', 'app', 'all', [run(2, 10)], repoToken, revision)
					: storeSingleWorkflowRuns(
							'u1',
							'acme',
							'app',
							'all',
							10,
							[run(2, 10)],
							detailToken,
							detailRevision
						);
			await expect(publish).rejects.toThrow('Concurrent workflow index publication');
			expect(
				(await getWorkflowRuns('u1', 'acme', 'app', 'all', 10)).map((item) => item.id)
			).toEqual([3]);
			await expect(
				setDashboardSnapshot(
					'u1',
					'acme',
					'app',
					'all',
					'recent_150',
					dashboard,
					[],
					new Date().toISOString(),
					repoToken,
					revision
				)
			).rejects.toThrow('Concurrent workflow index publication');
			await expect(
				setWorkflowDetailSnapshot(
					'u1',
					'acme',
					'app',
					'all',
					10,
					'recent_150',
					{} as WorkflowDetailData,
					new Date().toISOString(),
					detailToken,
					detailRevision
				)
			).rejects.toThrow('Concurrent workflow index publication');
			await expect(
				setWorkflowSourceUpdatedAt(
					'u1',
					'acme',
					'app',
					'all',
					new Date().toISOString(),
					'repo',
					repoToken,
					revision
				)
			).rejects.toThrow('Concurrent workflow index publication');
			await expect(markReconciled('u1', 'acme', 'app', 'all', repoToken, revision)).rejects.toThrow(
				'Concurrent workflow index publication'
			);
		}
	);

	it('propagates Redis outages so routes can return 503', async () => {
		vi.mocked(getRedisClient).mockRejectedValueOnce(new Error('offline'));
		await expect(getWorkflowRuns('u1', 'acme', 'app', 'all')).rejects.toThrow('offline');
	});
});

// Opt-in: TEST_REDIS_URL=redis://127.0.0.1:16379 pnpm exec vitest run src/lib/server/workflow-runs-cache.test.ts -t 'real Redis'
describe.skipIf(!process.env.TEST_REDIS_URL)('real Redis workflow cache', () => {
	it('recovers interrupted and evicted generations without replacing live indexes', async () => {
		const client = createClient({ url: process.env.TEST_REDIS_URL });
		await client.connect();
		const user = `cache-recovery-${randomUUID()}`;
		const base = `workflow-metrics:v1:${user}:acme:app`;
		vi.mocked(getRedisClient).mockResolvedValue(client as never);
		const checkpoint = {
			nextPage: 2,
			expectedRuns: 3,
			importedRuns: 1,
			startedAt: new Date().toISOString(),
			passes: 0
		};
		try {
			await storeWorkflowRuns(user, 'acme', 'app', 'all', [run(100)]);
			const token = (await acquireSyncLock(user, 'acme', 'app', 'all'))!;
			for (const fault of [
				'legacy',
				'generation',
				'state',
				'manifest',
				'index',
				'partial',
				'payload',
				'invalid-prefix'
			] as const) {
				await setAllTimeImportCheckpoint(
					user,
					'acme',
					'app',
					{ ...checkpoint, nextPage: 1, importedRuns: 0 },
					token
				);
				await clearWorkflowRunIndexes(user, 'acme', 'app', 'all', token, true);
				await appendWorkflowRuns(user, 'acme', 'app', 'all', [run(1)], token, true);
				await setAllTimeImportCheckpoint(user, 'acme', 'app', checkpoint, token);
				const prefix = (await client.get(`${base}:import-generation:all`))!;
				expect(await recoverAllTimeImport(user, 'acme', 'app', token)).toEqual(checkpoint);
				if (fault === 'legacy' || fault === 'generation')
					await client.del(`${base}:import-generation:all`);
				if (fault === 'state') await client.del(`${prefix}:state`);
				if (fault === 'manifest') await client.del(`${prefix}:workflow-ids`);
				if (fault === 'index') await client.del(`${prefix}:workflow:1`);
				if (fault === 'partial') {
					await client.zAdd(`${prefix}:repo`, { score: 1, value: '2' });
					await client.zAdd(`${prefix}:workflow:2`, { score: 1, value: '2' });
				}
				if (fault === 'payload') await client.hDel(`${base}:runs`, '1');
				if (fault === 'invalid-prefix')
					await client.set(`${base}:import-generation:all`, `${base}:index:all`);
				await expect(recoverAllTimeImport(user, 'acme', 'app', 'not-owner')).rejects.toThrow(
					'ownership lost'
				);
				expect(await client.get(`${base}:import:all`)).not.toBeNull();
				expect(await recoverAllTimeImport(user, 'acme', 'app', token)).toBeNull();
				expect(await getAllTimeImportCheckpoint(user, 'acme', 'app')).toBeNull();
				expect((await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id)).toEqual([
					100
				]);
				if (!['legacy', 'generation', 'invalid-prefix'].includes(fault)) {
					const remaining = [];
					for await (const page of client.scanIterator({ MATCH: `${prefix}:*` }))
						remaining.push(...page);
					expect(remaining).toEqual([]);
				}
			}
			await setAllTimeImportCheckpoint(
				user,
				'acme',
				'app',
				{ ...checkpoint, nextPage: 1, importedRuns: 0 },
				token
			);
			await clearWorkflowRunIndexes(user, 'acme', 'app', 'all', token, true);
			await appendWorkflowRuns(user, 'acme', 'app', 'all', [run(1)], token, true);
			await client.del(`${base}:runs`);
			await appendWorkflowRuns(user, 'acme', 'app', 'all', [run(2)], token, true);
			await expect(publishWorkflowRunImport(user, 'acme', 'app', token)).rejects.toThrow(
				'incomplete'
			);
			expect(await recoverAllTimeImport(user, 'acme', 'app', token)).toBeNull();
			await setAllTimeImportCheckpoint(
				user,
				'acme',
				'app',
				{ ...checkpoint, nextPage: 1, importedRuns: 0 },
				token
			);
			await clearWorkflowRunIndexes(user, 'acme', 'app', 'all', token, true);
			await appendWorkflowRuns(user, 'acme', 'app', 'all', [run(1), run(2), run(3)], token, true);
			await publishWorkflowRunImport(user, 'acme', 'app', token);
			expect(
				(await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id).sort()
			).toEqual([1, 2, 3]);
			await recoverAllTimeImport(user, 'acme', 'app', token, true);
			expect(await getAllTimeImportCheckpoint(user, 'acme', 'app')).toBeNull();
			expect(
				(await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id).sort()
			).toEqual([1, 2, 3]);
		} finally {
			for await (const page of client.scanIterator({ MATCH: `${base}:*` })) {
				if (page.length) await client.del(page);
			}
			await client.close();
		}
	});

	it('allows independent detail fences while fencing repository and overlapping detail publication', async () => {
		const client = createClient({ url: process.env.TEST_REDIS_URL });
		await client.connect();
		const user = `cache-fences-${randomUUID()}`;
		const base = `workflow-metrics:v1:${user}:acme:app`;
		vi.mocked(getRedisClient).mockResolvedValue(client as never);
		try {
			const repoRevision = await getWorkflowIndexRevision(user, 'acme', 'app', 'all');
			const first = await getWorkflowIndexRevision(user, 'acme', 'app', 'all', 1);
			const second = await getWorkflowIndexRevision(user, 'acme', 'app', 'all', 2);
			const firstPublished = await storeSingleWorkflowRuns(
				user,
				'acme',
				'app',
				'all',
				1,
				[run(1)],
				undefined,
				first
			);
			await storeSingleWorkflowRuns(user, 'acme', 'app', 'all', 2, [run(2, 2)], undefined, second);
			await setWorkflowSourceUpdatedAt(
				user,
				'acme',
				'app',
				'all',
				'first-detail',
				'workflow-1',
				undefined,
				firstPublished
			);
			expect(await getWorkflowSourceUpdatedAt(user, 'acme', 'app', 'all', 'workflow-1')).toBe(
				'first-detail'
			);
			await expect(
				storeSingleWorkflowRuns(user, 'acme', 'app', 'all', 1, [run(3)], undefined, first)
			).rejects.toThrow('Concurrent');
			await expect(
				storeWorkflowRuns(user, 'acme', 'app', 'all', [], undefined, repoRevision)
			).rejects.toThrow('Concurrent');
			await storeWorkflowRuns(user, 'acme', 'app', 'all', [run(4)]);
			await expect(
				setWorkflowSourceUpdatedAt(
					user,
					'acme',
					'app',
					'all',
					'stale-detail',
					'workflow-1',
					undefined,
					firstPublished
				)
			).rejects.toThrow('Concurrent');
			await expect(
				storeSingleWorkflowRuns(user, 'acme', 'app', 'all', 2, [], undefined, second)
			).rejects.toThrow('Concurrent');
			expect((await getWorkflowRuns(user, 'acme', 'app', 'all', 1)).map((item) => item.id)).toEqual(
				[4]
			);
		} finally {
			for await (const page of client.scanIterator({ MATCH: `${base}:*` })) {
				if (page.length) await client.del(page);
			}
			await client.close();
		}
	});

	it('expires every staged index even when ownership changes at a pipeline boundary', async () => {
		const client = createClient({ url: process.env.TEST_REDIS_URL });
		await client.connect();
		const user = `cache-expiry-${randomUUID()}`;
		const base = `workflow-metrics:v1:${user}:acme:app`;
		vi.mocked(getRedisClient).mockResolvedValue(client as never);
		const multi = client.multi.bind(client);
		let scripts = 0;
		const spy = vi.spyOn(client, 'multi').mockImplementation(() => {
			const pipeline = multi();
			const evaluate = pipeline.eval.bind(pipeline);
			vi.spyOn(pipeline, 'eval').mockImplementation((script, options) => {
				const queued = evaluate(script, options);
				if (++scripts === 1) pipeline.set(`${base}:lock:all:repo`, 'replacement');
				return queued;
			});
			return pipeline;
		});
		try {
			const token = (await acquireSyncLock(user, 'acme', 'app', 'all'))!;
			await expect(
				storeWorkflowRuns(
					user,
					'acme',
					'app',
					'all',
					Array.from({ length: 20 }, (_, id) => run(id + 1, id)),
					token
				)
			).rejects.toThrow('ownership lost');
			let staged = 0;
			for await (const page of client.scanIterator({ MATCH: `${base}:index:all:stage:*` })) {
				for (const key of page) {
					expect(await client.pTTL(key)).toBeGreaterThan(0);
					staged++;
				}
			}
			expect(staged).toBeGreaterThan(0);
			expect(await getWorkflowRuns(user, 'acme', 'app', 'all')).toEqual([]);
		} finally {
			spy.mockRestore();
			for await (const page of client.scanIterator({ MATCH: `${base}:*` })) {
				if (page.length) await client.del(page);
			}
			await client.close();
		}
	});

	it('publishes fenced indexes and measures 1000 runs / 20 workflows / 10 changes', async () => {
		const client = createClient({ url: process.env.TEST_REDIS_URL });
		await client.connect();
		const user = `cache-integration-${randomUUID()}`;
		const base = `workflow-metrics:v1:${user}:acme:app`;
		vi.mocked(getRedisClient).mockResolvedValue(client as never);
		const observedKeys = new Set<string>();
		const counts = { get: 0, hmget: 0, eval: 0, del: 0, fields: 0, pipelines: 0 };
		let evictCheckpointOnMutation = false;
		const get = client.get.bind(client);
		const hget = client.hmGet.bind(client);
		const evaluate = client.eval.bind(client);
		const remove = client.del.bind(client);
		const multi = client.multi.bind(client);
		const countEval = (
			script: string,
			options: { keys?: (string | Buffer)[]; arguments?: (string | Buffer)[] }
		) => {
			counts.eval++;
			const arguments_ = (options.arguments ?? []).map(String);
			for (const value of options.keys ?? []) {
				const key = String(value);
				if (key.startsWith(base)) observedKeys.add(key);
			}
			if (script.includes('workflow-cache-mutate')) {
				for (const command of JSON.parse(arguments_[1])) {
					observedKeys.add(command[1]);
					if (command[0] === 'HSET-CAS') counts.fields += (command.length - 2) / 3;
					if (command[0] === 'RENAME' || command[0] === 'COPY') observedKeys.add(command[2]);
				}
			} else if (script.includes('workflow-cache-publish')) {
				for (const [source, target] of JSON.parse(arguments_[3])) {
					observedKeys.add(source);
					observedKeys.add(target);
				}
			}
		};
		const getSpy = vi.spyOn(client, 'get').mockImplementation((...args) => {
			counts.get++;
			return get(...args);
		});
		const hmSpy = vi.spyOn(client, 'hmGet').mockImplementation((...args) => {
			counts.hmget++;
			return hget(...args);
		});
		const evalSpy = vi.spyOn(client, 'eval').mockImplementation((script, options) => {
			countEval(String(script), options!);
			return evaluate(script, options);
		});
		const delSpy = vi.spyOn(client, 'del').mockImplementation((...args) => {
			counts.del++;
			return remove(...args);
		});
		const multiSpy = vi.spyOn(client, 'multi').mockImplementation(() => {
			counts.pipelines++;
			const pipeline = multi();
			const queueEval = pipeline.eval.bind(pipeline);
			vi.spyOn(pipeline, 'eval').mockImplementation((script, options) => {
				countEval(String(script), options!);
				return queueEval(script, options);
			});
			const execute = pipeline.execAsPipeline.bind(pipeline);
			vi.spyOn(pipeline, 'execAsPipeline').mockImplementation(async (...args) => {
				if (evictCheckpointOnMutation) {
					evictCheckpointOnMutation = false;
					await remove(`${base}:import:all`);
				}
				return execute(...args);
			});
			return pipeline;
		});
		try {
			const runs = Array.from({ length: 1000 }, (_, id) => ({
				...run(id + 1, id % 20),
				created_at: new Date().toISOString()
			}));
			await storeWorkflowRuns(user, 'acme', 'app', 'all', runs);
			Object.assign(counts, { get: 0, hmget: 0, eval: 0, del: 0, fields: 0, pipelines: 0 });
			await storeWorkflowRuns(
				user,
				'acme',
				'app',
				'all',
				runs.map((item, index) =>
					index < 10 ? { ...item, timing_quality: 'repaired' as const } : item
				)
			);
			expect(counts.fields).toBe(10);
			console.info('[workflow-cache-command-benchmark]', {
				// Previous implementation: GET + DEL + SET + 2 * (HSET + repo ZADD + 20 workflow ZADD).
				baseline: { commands: 47, payloadFields: 1000, sequentialRoundTrips: 47 },
				changed: {
					...counts,
					commands: counts.get + counts.hmget + counts.eval + counts.del,
					sequentialRoundTrips: 8
				}
			});
			const token = (await acquireSyncLock(user, 'acme', 'app', 'all'))!;
			await client.set(`${base}:lock:all:repo`, 'new-owner');
			await expect(storeWorkflowRuns(user, 'acme', 'app', 'all', [], token)).rejects.toThrow(
				'ownership lost'
			);
			expect(await getWorkflowRuns(user, 'acme', 'app', 'all')).toHaveLength(1000);
			await storeSingleWorkflowRuns(user, 'acme', 'app', '7', 30, [
				{ ...run(2000, 30), created_at: new Date().toISOString() }
			]);
			await storeWorkflowRuns(user, 'acme', 'app', 'all', []);
			expect(await getWorkflowRuns(user, 'acme', 'app', '7', 30)).toHaveLength(1);
			await setAllTimeImportCheckpoint(user, 'acme', 'app', {
				nextPage: 1,
				expectedRuns: 2,
				importedRuns: 0,
				startedAt: new Date().toISOString(),
				passes: 0
			});
			await clearWorkflowRunIndexes(user, 'acme', 'app', 'all', undefined, true);
			await appendWorkflowRuns(user, 'acme', 'app', 'all', [run(5), run(6)], undefined, true);
			expect(await getWorkflowRuns(user, 'acme', 'app', 'all')).toEqual([]);
			await publishWorkflowRunImport(user, 'acme', 'app');
			await publishWorkflowRunImport(user, 'acme', 'app');
			expect(await getWorkflowRuns(user, 'acme', 'app', 'all')).toHaveLength(2);
			await clearAllTimeImportCheckpoint(user, 'acme', 'app');
			for (const writer of ['repo', 'detail'] as const) {
				evalSpy.mockImplementation(async (script, options) => {
					countEval(String(script), options!);
					if (String(script).includes('workflow-cache-publish')) {
						const pairs = JSON.parse(String(options!.arguments![3]));
						await remove(pairs[0][0]);
					}
					return evaluate(script, options);
				});
				await expect(
					writer === 'repo'
						? storeWorkflowRuns(user, 'acme', 'app', 'all', [run(7, 9)])
						: storeSingleWorkflowRuns(user, 'acme', 'app', 'all', 1, [run(7)])
				).rejects.toThrow('incomplete workflow run import stage');
				expect(
					(await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id).sort()
				).toEqual([5, 6]);
				expect(
					(await getWorkflowRuns(user, 'acme', 'app', 'all', 1)).map((item) => item.id).sort()
				).toEqual([5, 6]);
			}
			evalSpy.mockImplementation((script, options) => {
				countEval(String(script), options!);
				return evaluate(script, options);
			});
			const checkpoint = {
				nextPage: 1,
				expectedRuns: 1,
				importedRuns: 0,
				startedAt: new Date().toISOString(),
				passes: 0
			};
			await setAllTimeImportCheckpoint(user, 'acme', 'app', checkpoint);
			await clearWorkflowRunIndexes(user, 'acme', 'app', 'all', undefined, true);
			await appendWorkflowRuns(user, 'acme', 'app', 'all', [run(8)], undefined, true);
			const generation = (await client.get(`${base}:import-generation:all`))!;
			await client.del(`${generation}:workflow:1`);
			await expect(publishWorkflowRunImport(user, 'acme', 'app')).rejects.toThrow(
				'incomplete workflow run import stage'
			);
			expect(
				(await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id).sort()
			).toEqual([5, 6]);
			await client.del(`${base}:import:all`);
			const payloads = await client.hGetAll(`${base}:runs`);
			await expect(
				appendWorkflowRuns(user, 'acme', 'app', 'all', [run(9)], undefined, true)
			).rejects.toThrow('Missing workflow run import state');
			expect(await client.hGetAll(`${base}:runs`)).toEqual(payloads);
			expect(
				(await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id).sort()
			).toEqual([5, 6]);
			await clearAllTimeImportCheckpoint(user, 'acme', 'app');
			await setAllTimeImportCheckpoint(user, 'acme', 'app', checkpoint);
			await clearWorkflowRunIndexes(user, 'acme', 'app', 'all', undefined, true);
			evictCheckpointOnMutation = true;
			await expect(
				appendWorkflowRuns(
					user,
					'acme',
					'app',
					'all',
					[{ ...run(5), conclusion: 'failure' }],
					undefined,
					true
				)
			).rejects.toThrow('incomplete workflow run import stage');
			expect(await client.hGetAll(`${base}:runs`)).toEqual(payloads);
			expect(
				(await getWorkflowRuns(user, 'acme', 'app', 'all')).map((item) => item.id).sort()
			).toEqual([5, 6]);
			await clearAllTimeImportCheckpoint(user, 'acme', 'app');
			for (const loser of ['repo', 'detail'] as const) {
				const revision = await getWorkflowIndexRevision(user, 'acme', 'app', 'all');
				const detailRevision = await getWorkflowIndexRevision(user, 'acme', 'app', 'all', 1);
				let competing = false;
				evalSpy.mockImplementation(async (script, options) => {
					countEval(String(script), options!);
					if (String(script).includes('workflow-cache-publish') && !competing) {
						competing = true;
						if (loser === 'repo')
							await storeSingleWorkflowRuns(
								user,
								'acme',
								'app',
								'all',
								1,
								[run(10)],
								undefined,
								detailRevision
							);
						else
							await storeWorkflowRuns(user, 'acme', 'app', 'all', [run(10)], undefined, revision);
					}
					return evaluate(script, options);
				});
				await expect(
					loser === 'repo'
						? storeWorkflowRuns(user, 'acme', 'app', 'all', [run(11)], undefined, revision)
						: storeSingleWorkflowRuns(
								user,
								'acme',
								'app',
								'all',
								1,
								[run(11)],
								undefined,
								detailRevision
							)
				).rejects.toThrow('Concurrent workflow index publication');
				expect(
					(await getWorkflowRuns(user, 'acme', 'app', 'all', 1)).map((item) => item.id)
				).toEqual([10]);
				await expect(
					setWorkflowSourceUpdatedAt(
						user,
						'acme',
						'app',
						'all',
						new Date().toISOString(),
						'repo',
						undefined,
						revision
					)
				).rejects.toThrow('Concurrent workflow index publication');
				await expect(
					setDashboardSnapshot(
						user,
						'acme',
						'app',
						'all',
						'recent_150',
						dashboard,
						[],
						new Date().toISOString(),
						undefined,
						revision
					)
				).rejects.toThrow('Concurrent workflow index publication');
			}
		} finally {
			getSpy.mockRestore();
			hmSpy.mockRestore();
			evalSpy.mockRestore();
			delSpy.mockRestore();
			multiSpy.mockRestore();
			await client.del([...observedKeys, `${base}:import:all`, `${base}:import-generation:all`]);
			await client.close();
		}
	});
});
