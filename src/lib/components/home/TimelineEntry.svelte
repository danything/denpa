<script lang="ts">
  /** 時間軸に描く 1 つ (`#lib/timeline.ts` の `TimelineLine`): 見出し・番組の見出し・番組の中にある「いま」の境目・行 */
  import NowMark from "#lib/components/NowMark.svelte";
  import { time } from "#lib/format.js";
  import type { TimelineLine } from "#lib/timeline.js";

  import { home, type Item } from "./context";
  import GroupHead from "./GroupHead.svelte";
  import TimelineHeading from "./TimelineHeading.svelte";
  import TimelineRow from "./TimelineRow.svelte";

  let { entry }: { entry: TimelineLine<Item> } = $props();
  const ctx = home();
</script>

{#if entry.kind === "day" || entry.kind === "side" || entry.kind === "now"}
  <TimelineHeading {entry} />
{:else if entry.kind === "head"}
  <GroupHead group={entry.group} zone={entry.zone} open={entry.open} />
{:else if entry.kind === "split"}
  <!--
    開いた番組の中にある「いま」の境目。上が録れた回、下がこれからの予約。「いま」の行と同じ赤い点と赤い時刻で、中の行と同じだけ下げる。
    見出しにはしない (読み上げの見出し移動は「いま」の行へ)
  -->
  <NowMark class="group-now" time={time(ctx.now)} data-testid="group-now" />
{:else}
  <TimelineRow item={entry.item} nested={entry.nested} />
{/if}
