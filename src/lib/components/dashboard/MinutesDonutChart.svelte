<script lang="ts">
	import type { WorkflowMinutesShare, JobMinutesShare, RunnerType } from '$lib/types/metrics';
	import { buildMinutesSegmentKey } from './segment-keys';
	import { formatMinutes } from '$lib/utils';
	import { sharePercentages } from './chart-data';

	type Segment = {
		key: string;
		name: string;
		minutes: number;
		billableMinutes: number;
		percentage: number;
		/** Only present for workflow segments where runner info was parsed from YAML. */
		runnerType?: RunnerType;
		runnerDetected?: boolean;
	};

	let {
		data,
		title,
		subtitle = '',
		totalMinutes,
		totalLabel = 'total'
	}: {
		data: WorkflowMinutesShare[] | JobMinutesShare[];
		title: string;
		subtitle?: string;
		totalMinutes: number;
		totalLabel?: string;
	} = $props();

	// Helper to get display name with fallback
	function getDisplayName(d: WorkflowMinutesShare | JobMinutesShare): string {
		if ('jobName' in d) return d.jobName;

		// For workflows, check if name looks like a numeric ID
		const name = d.workflowName;
		const isNumericId = /^Workflow\s+\d+$/.test(name);

		if (isNumericId && d.workflowPath) {
			// Extract filename from path
			const filename = d.workflowPath.split('/').pop();
			if (filename) return filename;
		}

		// Fallback if numeric ID but no path, or if name is empty
		if (isNumericId || !name) {
			if (d.workflowPath) {
				const filename = d.workflowPath.split('/').pop();
				if (filename) return filename;
			}
			return 'Unknown Workflow';
		}

		return name;
	}

	// Normalise union type to a common shape
	const segments = $derived<Segment[]>(
		(data as Array<WorkflowMinutesShare | JobMinutesShare>).map((d, i) => ({
			key: buildMinutesSegmentKey(d, i),
			name: getDisplayName(d),
			minutes: d.minutes,
			billableMinutes: d.billableMinutes,
			percentage: d.percentage,
			runnerType: 'runnerType' in d ? d.runnerType : undefined,
			runnerDetected: 'runnerDetected' in d ? d.runnerDetected : undefined
		}))
	);

	const percentages = $derived(sharePercentages(segments.map((segment) => segment.minutes)));
	// Count how many workflow segments have confirmed runner detection
	const detectedCount = $derived(segments.filter((s) => s.runnerDetected === true).length);
	const workflowSegmentCount = $derived(
		segments.filter((s) => s.runnerDetected !== undefined).length
	);

	function runnerLabel(rt: RunnerType, detected: boolean): string {
		if (!detected) return 'unknown';
		switch (rt) {
			case 'ubuntu':
				return 'Linux x64';
			case 'ubuntu-slim':
				return 'Linux slim';
			case 'ubuntu-arm':
				return 'Linux ARM64';
			case 'windows':
				return 'Windows x64';
			case 'windows-arm':
				return 'Windows ARM64';
			case 'macos':
				return 'macOS';
			case 'macos-large':
				return 'macOS large';
			case 'macos-xlarge':
				return 'macOS xlarge';
			case 'self-hosted':
				return 'self-hosted';
			case 'mixed':
				return 'mixed';
			default:
				return 'unknown';
		}
	}

	function runnerBadgeClass(rt: RunnerType, detected: boolean): string {
		if (!detected) return 'bg-sky-100/50 text-sky-600/70 dark:bg-sky-900/20 dark:text-sky-400/60';
		switch (rt) {
			case 'ubuntu':
				return 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300';
			case 'windows':
				return 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300';
			case 'macos':
				return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300';
			case 'mixed':
				return 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300';
			default:
				return 'bg-sky-100/50 text-sky-600/70 dark:bg-sky-900/20 dark:text-sky-400/60';
		}
	}

	// Single-hue indigo ramp — segments are distinguished by lightness, not hue,
	// keeping the donut on-brand with the rest of the restrained palette.
	const COLORS = [
		'#332CAA',
		'#4F46E5',
		'#6C64EA',
		'#8985EF',
		'#A6A3F3',
		'#C3C1F8',
		'#DDDBFB',
		'#EDECFD'
	];

	// SVG donut parameters
	const CX = 80;
	const CY = 80;
	const R = 60;
	const STROKE_WIDTH = 24;
	const CIRCUMFERENCE = 2 * Math.PI * R;
	const GAP = 2; // gap between segments in degrees

	type DonutSegment = {
		key: string;
		name: string;
		minutes: number;
		billableMinutes: number;
		percentage: number;
		color: string;
		dashArray: string;
		dashOffset: number;
		runnerType?: RunnerType;
		runnerDetected?: boolean;
	};

	const donutSegments = $derived(buildDonutSegments(segments));

	function buildDonutSegments(segs: Segment[]): DonutSegment[] {
		if (segs.length === 0) return [];
		const total = segs.reduce((sum, s) => sum + s.minutes, 0);
		if (total === 0) return [];

		const result: DonutSegment[] = [];
		let cumulativeDegrees = 0;

		for (let i = 0; i < segs.length; i++) {
			const seg = segs[i];
			const pct = seg.minutes / total;
			const degrees = pct * 360;
			const arcLength = pct * CIRCUMFERENCE - (GAP / 360) * CIRCUMFERENCE;
			const offset = -(cumulativeDegrees / 360) * CIRCUMFERENCE;

			result.push({
				key: seg.key,
				name: seg.name,
				minutes: seg.minutes,
				billableMinutes: seg.billableMinutes,
				percentage: percentages[i],
				color: COLORS[i % COLORS.length],
				dashArray: `${Math.max(arcLength, 0)} ${CIRCUMFERENCE}`,
				dashOffset: offset,
				runnerType: seg.runnerType,
				runnerDetected: seg.runnerDetected
			});

			cumulativeDegrees += degrees;
		}
		return result;
	}

	// Tooltip state
	let hoveredIndex = $state<number | null>(null);
	let tooltipX = $state(0);
	let tooltipY = $state(0);

	function onSegmentEnter(index: number, e: MouseEvent) {
		hoveredIndex = index;
		tooltipX = e.offsetX + 12;
		tooltipY = e.offsetY - 8;
	}

	function onSegmentMove(e: MouseEvent) {
		tooltipX = e.offsetX + 12;
		tooltipY = e.offsetY - 8;
	}

	function onSegmentLeave() {
		hoveredIndex = null;
	}

	const activeSegment = $derived(hoveredIndex !== null ? donutSegments[hoveredIndex] : null);
</script>

<div class="bg-card border-border space-y-4 rounded-xl border p-5">
	<div>
		<h2 class="text-foreground text-sm font-semibold">{title}</h2>
		{#if subtitle}
			<p class="text-muted-foreground mt-0.5 text-xs">{subtitle}</p>
		{/if}
	</div>

	{#if segments.length === 0 || totalMinutes === 0}
		<div class="text-muted-foreground flex h-40 items-center justify-center text-sm">
			No data available
		</div>
	{:else}
		<div class="flex flex-col items-center gap-6 sm:flex-row sm:items-start">
			<!-- SVG donut -->
			<div class="relative flex-shrink-0" style="width: 160px; height: 160px;">
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<svg
					viewBox="0 0 160 160"
					width="160"
					height="160"
					role="img"
					aria-label={`${title}: ${formatMinutes(totalMinutes)} ${totalLabel}. All ${donutSegments.length} contributors and their shares are listed below.`}
					onmousemove={onSegmentMove}
					onmouseleave={onSegmentLeave}
				>
					<!-- Background ring -->
					<circle
						cx={CX}
						cy={CY}
						r={R}
						fill="none"
						stroke="currentColor"
						stroke-width={STROKE_WIDTH}
						class="text-muted/40"
					/>
					<!-- Segments -->
					{#each donutSegments as seg, i (seg.key)}
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<circle
							cx={CX}
							cy={CY}
							r={R}
							fill="none"
							stroke={seg.color}
							stroke-width={hoveredIndex === i ? STROKE_WIDTH + 3 : STROKE_WIDTH}
							stroke-dasharray={seg.dashArray}
							stroke-dashoffset={seg.dashOffset}
							stroke-linecap="butt"
							transform="rotate(-90, {CX}, {CY})"
							style="cursor: pointer;"
							onmouseenter={(e) => onSegmentEnter(i, e)}
						/>
					{/each}
					<text
						x={CX}
						y={CY - 8}
						text-anchor="middle"
						dominant-baseline="middle"
						class="fill-foreground"
						style="font-size: 14px; font-weight: 600;"
					>
						{formatMinutes(totalMinutes)}
					</text>
					<text
						x={CX}
						y={CY + 10}
						text-anchor="middle"
						dominant-baseline="middle"
						class="fill-muted-foreground"
						style="font-size: 10px;"
					>
						{totalLabel}
					</text>
				</svg>

				<!-- Tooltip -->
				{#if activeSegment}
					<div
						class="border-border bg-popover text-popover-foreground pointer-events-none absolute z-10 rounded-md border px-2.5 py-1.5 text-xs shadow-md"
						style="left: {tooltipX}px; top: {tooltipY}px; max-width: 180px;"
					>
						<p class="truncate font-medium">{activeSegment.name}</p>
						{#if activeSegment.runnerType !== undefined}
							<p class="text-muted-foreground">
								{runnerLabel(activeSegment.runnerType, activeSegment.runnerDetected ?? false)}
							</p>
						{/if}
						<p class="text-muted-foreground">
							{formatMinutes(activeSegment.minutes)} raw · {activeSegment.percentage}%
						</p>
					</div>
				{/if}
			</div>

			<!-- Legend -->
			<div class="w-full min-w-0 flex-1 space-y-2.5 py-1">
				{#each donutSegments as seg, i (seg.key)}
					<button
						type="button"
						class="focus-visible:ring-ring flex min-h-11 w-full min-w-0 items-start gap-2 rounded p-1 text-left text-xs focus-visible:ring-2"
						aria-pressed={hoveredIndex === i}
						onclick={() => (hoveredIndex = hoveredIndex === i ? null : i)}
					>
						<span
							class="mt-0.5 size-2.5 flex-shrink-0 rounded-full"
							style="background-color: {seg.color};"
						></span>
						<div class="min-w-0 flex-1">
							<div class="flex min-w-0 flex-wrap items-center gap-1.5">
								<p class="text-foreground min-w-0 leading-tight font-medium break-all">
									{seg.name}
								</p>
								{#if seg.runnerType !== undefined}
									<span
										class="inline-flex shrink-0 items-center rounded px-1 py-0.5 text-[10px] leading-none font-medium {runnerBadgeClass(
											seg.runnerType,
											seg.runnerDetected ?? false
										)}"
									>
										{runnerLabel(seg.runnerType, seg.runnerDetected ?? false)}
									</span>
								{/if}
							</div>
							<p class="text-muted-foreground leading-tight tabular-nums">
								{formatMinutes(seg.minutes)} raw
							</p>
						</div>
						<span class="text-muted-foreground flex-shrink-0 text-[10px] tabular-nums">
							{seg.percentage}%
						</span>
					</button>
				{/each}
			</div>
		</div>

		{#if activeSegment}<p class="text-foreground text-xs break-words" aria-live="polite">
				{activeSegment.name} · {formatMinutes(activeSegment.minutes)} raw · {activeSegment.percentage}%
				of listed raw minutes
			</p>{/if}
		<details class="text-muted-foreground text-xs">
			<summary class="cursor-pointer py-2"
				>Contributor data · shares of listed raw minutes (100%)</summary
			>
			<div class="max-h-80 overflow-auto">
				<table class="w-full text-left">
					<caption class="sr-only">All contributors and their raw minutes</caption><thead
						><tr
							><th class="p-2">Contributor</th><th class="p-2">Raw minutes</th><th class="p-2"
								>Share</th
							></tr
						></thead
					><tbody
						>{#each donutSegments as seg (seg.key)}<tr
								><td class="p-2 break-all">{seg.name}</td><td class="p-2 whitespace-nowrap"
									>{formatMinutes(seg.minutes)}</td
								><td class="p-2">{seg.percentage}%</td></tr
							>{/each}</tbody
					>
				</table>
			</div>
		</details>
		<!-- Runner detection note -->
		<p class="text-muted-foreground border-border border-t pt-3 text-xs">
			{#if workflowSegmentCount > 0}
				{#if detectedCount === workflowSegmentCount}
					Runner types detected from workflow files. Open the Build Minutes cost estimate for rates.
				{:else if detectedCount === 0}
					Could not detect runner types. Unknown runners are excluded from cost estimates.
				{:else}
					Runner detected for {detectedCount}/{workflowSegmentCount} workflows. Unknown runners are excluded
					from cost estimates.
				{/if}
			{:else}
				Runner labels come from the sampled jobs used by this chart.
			{/if}
		</p>
	{/if}
</div>
