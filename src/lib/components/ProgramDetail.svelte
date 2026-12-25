<script lang="ts">
  import "@sveti/blades/components/modal";
  import { onMount, type Snippet } from "svelte";

  import ProgramFacts from "#lib/components/ProgramFacts.svelte";
  import type { DetailNote, DropPlace, ProgramDetail } from "#lib/types.js";

  /**
   * 番組の詳細を出すモーダル。
   *
   * 番組表・ホーム (録画)・検索のどこから開いても同じ見え方にするため、ここに寄せてある。
   * 下に並べるボタンと、時刻の行に添える状態 (予約済み・放送終了など) だけは開いた場所で違うので
   * snippet で受ける (`actions`・`status`)。
   *
   * **閉じるは左下の「閉じる」** (幕を押しても Esc でも閉じる)。主のボタン (予約・再生・視聴のどれか) は右下に
   * 1 つだけ置き、ほかは控えにする。狭い画面では下から出る一枚になり、並べ方は `app.css` の `.modal-box`・`.modal-foot`。
   *
   * 中身は `ProgramFacts` が持つ (観る画面・ライブ・追っかけが枠なしで同じものを右の `FactsAside` に置くため)。
   */
  let {
    program,
    onclose,
    notes = [],
    cmNote = null,
    fps = null,
    drops = null,
    actions,
    status,
  }: {
    program: ProgramDetail;
    onclose: () => void;
    notes?: DetailNote[];
    cmNote?: string | null;
    /** エンコードしたもののコマ数。録画から開いたときだけ入る (ProgramFacts へ素通し) */
    fps?: number | null;
    /** ドロップ。録画から開いたときだけ入る (ProgramFacts へ素通し) */
    drops?: { label: string; places: DropPlace[] } | null;
    actions?: Snippet | undefined;
    /** 時刻の行の末尾に添える状態のバッジ (予約済み・放送終了。`ProgramFacts`)。ボタンの並びには混ぜない */
    status?: Snippet | undefined;
  } = $props();

  let box: HTMLDivElement | undefined = $state();
  /** 下に重ねたボタンの並びの高さ。中身の最後の行がその上まで上がってくるよう、下に同じだけ空ける */
  let actionsHeight = $state(0);
  /** 番組名の見出しの id。箱の名前にする (読み上げは開いたときに番組名を言う) */
  const titleId = $props.id();

  let dialog: HTMLDialogElement | undefined = $state();

  /**
   * **開いたら `showModal()` でダイアログにし、箱へ焦点を移す。閉じたら開く前の場所へ戻す。**
   * ほかのダイアログ (`LogoZoom`・`DriveNotice`) と同じく、後ろのページは押せず、Tab も外へ出ない。
   * 開閉は渡す側が持っている (出すときだけ `{#if}` で描く) ので、外れるときに戻す。
   * 戻す先が消えていれば (行が読み直しで作り直されたなど) 戻さない
   */
  onMount(() => {
    const before =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (dialog !== undefined && !dialog.open) dialog.showModal();
    box?.focus({ preventScroll: true });
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  });
</script>

<!--
  **高さは `%` で採る** (`app.css` で `html` に高さを与えてある)。
  `vh` はアドレスバーが引っ込んだときの高さ、`dvh` も端末 (PWA) によって合わない。
  外枠は `position: fixed` なので、その `100%` は**そのページが縦に動かずに
  出せる高さ**そのものになる。上下に少し余白を置いて、中身はその中でスクロールさせる。

  Esc はブラウザが `cancel` で知らせる。ダイアログは自分では閉じず、渡す側に外させる。
  箱の中で開いたメニュー (「その他…」) があれば、Esc は `Menu` が受けて `preventDefault` するので、そのメニューだけが閉じて `cancel` は来ない
-->
<dialog
  bind:this={dialog}
  class="detail-modal"
  aria-labelledby={titleId}
  data-testid="program-detail"
  oncancel={(e) => {
    e.preventDefault();
    onclose();
  }}
>
  <button
    type="button"
    class="modal-backdrop detail-backdrop"
    onclick={onclose}
    aria-label="閉じる"
    tabindex="-1"
  ></button>
  <!--
    **スクロールするのは中身だけ。** ボタンは箱の下端に重ねたまま出しておく
    (説明が長くても開いた時点で見える。FactsAside と同じ考え方)。並びの地は塗らず、
    中身はボタンの間と後ろに透けて見える。
    続きがあるときは、ボタンの手前で中身を薄く消していく (下の CSS)
  -->
  <div bind:this={box} class="detail-box modal-box" tabindex="-1">
    <!--
      フェードの長さ (`animation-duration`) は要素に直に書く。時間で動くものではない (スクロールした量で濃さが
      決まるだけ) が、動きを減らす設定で Pico の層が `!important` で 1ms に縮める。層の中の `!important` には
      層の外の規則では勝てず、要素に直に書いたものだけが勝つ
    -->
    <div
      class="detail-body"
      style:--detail-bottom={`calc(${actionsHeight}px + 2 * var(--dp-space-5))`}
      style:animation-duration|important="auto"
    >
      <ProgramFacts
        {program}
        {notes}
        {cmNote}
        {fps}
        {drops}
        {status}
        {titleId}
      />
    </div>

    <!--
      ほかのダイアログと同じ下の段 (`app.css` の `.modal-foot`)。「閉じる」と、開いた画面が渡す並び (`.modal-actions`) を分けて置く。
      狭い画面で並びが上の段へ折り返しても、「閉じる」は下の段の左端に残る
    -->
    <div class="modal-foot detail-actions" bind:offsetHeight={actionsHeight}>
      <button
        type="button"
        class="secondary modal-close"
        onclick={onclose}
        data-testid="detail-close">閉じる</button
      >
      {#if actions}
        <div class="modal-actions">
          {@render actions()}
        </div>
      {/if}
    </div>
  </div>
</dialog>

<style>
  /*
   * 幕は下の `.detail-backdrop` が塗るので、`<dialog>` の地 (`app.css`・Pico) と `::backdrop` は塗らない。
   * 開く動きも幕と箱が持つので、`<dialog>` の動き (`app.css`) は止める
   */
  .detail-modal {
    position: fixed;
    inset: 0;
    z-index: var(--dp-z-modal);
    /* grid だと箱の max-height: 100% が行の高さ (auto) に対して解決されて効かず、低い画面ではみ出した。flex なら外枠の高さに効く */
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    max-width: none;
    height: 100%;
    max-height: none;
    margin: 0;
    padding: 0;
    overflow: hidden;
    border: 0;
    background: none;
    transition: none;
  }
  .detail-modal::backdrop {
    background: none;
  }
  /* 形はほかのダイアログと同じ (`app.css` の `.modal-backdrop`)。こちらは幕の色も持つ */
  .detail-backdrop {
    background: var(--dp-backdrop);
    transition: opacity var(--dp-duration-enter) var(--dp-ease);
  }
  /*
   * **出るときは、幕は透明から、箱は少し縮んだ姿から** (メニュー・ダイアログと同じ。`app.css`)。
   *
   * 箱の見た目 (面・角丸・影・幅) は `app.css` の `.modal-box` (ダイアログと同じ)。ここは中身をスクロールする並べ方だけ。
   * **スクロールするのは箱いっぱいの中身** (余白は中身の側で取り、スクロールバーは箱の右端に出す)。ボタンの並びは上に重ねる
   */
  .detail-box {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    padding: 0;
    transition:
      opacity var(--dp-duration-enter) var(--dp-ease),
      transform var(--dp-duration-enter) var(--dp-ease-spring);
  }
  @starting-style {
    .detail-backdrop {
      opacity: 0;
    }
    .detail-box {
      opacity: 0;
      transform: translateY(0.5rem) scale(0.95);
    }
  }
  /*
   * **続きがあるときだけ、ボタンの手前で中身を薄く消していく** (フェード)。字がボタンの後ろを
   * そのまま通ると、ボタンも字も読みにくい。マスクは箱 (スクロールする枠) に掛かるので、中身をスクロールしても
   * 消える位置はボタンの手前のまま。濃さ (`--detail-fade`) はスクロールした量で決め、いちばん下まで
   * 読んだら消える (最後の行がはっきり見える)。スクロールできないほど短い中身では掛からない
   * (スクロールの物差しが無いので `--detail-fade` は初めの 0 のまま)。スクロール連動のアニメーションが
   * 無いブラウザでは、アニメーションがすぐ終わって 0 になり、フェードの無い形になる
   */
  .detail-body {
    min-height: 0;
    flex: 1 1 0%;
    overflow-y: auto;
    /* 端までスクロールしても後ろのページへ続けてスクロールしない (スマホで指でなぞったとき) */
    overscroll-behavior: contain;
    padding: var(--dp-space-5);
    /* 最後の行がボタンの並びの上まで上がりきるよう、並びの高さと上下の余白ぶん空ける */
    padding-bottom: var(--detail-bottom);
    mask-image: linear-gradient(
      to bottom,
      #000 calc(100% - var(--detail-bottom) - 1.5rem),
      rgb(0 0 0 / calc(1 - 0.85 * var(--detail-fade)))
        calc(100% - var(--detail-bottom) + 1rem)
    );
    animation: detail-fade auto linear both;
    animation-timeline: scroll(self);
  }
  @keyframes detail-fade {
    0%,
    92% {
      --detail-fade: 1;
    }
    100% {
      --detail-fade: 0;
    }
  }
  /*
   * 箱の下端に重ね、地は塗らない。ボタンの無い所は押しても中身に届く (字を選ぶ・スクロールする)。
   * 並べ方 (閉じるは左下、ほかは右に寄せて折り返す) は `app.css` の `.modal-foot`
   */
  .detail-actions {
    position: absolute;
    inset-inline: var(--dp-space-5);
    bottom: var(--dp-space-5);
    margin: 0;
    pointer-events: none;
  }
  .detail-actions .modal-close,
  .detail-actions .modal-actions > :global(*) {
    pointer-events: auto;
  }
  /* 送れなかった理由 (開いた画面が並びに置く `.notice`) は 1 行まるごと使う */
  .detail-actions .modal-actions > :global(.notice) {
    flex-basis: 100%;
    margin: 0;
  }
  /* 狭い画面では下から出る一枚 (箱の形は `app.css` の `.modal-box`) */
  @media (max-width: 639.98px) {
    .detail-modal {
      align-items: flex-end;
    }
    @starting-style {
      .detail-box {
        transform: translateY(2rem);
      }
    }
  }
</style>
