<script lang="ts">
  import ChevronRight from "~icons/lucide/chevron-right";

  /**
   * **番組の見出し** (まとめて表示)。押すと開く・閉じる。本物の button なので、Tab で辿れて Enter / Space で開く。
   * 同じ番組の録画と予約は 1 つの見出し (`#lib/grouping.ts`)。録画があれば「いま」の行の上、予約だけなら下に立つ。
   * 数は側ごとに「録画 5・予約 3」(録画の側には録り逃しと終わった予約も入る)、日付は「最新 …」「次 …」の両方を出す
   */
  import Icon from "#lib/components/player/Icon.svelte";
  import { airedAt } from "#lib/format.js";
  import type { SeriesGroup } from "#lib/grouping.js";

  import { home, type Item } from "./context";
  import Poster from "./Poster.svelte";

  let {
    group,
    zone,
    open,
  }: { group: SeriesGroup<Item>; zone: "future" | "past"; open: boolean } =
    $props();
  const ctx = home();

  const posterRec = $derived(
    group.items.findLast(
      (item) =>
        item.kind === "rec" &&
        item.rec.library_path !== null &&
        item.rec.deleted_at === null,
    ),
  );
  const fresh = $derived(
    group.items.filter((item) => item.kind === "rec" && ctx.unwatched(item.rec))
      .length,
  );
  /** 録画の側の最新の回と、次の予約 (どちらも無ければ undefined) */
  const latest = $derived(
    group.past > 0 ? group.items[group.past - 1] : undefined,
  );
  const next = $derived(group.items[group.past]);
  const count = $derived(
    [
      group.past > 0 ? `録画 ${group.past}` : null,
      group.items.length > group.past
        ? `予約 ${group.items.length - group.past}`
        : null,
    ]
      .filter((part) => part !== null)
      .join("・"),
  );
  const dates = $derived(
    [
      latest === undefined ? null : `最新 ${airedAt(latest.at, ctx.clock)}`,
      next === undefined ? null : `次 ${airedAt(next.at, ctx.clock)}`,
    ]
      .filter((part) => part !== null)
      .join("・"),
  );
</script>

<button
  type="button"
  class="group-head item"
  aria-expanded={open}
  onclick={() => ctx.toggleGroup(group.group)}
  data-testid="recording-group"
  data-zone={zone}
  data-group={group.group}
  data-group-rows={group.items.map((item) => item.key).join(" ")}
>
  <span class={["group-chevron", { open }]} aria-hidden="true">
    <Icon icon={ChevronRight} size="size-4" />
  </span>
  <span class="t-thumb" aria-hidden="true">
    {#if posterRec?.kind === "rec"}
      <Poster id={posterRec.rec.id} />
    {/if}
  </span>
  <span class="row-body">
    <span class="title-line">
      <span class="tiny muted num nowrap" data-testid="recording-group-count"
        >{count}</span
      >
      {#if fresh > 0}
        <span class="group-unwatched tiny">
          <span class="fresh-dot" aria-hidden="true"></span>未視聴 {fresh}
        </span>
      {/if}
      <span class="row-name broadcast" data-testid="recording-group-name"
        >{group.name}</span
      >
    </span>
    <span class="row-meta num" data-testid="recording-group-dates">{dates}</span
    >
  </span>
</button>
<!--
  開いた番組の先頭に「ルールを作る」。見出しは開閉のボタンなので中には入れられない (押せる場所が入れ子になる)。
  元は録画ならいちばん新しい録画、予約なら次の回の番組
-->
{#if open}
  {const recSource = $derived(
    group.items.findLast((item) => item.kind === "rec"),
  )}
  {const href = $derived(
    recSource?.kind === "rec"
      ? ctx.ruleFrom("recording", recSource.rec.id)
      : next?.kind === "res"
        ? ctx.ruleFrom("program", next.res.program_id)
        : null,
  )}
  {#if href !== null}
    <div class="group-tools">
      <a class="button small secondary outline" {href} data-testid="group-rule"
        >ルールを作る</a
      >
    </div>
  {/if}
{/if}
