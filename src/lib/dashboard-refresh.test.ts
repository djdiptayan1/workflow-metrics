import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	dashboardSnapshot,
	observeDashboardRefresh,
	waitForDashboardRetry
} from './dashboard-refresh';

const originalAt = '2026-12-22T12:00:00.000Z';
const updatedAt = '2026-12-22T12:00:01.000Z';

function response(value: string, refresh = 'idle', stale = false, snapshotAt = updatedAt) {
	return new Response(JSON.stringify({ value }), {
		headers: {
			'Content-Type': 'application/json',
			'X-Data-Stale': String(stale),
			'X-Data-Snapshot-At': snapshotAt,
			'X-Data-Source-Updated-At': originalAt,
			'X-Data-Refresh': refresh,
			'Retry-After': '2'
		}
	});
}

function initial() {
	return dashboardSnapshot(response('cached', 'started', true, originalAt), { value: 'cached' });
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('observeDashboardRefresh', () => {
	it('observes without syncing and waits for both an advanced snapshot and completed refresh', async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response('still cached', 'running', true, originalAt))
			.mockResolvedValueOnce(response('calculating', 'running', false))
			.mockResolvedValueOnce(response('finished'));
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(6_000);
		const result = await pending;

		expect(result.status).toBe('complete');
		expect(result.snapshot.data).toEqual({ value: 'finished' });
		expect(result.snapshot.sourceUpdatedAt).toBe(originalAt);
		expect(fetch).toHaveBeenCalledTimes(3);
		for (const [url] of vi.mocked(fetch).mock.calls) {
			expect(url).toBe('/api/dashboard/data?repo=one&refresh=observe');
		}
		expect(vi.getTimerCount()).toBe(0);
	});

	it('retains the snapshot through pending responses until publication completes', async () => {
		const accepted = new Response('Pending without dashboard data', { status: 202 });
		const parse = vi.spyOn(accepted, 'json');
		vi.mocked(fetch).mockResolvedValueOnce(accepted).mockResolvedValueOnce(response('finished'));
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(4_000);

		expect(await pending).toMatchObject({
			status: 'complete',
			snapshot: { data: { value: 'finished' }, snapshotAt: updatedAt }
		});
		expect(parse).not.toHaveBeenCalled();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('times out pending responses without replacing the last valid snapshot', async () => {
		const available = dashboardSnapshot(response('available', 'running', true), {
			value: 'available'
		});
		vi.mocked(fetch)
			.mockResolvedValueOnce(response('available', 'running', true))
			.mockImplementation(async () => new Response('Pending', { status: 202 }));
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(60_000);

		expect(await pending).toEqual({ status: 'timeout', snapshot: available });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops realtime observation after publication even when source freshness is still stale', async () => {
		vi.mocked(fetch).mockResolvedValue(response('realtime completed', 'idle', true));
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?days=all',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(2_000);
		const result = await pending;
		await vi.advanceTimersByTimeAsync(60_000);

		expect(result.status).toBe('complete');
		expect(result.snapshot.isStale).toBe(true);
		expect(result.snapshot.data).toEqual({ value: 'realtime completed' });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('reports a failed background refresh while retaining the available snapshot', async () => {
		vi.mocked(fetch).mockResolvedValue(
			response('cached after failure', 'failed', true, originalAt)
		);
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(2_000);

		expect(await pending).toMatchObject({
			status: 'failed',
			snapshot: { data: { value: 'cached after failure' } }
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports rejected observation responses without discarding cached data', async () => {
		vi.mocked(fetch).mockResolvedValue(new Response('Unavailable', { status: 503 }));
		const snapshot = initial();
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			snapshot,
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(2_000);

		expect(await pending).toEqual({ status: 'failed', snapshot });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports idle refreshes without a newer snapshot instead of displaying Updating forever', async () => {
		vi.mocked(fetch).mockResolvedValue(response('unpublished', 'idle', true, originalAt));
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(2_000);

		expect(await pending).toMatchObject({
			status: 'failed',
			snapshot: { data: { value: 'unpublished' } }
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('bounds a background refresh that never completes', async () => {
		vi.mocked(fetch).mockImplementation(async () =>
			response('cached', 'running', true, originalAt)
		);
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(60_000);

		expect(await pending).toMatchObject({
			status: 'timeout',
			snapshot: { data: { value: 'cached' } }
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it('aborts an in-flight observation at its deadline', async () => {
		vi.mocked(fetch).mockImplementation((_url, options) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
				once: true
			});
			return promise;
		});
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=one',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(60_000);

		expect((await pending).status).toBe('timeout');
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('cancels an old repository observation before polling the new repository', async () => {
		const oldController = new AbortController();
		const oldPending = observeDashboardRefresh(
			'/api/dashboard/data?repo=old',
			initial(),
			oldController.signal
		);
		const aborted = expect(oldPending).rejects.toMatchObject({ name: 'AbortError' });
		oldController.abort();
		await aborted;
		vi.mocked(fetch).mockResolvedValue(response('new repository'));
		const newPending = observeDashboardRefresh(
			'/api/dashboard/data?repo=new',
			initial(),
			new AbortController().signal
		);

		await vi.advanceTimersByTimeAsync(2_000);

		expect((await newPending).snapshot.data).toEqual({ value: 'new repository' });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/api/dashboard/data?repo=new&refresh=observe');
	});

	it('rejects late data from an aborted repository request', async () => {
		const { promise, resolve } = Promise.withResolvers<Response>();
		vi.mocked(fetch).mockReturnValue(promise);
		const controller = new AbortController();
		const pending = observeDashboardRefresh(
			'/api/dashboard/data?repo=old',
			initial(),
			controller.signal
		);
		const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		await vi.advanceTimersByTimeAsync(2_000);
		controller.abort();
		resolve(response('obsolete'));

		await aborted;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not poll fresh snapshots or snapshots already marked failed', async () => {
		const fresh = dashboardSnapshot(response('fresh'), { value: 'fresh' });
		expect(
			await observeDashboardRefresh(
				'/api/dashboard/data?repo=one',
				fresh,
				new AbortController().signal
			)
		).toEqual({ snapshot: fresh, status: 'complete' });
		const failed = { ...initial(), refresh: 'failed' };
		expect(
			(
				await observeDashboardRefresh(
					'/api/dashboard/data?repo=one',
					failed,
					new AbortController().signal
				)
			).status
		).toBe('failed');
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe('waitForDashboardRetry', () => {
	it('cancels continuation delays immediately and removes their timer', async () => {
		const controller = new AbortController();
		const pending = waitForDashboardRetry(1_000, controller.signal);
		const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		controller.abort();

		await aborted;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not schedule a delay for a superseded request', async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(waitForDashboardRetry(1_000, controller.signal)).rejects.toMatchObject({
			name: 'AbortError'
		});
		expect(vi.getTimerCount()).toBe(0);
	});
});
