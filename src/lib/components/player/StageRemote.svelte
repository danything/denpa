<script lang="ts">
  import type { PlayerControls } from "./controls.svelte.js";
  import Remote from "./Remote.svelte";

  /**
   * データ放送のリモコンを映像の上に重ねる (ライブと観る画面で同じ)。右の列の見えない形 (`asideShown`) だけで使う。
   * 操作バーと一緒に出て、一緒に消える。
   *
   * **映像の小窓がある側の上の角に置く。** 文字とメニューは小窓の外に出るので、隠すのを主に映像にする。
   * 小窓が無い (映像が枠いっぱいで、文書が右や下に重ねる) ときは左上
   */
  interface Props {
    press: (code: number) => void;
    controls: PlayerControls;
    /** 映像の小窓がある側 (`DataBroadcast` の `windowSide`)。小窓が無ければ null */
    windowSide: "left" | "right" | null;
  }
  const { press, controls, windowSide }: Props = $props();

  let side = $state<"left" | "right">("left");
  /**
   * 置く側を決め終えたか。**出ている間は動かさない** (ページが替わって小窓が移っても、押そうとしたボタンが逃げない)。
   * 開いた直後は小窓の場所がまだ分からないので、分かるか、1 つ押すまでは待つ
   */
  let settled = false;
  $effect.pre(() => {
    if (!controls.shown) settled = false;
    else if (!settled) {
      side = windowSide ?? "left";
      settled = windowSide !== null;
    }
  });
</script>

<div
  class={["over", side, { away: !controls.shown }]}
  data-theme="dark"
  data-side={side}
  data-testid="stage-remote"
>
  <Remote
    press={(code) => {
      settled = true;
      press(code);
      // 止まったままのマウスで続けて押しても消えないように (`wake` は動いたときだけ延ばす)
      controls.stir();
    }}
  />
</div>

<style>
  .over {
    position: absolute;
    top: var(--dp-space-2);
    z-index: var(--dp-z-stage-controls);
    box-sizing: border-box;
    width: 13rem;
    /* 下の操作バーの上で止め、入りきらなければ中をスクロールする (右端の縦の列と同じ所まで。`ControlBar`) */
    max-height: calc(100% - max(0px, var(--stage-bar, 0px) - 0.5rem) - 0.5rem);
    overflow-y: auto;
    padding: var(--dp-space-2);
    border-radius: var(--dp-radius-lg);
    background: var(--dp-video-menu);
    box-shadow: var(--dp-video-shadow);
    color: var(--dp-on-video);
    transition: opacity var(--dp-duration-enter) var(--dp-ease);
  }
  .left {
    left: var(--dp-space-2);
  }
  /* 右端の縦の列 (右の余白 8px・48px の丸・間の 8px) のすぐ左 */
  .right {
    right: 4rem;
  }
  .away {
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--dp-duration-exit) var(--dp-ease-exit);
  }
  .over > :global(.remote) {
    margin-bottom: 0;
  }
  /* 低い枠 (横にしたスマホなど) では、操作バーのボタンと同じ 40px に縮めて間も詰める */
  :global([data-compact]) > .over {
    width: 10rem;
  }
  :global([data-compact]) > .over > :global(.remote) {
    --remote-key: 2.5rem;
    gap: var(--dp-space-2);
  }
  @media (prefers-reduced-transparency: reduce) {
    .over {
      background: var(--dp-video-panel);
    }
  }
</style>
