<script lang="ts">
	import type { WorkflowMetrics } from '$lib/types/metrics';
	import { formatDuration } from '$lib/utils';

	let {
		metrics,
		owner,
		repo
	}: {
		metrics: WorkflowMetrics[];
		owner: string;
		repo: string;
	} = $props();

	const sorted = $derived(
		[...metrics].filter((m) => m.totalRuns > 0).sort((a, b) => b.avgDurationMs - a.avgDurationMs)
	);
	const maxDuration = $derived(
		sorted.reduce((max, metric) => Math.max(max, metric.avgDurationMs), 1)
	);
</script>

<div class="bg-card border-border space-y-4 rounded-xl border p-5">
	<h2 class="text-foreground text-sm font-semibold">Avg Duration by Workflow</h2>

	{#if sorted.length === 0}
		<div class="text-muted-foreground flex h-32 items-center justify-center text-sm">
			No workflow data available
		</div>
	{:else}
		<div class="space-y-3">
			{#each sorted as m (m.workflowId)}
				<div class="space-y-1">
					<div class="flex items-center justify-between text-xs">
						<a
							href={`/dashboard/workflow/${m.workflowId}?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}`}
							class="text-foreground hover:text-primary min-w-0 font-medium break-all transition-colors hover:underline"
							title={m.workflowName}
						>
							{m.workflowName}
						</a>
						<span class="text-muted-foreground ml-2 flex-shrink-0">
							{m.metricPopulation?.durationSamples === 0 ? 'N/A' : formatDuration(m.avgDurationMs)}
						</span>
					</div>
					<div class="bg-muted h-2 overflow-hidden rounded-full">
						<div
							class="bg-primary h-full rounded-full transition-all"
							style="width: {(m.avgDurationMs / maxDuration) * 100}%"
						></div>
					</div>
				</div>
			{/each}
		</div>
		<details class="text-muted-foreground text-xs">
			<summary class="cursor-pointer py-2"
				>Workflow duration data ({sorted.length} workflows)</summary
			>
			<div class="max-h-80 overflow-auto">
				<table class="w-full text-left">
					<caption class="sr-only">Average workflow durations ranked longest first</caption><thead
						><tr
							><th class="p-2">Workflow</th><th class="p-2">Average duration</th><th class="p-2"
								>Runs</th
							></tr
						></thead
					><tbody
						>{#each sorted as metric (metric.workflowId)}<tr
								><td class="p-2 break-all">{metric.workflowName}</td><td
									class="p-2 whitespace-nowrap"
									>{metric.metricPopulation?.durationSamples === 0
										? 'N/A'
										: formatDuration(metric.avgDurationMs)}</td
								><td class="p-2">{metric.totalRuns}</td></tr
							>{/each}</tbody
					>
				</table>
			</div>
		</details>
	{/if}
</div>
