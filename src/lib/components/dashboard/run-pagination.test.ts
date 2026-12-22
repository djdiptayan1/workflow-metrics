import { describe, expect, it } from 'vitest';
import { runPagination } from './run-pagination';

describe('runPagination', () => {
	it('keeps a refreshed page when the result still contains that page', () => {
		expect(runPagination(3, 50, 149, 49)).toEqual({
			page: 3,
			totalPages: 3,
			startItem: 101,
			endItem: 149
		});
	});

	it('clamps a page after the published total shrinks', () => {
		expect(runPagination(5, 20, 45, 0).page).toBe(3);
	});

	it('reports only rows actually returned rather than a full requested page', () => {
		expect(runPagination(2, 20, 75, 7)).toEqual({
			page: 2,
			totalPages: 4,
			startItem: 21,
			endItem: 27
		});
	});

	it('does not claim visible rows for an empty response or empty repository', () => {
		expect(runPagination(2, 20, 75, 0)).toMatchObject({ startItem: 0, endItem: 0 });
		expect(runPagination(4, 100, 0, 0)).toEqual({
			page: 1,
			totalPages: 1,
			startItem: 0,
			endItem: 0
		});
	});
});
