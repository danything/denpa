<script lang="ts">
  import TriangleAlert from "~icons/lucide/triangle-alert";

  import type { DayMark } from "#lib/calendar.js";
  /**
   * **右のサイドバー** (広い形だけ。`#lib/phone-form.ts`)。ウィンドウの端まで寄せ、一覧とは別にスクロールする (線では分けない。地も一覧と同じ)。
   * 並びは `app.css` のサイドバーの部品 (太字の見出し・線の無い行・選んでいる行は左の縦線と主の色の太字)。
   * この形では操作の 1 行 (`TimelineBar`) は出さず、一覧はいちばん上から始まる。上から
   *
   * 1. カレンダー … 月の升目。行のある日を押すとその日の見出しへ。日ごとに並べているときだけ (`HomeCalendar`)
   * 2. 状態 … 保存先 (繋がらないときだけ)・エンコード・空き (どれも無ければ出さない)。次の録画は「いま」の行に出す
   * 3. 絞り込み … すべて・録画中・未視聴 (件数付き)。続けて競合・失敗・録り逃し・CM の判定を、件数があるものだけ注意の色とアイコンで
   * 4. 表示 … まとめて表示・新しい順で表示・完了した予約も表示・削除済みも表示 (スイッチ)、ファイルと照合 (→)。いちばん下
   *
   * よく使うものほど上。カレンダーや状態が出ないときも、残りはこの順のまま
   *
   * 中身はホームが読んだものから作る (問い合わせは足さない)。指を乗せたときだけ出るものは置かない
   */
  import Icon from "#lib/components/player/Icon.svelte";
  import { FILTERS, shownAttention } from "#lib/timeline.js";

  import type { HomeControls } from "./context";
  import HomeCalendar from "./HomeCalendar.svelte";
  import HomeState from "./HomeState.svelte";
  import ViewList from "./ViewList.svelte";

  let {
    filter,
    setFilter,
    counts,
    capacity,
    storage,
    encoding,
    calendar,
    ...view
  }: HomeControls & {
    /** カレンダーに渡すもの (`HomeCalendar`) */
    calendar: {
      marks: Map<number, DayMark>;
      today: number;
      pinned: number | null;
      onpick: (day: number) => void;
    };
  } = $props();

  const attention = $derived(shownAttention(counts, filter));
</script>

<aside
  class="t-side side-panel side-column"
  aria-label="絞り込みと表示"
  data-testid="sidebar"
>
  {#if !view.grouped}
    <HomeCalendar {...calendar} />
  {/if}

  {#if encoding.length > 0 || capacity !== null || storage !== null}
    <h2 class="side-label">状態</h2>
    <HomeState {encoding} {capacity} {storage} where="side" />
  {/if}

  <h2 class="side-label">絞り込み</h2>
  <div class="side-list" role="group" aria-label="絞り込み">
    {#each FILTERS as f (f.id)}
      <button
        type="button"
        class="side-item"
        aria-pressed={filter === f.id}
        onclick={() => setFilter(f.id)}
        data-testid="filter"
        data-filter={f.id}
      >
        <span>{f.label}</span>
        <span class="side-sub num" data-testid="filter-count"
          >{counts[f.id]}</span
        >
      </button>
    {/each}
    <!-- 手を止めてほしいもの。件数があるものだけ。押すとそれで絞り、もう一度押すと「すべて」に戻る -->
    {#each attention as f (f.id)}
      <button
        type="button"
        class="side-item a-warn"
        aria-pressed={filter === f.id}
        onclick={() => setFilter(filter === f.id ? "all" : f.id)}
        data-testid="attention-item"
        data-filter={f.id}
      >
        <span class="a-warn-label"
          ><Icon icon={TriangleAlert} size="size-4" />{f.label}</span
        >
        <span class="side-sub num" data-testid="filter-count"
          >{counts[f.id]}</span
        >
      </button>
    {/each}
  </div>

  <h2 class="side-label">表示</h2>
  <div class="side-list" role="group" aria-label="表示の切り替え">
    <ViewList {...view} variant="list" />
  </div>
</aside>
