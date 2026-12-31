<script lang="ts">
  /**
   * 映像に重ねる操作バー (3 画面で同じ)。端から濃くなる影の上に置き、しばらく触らなければ消える (`shown`。消えている
   * 間は押せない)。下端 (既定) は観ながら使うもの、右端 (`side`) は観る流れの外のもの (閉じる・録画・データ放送・切り抜き・実況に書く・削除)。
   *
   * - 右端は縦に積み、丸は 48px (狭い枠では下の列と同じ 40px)。車のタブレットで映像の右の縁をなぞる指がいちばん届き、全画面から出ずに
   *   押せる (横一行・40px にしたら窮屈で押しにくく、戻した)
   * - 情報の欄 (時刻・局名・番組名) はボタンの行の空きに二段で入れる (`InfoBlock`)。幅ゼロから伸ばし、縮むのは
   *   番組名だけ (中身の幅で並べると長い名前で操作バーが二段に折れた)
   * - 狭い枠 (`data-compact`。`PlayerStage`) では余白も削る
   * - **影とボタンは別の段に置き、間に実況のコメントと字幕を通す。** 枠の中の重なりは
   *   映像 (データ放送を含む) → 影 → 実況 (`JikkyoLayer`) → 字幕・幕 → ボタン (`app.css` の `--dp-z-stage-*`)。
   *   影とボタンを 1 つの段にしていた頃は、右端の列の所でコメントが影に潜り、暗く欠けて見えた。
   *   そのため外の箱 (`.bar`) には段 (`z-index`) も透明度も付けない。どちらかを付けると箱が 1 つの段にまとまり、
   *   影 (`::before`) をコメントの下へ置けなくなる。出し入れの透明度は影と中身 (`.items`) にそれぞれ掛ける
   */
  let {
    shown = true,
    side = false,
    testid,
    children,
  }: {
    shown?: boolean;
    side?: boolean;
    testid?: string;
    children: import("svelte").Snippet;
  } = $props();
</script>

<div
  class={["bar", { side, bottom: !side, away: !shown }]}
  data-testid={testid}
  data-shown={shown}
  data-stage-bar={side ? undefined : ""}
>
  <div class="items" data-bar-items>{@render children()}</div>
</div>

<style>
  /* 外の箱は段も透明度も持たない (上の説明)。影 (`::before`) と中身 (`.items`) がそれぞれ舞台の重なりに入る */
  .bar {
    position: absolute;
    color: var(--dp-on-video);
  }
  /* 出てくるときは `--dp-duration-enter`、消えるときは `--dp-duration-exit` (docs/design.md の「動き」。開く・閉じると同じ時間と曲線) */
  .bar::before {
    content: "";
    position: absolute;
    z-index: var(--dp-z-stage-shade);
    pointer-events: none;
    transition: opacity var(--dp-duration-enter) var(--dp-ease);
  }
  .items {
    position: relative;
    z-index: var(--dp-z-stage-controls);
    transition: opacity var(--dp-duration-enter) var(--dp-ease);
  }
  .bar.away {
    pointer-events: none;
  }
  .bar.away::before,
  .bar.away > .items {
    opacity: 0;
    transition: opacity var(--dp-duration-exit) var(--dp-ease-exit);
  }
  .side {
    top: 0;
    right: 0;
    /*
     * 下の操作バーの中身の上で止める (`PlayerStage` の `--stage-bar`)。全画面のボタンと再生位置のバーに重ねない。
     * 下の余白 (8px) は操作バーとの間に要らないので、そのぶん下げる
     */
    bottom: max(0px, var(--stage-bar, 0px) - 0.5rem);
    pointer-events: none;
  }
  .side > .items {
    box-sizing: border-box;
    height: 100%;
    display: flex;
    /*
     * 縦に積む (車のタブレットで指が届く右の縁。上の説明)。横一行に直さない。
     * 入りきらない低い枠 (スマホの縦) では、残りを左へもう 1 列に並べる (丸は縮めない)
     */
    flex-direction: column;
    flex-wrap: wrap-reverse;
    align-content: flex-start;
    align-items: center;
    /* 丸どうしは 8px 空ける (指で隣を押さない) */
    gap: var(--dp-space-2);
    /* 角に寄せる (上と右の空きは 8px)。丸が角から離れて浮いて見えないように */
    padding: calc(var(--dp-space-2) + var(--stage-safe-top, 0px))
      calc(var(--dp-space-2) + var(--stage-safe-right, 0px)) var(--dp-space-2)
      var(--dp-space-2);
  }
  .side .items > :global(*) {
    pointer-events: auto;
  }
  .side.away .items > :global(*) {
    pointer-events: none;
  }
  /*
   * 影は下端と右端の両方に敷く (ボタンは塗らない。docs/design.md)。右は舞台の高さいっぱいに縁から流す。
   * ボタンの所だけに敷くと四角い影が貼り付いて見えた。影は押せず、押せるのは中のボタンだけ
   */
  .side::before {
    /* 列は操作バーの上で止まるが、影は舞台の下の端まで流す */
    inset: 0 0 calc(-1 * var(--stage-bar, 0px)) auto;
    width: 7.5rem;
    background: linear-gradient(
      to left,
      color-mix(in srgb, var(--dp-video) 62%, transparent),
      transparent
    );
  }

  .bottom {
    left: 0;
    right: 0;
    bottom: 0;
    --bar-inset: var(--dp-space-3);
    /* 全画面では端の安全域のぶん内側へ (`PlayerStage` の `data-filled`。ほかでは 0) */
    padding: 2.5rem calc(var(--bar-inset) + var(--stage-safe-right, 0px))
      calc(var(--bar-inset) + var(--stage-safe-bottom, 0px))
      calc(var(--bar-inset) + var(--stage-safe-left, 0px));
  }
  /* 下の影は箱 (上の余白ごと) いっぱい */
  .bottom::before {
    inset: 0;
    background: linear-gradient(
      to top,
      color-mix(in srgb, var(--dp-video) 82%, transparent),
      color-mix(in srgb, var(--dp-video) 55%, transparent) 55%,
      transparent
    );
  }
  /*
   * 透かしを減らす設定では、影を濃くする (中のボタンの所はほとんど透けない)。まったく透かさない面にすると、
   * 操作バーが出ている間だけ映像の右端と下端が四角く欠けて見えるので、端へ向かって消えていくのは残す
   */
  @media (prefers-reduced-transparency: reduce) {
    .bottom::before {
      background: linear-gradient(
        to top,
        color-mix(in srgb, var(--dp-video-panel) 95%, transparent),
        color-mix(in srgb, var(--dp-video-panel) 85%, transparent) 60%,
        transparent
      );
    }
    .side::before {
      background: linear-gradient(
        to left,
        color-mix(in srgb, var(--dp-video-panel) 95%, transparent),
        color-mix(in srgb, var(--dp-video-panel) 85%, transparent) 50%,
        transparent
      );
    }
  }
  :global(.stage[data-compact]) .bottom {
    --bar-inset: 0.375rem;
    padding-top: var(--dp-space-4);
  }
</style>
