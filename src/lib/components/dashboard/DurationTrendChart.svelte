<script lang="ts">
	import type { DurationDataPoint } from '$lib/types/metrics';
	import { formatDuration } from '$lib/utils';
	import { sampleDurationTrend, timePosition } from './chart-data';

	let { data, originalCount = data.length }: { data: DurationDataPoint[]; originalCount?: number } =
		$props();
	const points = $derived(originalCount > data.length ? data : sampleDurationTrend(data));
	const maxDur = $derived(points.reduce((max, point) => Math.max(max, point.durationMs), 1));
	let selected = $state(0);
	let tableOpen = $state(false);
	const active = $derived(points[Math.min(selected, points.length - 1)]);
	const width = 600;
	const height = 200;
	const left = 58;
	const right = 18;
	const top = 16;
	const bottom = 32;
	function x(point: DurationDataPoint) {
		return (
			left +
			timePosition(point.startedAt, points[0].startedAt, points[points.length - 1].startedAt) *
				(width - left - right)
		);
	}
	function y(duration: number) {
		return height - bottom - (duration / maxDur) * (height - top - bottom);
	}
	const linePath = $derived(
		points
			.map((point, index) => `${index === 0 ? 'M' : 'L'} ${x(point)} ${y(point.durationMs)}`)
			.join(' ')
	);
</script>

<div class="bg-card border-border space-y-4 rounded-xl border p-5">
	<h2 class="text-foreground text-sm font-semibold">Duration Trend</h2>
	{#if points.length === 0}
		<p class="text-muted-foreground text-sm">No run durations available</p>
	{:else}
		<p class="text-muted-foreground text-xs">
			{points.length} of {originalCount} runs plotted on a time-scaled axis.
			{#if points.length < originalCount}Sample retains endpoints, duration highs/lows per bucket
				and every non-success outcome; connecting lines are not intervening runs.{/if}
		</p>
		<div class="overflow-x-auto">
			<svg
				viewBox="0 0 {width} {height}"
				class="block w-full min-w-[480px]"
				role="img"
				aria-label="Run duration over time. Colors indicate outcomes; select a run below for its exact time, duration and outcome."
			>
				{#each [0, 0.5, 1] as fraction (fraction)}
					<line
						x1={left}
						x2={width - right}
						y1={y(maxDur * fraction)}
						y2={y(maxDur * fraction)}
						stroke="currentColor"
						class="text-border"
						stroke-dasharray="4 4"
					/>
					<text
						x={left - 6}
						y={y(maxDur * fraction) + 4}
						text-anchor="end"
						font-size="10"
						class="fill-muted-foreground">{formatDuration(maxDur * fraction)}</text
					>
				{/each}
				<path d={linePath} fill="none" stroke="var(--color-primary)" stroke-width="2" />
				{#each points as point, index (`${point.runId}:${index}`)}
					<circle
						cx={x(point)}
						cy={y(point.durationMs)}
						r={active === point ? 5 : 3}
						fill={point.conclusion === 'success'
							? 'var(--color-success)'
							: ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(
										point.conclusion ?? ''
								  )
								? 'var(--color-destructive)'
								: 'var(--color-muted-foreground)'}
						><title
							>Run #{point.runNumber}: {point.startedAt}, {formatDuration(point.durationMs)}, {point.conclusion ??
								'pending'}</title
						></circle
					>
				{/each}
				<text x={left} y={height - 8} font-size="10" class="fill-muted-foreground"
					>{new Date(points[0].startedAt).toLocaleString()}</text
				>
				<text
					x={width - right}
					y={height - 8}
					text-anchor="end"
					font-size="10"
					class="fill-muted-foreground"
					>{new Date(points[points.length - 1].startedAt).toLocaleString()}</text
				>
			</svg>
		</div>
		<label class="text-muted-foreground block space-y-2 text-xs"
			>Inspect plotted run (arrow keys or touch)
			<input
				type="range"
				min="0"
				max={points.length - 1}
				step="1"
				bind:value={selected}
				class="accent-primary block min-h-8 w-full"
				aria-valuetext={active
					? `Run ${active.runNumber}: ${active.startedAt}, ${formatDuration(active.durationMs)}, ${active.conclusion ?? 'pending'}`
					: ''}
			/>
		</label>
		{#if active}<p class="text-foreground text-xs break-words" aria-live="polite">
				Run #{active.runNumber} · {new Date(active.startedAt).toLocaleString()} · {formatDuration(
					active.durationMs
				)} · {active.conclusion ?? 'pending'} · {active.branch ?? 'No branch'}
			</p>{/if}
		<p class="text-muted-foreground text-xs">
			Success: green · Failure (including timeout / action required / startup failure): red · Other
			outcomes: muted. Exact outcomes are listed below.
		</p>
		<details bind:open={tableOpen} class="text-muted-foreground text-xs">
			<summary class="cursor-pointer py-2"
				>Run data ({data.length}{data.length < originalCount ? ' retained sample' : ''})</summary
			>
			{#if tableOpen}<div class="max-h-80 overflow-auto">
					<table class="w-full text-left">
						<caption class="sr-only">Available run durations and outcomes</caption><thead
							><tr
								><th class="p-2">Run</th><th class="p-2">Started</th><th class="p-2">Duration</th
								><th class="p-2">Outcome</th><th class="p-2">Branch</th></tr
							></thead
						><tbody
							>{#each data as point, index (`${point.runId}:${index}`)}<tr
									><td class="p-2">#{point.runNumber}</td><td class="p-2 whitespace-nowrap"
										>{new Date(point.startedAt).toLocaleString()}</td
									><td class="p-2 whitespace-nowrap">{formatDuration(point.durationMs)}</td><td
										class="p-2">{point.conclusion ?? 'pending'}</td
									><td class="p-2 break-all">{point.branch ?? '—'}</td></tr
								>{/each}</tbody
						>
					</table>
				</div>{/if}
		</details>
	{/if}
</div>
