<script lang="ts">
  /**
   * **一覧の下の細い 1 行** (サイドバーの無いスマホの形だけ。下のタブのすぐ上に浮かぶ)。絞り込みのチップ (件数付き。1 回押せば絞れる。
   * 横に流せる) と、見てほしいこと (競合・失敗・録り逃し・CM の判定) のうち件数のあるものを注意の色のチップで。
   * 右の「⋯」に状態 (保存先・エンコード・空き。押せない先頭) と表示の切り替え。
   * 広い形では同じものをサイドバー (`HomeAside`) に置き、この行は出さない
   */
  import Ellipsis from "~icons/lucide/ellipsis";
  import TriangleAlert from "~icons/lucide/triangle-alert";

  import Menu from "#lib/components/Menu.svelte";
  import Icon from "#lib/components/player/Icon.svelte";
  import { FILTERS, shownAttention } from "#lib/timeline.js";

  import type { HomeControls } from "./context";
  import HomeState from "./HomeState.svelte";
  import ViewList from "./ViewList.svelte";

  let {
    filter,
    setFilter,
    counts,
    capacity,
    storage,
    encoding,
    ...view
  }: HomeControls = $props();

  let viewOpen = $state(false);
  /** 見てほしいことのチップ (`shownAttention`) */
  const attention = $derived(shownAttention(counts, filter));
</script>

<div class="t-toolbar dock" data-testid="timeline-toolbar">
  <div class="chips scroll" role="group" aria-label="絞り込み">
    {#each FILTERS as f (f.id)}
      <button
        type="button"
        class="chip pick-line"
        aria-pressed={filter === f.id}
        onclick={() => setFilter(f.id)}
        data-testid="filter-chip"
        data-filter={f.id}
      >
        {f.label}<span class="num" data-testid="filter-count"
          >{counts[f.id]}</span
        >
      </button>
    {/each}
    {#each attention as f (f.id)}
      <!-- 見てほしいこと。押すとそれで絞り、もう一度押すと「すべて」に戻る -->
      <button
        type="button"
        class="chip pick-line warn"
        aria-pressed={filter === f.id}
        onclick={() => setFilter(filter === f.id ? "all" : f.id)}
        data-testid="filter-chip"
        data-filter={f.id}
      >
        <Icon icon={TriangleAlert} size="size-4" />{f.label}<span
          class="num"
          data-testid="filter-count">{counts[f.id]}</span
        >
      </button>
    {/each}
  </div>

  <!-- この行は下のタブのすぐ上にあるので、メニューは上に開く -->
  <Menu
    bind:open={viewOpen}
    side="top"
    align="end"
    class="view-menu"
    testid="view-menu"
  >
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="ghost icon t-more"
        title="状態と表示の切り替え"
        data-on={view.grouped ||
        view.reversed ||
        view.showDeleted ||
        view.showFinished
          ? ""
          : undefined}
        data-testid="view-toggle"
      >
        <Icon icon={Ellipsis} size="size-5" /><span class="visually-hidden"
          >状態と表示の切り替え</span
        >
      </button>
    {/snippet}
    <!-- 状態は押せない先頭 (サイドバーの無い幅でも読めるように) -->
    {#if encoding.length > 0 || capacity !== null || storage !== null}
      <div class="menu-head">
        <HomeState {encoding} {capacity} {storage} where="menu" />
      </div>
    {/if}
    <ViewList {...view} done={() => (viewOpen = false)} />
  </Menu>
</div>
