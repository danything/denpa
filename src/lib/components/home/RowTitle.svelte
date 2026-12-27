<script lang="ts">
  /**
   * 行の 1 段目: 時刻 (まとめて表示では放送日時) と番組名 (行の入口)。予約・録画・録り逃しで同じ形。状態は 3 段目 (`RowActivity`)。
   *
   * `fresh` はまだ観ていない録画 (`unwatched`)。番組名の先頭に小さな点を置く。
   * バッジ (「NEW」など) にしないのは、番組名に入っている [新] と紛れるのと、
   * 番組名の行には何も足さないため。
   *
   * **行のどこを押しても、その行でいちばんやりたいことをする。** 入口は番組名で、押せる範囲を
   * `::after` で行いっぱいに広げる (`.row-open`)。
   *
   * 録画なら**観る画面へ** (`/watch/<id>`) のリンク (`<a>`)。一覧を開くのは観るためなので、
   * そこを 1 回で通す。中身を読みたいときは行の中の「詳細」から。予約・録り逃し・観られない録画は
   * 詳細を開くボタン。リンクは SvelteKit が文書を読み込み直さずに遷移するので、
   * **押したことで得た許可 (user activation) が切れない**。観る画面は開いた時点で再生と全画面を
   * 始めるので (`watch/[id]`)、`location.href` で飛ぶと「押したのに何も起きない」になる。
   *
   * 行を丸ごとボタンにはしない (中の「詳細」「削除」が入れ子になり、中クリックで別のタブにも開けない)。
   * 行の中のボタンとルール名のリンクは広げた範囲より上に置く (`.row-actions` など)
   */
  import { time } from "#lib/format.js";

  let {
    start,
    end,
    aired = null,
    state,
    name,
    testid,
    open,
    fresh = false,
  }: {
    /** 先頭に置く放送の時刻 (`21:30〜22:00`。狭い画面は始まりだけ) */
    start: number;
    end: number;
    /** 時刻の代わりに出す放送日時 (まとめて表示)。null なら時刻 */
    aired?: string | null;
    /** ふつうの状態 (予約済み・視聴可能)。画面には出さず、読み上げにだけ渡す。ほかの状態は 3 段目 */
    state?: string | undefined;
    name: string;
    /** 読み上げの状態 (`state`) に付ける目印 */
    testid?: string;
    open: string | (() => void);
    fresh?: boolean;
  } = $props();
</script>

<!-- 番組名が長ければ番組名だけを「…」で切る -->
<div class="title-line">
  <span class="t-time num"
    >{#if aired !== null}{aired}{:else}{time(start)}<span class="t-end"
        >〜{time(end)}</span
      >{/if}</span
  >
  {#if typeof open === "string"}
    <!-- 行いっぱいが押せる範囲なので、先読みは押したときだけ (一覧の上でマウスを動かすだけで何本も読み込まない) -->
    <a
      class="row-name row-open broadcast"
      href={open}
      data-sveltekit-preload-data="tap"
      data-testid="row-open"
    >
      {#if fresh}
        <span
          class="fresh-dot"
          role="img"
          aria-label="未視聴"
          data-testid="recording-unwatched"
        ></span>
      {/if}
      {name}
    </a>
  {:else}
    <button
      type="button"
      class="row-name row-open broadcast"
      onclick={open}
      data-testid="row-open"
    >
      {name}
    </button>
  {/if}
  {#if state !== undefined}
    <span class="visually-hidden" data-testid={testid}>{state}</span>
  {/if}
</div>
