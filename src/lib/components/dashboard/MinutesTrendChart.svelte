<script lang="ts">
	import type { MinutesDataPoint } from '$lib/types/metrics';
	import { formatMinutes } from '$lib/utils';

	let {
		data,
		title = 'Minutes Consumed',
		subtitle = ''
	}: { data: MinutesDataPoint[]; title?: string; subtitle?: string } = $props();
	const maxMinutes = $derived(data.reduce((max, point) => Math.max(max, point.minutes), 1));
	const totalMinutes = $derived(data.reduce((sum, point) => sum + point.minutes, 0));
	let selected = $state(0);
	let tableOpen = $state(false);
	const active = $derived(data[Math.min(selected, data.length - 1)]);
	function formatDate(date: string) {
		return new Date(`${date}T00:00:00`).toLocaleDateString('en-US', {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		});
	}
</script>

<div class="bg-card border-border space-y-4 rounded-xl border p-5">
	<div class="flex flex-wrap items-start justify-between gap-2">
		<div>
			<h2 class="text-foreground text-sm font-semibold">{title}</h2>
			{#if subtitle}<p class="text-muted-foreground mt-0.5 text-xs">{subtitle}</p>{/if}
		</div>
		<span class="text-muted-foreground text-xs tabular-nums"
			>{formatMinutes(totalMinutes)} total</span
		>
	</div>
	{#if data.length === 0}
		<p class="text-muted-foreground py-12 text-center text-sm">No data available</p>
	{:else}
		<svg
			viewBox="0 0 600 160"
			class="block min-h-32 w-full"
			role="img"
			aria-label={`${title}: ${formatMinutes(totalMinutes)} across ${data.length} days, no sampling. Inspect exact values below.`}
		>
			{#each data as point, index (point.date)}<rect
					x={(index * 600) / data.length}
					y={128 - (point.minutes / maxMinutes) * 120}
					width={Math.max(600 / data.length - 1, 0.5)}
					height={(point.minutes / maxMinutes) * 120}
					fill="var(--color-primary)"
					opacity={selected === index ? 1 : 0.65}
					><title>{formatDate(point.date)}: {formatMinutes(point.minutes)}</title></rect
				>{/each}
			<text x="0" y="154" class="fill-muted-foreground" font-size="11"
				>{formatDate(data[0].date)}</text
			><text x="600" y="154" text-anchor="end" class="fill-muted-foreground" font-size="11"
				>{formatDate(data[data.length - 1].date)}</text
			>
		</svg>
		<label class="text-muted-foreground block space-y-2 text-xs"
			>Inspect day (arrow keys or touch)<input
				type="range"
				min="0"
				max={data.length - 1}
				step="1"
				bind:value={selected}
				class="accent-primary block min-h-8 w-full"
				aria-valuetext={active
					? `${formatDate(active.date)}: ${formatMinutes(active.minutes)}`
					: ''}
			/></label
		>
		{#if active}<p class="text-foreground text-xs" aria-live="polite">
				{formatDate(active.date)} · {formatMinutes(active.minutes)}
			</p>{/if}
		<details bind:open={tableOpen} class="text-muted-foreground text-xs">
			<summary class="cursor-pointer py-2">Daily minutes ({data.length} days, no sampling)</summary
			>{#if tableOpen}<div class="max-h-80 overflow-auto">
					<table class="w-full text-left">
						<caption class="sr-only">Daily raw build minutes</caption><thead
							><tr><th class="p-2">Date</th><th class="p-2">Raw minutes</th></tr></thead
						><tbody
							>{#each data as point (point.date)}<tr
									><td class="p-2">{formatDate(point.date)}</td><td class="p-2"
										>{formatMinutes(point.minutes)}</td
									></tr
								>{/each}</tbody
						>
					</table>
				</div>{/if}
		</details>
	{/if}
</div>
