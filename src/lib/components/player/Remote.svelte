<script lang="ts">
  import "@sveti/blades/components/accordion";
  import ArrowDown from "~icons/lucide/arrow-down";
  import ArrowLeft from "~icons/lucide/arrow-left";
  import ArrowRight from "~icons/lucide/arrow-right";
  import ArrowUp from "~icons/lucide/arrow-up";

  import Icon from "./Icon.svelte";

  /**
   * 指で押すリモコン。データ放送を出している間だけ右の列に出す (キーボードは `DataBroadcast` の `key` が受ける)。
   * 右の列の見えない全画面と横にしたスマホでは、映像の上に重ねる (`StageRemote`)。「消す」は置かない (画面の d で消せる)
   */

  interface Props {
    /** 押されたキーを BML へ渡す。`AribKeyCode` の番号 */
    press: (code: number) => void;
  }

  const { press }: Props = $props();

  /*
   * `AribKeyCode` (`src/lib/bml/engine.ts` の `KEY`) と同じ値。番号で書くのは、値として import すると
   * データ放送を出す前からエンジン全体を読み込むため
   */
  /** d (DataButton)。`DataBroadcast` の DATA_BUTTON と同じ */
  const DATA = 20;
  const UP = 1;
  const DOWN = 2;
  const LEFT = 3;
  const RIGHT = 4;
  const ENTER = 18;
  const BACK = 19;
  const BLUE = 21;
  const RED = 22;
  const GREEN = 23;
  const YELLOW = 24;

  /** 色ボタン (実機のリモコンと同じ並び)。放送が名指しする色なので、テーマの色に寄せずじかに塗る */
  const COLORS = [
    { code: BLUE, name: "青", paint: "#2563eb", ink: "#fff" },
    { code: RED, name: "赤", paint: "#dc2626", ink: "#fff" },
    { code: GREEN, name: "緑", paint: "#16a34a", ink: "#fff" },
    { code: YELLOW, name: "黄", paint: "#facc15", ink: "#000" },
  ];

  /**
   * 数字。**並びは実機のリモコンと同じ** (1〜9・0・10・11)。
   * `bml/engine.ts` の `KEY` は `digit0` が 5 で、そこから数の順に並んでいる
   */
  const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "10", "11"];
  const digit = (name: string): number => 5 + Number(name);
</script>

<!-- 指で押せる大きさに (十字と決定は正方形で大きめ) -->
<div class="remote" data-testid="live-remote">
  <div class="colors">
    {#each COLORS as color (color.code)}
      <button
        type="button"
        class="color"
        style="--paint: {color.paint}; --ink: {color.ink}"
        onclick={() => press(color.code)}
        data-testid="live-remote-{color.code}"
      >
        {color.name}
      </button>
    {/each}
  </div>

  <!-- 十字と決定。**真ん中が決定**で、実機と同じ形 -->
  <div class="pad">
    <div></div>
    <button
      type="button"
      class="secondary key"
      onclick={() => press(UP)}
      aria-label="上"><Icon icon={ArrowUp} size="size-5" /></button
    >
    <div></div>
    <button
      type="button"
      class="secondary key"
      onclick={() => press(LEFT)}
      aria-label="左"><Icon icon={ArrowLeft} size="size-5" /></button
    >
    <button type="button" class="key enter" onclick={() => press(ENTER)}
      >決定</button
    >
    <button
      type="button"
      class="secondary key"
      onclick={() => press(RIGHT)}
      aria-label="右"><Icon icon={ArrowRight} size="size-5" /></button
    >
    <div></div>
    <button
      type="button"
      class="secondary key"
      onclick={() => press(DOWN)}
      aria-label="下"><Icon icon={ArrowDown} size="size-5" /></button
    >
    <div></div>
  </div>

  <div class="row">
    <button
      type="button"
      class="secondary small grow"
      onclick={() => press(BACK)}
    >
      戻る
    </button>
    <!-- d は放送に渡す (DataButtonPressed)。待機ページからメニューを開くのはこれ -->
    <button type="button" class="secondary small" onclick={() => press(DATA)}>
      d
    </button>
  </div>

  <!-- **畳んでおく。** 使う放送のほうが少ない (投票や郵便番号の入力) -->
  <details class="digits small">
    <summary>数字</summary>
    <div class="digit-grid">
      {#each DIGITS as name (name)}
        <button
          type="button"
          class="secondary small"
          onclick={() => press(digit(name))}
          data-testid="live-remote-digit-{name}"
        >
          {name}
        </button>
      {/each}
    </div>
  </details>
</div>

<style>
  .remote {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-3);
    flex-shrink: 0;
    /* カードにしない。ほかのサイドバーと同じく地も枠も影も付けず、局の一覧とは余白で分ける (`app.css` の `.side-panel`) */
    margin-bottom: var(--dp-space-4);
  }
  .colors {
    display: flex;
    gap: var(--dp-space-1);
  }
  .color {
    --pico-background-color: var(--paint);
    --pico-border-color: var(--paint);
    --pico-color: var(--ink);
    flex: 1;
    /* 下の十字のキーと同じ高さ (車の中のタブレットでも指で押せる) */
    height: var(--remote-key, 3rem);
    padding: 0;
    font-size: var(--dp-text-sm);
  }
  /*
   * 指を乗せたら面を一段変える (ほかのボタンの「ごく薄い地」と同じ役目。色のキーは色そのものが意味なので、字の色を少し混ぜるだけ)。
   * `filter` は乗せるたびにボタンを描き直すので使わない
   */
  .color:is(:hover, :active) {
    --pico-background-color: color-mix(in srgb, var(--paint) 88%, var(--ink));
    --pico-border-color: color-mix(in srgb, var(--paint) 88%, var(--ink));
  }
  .pad {
    display: grid;
    grid-template-columns: repeat(3, var(--remote-key, 3rem));
    gap: var(--dp-space-1);
    margin: 0 auto;
  }
  .key {
    width: var(--remote-key, 3rem);
    height: var(--remote-key, 3rem);
    padding: 0;
    font-size: var(--dp-text-lg);
  }
  .enter {
    font-size: var(--dp-text-xs);
  }
  .row {
    display: flex;
    gap: var(--dp-space-2);
  }
  .digits summary {
    cursor: pointer;
    user-select: none;
  }
  .digit-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: var(--dp-space-1);
    margin-top: var(--dp-space-2);
  }
</style>
