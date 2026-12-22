import type { DurationDataPoint } from '$lib/types/metrics';

/** Soft target: endpoints and every non-success outcome are never discarded. */
export function sampleDurationTrend(data: DurationDataPoint[], target = 500): DurationDataPoint[] {
	const sorted = [...data].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
	if (sorted.length <= target) return sorted;
	const selected = new Set<number>([0, sorted.length - 1]);
	const buckets = Math.max(1, Math.floor(target / 2));
	for (let bucket = 0; bucket < buckets; bucket++) {
		const start = Math.floor((bucket * sorted.length) / buckets);
		const end = Math.floor(((bucket + 1) * sorted.length) / buckets);
		let min = start;
		let max = start;
		for (let i = start; i < end; i++) {
			if (sorted[i].durationMs < sorted[min].durationMs) min = i;
			if (sorted[i].durationMs > sorted[max].durationMs) max = i;
			if (sorted[i].conclusion !== 'success') selected.add(i);
		}
		selected.add(min);
		selected.add(max);
	}
	return [...selected].sort((a, b) => a - b).map((index) => sorted[index]);
}

export function timePosition(timestamp: string, first: string, last: string): number {
	const start = Date.parse(first);
	const end = Date.parse(last);
	return end === start ? 0.5 : (Date.parse(timestamp) - start) / (end - start);
}

/** Largest remainders keep displayed tenths of a percent summing to exactly 100. */
export function sharePercentages(values: number[]): number[] {
	const total = values.reduce((sum, value) => sum + value, 0);
	if (total === 0) return values.map(() => 0);
	const exact = values.map((value) => (value / total) * 1000);
	const tenths = exact.map(Math.floor);
	const ranked = exact
		.map((value, index) => ({ index, remainder: value - tenths[index] }))
		.sort((a, b) => b.remainder - a.remainder);
	const remaining = 1000 - tenths.reduce((sum, value) => sum + value, 0);
	for (let i = 0; i < remaining; i++) tenths[ranked[i].index]++;
	return tenths.map((value) => value / 10);
}
