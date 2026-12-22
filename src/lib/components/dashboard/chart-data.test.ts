import { describe, expect, it } from 'vitest';
import type { DurationDataPoint } from '$lib/types/metrics';
import { sampleDurationTrend, sharePercentages, timePosition } from './chart-data';

function run(index: number, durationMs = 100, conclusion = 'success'): DurationDataPoint {
	return {
		runId: index,
		runNumber: index,
		startedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
		durationMs,
		conclusion,
		branch: 'main'
	};
}

describe('duration trend sampling', () => {
	it('retains isolated spikes, lows, endpoints and every failure outcome in time order', () => {
		const data = Array.from({ length: 100 }, (_, index) => run(index));
		data[17] = run(17, 9000);
		data[18] = run(18, 1);
		data[43] = run(43, 100, 'failure');
		data[44] = run(44, 100, 'timed_out');
		data[45] = run(45, 100, 'cancelled');
		const sampled = sampleDurationTrend([...data].reverse(), 10);
		expect(sampled.map((point) => point.runId)).toEqual(
			expect.arrayContaining([0, 17, 18, 43, 44, 45, 99])
		);
		expect(sampled[0]).toBe(data[0]);
		expect(sampled.at(-1)).toBe(data[99]);
		expect(sampled.length).toBeLessThan(data.length);
		expect(
			sampled.every((point, index) => index === 0 || point.runId > sampled[index - 1].runId)
		).toBe(true);
		expect(data[0].runId).toBe(0);
	});

	it('exceeds the soft target rather than hiding a dense failure series', () => {
		const data = Array.from({ length: 30 }, (_, index) => run(index, 100, 'failure'));
		expect(sampleDurationTrend(data, 4)).toEqual(data);
	});

	it('preserves distinct runs sharing a timestamp', () => {
		const first = run(1, 200, 'failure');
		const second = { ...run(2, 800), startedAt: first.startedAt };
		expect(sampleDurationTrend([first, second])).toEqual([first, second]);
	});
});

describe('time-scaled duration positions', () => {
	it('uses elapsed time rather than run index across irregular gaps', () => {
		expect(
			timePosition('2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-11T00:00:00Z')
		).toBe(0.1);
	});
	it('centers runs when the time domain has zero width', () => {
		expect(timePosition('2026-01-01', '2026-01-01', '2026-01-01')).toBe(0.5);
	});
});

describe('contributor percentages', () => {
	it('allocates rounding remainders without omitting contributors', () => {
		const percentages = sharePercentages([1, 1, 1, 0]);
		expect(percentages).toEqual([33.4, 33.3, 33.3, 0]);
		expect(percentages.reduce((sum, value) => sum + Math.round(value * 10), 0)).toBe(1000);
	});
	it('uses raw minutes as denominator, including small categories beyond eight', () => {
		expect(sharePercentages([91, ...Array<number>(9).fill(1)])).toEqual([
			91,
			...Array<number>(9).fill(1)
		]);
	});
	it('does not invent shares for empty totals', () => {
		expect(sharePercentages([0, 0])).toEqual([0, 0]);
		expect(sharePercentages([])).toEqual([]);
	});
});
