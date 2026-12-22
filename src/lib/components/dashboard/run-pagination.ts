export function runPagination(page: number, pageSize: number, total: number, itemCount: number) {
	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	const clampedPage = Math.min(page, totalPages);
	const start = (clampedPage - 1) * pageSize;
	return {
		page: clampedPage,
		totalPages,
		startItem: itemCount === 0 ? 0 : start + 1,
		endItem: itemCount === 0 ? 0 : Math.min(start + itemCount, total)
	};
}
