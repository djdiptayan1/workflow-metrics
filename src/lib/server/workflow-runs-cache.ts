import { randomUUID } from 'node:crypto';
import type { RedisClientType } from 'redis';
import type { GitHubWorkflowRun } from '$lib/types/github';
import type {
	AverageDurationWindow,
	DashboardData,
	RecentRun,
	WorkflowDetailData
} from '$lib/types/metrics';
import { getRedisClient } from '$lib/server/redis';
import { getRunTiming } from '$lib/server/run-timing';

export type ActionsLookback = '7' | '30' | '90' | 'all';

const CACHE_VERSION = 'v1';
const STALE_TTL_MS = 24 * 60 * 60 * 1000;
const RECONCILE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 90 * 1000;
const WORKFLOW_FILE_TTL_SECONDS = 60 * 60;
const MISSING_WORKFLOW_FILE = '__missing__';
const CHUNK_SIZE = 500;
const PIPELINE_SIZE = 32;
const MUTATE = `-- workflow-cache-mutate
if ARGV[1] ~= '' and redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[3] and (redis.call('get', KEYS[2]) or '') ~= ARGV[3] then return -2 end
if ARGV[4] and (redis.call('get', KEYS[3]) or '') ~= ARGV[4] then return -2 end
local commands = cjson.decode(ARGV[2])
for _, command in ipairs(commands) do
  if command[1] == 'CHECK-STRING' then
    if (redis.call('get', command[2]) or '') ~= command[3] then return -3 end
  elseif command[1] == 'CHECK-ZCARD' then
    if redis.call('zcard', command[2]) ~= command[3] then return -3 end
  elseif command[1] == 'HSET-CAS' then
    for i = 3, #command, 3 do
      if (redis.call('hget', command[2], command[i]) or '') ~= command[i + 1] then return -1 end
    end
  end
end
for _, command in ipairs(commands) do
  if command[1] == 'HSET-CAS' then
    local values = {}
    for i = 3, #command, 3 do
      values[#values + 1] = command[i]
      values[#values + 1] = command[i + 2]
    end
    redis.call('hset', command[2], unpack(values))
  elseif command[1] ~= 'CHECK-STRING' and command[1] ~= 'CHECK-ZCARD' then redis.call(unpack(command)) end
end
return 1`;
const PUBLISH = `-- workflow-cache-publish
if ARGV[1] ~= '' and redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
if (redis.call('get', KEYS[3]) or '') ~= ARGV[5] then return -2 end
if ARGV[9] == 'detail' and (redis.call('get', KEYS[7]) or '') ~= ARGV[12] then return -2 end
local pairs = cjson.decode(ARGV[4])
for _, pair in ipairs(pairs) do
  if redis.call('zcard', pair[1]) ~= pair[3] then return -3 end
  local members = redis.call('zrange', pair[1], 0, -1)
  for _, member in ipairs(members) do
    if redis.call('hexists', KEYS[9], member) == 0 then return -3 end
  end
end
if ARGV[7] ~= '' then
  if redis.call('get', KEYS[4]) ~= ARGV[7] or redis.call('exists', KEYS[5]) == 0 then return -3 end
  if redis.call('get', KEYS[6]) ~= ARGV[8] then return -3 end
end
local previous = cjson.decode(redis.call('get', KEYS[2]) or '[]')
local next = cjson.decode(ARGV[2])
for _, id in ipairs(previous) do
  if type(id) ~= 'number' or id < 0 or id % 1 ~= 0 then return redis.error_reply('Invalid workflow manifest') end
end
local keep = {}
for _, id in ipairs(next) do keep[tostring(id)] = true end
if ARGV[9] ~= 'detail' then
  for _, id in ipairs(previous) do
    if not keep[tostring(id)] then redis.call('del', ARGV[3] .. tostring(id)) end
  end
end
for _, pair in ipairs(pairs) do
  if redis.call('exists', pair[1]) == 1 then
    redis.call('copy', pair[1], pair[2], 'REPLACE')
    redis.call('persist', pair[2])
  else
    redis.call('del', pair[2])
  end
end
if ARGV[9] ~= 'detail' then redis.call('set', KEYS[2], ARGV[2]) end
redis.call('set', KEYS[3], ARGV[6])
if ARGV[9] == 'detail' then
  redis.call('set', KEYS[8], ARGV[6])
else
  redis.call('set', KEYS[7], ARGV[6])
end
if ARGV[7] ~= '' then redis.call('set', KEYS[6], ARGV[10], 'PX', ARGV[11]) end
return 1`;
type CacheCommand = (string | number)[];

async function mutate(
	client: RedisClientType,
	lock: string,
	token: string | undefined,
	commands: CacheCommand[],
	revision?: { key: string; value: string; repoKey?: string; repoValue?: string }
): Promise<void> {
	const result = await client.eval(MUTATE, {
		keys: revision ? [lock, revision.key, ...(revision.repoKey ? [revision.repoKey] : [])] : [lock],
		arguments: [
			token ?? '',
			JSON.stringify(commands),
			...(revision ? [revision.value, ...(revision.repoKey ? [revision.repoValue!] : [])] : [])
		]
	});
	assertMutation(result);
}

function assertMutation(result: unknown): void {
	if (result === -2) throw new Error('Concurrent workflow index publication');
	if (result === -3) throw new Error('Missing or incomplete workflow run import stage');
	if (result !== 1) throw new Error('Sync lock ownership lost');
}

interface StageState {
	revision: string;
	counts: Record<string, number>;
}

async function workflowIds(client: RedisClientType, key: string): Promise<number[]> {
	const raw = await client.get(key);
	if (!raw) return [];
	// Only validated IDs may be turned into housekeeping keys.
	const ids: unknown = JSON.parse(raw);
	if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id >= 0)) {
		throw new Error('Invalid cached workflow index manifest');
	}
	return ids;
}

async function writeRunChunks(
	client: RedisClientType,
	cacheKeys: CacheKeys,
	runs: GitHubWorkflowRun[],
	indexPrefix: string,
	token?: string,
	scope = 'repo',
	workflowId?: number,
	guards: CacheCommand[] = []
): Promise<void> {
	for (let offset = 0; offset < runs.length; offset += CHUNK_SIZE) {
		const chunk = runs.slice(offset, offset + CHUNK_SIZE);
		const values = await client.hmGet(
			cacheKeys.runs,
			chunk.map((run) => String(run.id))
		);
		const changed: CacheCommand = ['HSET-CAS', cacheKeys.runs];
		const indexes = new Map<string, CacheCommand>();
		for (let index = 0; index < chunk.length; index++) {
			let run = chunk[index];
			const previousPayload = values[index];
			if (previousPayload) {
				try {
					const previous = JSON.parse(previousPayload) as GitHubWorkflowRun;
					if (Date.parse(previous.updated_at) > Date.parse(run.updated_at)) run = previous;
					else if (
						previous.updated_at === run.updated_at &&
						previous.run_attempt === run.run_attempt &&
						previous.timing_quality === 'repaired' &&
						run.timing_quality !== 'repaired'
					) {
						run = {
							...run,
							run_started_at: previous.run_started_at,
							effective_completed_at: previous.effective_completed_at,
							timing_quality: 'repaired'
						};
					}
				} catch {
					// Replace corrupted payloads on the next successful sync.
				}
			}
			const payload = JSON.stringify(run);
			if (values[index] !== payload) changed.push(String(run.id), values[index] ?? '', payload);
			const names =
				workflowId === undefined
					? [`${indexPrefix}:repo`, `${indexPrefix}:workflow:${run.workflow_id}`]
					: [`${indexPrefix}:workflow:${workflowId}`];
			for (const name of names) {
				const command = indexes.get(name) ?? ['ZADD', name];
				command.push(Date.parse(run.created_at) || 0, String(run.id));
				indexes.set(name, command);
			}
		}
		const commands: CacheCommand[] = changed.length > 2 ? [changed] : [];
		for (const [name, command] of indexes) {
			commands.push(command);
			if (indexPrefix !== cacheKeys.indexPrefix) commands.push(['PEXPIRE', name, STALE_TTL_MS]);
		}
		// Keep each ZADD/PEXPIRE pair inside one ownership-guarded script.
		const pipeline = client.multi();
		for (let start = 0; start < commands.length; ) {
			let end = Math.min(start + PIPELINE_SIZE, commands.length);
			if (commands[end]?.[0] === 'PEXPIRE') end--;
			pipeline.eval(MUTATE, {
				keys: [cacheKeys.lock(scope)],
				arguments: [token ?? '', JSON.stringify([...guards, ...commands.slice(start, end)])]
			});
			start = end;
		}
		const results: unknown[] = await pipeline.execAsPipeline();
		// A concurrent scope must retry its source sync rather than overwrite a newer repair.
		if (results.includes(-1)) throw new Error('Concurrent workflow run payload update');
		if (results.includes(-3)) throw new Error('Missing or incomplete workflow run import stage');
		if (results.some((result) => result !== 1)) throw new Error('Sync lock ownership lost');
	}
}

function importPrefix(value: string, cacheKeys: CacheKeys): string {
	const suffix = value.slice(`${cacheKeys.indexPrefix}:stage:`.length);
	if (!value.startsWith(`${cacheKeys.indexPrefix}:stage:`) || !/^[a-f0-9-]{36}$/.test(suffix)) {
		throw new Error('Invalid workflow run import generation');
	}
	return value;
}

async function publishIndexes(
	client: RedisClientType,
	cacheKeys: CacheKeys,
	prefix: string,
	ids: number[],
	state: StageState,
	token?: string,
	workflowId?: number,
	importState?: string
): Promise<string> {
	const pairs =
		workflowId === undefined
			? [
					['repo', cacheKeys.repoIndex],
					...ids.map((id) => [`workflow:${id}`, cacheKeys.workflowIndex(id)])
				]
			: [[`workflow:${workflowId}`, cacheKeys.workflowIndex(workflowId)]];
	const revision = randomUUID();
	const fence = revisionFence(cacheKeys, state.revision, workflowId);
	const result = await client.eval(PUBLISH, {
		keys: [
			cacheKeys.lock(workflowId === undefined ? 'repo' : `workflow-${workflowId}`),
			cacheKeys.workflowIds,
			fence.key,
			cacheKeys.importGeneration,
			cacheKeys.importCheckpoint,
			`${prefix}:state`,
			cacheKeys.repoRevision,
			cacheKeys.revision,
			cacheKeys.runs
		],
		arguments: [
			token ?? '',
			JSON.stringify(ids),
			cacheKeys.workflowIndex(0).slice(0, -1),
			JSON.stringify(
				pairs.map(([suffix, target]) => [`${prefix}:${suffix}`, target, state.counts[suffix] ?? 0])
			),
			fence.value,
			revision,
			importState ? prefix : '',
			importState ?? '',
			workflowId === undefined ? 'repo' : 'detail',
			JSON.stringify({ ...state, revision }),
			String(STALE_TTL_MS),
			fence.repoValue ?? ''
		]
	});
	assertMutation(result);
	return workflowId === undefined ? revision : JSON.stringify([fence.repoValue, revision]);
}

function revisionFence(k: CacheKeys, revision: string, workflowId?: number) {
	if (workflowId === undefined) return { key: k.revision, value: revision };
	const [repoValue, value] = JSON.parse(revision) as [string, string];
	return { key: k.workflowRevision(workflowId), value, repoKey: k.repoRevision, repoValue };
}

export async function getWorkflowIndexRevision(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	workflowId?: number
): Promise<string> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	if (workflowId === undefined) return (await client.get(k.revision)) ?? '';
	// One read captures both halves at the same publication boundary.
	const values = await client.mGet([k.repoRevision, k.workflowRevision(workflowId)]);
	return JSON.stringify(values.map((value) => value ?? ''));
}

function membershipCounts(runs: GitHubWorkflowRun[], workflowId?: number): Record<string, number> {
	const members = new Map<string, Set<number>>();
	for (const run of runs) {
		const suffixes =
			workflowId === undefined
				? ['repo', `workflow:${run.workflow_id}`]
				: [`workflow:${workflowId}`];
		for (const suffix of suffixes) {
			const ids = members.get(suffix) ?? new Set<number>();
			ids.add(run.id);
			members.set(suffix, ids);
		}
	}
	return Object.fromEntries([...members].map(([suffix, ids]) => [suffix, ids.size]));
}

interface StoredSnapshot {
	dashboardData: DashboardData;
	fetchedAt: string;
	sourceUpdatedAt: string;
	doraWorkflowIds: number[];
}

export interface CachedDashboardSnapshot {
	dashboardData: DashboardData;
	isStale: boolean;
	fetchedAt: string;
	sourceUpdatedAt: string;
}

export interface PaginatedRuns {
	items: RecentRun[];
	total: number;
	page: number;
	pageSize: number;
}

export interface AllTimeImportCheckpoint {
	nextPage: number;
	expectedRuns: number;
	importedRuns: number;
	startedAt: string;
	passes: number;
}

function part(value: string): string {
	return encodeURIComponent(value.toLowerCase());
}

function baseKey(userId: string, owner: string, repo: string): string {
	return `workflow-metrics:${CACHE_VERSION}:${part(userId)}:${part(owner)}:${part(repo)}`;
}

interface CacheKeys {
	runs: string;
	repoIndex: string;
	workflowIds: string;
	workflowIndex: (workflowId: number) => string;
	snapshot: string;
	detailSnapshot: (workflowId: number) => string;
	lock: (scope: string) => string;
	sourceUpdatedAt: (scope: string) => string;
	refreshFailed: string;
	importCheckpoint: string;
	importGeneration: string;
	indexPrefix: string;
	revision: string;
	repoRevision: string;
	workflowRevision: (workflowId: number) => string;
	reconciledAt: string;
	workflowFile: (path: string) => string;
}

function keys(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	averageDurationWindow: AverageDurationWindow = 'recent_150'
): CacheKeys {
	const base = baseKey(userId, owner, repo);
	return {
		runs: `${base}:runs`,
		repoIndex: `${base}:index:${lookback}:repo`,
		workflowIds: `${base}:index:${lookback}:workflow-ids`,
		workflowIndex: (workflowId: number) => `${base}:index:${lookback}:workflow:${workflowId}`,
		snapshot: `${base}:snapshot:${lookback}:avg:${averageDurationWindow}`,
		detailSnapshot: (workflowId: number) =>
			`${base}:snapshot:${lookback}:avg:${averageDurationWindow}:workflow:${workflowId}`,
		lock: (scope: string) => `${base}:lock:${lookback}:${part(scope)}`,
		sourceUpdatedAt: (scope: string) => `${base}:source-updated-at:${lookback}:${part(scope)}`,
		refreshFailed: `${base}:refresh-failed:${lookback}`,
		importCheckpoint: `${base}:import:${lookback}`,
		importGeneration: `${base}:import-generation:${lookback}`,
		indexPrefix: `${base}:index:${lookback}`,
		revision: `${base}:index:${lookback}:revision`,
		repoRevision: `${base}:index:${lookback}:repo-revision`,
		workflowRevision: (workflowId: number) =>
			`${base}:index:${lookback}:workflow-revision:${workflowId}`,
		reconciledAt: `${base}:reconciled-at:${lookback}`,
		workflowFile: (path: string) => `${base}:workflow-file:${encodeURIComponent(path)}`
	};
}

export async function getAllTimeImportCheckpoint(
	userId: string,
	owner: string,
	repo: string
): Promise<AllTimeImportCheckpoint | null> {
	const raw = await (await redis()).get(keys(userId, owner, repo, 'all').importCheckpoint);
	if (!raw) return null;
	try {
		return JSON.parse(raw) as AllTimeImportCheckpoint;
	} catch {
		return null;
	}
}

export async function setAllTimeImportCheckpoint(
	userId: string,
	owner: string,
	repo: string,
	checkpoint: AllTimeImportCheckpoint,
	token?: string
): Promise<void> {
	const client = await redis();
	const k = keys(userId, owner, repo, 'all');
	await mutate(client, k.lock('repo'), token, [
		['SET', k.importCheckpoint, JSON.stringify(checkpoint), 'PX', STALE_TTL_MS]
	]);
}

/** Return a resumable checkpoint, or discard an invalid generation under the repository lock. */
export async function recoverAllTimeImport(
	userId: string,
	owner: string,
	repo: string,
	token: string,
	reset = false
): Promise<AllTimeImportCheckpoint | null> {
	if (!token) throw new Error('Sync lock ownership lost');
	const client = await redis();
	const k = keys(userId, owner, repo, 'all');
	const checkpoint = await client.get(k.importCheckpoint);
	const generation = await client.get(k.importGeneration);
	let prefix: string | null = null;
	let resumable: AllTimeImportCheckpoint | null = null;
	try {
		if (generation) prefix = importPrefix(generation, k);
		if (!reset && checkpoint && prefix) {
			const parsed = JSON.parse(checkpoint) as AllTimeImportCheckpoint;
			const rawState = await client.get(`${prefix}:state`);
			const state: StageState | null = rawState ? JSON.parse(rawState) : null;
			const ids = await workflowIds(client, `${prefix}:workflow-ids`);
			if ((await client.get(`${prefix}:workflow-ids`)) === null)
				throw new Error('Missing import manifest');
			if (
				!parsed ||
				!state ||
				typeof state.revision !== 'string' ||
				!state.counts ||
				typeof state.counts !== 'object' ||
				Array.isArray(state.counts) ||
				state.revision !== ((await client.get(k.revision)) ?? '') ||
				!Number.isSafeInteger(parsed.nextPage) ||
				parsed.nextPage < 1 ||
				!Number.isSafeInteger(parsed.importedRuns) ||
				parsed.importedRuns < 0 ||
				!Number.isSafeInteger(parsed.expectedRuns) ||
				parsed.expectedRuns < 0 ||
				!Number.isSafeInteger(parsed.passes) ||
				parsed.passes < 0 ||
				!Number.isFinite(Date.parse(parsed.startedAt))
			)
				throw new Error('Invalid import state');
			const suffixes = ['repo', ...ids.map((id) => `workflow:${id}`)];
			if (
				Object.keys(state.counts).some((suffix) => !suffixes.includes(suffix)) ||
				ids.some((id) => !Object.hasOwn(state.counts, `workflow:${id}`))
			)
				throw new Error('Invalid import counts');
			for (const suffix of suffixes) {
				const expected = state.counts[suffix] ?? 0;
				if (
					!Number.isSafeInteger(expected) ||
					expected < 0 ||
					(await client.zCard(`${prefix}:${suffix}`)) !== expected
				)
					throw new Error('Incomplete import index');
			}
			const members = await client.zRange(`${prefix}:repo`, 0, -1);
			const hydrated = await readRuns(client, k.runs, members);
			if (
				hydrated.length !== members.length ||
				hydrated.some((run, index) => !run || String(run.id) !== members[index]) ||
				parsed.importedRuns > members.length
			)
				throw new Error('Incomplete import payloads');
			resumable = parsed;
		}
	} catch (error) {
		// Redis outages must not be mistaken for an invalid generation.
		if (
			!(error instanceof SyntaxError) &&
			!(
				error instanceof Error &&
				[
					'Invalid workflow run import generation',
					'Invalid cached workflow index manifest',
					'Missing import manifest',
					'Invalid import state',
					'Invalid import counts',
					'Incomplete import index',
					'Incomplete import payloads'
				].includes(error.message)
			)
		)
			throw error;
	}
	await mutate(client, k.lock('repo'), token, [
		['CHECK-STRING', k.importCheckpoint, checkpoint ?? ''],
		['CHECK-STRING', k.importGeneration, generation ?? ''],
		...(!resumable ? [['DEL', k.importCheckpoint, k.importGeneration] as CacheCommand] : [])
	]);
	if (!resumable && prefix) await removeImportStage(client, k, prefix, token);
	return resumable;
}

async function removeImportStage(
	client: RedisClientType,
	k: CacheKeys,
	prefix: string,
	token?: string
) {
	// The validated UUID prefix confines cleanup to this abandoned generation, never live data.
	for await (const page of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: CHUNK_SIZE })) {
		if (page.length) await mutate(client, k.lock('repo'), token, [['DEL', ...page]]);
	}
}

export async function clearAllTimeImportCheckpoint(
	userId: string,
	owner: string,
	repo: string,
	token?: string
): Promise<void> {
	const client = await redis();
	const k = keys(userId, owner, repo, 'all');
	const rawPrefix = await client.get(k.importGeneration);
	let prefix: string | null = null;
	try {
		if (rawPrefix) prefix = importPrefix(rawPrefix, k);
	} catch {
		/* Never follow an invalid prefix. */
	}
	await mutate(client, k.lock('repo'), token, [
		['CHECK-STRING', k.importGeneration, rawPrefix ?? ''],
		['DEL', k.importCheckpoint, k.importGeneration]
	]);
	if (prefix) await removeImportStage(client, k, prefix, token);
}

export async function clearWorkflowRunIndexes(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	token?: string,
	importing = false,
	expectedRevision?: string
): Promise<void> {
	if (!importing) {
		await storeWorkflowRuns(userId, owner, repo, lookback, [], token, expectedRevision);
		return;
	}
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	const checkpoint = await client.get(k.importCheckpoint);
	if (lookback !== 'all' || !checkpoint) throw new Error('Missing workflow run import checkpoint');
	const prefix = `${k.indexPrefix}:stage:${randomUUID()}`;
	const revision = expectedRevision ?? (await client.get(k.revision)) ?? '';
	await mutate(
		client,
		k.lock('repo'),
		token,
		[
			['CHECK-STRING', k.importCheckpoint, checkpoint],
			['SET', k.importGeneration, prefix, 'PX', STALE_TTL_MS],
			['SET', `${prefix}:state`, JSON.stringify({ revision, counts: {} }), 'PX', STALE_TTL_MS],
			['SET', `${prefix}:workflow-ids`, '[]', 'PX', STALE_TTL_MS]
		],
		{ key: k.revision, value: revision }
	);
}

export async function appendWorkflowRuns(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	runs: GitHubWorkflowRun[],
	token?: string,
	importing = false
): Promise<number> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	const revision = (await client.get(k.revision)) ?? '';
	let prefix = `${k.indexPrefix}:stage:${randomUUID()}`;
	let rawState: string | null = null;
	let checkpoint: string | null = null;
	if (importing) {
		checkpoint = await client.get(k.importCheckpoint);
		const generation = await client.get(k.importGeneration);
		if (lookback !== 'all' || !checkpoint || !generation)
			throw new Error('Missing workflow run import state');
		prefix = importPrefix(generation, k);
		rawState = await client.get(`${prefix}:state`);
		if (!rawState) throw new Error('Missing workflow run import state');
	}
	const state: StageState = rawState ? JSON.parse(rawState) : { revision, counts: {} };
	const manifest = importing ? `${prefix}:workflow-ids` : k.workflowIds;
	const previousIds = importing
		? Object.keys(state.counts)
				.filter((suffix) => suffix.startsWith('workflow:'))
				.map((suffix) => Number(suffix.slice(9)))
		: await workflowIds(client, manifest);
	const ids = [...new Set([...previousIds, ...runs.map((run) => run.workflow_id)])];
	const counts: Record<string, number> = {};
	for (const suffix of ['repo', ...ids.map((id) => `workflow:${id}`)]) {
		const source = `${importing ? prefix : k.indexPrefix}:${suffix}`;
		const members = new Set(await client.zRange(source, 0, -1));
		if (importing && members.size !== (state.counts[suffix] ?? 0))
			throw new Error('Incomplete workflow run import stage');
		for (const run of runs)
			if (suffix === 'repo' || suffix === `workflow:${run.workflow_id}`)
				members.add(String(run.id));
		counts[suffix] = members.size;
		if (!importing)
			await mutate(client, k.lock('repo'), token, [
				['COPY', source, `${prefix}:${suffix}`, 'REPLACE'],
				['PEXPIRE', `${prefix}:${suffix}`, STALE_TTL_MS]
			]);
	}
	await writeRunChunks(
		client,
		k,
		runs,
		prefix,
		token,
		'repo',
		undefined,
		importing
			? [
					['CHECK-STRING', k.importCheckpoint, checkpoint!],
					['CHECK-STRING', k.importGeneration, prefix],
					['CHECK-STRING', `${prefix}:state`, rawState!]
				]
			: []
	);
	if (!importing) {
		await publishIndexes(client, k, prefix, ids, { revision, counts }, token);
		await client.del(
			['repo', ...ids.map((id) => `workflow:${id}`)].map((suffix) => `${prefix}:${suffix}`)
		);
		return counts.repo;
	}
	await mutate(
		client,
		k.lock('repo'),
		token,
		[
			['CHECK-STRING', k.importCheckpoint, checkpoint!],
			['CHECK-STRING', k.importGeneration, prefix],
			['CHECK-STRING', `${prefix}:state`, rawState!],
			...Object.entries(counts).map(
				([suffix, count]) => ['CHECK-ZCARD', `${prefix}:${suffix}`, count] as CacheCommand
			),
			['SET', manifest, JSON.stringify(ids), 'PX', STALE_TTL_MS],
			['SET', `${prefix}:state`, JSON.stringify({ ...state, counts }), 'PX', STALE_TTL_MS],
			['PEXPIRE', k.importGeneration, STALE_TTL_MS],
			...Object.keys(counts).map(
				(suffix) => ['PEXPIRE', `${prefix}:${suffix}`, STALE_TTL_MS] as CacheCommand
			)
		],
		{ key: k.revision, value: state.revision }
	);
	return counts.repo;
}

export async function publishWorkflowRunImport(
	userId: string,
	owner: string,
	repo: string,
	token?: string
): Promise<string> {
	const client = await redis();
	const k = keys(userId, owner, repo, 'all');
	const generation = await client.get(k.importGeneration);
	if (!generation) throw new Error('Missing workflow run import generation');
	const prefix = importPrefix(generation, k);
	const rawState = await client.get(`${prefix}:state`);
	if (!rawState) throw new Error('Missing workflow run import state');
	const state: StageState = JSON.parse(rawState);
	const ids = Object.keys(state.counts)
		.filter((suffix) => suffix.startsWith('workflow:'))
		.map((suffix) => Number(suffix.slice(9)));
	return publishIndexes(client, k, prefix, ids, state, token, undefined, rawState);
}

async function redis(): Promise<RedisClientType> {
	return getRedisClient();
}

function recentRun(run: GitHubWorkflowRun): RecentRun {
	const timing = getRunTiming(run);
	return {
		id: run.id,
		workflowName: run.name ?? `Workflow ${run.workflow_id}`,
		workflowId: run.workflow_id,
		status: run.status,
		conclusion: run.conclusion,
		branch: run.head_branch,
		durationMs: timing.durationMs,
		startedAt: timing.startedAt,
		htmlUrl: run.html_url,
		actor: run.actor?.login ?? null,
		actorAvatar: run.actor?.avatar_url ?? null,
		runNumber: run.run_number
	};
}

async function readRuns(
	client: RedisClientType,
	hashKey: string,
	ids: string[]
): Promise<GitHubWorkflowRun[]> {
	const runs: GitHubWorkflowRun[] = [];
	for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
		const values = await client.hmGet(hashKey, ids.slice(offset, offset + CHUNK_SIZE));
		for (const value of values) {
			if (!value) continue;
			try {
				runs.push(JSON.parse(value) as GitHubWorkflowRun);
			} catch {
				// Ignore an individually corrupted cache entry; the next sync repairs the index.
			}
		}
	}
	return runs;
}

export async function getDashboardSnapshot(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	averageDurationWindow: AverageDurationWindow,
	freshnessMs: number,
	doraWorkflowIds: number[]
): Promise<CachedDashboardSnapshot | null> {
	const client = await redis();
	const raw = await client.get(keys(userId, owner, repo, lookback, averageDurationWindow).snapshot);
	if (!raw) return null;
	try {
		const snapshot = JSON.parse(raw) as StoredSnapshot;
		if (
			snapshot.dashboardData.analyticsVersion !== 2 ||
			!snapshot.dashboardData.actionsCostEstimate
		)
			return null;
		if (
			[...snapshot.doraWorkflowIds].sort((a, b) => a - b).join(',') !==
			[...doraWorkflowIds].sort((a, b) => a - b).join(',')
		) {
			return null;
		}
		const age = Date.now() - Date.parse(snapshot.fetchedAt);
		if (!Number.isFinite(age) || age > STALE_TTL_MS) return null;
		if (typeof snapshot.sourceUpdatedAt !== 'string') return null;
		const sourceAge = Date.now() - Date.parse(snapshot.sourceUpdatedAt);
		if (!Number.isFinite(sourceAge)) return null;
		return {
			dashboardData: snapshot.dashboardData,
			isStale: sourceAge > freshnessMs,
			fetchedAt: snapshot.fetchedAt,
			sourceUpdatedAt: snapshot.sourceUpdatedAt
		};
	} catch {
		return null;
	}
}

export async function setDashboardSnapshot(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	averageDurationWindow: AverageDurationWindow,
	dashboardData: DashboardData,
	doraWorkflowIds: number[],
	sourceUpdatedAt: string,
	token?: string,
	expectedRevision?: string
): Promise<void> {
	const client = await redis();
	const snapshot: StoredSnapshot = {
		dashboardData,
		fetchedAt: new Date().toISOString(),
		sourceUpdatedAt,
		doraWorkflowIds
	};
	const k = keys(userId, owner, repo, lookback, averageDurationWindow);
	await mutate(
		client,
		k.lock('repo'),
		token,
		[['SET', k.snapshot, JSON.stringify(snapshot), 'PX', STALE_TTL_MS]],
		expectedRevision === undefined ? undefined : { key: k.revision, value: expectedRevision }
	);
}

export async function storeWorkflowRuns(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	runs: GitHubWorkflowRun[],
	token?: string,
	expectedRevision?: string
): Promise<string> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	const revision = expectedRevision ?? (await client.get(k.revision)) ?? '';
	const prefix = `${k.indexPrefix}:stage:${randomUUID()}`;
	await writeRunChunks(client, k, runs, prefix, token);
	const ids = [...new Set(runs.map((run) => run.workflow_id))];
	const published = await publishIndexes(
		client,
		k,
		prefix,
		ids,
		{ revision, counts: membershipCounts(runs) },
		token
	);
	for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
		await client.del(
			ids.slice(offset, offset + CHUNK_SIZE).map((id) => `${prefix}:workflow:${id}`)
		);
	}
	await client.del(`${prefix}:repo`);
	return published;
}

export async function storeSingleWorkflowRuns(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	workflowId: number,
	runs: GitHubWorkflowRun[],
	token?: string,
	expectedRevision?: string
): Promise<string> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	const revision =
		expectedRevision ?? (await getWorkflowIndexRevision(userId, owner, repo, lookback, workflowId));
	const prefix = `${k.indexPrefix}:stage:${randomUUID()}`;
	const staged = `${prefix}:workflow:${workflowId}`;
	const scope = `workflow-${workflowId}`;
	await writeRunChunks(client, k, runs, prefix, token, scope, workflowId);
	const published = await publishIndexes(
		client,
		k,
		prefix,
		[],
		{ revision, counts: membershipCounts(runs, workflowId) },
		token,
		workflowId
	);
	await client.del(staged);
	return published;
}

export async function getWorkflowDetailSnapshot(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	workflowId: number,
	averageDurationWindow: AverageDurationWindow,
	freshnessMs: number
): Promise<{ data: WorkflowDetailData; isStale: boolean } | null> {
	const raw = await (
		await redis()
	).get(keys(userId, owner, repo, lookback, averageDurationWindow).detailSnapshot(workflowId));
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as {
			data: WorkflowDetailData;
			fetchedAt: string;
			sourceUpdatedAt: string;
		};
		if (
			parsed.data.analyticsVersion !== 2 ||
			!parsed.data.actionsCostEstimate ||
			parsed.data.actionsCostEstimate.basis !== 'sampled-jobs' ||
			parsed.data.actionsCostEstimate.projectedRuns === undefined
		)
			return null;
		const age = Date.now() - Date.parse(parsed.fetchedAt);
		if (!Number.isFinite(age) || age > STALE_TTL_MS) return null;
		if (typeof parsed.sourceUpdatedAt !== 'string') return null;
		const sourceAge = Date.now() - Date.parse(parsed.sourceUpdatedAt);
		if (!Number.isFinite(sourceAge)) return null;
		return { data: parsed.data, isStale: sourceAge > freshnessMs };
	} catch {
		return null;
	}
}

export async function setWorkflowDetailSnapshot(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	workflowId: number,
	averageDurationWindow: AverageDurationWindow,
	data: WorkflowDetailData,
	sourceUpdatedAt: string,
	token?: string,
	expectedRevision?: string
): Promise<void> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback, averageDurationWindow);
	await mutate(
		client,
		k.lock(`workflow-${workflowId}`),
		token,
		[
			[
				'SET',
				k.detailSnapshot(workflowId),
				JSON.stringify({ data, fetchedAt: new Date().toISOString(), sourceUpdatedAt }),
				'PX',
				STALE_TTL_MS
			]
		],
		expectedRevision === undefined ? undefined : revisionFence(k, expectedRevision, workflowId)
	);
}

export async function getWorkflowRuns(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	workflowId?: number
): Promise<GitHubWorkflowRun[]> {
	const client = await redis();
	const cacheKeys = keys(userId, owner, repo, lookback);
	const index = workflowId ? cacheKeys.workflowIndex(workflowId) : cacheKeys.repoIndex;
	if (lookback !== 'all') {
		await client.zRemRangeByScore(index, '-inf', `(${Date.now() - Number(lookback) * 86_400_000}`);
	}
	const ids = await client.zRange(index, 0, -1, { REV: true });
	return readRuns(client, cacheKeys.runs, ids);
}

export async function getPaginatedRuns(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	page: number,
	pageSize: number,
	workflowId?: number
): Promise<PaginatedRuns> {
	const client = await redis();
	const cacheKeys = keys(userId, owner, repo, lookback);
	const index = workflowId ? cacheKeys.workflowIndex(workflowId) : cacheKeys.repoIndex;
	if (lookback !== 'all') {
		await client.zRemRangeByScore(index, '-inf', `(${Date.now() - Number(lookback) * 86_400_000}`);
	}
	const total = await client.zCard(index);
	const start = (page - 1) * pageSize;
	const ids = await client.zRange(index, start, start + pageSize - 1, { REV: true });
	const runs = await readRuns(client, cacheKeys.runs, ids);
	return { items: runs.map(recentRun), total, page, pageSize };
}

export async function getWorkflowSourceUpdatedAt(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	scope = 'repo'
): Promise<string | null> {
	return (await redis()).get(keys(userId, owner, repo, lookback).sourceUpdatedAt(scope));
}

export async function setWorkflowSourceUpdatedAt(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	sourceUpdatedAt: string,
	scope = 'repo',
	token?: string,
	expectedRevision?: string
): Promise<void> {
	const client = await redis();
	const cacheKeys = keys(userId, owner, repo, lookback);
	await mutate(
		client,
		cacheKeys.lock(scope),
		token,
		[
			['SET', cacheKeys.sourceUpdatedAt(scope), sourceUpdatedAt],
			...(part(scope) === 'repo' ? [['DEL', cacheKeys.refreshFailed]] : [])
		],
		expectedRevision === undefined
			? undefined
			: revisionFence(
					cacheKeys,
					expectedRevision,
					/^workflow-\d+$/.test(scope) ? Number(scope.slice(9)) : undefined
				)
	);
}

export async function getDashboardRefreshState(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback
): Promise<'running' | 'failed' | 'idle'> {
	const client = await redis();
	const cacheKeys = keys(userId, owner, repo, lookback);
	if (await client.get(cacheKeys.lock('repo'))) return 'running';
	if (await client.get(cacheKeys.refreshFailed)) return 'failed';
	if (lookback === 'all' && (await client.get(cacheKeys.importCheckpoint))) return 'running';
	return 'idle';
}

export async function setDashboardRefreshFailed(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	token?: string
): Promise<void> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	await mutate(client, k.lock('repo'), token, [
		['SET', k.refreshFailed, new Date().toISOString(), 'PX', 60_000]
	]);
}

export async function acquireSyncLock(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	scope = 'repo'
): Promise<string | null> {
	const token = randomUUID();
	const client = await redis();
	const result = await client.set(keys(userId, owner, repo, lookback).lock(scope), token, {
		NX: true,
		PX: LOCK_TTL_MS
	});
	return result === 'OK' ? token : null;
}

export async function releaseSyncLock(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	token: string,
	scope = 'repo'
): Promise<void> {
	const client = await redis();
	await client.eval(
		"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
		{ keys: [keys(userId, owner, repo, lookback).lock(scope)], arguments: [token] }
	);
}

export async function renewSyncLock(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	token: string,
	scope = 'repo'
): Promise<boolean> {
	const client = await redis();
	const result = await client.eval(
		"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
		{
			keys: [keys(userId, owner, repo, lookback).lock(scope)],
			arguments: [token, String(LOCK_TTL_MS)]
		}
	);
	return result === 1;
}

export async function reconciliationDue(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback
): Promise<boolean> {
	const value = await (await redis()).get(keys(userId, owner, repo, lookback).reconciledAt);
	return !value || Date.now() - Date.parse(value) >= RECONCILE_INTERVAL_MS;
}

export async function markReconciled(
	userId: string,
	owner: string,
	repo: string,
	lookback: ActionsLookback,
	token?: string,
	expectedRevision?: string
): Promise<void> {
	const client = await redis();
	const k = keys(userId, owner, repo, lookback);
	await mutate(
		client,
		k.lock('repo'),
		token,
		[['SET', k.reconciledAt, new Date().toISOString()]],
		expectedRevision === undefined ? undefined : { key: k.revision, value: expectedRevision }
	);
}

export async function getCachedWorkflowFile(
	userId: string,
	owner: string,
	repo: string,
	path: string
): Promise<{ hit: boolean; content: string | null }> {
	const value = await (await redis()).get(keys(userId, owner, repo, 'all').workflowFile(path));
	return value === null
		? { hit: false, content: null }
		: { hit: true, content: value === MISSING_WORKFLOW_FILE ? null : value };
}

export async function setCachedWorkflowFile(
	userId: string,
	owner: string,
	repo: string,
	path: string,
	content: string | null
): Promise<void> {
	await (
		await redis()
	).set(keys(userId, owner, repo, 'all').workflowFile(path), content ?? MISSING_WORKFLOW_FILE, {
		EX: WORKFLOW_FILE_TTL_SECONDS
	});
}
