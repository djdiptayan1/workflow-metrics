export type DashboardSnapshot<T> = {
	data: T;
	isStale: boolean;
	snapshotAt: string | null;
	sourceUpdatedAt?: string | null;
	refresh: string | null;
	retryAfterMs: number;
};

export function dashboardSnapshot<T>(response: Response, data: T): DashboardSnapshot<T> {
	const retryAfter = Number(response.headers.get('Retry-After'));
	return {
		data,
		isStale: response.headers.get('X-Data-Stale') === 'true',
		snapshotAt: response.headers.get('X-Data-Snapshot-At'),
		sourceUpdatedAt: response.headers.get('X-Data-Source-Updated-At'),
		refresh: response.headers.get('X-Data-Refresh'),
		retryAfterMs: retryAfter > 0 ? Math.min(retryAfter * 1_000, 10_000) : 2_000
	};
}

export async function waitForDashboardRetry(
	milliseconds: number,
	signal: AbortSignal
): Promise<void> {
	signal.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const abort = () => {
		clearTimeout(timer);
		reject(signal.reason);
	};
	const timer = setTimeout(() => {
		signal.removeEventListener('abort', abort);
		resolve();
	}, milliseconds);
	signal.addEventListener('abort', abort, { once: true });
	return promise;
}

export async function observeDashboardRefresh<T>(
	endpoint: string,
	initial: DashboardSnapshot<T>,
	signal: AbortSignal
): Promise<{ snapshot: DashboardSnapshot<T>; status: 'complete' | 'failed' | 'timeout' }> {
	signal.throwIfAborted();
	if (!initial.isStale) return { snapshot: initial, status: 'complete' };
	if (initial.refresh === 'failed') return { snapshot: initial, status: 'failed' };

	const controller = new AbortController();
	const abort = () => controller.abort(signal.reason);
	signal.addEventListener('abort', abort, { once: true });
	const deadline = setTimeout(() => controller.abort(), 60_000);
	let snapshot = initial;
	try {
		while (true) {
			await waitForDashboardRetry(snapshot.retryAfterMs, controller.signal);
			const response = await fetch(`${endpoint}&refresh=observe`, {
				signal: controller.signal,
				headers: { Accept: 'application/json' }
			});
			controller.signal.throwIfAborted();
			if (response.status === 202) continue;
			if (!response.ok) return { snapshot, status: 'failed' };
			snapshot = dashboardSnapshot(response, (await response.json()) as T);
			controller.signal.throwIfAborted();
			if (snapshot.refresh === 'failed') return { snapshot, status: 'failed' };
			const advanced =
				snapshot.snapshotAt !== null &&
				(initial.snapshotAt === null ||
					Date.parse(snapshot.snapshotAt) > Date.parse(initial.snapshotAt));
			if (snapshot.refresh !== 'running' && snapshot.refresh !== 'started') {
				return { snapshot, status: advanced ? 'complete' : 'failed' };
			}
		}
	} catch (error) {
		if (signal.aborted) throw signal.reason;
		if (controller.signal.aborted) return { snapshot, status: 'timeout' };
		throw error;
	} finally {
		clearTimeout(deadline);
		signal.removeEventListener('abort', abort);
	}
}
