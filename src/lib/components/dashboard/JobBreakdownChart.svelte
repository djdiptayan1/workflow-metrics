<script lang="ts">
	import type { JobBreakdown } from '$lib/types/metrics';
	import { formatDuration } from '$lib/utils';
	import { keyWithIndex } from './list-keys';

	let { jobs }: { jobs: JobBreakdown[] } = $props();

	const sorted = $derived([...jobs].sort((a, b) => b.avgDurationMs - a.avgDurationMs));
	const maxDuration = $derived(sorted.reduce((max, job) => Math.max(max, job.maxDurationMs), 1));
</script>

<div class="bg-card border-border space-y-4 rounded-xl border p-5">
	<h2 class="text-foreground text-sm font-semibold">Job Breakdown</h2>
	<p class="text-muted-foreground -mt-2 text-xs">
		Sampled completed runs; each job's actual sample count is shown below.
	</p>

	{#if sorted.length === 0}
		<div class="text-muted-foreground flex h-32 items-center justify-center text-sm">
			No job data available
		</div>
	{:else}
		<div class="space-y-3">
			{#each sorted as job, i (keyWithIndex('job', job.jobName, i))}
				<div class="space-y-1">
					<div class="flex flex-wrap items-center justify-between gap-1 text-xs">
						<span class="text-foreground min-w-0 font-medium break-all" title={job.jobName}>
							{job.jobName}
						</span>
						<span class="text-muted-foreground ml-2 flex-shrink-0">
							{formatDuration(job.avgDurationMs)} avg · {job.samples} samples
						</span>
					</div>
					<!-- Stacked bar: min/avg/max -->
					<div class="bg-muted relative h-2 overflow-hidden rounded-full">
						<!-- Max bar (background) -->
						<div
							class="bg-primary/20 absolute inset-y-0 left-0 rounded-full"
							style="width: {(job.maxDurationMs / maxDuration) * 100}%"
						></div>
						<!-- Avg bar -->
						<div
							class="bg-primary absolute inset-y-0 left-0 rounded-full"
							style="width: {(job.avgDurationMs / maxDuration) * 100}%"
						></div>
					</div>
					<div class="text-muted-foreground flex justify-between text-xs">
						<span>min: {formatDuration(job.minDurationMs)}</span>
						<span>max: {formatDuration(job.maxDurationMs)}</span>
					</div>
				</div>
			{/each}
		</div>
		<details class="text-muted-foreground text-xs">
			<summary class="cursor-pointer py-2">Job duration data ({sorted.length} jobs)</summary>
			<div class="max-h-80 overflow-auto">
				<table class="w-full text-left">
					<caption class="sr-only">Sampled job durations ranked by average duration</caption><thead
						><tr
							><th class="p-2">Job</th><th class="p-2">Average</th><th class="p-2">Minimum</th><th
								class="p-2">Maximum</th
							><th class="p-2">Samples</th></tr
						></thead
					><tbody
						>{#each sorted as job, index (keyWithIndex('table-job', job.jobName, index))}<tr
								><td class="p-2 break-all">{job.jobName}</td><td class="p-2 whitespace-nowrap"
									>{formatDuration(job.avgDurationMs)}</td
								><td class="p-2 whitespace-nowrap">{formatDuration(job.minDurationMs)}</td><td
									class="p-2 whitespace-nowrap">{formatDuration(job.maxDurationMs)}</td
								><td class="p-2">{job.samples}</td></tr
							>{/each}</tbody
					>
				</table>
			</div>
		</details>
	{/if}
</div>
