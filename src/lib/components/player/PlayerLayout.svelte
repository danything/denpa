<script lang="ts" module>
  /**
   * 横にしたスマホ (下の説明)。**下の `@media` と同じ条件**。CSS には変数で渡せないので、
   * 変えるときは両方 (画面側で「いま映像が画面いっぱいの形か」を知りたいときに使う)
   */
  export const PHONE_LANDSCAPE =
    "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)";
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";

  import { TABLETOP } from "#lib/phone-form.js";

  /**
   * 3 画面の外枠。映像が左、読むものが右 (1000px から二段組。狭い画面は映像を端から端まで出し、読むものをその下に積む)。
   * 周りの余白と横幅の上限は外の `<main>` が持つ。横にしたスマホ (`PHONE_LANDSCAPE`) は高さが足りないので、
   * 下のタブを隠して映像を画面の高さいっぱいにし、右の列は映像の下でスクロールする (マウスの PC はウィンドウを低くしてもそのまま)。
   * テーブルトップ (`TABLETOP`) では映像を上の段、右の列を下の段に置く (下の style)
   */
  let {
    testid,
    children,
    aside,
  }: { testid?: string; children: Snippet; aside: Snippet } = $props();

  /**
   * テーブルトップの下の段は舞台の中 (いつも黒い地。映像の色の反射 `FoldReflection` を敷く)。
   * 右の列はテーマにかかわらず暗いテーマの色で描く (`data-theme`。`app.css` の色はそれに従う)
   */
  const tabletop = new MediaQuery(TABLETOP);
</script>

<div class="layout" data-testid={testid} data-player-layout>
  <!-- **映像を先に書く。** 縦積みになったときに上へ来るのはこちら -->
  <section class="main">
    {@render children()}
  </section>
  <div
    class="side"
    data-player-side
    data-theme={tabletop.current ? "dark" : undefined}
  >
    {@render aside()}
  </div>
</div>

<style>
  /* 右の列の入れ物は箱を持たない (列は `.layout` の子として並ぶ)。テーブルトップでテーマを切り替えるためだけにある */
  .side {
    display: contents;
  }
  .layout {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-4);
  }
  .main {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
  }
  @media (min-width: 1000px) {
    /* 映像の周りの余白は詰める (ほかの画面の 1.5rem → 1rem) */
    :global(body main:has([data-player-layout])) {
      --dp-gutter: 1rem;
    }
    .layout {
      height: 100%;
      min-height: 0;
      flex-direction: row;
      /* 映像と右の列の間は空けない (列の中身の余白だけで分ける) */
      gap: 0;
    }
    /* 映像は上に寄せる (真ん中より見出しのすぐ下から始まるほうが目で追いやすい。#1022) */
    .main {
      min-height: 0;
    }
    /*
     * 右の列はウィンドウの右端に付けたサイドバー (線も面の色も付けない)。`<main>` の余白の外へ上・右・下にはみ出し、
     * スクロールバーをウィンドウの右端に出す。中身の余白は映像の周りと同じ (`--dp-side-pad`)、上は映像の上と同じ値
     * (`--dp-side-top`)。幅は固定で、二段組にした直後 (1023px まで) は細く 256px、1024px から 320px。
     * 1000px では映像に 728px 残る (1000 − 左の余白 16px − 256px。右の余白は列が使う)。
     * E2E (20・22・25 の `expectSideFrame` / `expectSideAligned`) で見る
     */
    .side > :global(aside) {
      --dp-side-pad: var(--dp-gutter, 1rem);
      --dp-side-top: var(--dp-page-top, 0px);
      width: 16rem;
      min-height: 0;
      flex-shrink: 0;
      margin: calc(-1 * var(--dp-page-top, 1rem))
        calc(-1 * var(--dp-gutter, 1.5rem)) calc(-1 * var(--dp-gutter, 1.5rem))
        0;
    }
  }
  @media (min-width: 1024px) {
    .side > :global(aside) {
      width: 20rem;
    }
  }
  /*
   * 横にしたスマホ (上の説明)。`--dp-gutter` は `<main>` の余白 (`Shell.svelte`)。
   * そのぶん外へはみ出して、映像を画面の端まで出す。条件は上の `PHONE_LANDSCAPE` と同じ
   */
  @media (orientation: landscape) and (max-height: 500px) and (pointer: coarse) {
    /*
     * 横にしたスマホはスマホの形 (`#lib/phone-form.ts`) なので、ヘッダーは出ず下のタブが出る。映像の下端に重なるので隠し、
     * 下の余白 (`--dp-tabbar`) も外す。ほかの画面へは縦に戻して移る (ヘッダーを隠していた頃と同じ)
     */
    :global(body:has([data-player-layout]) .tabbar) {
      display: none;
    }
    :global(html:has([data-player-layout])) {
      --dp-tabbar: 0px;
    }
    /* ヘッダーは出ないので、ヘッダーのぶんの先頭の空き (`Shell.svelte` の `.shell.fill`) も外す */
    :global(body:has([data-player-layout]) .shell.fill) {
      padding-top: 0;
    }
    .layout {
      flex-direction: column;
      gap: var(--dp-space-4);
      height: calc(100% + var(--dp-page-top, 1rem) + var(--dp-gutter, 1rem));
      margin: calc(-1 * var(--dp-page-top, 1rem))
        calc(-1 * var(--dp-gutter, 1rem)) calc(-1 * var(--dp-gutter, 1rem));
      overflow-y: auto;
    }
    .main {
      flex: none;
      height: 100dvh;
      /* 映像の形の枠 (`PlayerStage`) の左右は黒。テーマの地を映像の横に出さない */
      background: var(--dp-video);
    }
    .side > :global(aside) {
      --dp-side-pad: initial;
      width: auto;
      margin: 0 var(--dp-gutter, 1rem) var(--dp-gutter, 1rem);
    }
  }
  /*
   * **縦長の画面で縦に積むとき (1000px 未満の縦向き) は、映像を画面の上に留める。** スクロールするとその下にある右の列 (局の一覧・番組の中身) だけが
   * 映像の裏へ流れ、映像を観ながら一覧から選べる (#2754)。留めるのは映像の枠 (`PlayerStage` の `.stage` の `position: sticky`)。
   * 枠が留まる範囲を外枠 (`.layout`) 全体にするため、`.main` は箱を持たない (中身は `.layout` の子として並ぶ。間は同じ `gap`)。
   * `.main` ごと留めると、中にあるアンビエントモードの光 (`AmbientGlow`。映像の下に敷く) も留まり、右の列の上に重なる。
   * 横長の画面は映像の高さがウィンドウの半分を超えて一覧が見えなくなるので、今までどおりページごとスクロールする。テーブルトップは下で箱に戻す
   */
  @media (max-width: 999.98px) and (orientation: portrait) {
    .main {
      display: contents;
    }
  }
  /*
   * **テーブルトップ** (`#lib/phone-form.ts` の `TABLETOP`。条件は同じ)。上の段は映像だけ、下の段は右の列。折り目 (と蝶番の隙間) には何も置かない。
   * 段の境目は `env(viewport-segment-*)` (対応していないブラウザには当たらないので、`env()` の代わりの値は形だけ)。
   * 上下の段はどちらも低いので、操作はスマホの形 (`<html data-phone>`) で下に寄せる。上のヘッダーは出さず、下のタブを下の段の下端に浮かべる
   * (`Shell.svelte`)。
   * `<main>` をウィンドウいっぱいに固定し、上の段は黒い地 (映像の形の枠 `PlayerStage` は段の幅と高さに収める。左右か上下の黒はこの地)、
   * 下の段は黒い地 (舞台の中。テーマで変えない) に映像の色の反射 (`FoldReflection`) を敷き、その上に右の列を重ねる。
   * ウィンドウはスクロールしない。右の列は中でスクロールする。E2E 55 で見る
   */
  @media (device-posture: folded) and (vertical-viewport-segments: 2) {
    /* スマホの形の本文の余白 (`Shell.svelte`。下のタブのぶん) より強く当てる (`#main`)。下のタブのぶんは下の `.layout` が空ける */
    :global(main#main:has([data-player-layout])) {
      position: fixed;
      inset: 0;
      padding: 0;
    }
    .layout {
      display: grid;
      grid-template-rows: env(viewport-segment-bottom 0 0, 50%) minmax(0, 1fr);
      grid-template-columns: minmax(0, 1fr);
      gap: calc(
          env(viewport-segment-top 0 1, 50%) -
            env(viewport-segment-bottom 0 0, 50%)
        )
        0;
      height: 100%;
      margin: 0;
      overflow: visible;
      /* 下のタブ (ライブ) の裏に列の終わりを隠さない */
      padding-bottom: var(--dp-tabbar, 0px);
    }
    /* 下の段の黒い地。位置を持たせ、文書の順で反射と右の列より前に描く */
    .layout::before {
      content: "";
      position: fixed;
      top: env(viewport-segment-top 0 1, 50%);
      right: 0;
      bottom: 0;
      left: 0;
      background: var(--dp-video);
    }
    /* 上の段は余白を持たない。上の安全域 (全画面・ホーム画面から開いたときのステータスバー) だけ避ける */
    .main {
      /* 縦長のテーブルトップでも上の段の箱にする (上の縦長の画面の指定を打ち消す) */
      display: flex;
      min-height: 0;
      height: auto;
      padding: env(safe-area-inset-top, 0px) 0 0;
      background: var(--dp-video);
    }
    .side > :global(aside) {
      --dp-side-pad: var(--dp-gutter, 1rem);
      --dp-side-top: var(--dp-gutter, 1rem);
      /* 反射より上に描く */
      position: relative;
      width: auto;
      min-height: 0;
      margin: 0;
      color: var(--dp-fg);
    }
  }
</style>
