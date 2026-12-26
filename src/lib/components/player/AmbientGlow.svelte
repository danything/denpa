<script lang="ts">
  import { untrack } from "svelte";

  import { setAmbientThemeColor, themeBackground } from "#lib/theme-color.js";

  import {
    changed,
    colorStep,
    edgeExtend,
    EVERY,
    farthest,
    follow,
    fromHex,
    GLANCE,
    type GlowLayout,
    glowLayout,
    glowPixels,
    reach,
    type Rect,
    region,
    type Rgb,
    strips,
    toHex,
    toneFrame,
    TOOLBAR_STEP,
    washTop,
  } from "./ambient";
  import type { Ambient } from "./ambient.svelte.js";
  import { Crossfade, GlowLoop } from "./glow-loop.svelte.js";
  import { PHONE_LANDSCAPE } from "./PlayerLayout.svelte";

  /**
   * アンビエントモード。いまのコマの色を、映像の周りの地に薄く敷く (YouTube と同じ見え方。docs/player.md)。
   * 舞台 (`PlayerStage`) が枠の置き場 (`.room`) の前に置く。オン/オフと写し方は `ambient.svelte.ts`、計算は `ambient.ts`。
   *
   * - 縦に積むときは映像の下の中身に、二段組はウィンドウ全体に敷き、枠から離れるほど薄くする (`reach`・`farthest`)。
   *   明るさを抑えてから敷くので、上の字はどちらのテーマでも 4.5:1 以上で読める (`toneFrame`・`WASH_LUMINANCE`)
   * - 色は小さな canvas で作って CSS で引き伸ばす。`filter: blur` は使わない (GPU の無い端末で重かった)
   * - 写す繰り返しと前の色からの入れ替えは、テーブルトップの反射 (`FoldReflection`) と同じ部品 (`glow-loop.svelte.ts`)。
   *   入れ替えは CSS の `opacity` の transition (下の style)
   * - 色は枠に重ならない 4 本の帯 (`.band`) にだけ描く (`strips`)。枠の後ろに敷くと映像のコマごとに合成し直す
   * - ブラウザの枠の色 (`theme-color`) もページの上端の色にする (`washTop`)
   * - 写さないときは `ambient.ts` の `plan`。映像の上には何も重ねない
   */
  let {
    ambient,
    stage,
    fullscreen,
    testid,
    shown = $bindable(false),
  }: {
    ambient: Ambient;
    /** 色が枠の外に見えているか (敷いていて、全画面でない)。舞台が実況のコメントを枠の外へも流すのに使う */
    shown?: boolean;
    /** 映像の枠 (`PlayerStage` の `.stage`) */
    stage: HTMLElement | null;
    /** 全画面か (`StageFullscreen.active`) */
    fullscreen: boolean;
    testid: string;
  } = $props();

  const BANDS = [0, 1, 2, 3];
  /** 帯ごとの 2 枚 (表と裏) */
  const SIDES = [0, 1];
  let box = $state<HTMLDivElement | null>(null);
  const bands = $state<(HTMLDivElement | null)[]>([null, null, null, null]);
  /** 帯の canvas。帯 `i` の `side` の側は `i * 2 + side` */
  const canvases = $state<(HTMLCanvasElement | null)[]>(
    Array.from({ length: BANDS.length * SIDES.length }, () => null),
  );

  let room = $state(false);
  /** 縦に積んでいるか (1000px より狭い)。色は映像の下へだけ敷く */
  let stacked = $state(false);
  let dark = $state(false);

  const loop = new GlowLoop(() => ({ ambient, room, fullscreen }), show);
  const now = $derived(loop.now);
  /** 光を出しているか。置き場はこれが変わったときだけ測り直す (写す・止めるの切り替えでは測らない) */
  const visible = $derived(now !== "off");

  /** いまの置き場。枠の大きさが変わると変わる */
  let layout: GlowLayout | null = null;
  /** 帯の canvas の入れ替え。描く 1 枚は範囲全体で、どの帯にも同じに描き、帯がその一部を切り出す */
  const fade = new Crossfade({
    box: () => box,
    canvases: (side) => canvases.filter((_, k) => k % 2 === side),
    size: () => layout,
  });
  /** いまの色 (縁を延ばした 32x18 の RGBA。時間でならしたもの)。置き場やテーマが変わったら、これから作り直す */
  let colors: Float32Array | null = null;
  /** 時間でならした色 (`follow`)。写すたびに進め、違いが大きくなったら `colors` に移す */
  let smoothed: Float32Array | null = null;
  /** 最後に写した時刻 (`performance.now`)。ならす重みを、経った時間で決める */
  let lastAt: number | null = null;

  /** ならした色から、敷く色を作って描く (`toneFrame`・`glowPixels`) */
  function compose(
    target: HTMLCanvasElement,
    colors: Float32Array,
    at: GlowLayout,
  ): void {
    const context = target.getContext("2d");
    if (context === null) return;
    const frame = Uint8ClampedArray.from(colors);
    toneFrame(frame, dark ? "dark" : "light");
    const pixels = glowPixels(frame, GLANCE.width, GLANCE.height, at);
    context.putImageData(new ImageData(pixels, at.width, at.height), 0, 0);
    // ページ上端の色を、ブラウザの枠に塗る (`washTop`)。描いたときだけ測るので、毎フレームの手間は無い
    const background = fromHex(themeBackground());
    if (background === null) return;
    const next = washTop(pixels, at.width, background, dark ? "dark" : "light");
    if (top === null || colorStep(top, next) >= TOOLBAR_STEP) top = next;
  }

  /** ページの上の端に見える色 (`washTop`)。ブラウザの枠の色にする (下の `toolbar`) */
  let top = $state<Rgb | null>(null);
  /** 色が枠の外に見えているか。消した・まだ 1 枚も写していない・全画面 (枠の外が見えない) なら false */
  const painted = $derived(now !== "off" && loop.lit && !fullscreen);
  $effect(() => {
    shown = painted;
  });
  /**
   * **ブラウザの枠の色** (`theme-color.ts`)。色を敷いている間だけ。消した・全画面 (枠が見えない)・
   * 画面を離れたときはテーマの地に戻す。変わるのは色を入れ替えたときだけ (多くて 1 秒に 5 回)
   */
  const toolbar = $derived(painted && top !== null ? toHex(top) : null);
  $effect(() => {
    setAmbientThemeColor(toolbar);
  });
  $effect(() => () => setAmbientThemeColor(null));

  /** いまの色を最後の 1 枚から作り直し、動かさずに表へ出す (置き場・テーマが変わったとき) */
  function repaint(): void {
    const at = layout;
    const last = colors;
    fade.repaint(
      at !== null && last !== null ? (layer) => compose(layer, last, at) : null,
    );
  }

  /** 写した 1 枚を次の色にして、裏に描いてから表と裏を入れ替える (動きは CSS。動かさない設定ではすぐ) */
  function show(pixels: Uint8ClampedArray): void {
    // 縁の色を延ばし (`edgeExtend`)、時間でならす (`follow`。場面が変わったらすぐ)
    const now = performance.now();
    // ならした色は、入れ替えるかどうかに関わらず毎回進める (入れ替えを見送っても、ゆっくりした変化を捨てない)
    smoothed = follow(
      smoothed,
      edgeExtend(pixels),
      lastAt === null ? EVERY : now - lastAt,
    );
    lastAt = now;
    // 最後に入れ替えた色との違いが小さければ入れ替えない (`ambient.ts` の `changed`)
    if (colors !== null && !changed(colors, smoothed)) return;
    const next = Float32Array.from(smoothed);
    colors = next;
    const at = layout;
    if (at === null) return;
    fade.next((layer) => compose(layer, next, at));
  }

  $effect(() => {
    const twoColumns = matchMedia("(min-width: 1000px)");
    const phone = matchMedia(PHONE_LANDSCAPE);
    const check = () => {
      room = !phone.matches;
      stacked = !twoColumns.matches;
      dark = document.documentElement.dataset["theme"] === "dark";
    };
    check();
    // テーマは設定の「この端末」と端末の設定で変わる (`theme.svelte.ts` が `<html data-theme>` を書き換える)
    const theme = new MutationObserver(check);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    for (const media of [twoColumns, phone])
      media.addEventListener("change", check);
    return () => {
      theme.disconnect();
      for (const media of [twoColumns, phone])
        media.removeEventListener("change", check);
    };
  });

  /** 色を敷いている間、右の列を色の上に描かせる (`<html data-ambient>`。下の style) */
  $effect(() => {
    if (now === "off" || !loop.lit) return;
    const root = document.documentElement;
    root.dataset["ambient"] = "";
    return () => {
      delete root.dataset["ambient"];
    };
  });

  /** 消したら光も捨てる。次にオンにしたときに古い色が出ないように */
  $effect(() => {
    if (now !== "off") return;
    colors = null;
    smoothed = null;
    lastAt = null;
    top = null;
    fade.repaint(null);
  });

  /** テーマが変わったら、最後の 1 枚から塗り直す (色の濃くし方が違う) */
  $effect(() => {
    void dark;
    untrack(() => {
      if (colors !== null && layout !== null) repaint();
    });
  });

  /**
   * **範囲と帯の置き場を、枠に合わせて決める。** 枠・`<main>`・右の列の大きさが変わったとき、
   * 右の列が入れ替わったとき (ライブの局の一覧 ⇔ 番組の中身) に測り直す
   */
  $effect(() => {
    const target = stage;
    const outer = box;
    if (target === null || outer === null || !visible) return;
    const main = target.closest("main") ?? document.documentElement;
    // 右の列の入れ物 (`PlayerLayout` の `data-player-side`)。入れ替わる aside はこの子
    const column = target
      .closest<HTMLElement>("[data-player-layout]")
      ?.querySelector<HTMLElement>(":scope > [data-player-side]");
    const measure = () => {
      const s = target.getBoundingClientRect();
      const m = main.getBoundingClientRect();
      /*
       * 二段組は**ウィンドウ全体** (見出しと右の列の下にも敷き、ウィンドウの端へ向かって薄くする)。
       * 縦に積むときは、横はウィンドウの幅、縦は `<main>` の中
       */
      const width = document.documentElement.clientWidth;
      const bounds: Rect = stacked
        ? { left: 0, top: m.top, right: width, bottom: m.bottom }
        : { left: 0, top: 0, right: width, bottom: window.innerHeight };
      const spread = stacked
        ? reach(s.width, false)
        : Math.max(reach(s.width, true), farthest(s, bounds));
      const area = region(s, bounds, spread);
      /*
       * 範囲の座標は入れ物 (いちばん近い位置を持つ祖先。無ければ文書) の内側から。
       * 文書のときはスクロールしたぶんを足す
       */
      const parent = outer.offsetParent;
      let baseLeft = -window.scrollX;
      let baseTop = -window.scrollY;
      if (
        parent instanceof HTMLElement &&
        getComputedStyle(parent).position !== "static"
      ) {
        const p = parent.getBoundingClientRect();
        baseLeft = p.left + parent.clientLeft - parent.scrollLeft;
        baseTop = p.top + parent.clientTop - parent.scrollTop;
      }
      const areaWidth = area.right - area.left;
      const areaHeight = area.bottom - area.top;
      outer.style.left = `${area.left - baseLeft}px`;
      outer.style.top = `${area.top - baseTop}px`;
      outer.style.width = `${areaWidth}px`;
      outer.style.height = `${areaHeight}px`;

      const next = glowLayout(area, s, spread);
      const resized =
        layout === null ||
        next.width !== layout.width ||
        next.height !== layout.height;
      const moved =
        resized ||
        next.x !== layout?.x ||
        next.y !== layout?.y ||
        next.h !== layout?.h ||
        next.radius !== layout?.radius;
      layout = next;

      const parts = strips(area, s);
      BANDS.forEach((i) => {
        const band = bands[i];
        if (!band) return;
        const part = parts[i];
        band.hidden = part === undefined;
        if (part === undefined) return;
        band.style.left = `${part.left - area.left}px`;
        band.style.top = `${part.top - area.top}px`;
        band.style.width = `${part.right - part.left}px`;
        band.style.height = `${part.bottom - part.top}px`;
        for (const side of SIDES) {
          const canvas = canvases[i * 2 + side];
          if (!canvas) continue;
          // canvas は範囲全体を覆い、帯はその一部を切り出す
          canvas.style.left = `${area.left - part.left}px`;
          canvas.style.top = `${area.top - part.top}px`;
          canvas.style.width = `${areaWidth}px`;
          canvas.style.height = `${areaHeight}px`;
          if (resized) {
            canvas.width = next.width;
            canvas.height = next.height;
          }
        }
      });
      // 置き場が変わったら、最後の 1 枚から描き直す (入れ替えの途中なら、そこで済ませる)
      if (moved) repaint();
    };
    measure();
    const sizes = new ResizeObserver(measure);
    const watchAside = () => {
      sizes.disconnect();
      sizes.observe(target);
      sizes.observe(main);
      const aside = column?.querySelector(":scope > aside");
      if (aside) sizes.observe(aside);
      measure();
    };
    watchAside();
    const children = new MutationObserver(watchAside);
    if (column) children.observe(column, { childList: true });
    window.addEventListener("resize", measure);
    return () => {
      sizes.disconnect();
      children.disconnect();
      window.removeEventListener("resize", measure);
    };
  });
</script>

<div
  bind:this={box}
  class="ambient"
  data-off={now === "off" ? "" : undefined}
  data-plan={now}
  data-updates={loop.updates}
  data-testid={testid}
  aria-hidden="true"
>
  {#each BANDS as i (i)}
    <div bind:this={bands[i]} class="band">
      {#each SIDES as side (side)}
        <canvas bind:this={canvases[i * 2 + side]}></canvas>
      {/each}
    </div>
  {/each}
</div>

<style>
  /*
   * 色を敷く範囲。位置と大きさは上の `measure` が書く。**自分では何も描かない** (帯が描く)。
   * 文書の順で枠より前にあるので、重なっても枠の下になる
   */
  .ambient {
    position: absolute;
    pointer-events: none;
  }
  .ambient[data-off] {
    display: none;
  }
  .band {
    position: absolute;
    overflow: hidden;
    /* 2 枚の足し合わせ (下の `plus-lighter`) を帯の中で済ませ、ページの地には足さない */
    isolation: isolate;
  }
  /*
   * 明るいテーマでは地に掛ける (色の付いた所だけが乗る。`toneFrame` が色の薄い所を透明にしてある)。
   * ウィンドウ全体に敷くので控えめに (白へ寄るだけなので、字の読みやすさは変わらない)
   */
  :global(html:not([data-theme="dark"])) .band {
    mix-blend-mode: multiply;
    /* `ambient.ts` の `LIGHT_OPACITY` と同じ (枠の色を同じ描き方で作る) */
    opacity: 0.6;
  }
  /*
   * **色の入れ替え。** 表 (`data-front`) へ回った 1 枚が透明から出て、裏へ回った 1 枚が同じ長さ・同じ曲線で消える。
   * 2 枚は重ねずに足す (`plus-lighter`)。重ねると光の薄い所で透明度が足りなくなり、1 秒に 5 回の入れ替えのたびに
   * 明滅して見えた。足せば途中も「前の色 × (1 − t) + 次の色 × t」になる。
   * 写す間隔 (`EVERY`。200ms) のうちに終わる長さにする。動かさない設定ではトークンが 0 になり、すぐ入れ替わる
   */
  canvas {
    position: absolute;
    opacity: 0;
    mix-blend-mode: plus-lighter;
    transition: opacity var(--dp-duration) var(--dp-ease);
  }
  canvas:global([data-front]) {
    opacity: 1;
  }
  /* 表の印と、置き場・テーマが変わったとき・入れ替えの途中で次が来たときに動かさない印は JS が付ける (`Crossfade`) */
  .ambient:global([data-instant]) canvas {
    transition: none;
  }
  /*
   * **右の列 (と、縦に積んだときの番組の中身) は色の上に描く。** 位置を持たせて、文書の順で色より後ろに
   * 描かせる (位置を持たない箱は、位置を持つ色より先に描かれて隠れる)
   */
  :global(html[data-ambient] [data-player-side] > aside) {
    position: relative;
  }
</style>
