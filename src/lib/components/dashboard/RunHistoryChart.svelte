<script lang="ts">
	import type { RunDataPoint, WorkflowFileCommit } from '$lib/types/metrics';
	import { SvelteMap } from 'svelte/reactivity';
	import { keyWithIndex } from './list-keys';

	let {
		data,
		commits = [],
		windowLabel = 'Last 30 days'
	}: {
		data: RunDataPoint[];
		commits?: WorkflowFileCommit[];
		windowLabel?: string;
	} = $props();

	// Hover state: index into data for tooltip
	let hoveredIndex = $state<number | null>(null);
	let tableOpen = $state(false);
	let chartRef = $state<HTMLDivElement | null>(null);
	let tooltipRef = $state<HTMLDivElement | null>(null);
	let tooltipLeftPx = $state(0);

	// Stacked daily counts, with exact values in the inspector and table.
	const width = 600;
	const height = 160;
	const padding = { top: 16, right: 16, bottom: 24, left: 32 };
	const chartWidth = $derived(width - padding.left - padding.right);
	const chartHeight = $derived(height - padding.top - padding.bottom);

	const maxTotal = $derived(data.reduce((max, point) => Math.max(max, point.total), 1));

	function x(i: number) {
		return padding.left + (i / Math.max(data.length - 1, 1)) * chartWidth;
	}
	function y(val: number) {
		return padding.top + chartHeight - (val / maxTotal) * chartHeight;
	}

	// Failure at bottom; skipped, cancelled and pending/other in the middle; success on top.
	const failurePath = $derived(
		data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${x(i)} ${y(d.failure)}`).join(' ')
	);
	const skippedPath = $derived(
		data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${x(i)} ${y(d.total - d.success)}`).join(' ')
	);
	const successPath = $derived(
		data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${x(i)} ${y(d.total)}`).join(' ')
	);
	// Reversed paths for stacked band fills — all 'L' so they continue from the forward path
	const failurePathReversed = $derived(
		data
			.map((_, i) => {
				const j = data.length - 1 - i;
				return `L ${x(j)} ${y(data[j].failure)}`;
			})
			.join(' ')
	);
	const skippedPathReversed = $derived(
		data
			.map((_, i) => {
				const j = data.length - 1 - i;
				const d = data[j];
				return `L ${x(j)} ${y(d.total - d.success)}`;
			})
			.join(' ')
	);

	// Format x-axis dates to show only a few labels
	const xLabels = $derived(
		data
			.filter((_, i) => i % Math.ceil(data.length / 7) === 0 || i === data.length - 1)
			.map((d) => ({
				date: new Date(d.date).toLocaleDateString('en-US', {
					month: 'short',
					day: 'numeric',
					timeZone: 'UTC'
				}),
				x: x(data.indexOf(d))
			}))
	);

	const hoveredPoint = $derived(hoveredIndex != null ? data[hoveredIndex] : null);
	const hoveredX = $derived(hoveredIndex != null ? x(hoveredIndex) : 0);

	// Commit markers: group by date, compute x from date (only for dates in chart range)
	const commitMarkers = $derived.by(() => {
		if (!commits.length || !data.length) return [];
		const minDate = data[0].date;
		const maxDate = data[data.length - 1].date;
		const dateToIndex = new SvelteMap<string, number>();
		data.forEach((d, i) => dateToIndex.set(d.date, i));
		const byDate = new SvelteMap<string, WorkflowFileCommit[]>();
		for (const c of commits) {
			if (c.date < minDate || c.date > maxDate) continue;
			if (!byDate.has(c.date)) byDate.set(c.date, []);
			byDate.get(c.date)!.push(c);
		}
		return Array.from(byDate.entries()).map(([date, list]) => {
			const xi = dateToIndex.get(date) ?? data.length - 1;
			return { x: x(xi), date, commits: list };
		});
	});

	const hoveredMarker = $derived(
		hoveredIndex != null && commitMarkers.length
			? (() => {
					const hoveredDate = data[hoveredIndex]?.date;
					return hoveredDate ? (commitMarkers.find((m) => m.date === hoveredDate) ?? null) : null;
				})()
			: null
	);

	function handleChartMouseMove(e: MouseEvent) {
		const el = chartRef;
		if (!el || data.length === 0) return;
		const rect = el.getBoundingClientRect();
		const viewX = (e.clientX - rect.left) / rect.width;
		const viewBoxX = viewX * width;
		const dataIndex = Math.round(
			Math.max(
				0,
				Math.min(data.length - 1, ((viewBoxX - padding.left) / chartWidth) * (data.length - 1))
			)
		);
		hoveredIndex = dataIndex;
	}

	function handleChartMouseLeave() {
		hoveredIndex = null;
	}

	function formatDate(dateStr: string) {
		return new Date(dateStr).toLocaleDateString('en-US', {
			timeZone: 'UTC',
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		});
	}

	// Clamp the tooltip against the chart's actual rendered bounds instead of guessing from
	// data index — a long commit message can make the box far wider than usual.
	$effect(() => {
		if (hoveredIndex == null || !chartRef || !tooltipRef) return;
		const containerWidth = chartRef.getBoundingClientRect().width;
		const tooltipWidth = tooltipRef.getBoundingClientRect().width;
		const targetX = (hoveredX / width) * containerWidth;
		tooltipLeftPx = Math.max(
			4,
			Math.min(targetX - tooltipWidth / 2, containerWidth - tooltipWidth - 4)
		);
	});
</script>

<div class="bg-card border-border space-y-4 rounded-xl border p-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h2 class="text-foreground text-sm font-semibold">Run History · {windowLabel}</h2>
		<div class="text-muted-foreground flex flex-wrap items-center gap-4 text-xs">
			<span class="flex items-center gap-1.5">
				<span class="bg-success inline-block size-2 rounded-full"></span> Success
			</span>
			<span class="flex items-center gap-1.5">
				<span class="bg-destructive inline-block size-2 rounded-full"></span> Failure
			</span>
			<span class="flex items-center gap-1.5">
				<span class="bg-muted-foreground inline-block size-2 rounded-full"></span> Other outcomes
			</span>
			{#if commits.length > 0}
				<span class="flex items-center gap-1.5" title="Commits that changed .github/workflows">
					<span
						class="inline-block h-0.5 w-3 rounded-full bg-[var(--color-chart-2)] shadow-[0_0_6px_var(--color-chart-2)]"
					></span> Workflow changes
				</span>
			{/if}
		</div>
	</div>

	{#if data.every((d) => d.total === 0)}
		<div class="text-muted-foreground flex h-32 items-center justify-center text-sm">
			No workflow runs found
		</div>
	{:else}
		<div
			class="relative w-full cursor-crosshair"
			bind:this={chartRef}
			onmousemove={handleChartMouseMove}
			onmouseleave={handleChartMouseLeave}
			role="img"
			aria-label="Run history chart. Daily counts and workflow changes are available in the inspector and data table below."
		>
			<svg
				viewBox="0 0 {width} {height}"
				class="block min-h-40 w-full"
				role="img"
				aria-label="Daily workflow runs: failure, other outcomes and success stacked areas; dashed markers show workflow file changes."
			>
				<defs>
					<linearGradient id="run-history-success" x1="0" x2="0" y1="0" y2="1">
						<stop offset="0%" stop-color="var(--color-success)" stop-opacity="0.4" />
						<stop offset="100%" stop-color="var(--color-success)" stop-opacity="0" />
					</linearGradient>
					<linearGradient id="run-history-failure" x1="0" x2="0" y1="0" y2="1">
						<stop offset="0%" stop-color="var(--color-destructive)" stop-opacity="0.4" />
						<stop offset="100%" stop-color="var(--color-destructive)" stop-opacity="0" />
					</linearGradient>
					<linearGradient id="run-history-skipped" x1="0" x2="0" y1="0" y2="1">
						<stop offset="0%" stop-color="var(--color-muted-foreground)" stop-opacity="0.4" />
						<stop offset="100%" stop-color="var(--color-muted-foreground)" stop-opacity="0" />
					</linearGradient>
				</defs>
				<!-- Grid lines -->
				{#each [0, 0.25, 0.5, 0.75, 1] as pct (pct)}
					<line
						x1={padding.left}
						y1={padding.top + chartHeight * (1 - pct)}
						x2={width - padding.right}
						y2={padding.top + chartHeight * (1 - pct)}
						stroke="currentColor"
						class="text-border"
						stroke-width="0.5"
						stroke-dasharray="4 4"
					/>
				{/each}

				<!-- Middle band includes every outcome other than success and failure. -->
				<path
					d="{failurePath} L {x(data.length - 1)} {y(0)} L {x(0)} {y(0)} Z"
					fill="url(#run-history-failure)"
				/>
				<path d="{skippedPath} {failurePathReversed} Z" fill="url(#run-history-skipped)" />
				<path d="{successPath} {skippedPathReversed} Z" fill="url(#run-history-success)" />
				<!-- Lines drawn in stacking order; success last so it renders on top -->
				<path d={failurePath} fill="none" stroke="var(--color-destructive)" stroke-width="2" />
				<path d={skippedPath} fill="none" stroke="var(--color-muted-foreground)" stroke-width="2" />
				<path d={successPath} fill="none" stroke="var(--color-success)" stroke-width="2" />

				<!-- Commit markers (workflow file changes): dashed vertical line so it’s clearly visible -->
				{#each commitMarkers as marker (marker.date)}
					<line
						x1={marker.x}
						y1={padding.top}
						x2={marker.x}
						y2={padding.top + chartHeight}
						stroke="var(--color-chart-2)"
						stroke-width="2"
						stroke-dasharray="6 4"
						stroke-linecap="round"
						stroke-opacity="0.9"
					/>
				{/each}

				<!-- Hover vertical reference line -->
				{#if hoveredIndex != null}
					<line
						x1={hoveredX}
						y1={padding.top}
						x2={hoveredX}
						y2={padding.top + chartHeight}
						stroke="currentColor"
						class="text-foreground/40"
						stroke-width="1"
						stroke-dasharray="3 3"
					/>
				{/if}

				<!-- X-axis labels -->
				{#each xLabels as label (label.date)}
					<text
						x={label.x}
						y={height - 4}
						text-anchor="middle"
						font-size="9"
						class="fill-muted-foreground"
					>
						{label.date}
					</text>
				{/each}
			</svg>

			<!-- Tooltip (horizontal position matches SVG viewBox so it stays aligned) -->
			{#if hoveredPoint && chartRef}
				<div
					bind:this={tooltipRef}
					class="border-border bg-card pointer-events-none absolute top-0 left-0 z-10 max-w-full rounded-lg border px-3 py-2 text-xs break-words shadow-lg"
					style="
						left: {tooltipLeftPx}px;
						transform: translateY(calc(-100% - 8px));
					"
				>
					<div class="text-foreground font-medium">{formatDate(hoveredPoint.date)}</div>
					<div class="text-muted-foreground mt-1.5 grid grid-cols-2 gap-x-4 gap-y-0.5">
						<span class="flex items-center gap-1.5">
							<span class="bg-success size-2 rounded-full"></span>
							Success: {hoveredPoint.success}
						</span>
						<span class="flex items-center gap-1.5">
							<span class="bg-destructive size-2 rounded-full"></span>
							Failure: {hoveredPoint.failure}
						</span>
						{#if hoveredPoint.skipped > 0}
							<span class="flex items-center gap-1.5">
								<span class="bg-muted-foreground size-2 rounded-full"></span>
								Skipped: {hoveredPoint.skipped}
							</span>
						{/if}
						{#if hoveredPoint.cancelled > 0}
							<span class="col-span-2 flex items-center gap-1.5">
								<span class="bg-muted-foreground size-2 rounded-full"></span>
								Cancelled: {hoveredPoint.cancelled}
							</span>
						{/if}
						<span class="col-span-2"
							>Pending / other: {hoveredPoint.total -
								hoveredPoint.success -
								hoveredPoint.failure -
								hoveredPoint.skipped -
								hoveredPoint.cancelled}</span
						>
						<span class="border-border text-foreground col-span-2 mt-0.5 border-t pt-1 font-medium">
							Total: {hoveredPoint.total} run{hoveredPoint.total !== 1 ? 's' : ''}
						</span>
						{#if hoveredMarker}
							<div class="border-border col-span-2 mt-0.5 space-y-1 border-t pt-1">
								<span class="text-primary font-medium">Workflow file changes</span>
								{#each hoveredMarker.commits as commit, i (keyWithIndex('commit', commit.sha, i))}
									<div class="text-muted-foreground">
										<span class="text-foreground font-mono">{commit.sha}</span>
										{commit.message ? ` — ${commit.message}` : ''}
									</div>
								{/each}
							</div>
						{/if}
					</div>
				</div>
			{/if}
		</div>
		<label class="text-muted-foreground block space-y-2 text-xs"
			>Inspect UTC day (arrow keys or touch)
			<input
				type="range"
				min="0"
				max={data.length - 1}
				step="1"
				value={hoveredIndex ?? 0}
				oninput={(event) => (hoveredIndex = event.currentTarget.valueAsNumber)}
				class="accent-primary block min-h-8 w-full"
				aria-valuetext={hoveredPoint
					? `${hoveredPoint.date}: ${hoveredPoint.total} runs, ${hoveredPoint.failure} failures`
					: data[0].date}
			/>
		</label>
		{#if hoveredPoint}<p class="text-foreground text-xs" aria-live="polite">
				{formatDate(hoveredPoint.date)} · {hoveredPoint.success} success · {hoveredPoint.failure} failure
				· {hoveredPoint.skipped} skipped · {hoveredPoint.cancelled} cancelled · {hoveredPoint.total -
					hoveredPoint.success -
					hoveredPoint.failure -
					hoveredPoint.skipped -
					hoveredPoint.cancelled} pending / other · {hoveredPoint.total} total
			</p>{/if}
		<details bind:open={tableOpen} class="text-muted-foreground text-xs">
			<summary class="cursor-pointer py-2"
				>Daily counts and workflow changes ({data.length} UTC days, no sampling)</summary
			>
			{#if tableOpen}<div class="max-h-80 overflow-auto">
					<table class="w-full text-left">
						<caption class="sr-only"
							>Daily workflow run counts and workflow file changes in UTC</caption
						><thead
							><tr
								><th class="p-2">Date</th><th class="p-2">Success</th><th class="p-2">Failure</th
								><th class="p-2">Skipped</th><th class="p-2">Cancelled</th><th class="p-2"
									>Pending / other</th
								><th class="p-2">Total</th><th class="p-2">Workflow changes</th></tr
							></thead
						><tbody
							>{#each data as point (point.date)}<tr
									><td class="p-2 whitespace-nowrap">{point.date}</td><td class="p-2"
										>{point.success}</td
									><td class="p-2">{point.failure}</td><td class="p-2">{point.skipped}</td><td
										class="p-2">{point.cancelled}</td
									><td class="p-2"
										>{point.total -
											point.success -
											point.failure -
											point.skipped -
											point.cancelled}</td
									><td class="p-2">{point.total}</td><td class="p-2"
										>{#each commitMarkers.find((marker) => marker.date === point.date)?.commits ?? [] as commit, index (keyWithIndex('table-commit', commit.sha, index))}<p
												class="break-words"
											>
												{commit.sha} — {commit.message}
											</p>{/each}</td
									></tr
								>{/each}</tbody
						>
					</table>
				</div>{/if}
		</details>
	{/if}
</div>
