<script lang="ts">
  import type { Snippet } from "svelte";
  import ArrowLeft from "~icons/lucide/arrow-left";

  /**
   * 右の「番組の中身」の列。**観る・追っかけ・ライブ (詳細を開いた間) で同じ枠。**
   *
   * モーダルにしない。映像の上に被さると観ながら読めない。中身が長ければ
   * **ここだけがスクロールされる** (`overflow-y: auto`)。戻る (`back`) はスクロールされる中身の外、
   * 番組名の上に置いて、いつでも見えるようにする。
   *
   * 幅と高さ・広い画面でのサイドバーの形 (ウィンドウの右端に付け、線も面の色も付けない) は 3 画面共通で、
   * [PlayerLayout.svelte](PlayerLayout.svelte) が持つ。高さは画面の残りぜんぶで、映像の高さには揃えない。
   * 中の余白はサイドバーのとき `--dp-side-pad` (スクロールする箱は列の幅いっぱい)。
   */
  let {
    testid,
    top,
    back,
    children,
  }: {
    testid?: string;
    /** 枠の上に置くもの (データ放送のリモコンなど)。枠の外なのでスクロールされない */
    top?: Snippet;
    /**
     * 列の左上に置く戻る (ライブの「← 局の一覧」)。番組名のすぐ上で、スクロールされない。
     * 下に貼り付けていた頃は、中身が短いと空いた列の下の端にボタンだけが浮いて見えた
     */
    back?: { label: string; onclick: () => void; testid?: string };
    children: Snippet;
  } = $props();
</script>

<aside class="facts">
  {#if top}<div class="top">{@render top()}</div>{/if}
  {#if back}
    <div class="back-row">
      <button
        type="button"
        class="ghost small back"
        aria-label="{back.label}へ戻る"
        onclick={back.onclick}
        data-testid={back.testid}
      >
        <ArrowLeft aria-hidden="true" />{back.label}
      </button>
    </div>
  {/if}
  <div class="box">
    <div class="body" data-testid={testid}>
      {@render children()}
    </div>
  </div>
</aside>

<style>
  .facts {
    display: flex;
    flex-direction: column;
  }
  /*
   * **列の最初のものの上は `--dp-side-top`** (サイドバーのとき `PlayerLayout` が映像の上と同じ値を入れる)。
   * 映像の上端と、列で最初に置くものの上端を、同じ 1 つの値でそろえる
   */
  .top {
    padding: var(--dp-side-top, var(--dp-side-pad, 0)) var(--dp-side-pad, 0) 0;
  }
  /*
   * 中身が無ければ場所も取らない (データ放送を出していない間のリモコン・出していないコメントの一覧)。
   * `:empty` で見ないのは、出し分けるものが 2 つ並ぶと間に空白の字が残るため
   */
  .top:not(:has(:global(*))) {
    display: none;
  }
  /*
   * 戻るは字とアイコンだけの小さなボタン。
   * 矢印の先頭を、下にある番組名の字の先頭にそろえる (ボタンの左の余白ぶん外へ出す)
   */
  .back-row {
    flex-shrink: 0;
    padding: var(--dp-side-top, var(--dp-side-pad, 0.25rem))
      var(--dp-side-pad, 0.5rem) 0;
  }
  /*
   * 上に置くもの (リモコン・コメントの一覧) は、自分の下に次のものとの間 (`--dp-space-4`) を持っている。
   * ここでも足すと、番組の中身のときだけ間が倍の 32px になった (局の一覧のときと同じ 16px にする)
   */
  .top:has(:global(*)) + .back-row {
    padding-top: 0;
  }
  .back {
    margin: 0 0 0 calc(-1 * var(--dp-space-2));
    padding-inline: var(--dp-space-2) var(--dp-space-3);
  }
  .back :global(svg) {
    width: 1.125rem;
    height: 1.125rem;
  }
  /*
   * カードにしない。高さは画面の残りぜんぶで映像とは揃わないので、枠があると
   * 映像の下端とずれた枠の下端が目立った。地の上に文字だけを置く
   */
  .box {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  .body {
    min-height: 0;
    flex: 1;
    overflow-y: auto;
    padding: var(--dp-side-top, var(--dp-side-pad, 0.25rem))
      var(--dp-side-pad, 0.5rem) var(--dp-space-4);
  }
  /* 上に戻るがあるときは、その下は列の中の余白。リモコン・コメントの一覧の下の間は、それぞれが持つ (上の `.back-row`) */
  .back-row + .box .body {
    padding-top: var(--dp-space-2);
  }
  .top:has(:global(*)) + .box .body {
    padding-top: 0;
  }
</style>
