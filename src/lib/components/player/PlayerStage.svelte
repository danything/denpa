<script lang="ts">
  import { setContext, type Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";

  import { TABLETOP } from "#lib/phone-form.js";

  import type { Ambient } from "./ambient.svelte.js";
  import AmbientGlow from "./AmbientGlow.svelte";
  import {
    PLAYER_CONTROLS,
    PLAYER_STAGE,
    type PlayerControls,
    STAGE_OUTSIDE,
  } from "./controls.svelte";
  import FoldReflection from "./FoldReflection.svelte";
  import type { StageFullscreen } from "./fullscreen.svelte.js";
  import { PHONE_LANDSCAPE } from "./PlayerLayout.svelte";

  /**
   * 映像を出す領域。3 画面 (ライブ・追っかけ・観る画面) で同じ配線を 1 か所にまとめる。操作バーの出し入れとカーソル (`controls`)・キーボードで触っている
   * 間は残す・全画面では枠を画面いっぱいに広げる (本物の全画面は `data-filled`、iPhone は `data-pseudo`。テーブルトップは広げない)・枠の大きさから操作バーの詰め方を決める (`compact`)。
   * 中身は画面ごとに違うので snippet で受ける
   */
  interface Props {
    controls: PlayerControls;
    testid: string;
    /** 枠そのもの。画面側の全画面の出入り (`stageFullscreen`) などに bind する */
    element?: HTMLElement | null;
    /** 全画面の出入り (`stageFullscreen(() => element)`) */
    fullscreen: StageFullscreen;
    children: Snippet<[StageApi]>;
    /**
     * 映像の上の通知 (`StageNote`) を積む列。**通知はみなここへ** (いくつ出ても重ならない。理由は `StageNote`)。
     * 上端の真ん中から下へ積む。右端の縦の列 (`ControlBar`) には掛けない
     */
    notes?: Snippet;
    /**
     * アンビエントモード (`ambient.svelte.ts`)。渡すと、映像の周りの地に映像の色を敷く (`AmbientGlow`)。
     * 色は枠の外に出るだけで、枠の中 (映像・字幕・データ放送・操作バー・通知) には重ならない。
     * テーブルトップ (`TABLETOP`) の間は、光の代わりに下の段へ映像の色の反射 (`FoldReflection`) を敷く。
     * 光が見えている間は、実況のコメントも枠の外を流れる (下の `outside`)
     */
    ambient?: Ambient;
    /** 小窓を出しているか (`pip.svelte.ts` の `active`)。出している間は舞台の映像を隠す (下の `data-pip`) */
    pip?: boolean;
  }
  interface StageApi {
    /** 毎回は使わないものを再生の設定 (⚙) に畳むか。狭い枠か、ボタンが一段に収まらないとき */
    fold: boolean;
  }
  let {
    controls,
    testid,
    element = $bindable(null),
    fullscreen,
    children,
    notes,
    ambient,
    pip = false,
  }: Props = $props();

  // 中のメニュー (`stageMenu`) が、開いている間は操作バーを残すよう知らせる先。関数で渡す (props は差し替わりうる)
  setContext(PLAYER_CONTROLS, () => controls);
  /** テーブルトップか (`#lib/phone-form.ts` の `TABLETOP`)。並べ方は CSS、ここは光と反射のどちらを置くかだけ */
  const tabletop = new MediaQuery(TABLETOP);

  // メニューを枠の中に収める先 (`SpeedMenu`・`SettingsMenu`)。bind で入るので関数で渡す
  setContext(PLAYER_STAGE, () => element);

  /**
   * **枠の外で実況のコメントを流す所** (`STAGE_OUTSIDE`)。光を枠の外に出している間だけ置く (テーブルトップの反射・全画面では置かない)。
   * 縦は置き場 (`.room`) の中 (見出しには掛からない)、横はウィンドウの左の端から右の端まで (光と同じく右の列の上も通る)。
   * 右の列の中身より上に描くが、ポインタの操作は何も受けない (`pointer-events: none`)。二段組のときだけ出す (下の style)
   */
  let glowing = $state(false);
  let room = $state<HTMLElement | null>(null);
  let outside = $state<HTMLElement | null>(null);
  setContext(STAGE_OUTSIDE, () => outside);
  // 横の位置はウィンドウに合わせる (置き場は `<main>` の余白の内側にあり、右の列は置き場の外なので CSS では届かない)
  $effect(() => {
    const target = outside;
    const box = room;
    if (target === null || box === null) return;
    const place = () => {
      target.style.left = `${-box.getBoundingClientRect().left}px`;
      target.style.width = `${document.documentElement.clientWidth}px`;
    };
    place();
    const sizes = new ResizeObserver(place);
    sizes.observe(box);
    window.addEventListener("resize", place);
    return () => {
      sizes.disconnect();
      window.removeEventListener("resize", place);
    };
  });

  /**
   * 枠の大きさで操作バーの詰め方を変える (操作バーは 48px の丸を横に 9 個並べる作りで、狭い枠では折れて映像を覆った)。
   * 決めるのは媒体の幅ではなく枠の大きさ (二段組かどうかで映像の幅がまるで違う)。
   *
   * - `compact` (幅 448px 未満・16:9 より低く抑えられて高さ 300px 未満・横にしたスマホ) … ボタンを 40px に縮め、
   *   毎回は使わないものを ⚙ に畳む。縦の iPad (映像は画面の幅いっぱいで 744px 以上) は入れない
   * - `narrow` だけ (スマホの縦。全画面は除く) … 情報の欄の上の段を省く (`InfoBlock` の `data-narrow`)
   */
  let narrow = $state(false);
  let short = $state(false);
  const compact = $derived(narrow || short);
  /** スマホの縦 (幅で狭く、全画面でない) */
  const slim = $derived(narrow && !fullscreen.active);
  $effect(() => {
    const target = element;
    if (target === null) return;
    // 横にしたスマホも畳む (全部並べると情報の欄が数文字しか残らない)
    const phone = window.matchMedia(PHONE_LANDSCAPE);
    const measure = () => {
      narrow = target.clientWidth < 448;
      /*
       * 高さで畳むのは、枠が 16:9 より低く抑えられているときだけ (`max-height` で切られた低いウィンドウ)。
       * 16:9 のままなら幅の線で足りる (縦の iPad の二段組まで畳まない)
       */
      const height = target.clientHeight;
      short =
        !narrow &&
        ((height < 300 && height < (target.clientWidth * 9) / 16 - 1) ||
          phone.matches);
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(target);
    phone.addEventListener("change", measure);
    return () => {
      watcher.disconnect();
      phone.removeEventListener("change", measure);
    };
  });

  /**
   * 映像の縦横比 (`"1920 / 1080"`)。二段組では枠をこの形にする (`--dp-aspect`)。エンジンの canvas があれば
   * その `data-aspect`、無ければ `<video>`。分からない間は前の形のまま (局を変えるたびに跳ねない)
   */
  let aspect = $state("16 / 9");
  $effect(() => {
    const target = element;
    if (target === null) return;
    const read = () => {
      const raw = target.querySelector<HTMLCanvasElement>("canvas[data-input]");
      if (raw !== null) {
        const told = raw.dataset["aspect"];
        if (told !== undefined) aspect = told;
        return;
      }
      // 段を替えるために用意している側 (`data-spare`。観る画面とライブの `MediaStack`) は映していない
      const video = target.querySelector<HTMLVideoElement>(
        "video:not([data-spare])",
      );
      if (video !== null && video.videoWidth > 0 && video.videoHeight > 0)
        aspect = `${video.videoWidth} / ${video.videoHeight}`;
    };
    read();
    // `<video>` の映像の大きさが変わった (`resize` はバブルしないので、キャプチャで受ける)
    target.addEventListener("resize", read, true);
    target.addEventListener("loadedmetadata", read, true);
    // エンジンの canvas が出入りした・形を書き換えた
    const changes = new MutationObserver(read);
    changes.observe(target, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-aspect", "data-spare"],
    });
    return () => {
      target.removeEventListener("resize", read, true);
      target.removeEventListener("loadedmetadata", read, true);
      changes.disconnect();
    };
  });

  /**
   * 下の操作バーの中身の高さ (px。上の影の余白は除く)。右端の縦の列はこの上で止め、入りきらないぶんは
   * 左へもう 1 列に並べる (`ControlBar` の `.side`)。スマホの縦では列に 4 つ並ぶと全画面のボタンに重なっていた
   */
  let barHeight = $state(0);
  $effect(() => {
    const target = element;
    if (target === null) return;
    let bar: HTMLElement | null = null;
    const measure = () => {
      barHeight =
        bar === null
          ? 0
          : Math.ceil(
              bar.offsetHeight - parseFloat(getComputedStyle(bar).paddingTop),
            );
    };
    const sizes = new ResizeObserver(measure);
    const attach = () => {
      const next = target.querySelector<HTMLElement>(
        ":scope > [data-stage-bar]",
      );
      if (next === bar) return;
      if (bar !== null) sizes.unobserve(bar);
      bar = next;
      if (bar !== null) sizes.observe(bar);
      measure();
    };
    // 操作バーそのものが出入りする (ライブは選局するまで出さない)
    const outer = new MutationObserver(attach);
    outer.observe(target, { childList: true });
    attach();
    return () => {
      sizes.disconnect();
      outer.disconnect();
    };
  });

  /**
   * 広い枠でも、ボタンが一段に収まらなければ畳む (`crowded`)。並ぶものは番組しだいで幅の線では決められないので、
   * 測るときだけ畳んだものを並べ (`data-measuring`)、いちばん右が行の右端を越えるかを読む (同じ処理の中なので画面には出ない)
   */
  let crowded = $state(false);
  const fold = $derived(compact || crowded);
  $effect(() => {
    const target = element;
    if (target === null) return;
    // 狭い枠ではいつも畳む。測るのは 48px で並べているときだけ (40px で測ると少なく見積もる)
    if (compact) {
      crowded = false;
      return;
    }
    let row: HTMLElement | null = null;
    const measure = () => {
      if (row === null) {
        crowded = false;
        return;
      }
      target.setAttribute("data-measuring", "");
      const last = row.lastElementChild;
      const over =
        last !== null &&
        last.getBoundingClientRect().right >
          row.getBoundingClientRect().right + 0.5;
      target.removeAttribute("data-measuring");
      crowded = over;
    };
    const sizes = new ResizeObserver(measure);
    sizes.observe(target);
    // ボタンが出入りしたら測り直す。文字だけの入れ替え (毎秒の時計) は見ない
    const inner = new MutationObserver((records) => {
      const isElement = (node: Node) => node.nodeType === Node.ELEMENT_NODE;
      if (
        records.some(
          (r) =>
            [...r.addedNodes].some(isElement) ||
            [...r.removedNodes].some(isElement),
        )
      )
        measure();
    });
    const attach = () => {
      const next = target.querySelector<HTMLElement>(
        ":scope > [data-stage-bar] [data-stage-row]",
      );
      if (next === row) return;
      if (row !== null) sizes.unobserve(row);
      inner.disconnect();
      row = next;
      if (row !== null) {
        sizes.observe(row);
        inner.observe(row, { childList: true, subtree: true });
      }
    };
    // 操作バーそのものが出入りする (ライブは選局するまで出さない)
    const outer = new MutationObserver(() => {
      attach();
      measure();
    });
    outer.observe(target, { childList: true });
    attach();
    measure();
    return () => {
      sizes.disconnect();
      inner.disconnect();
      outer.disconnect();
    };
  });

  /**
   * 操作バーを出している間は、字幕を操作バーの上まで持ち上げる (操作バーに潜っていた)。字を描く処理 (`CaptionPainter`) が字の縦の範囲を
   * `data-ink` に書くので、重なるぶんだけ canvas を `translate` でずらす (字は縮めない)。枠の上端より上へは
   * 出さず、操作バーを引っ込めている間は戻す
   */
  $effect(() => {
    const stage = element;
    if (stage === null) return;
    const lifting = controls.shown;
    /*
     * 位置は `offsetTop` で測る (ずらす前の位置)。データ放送の小窓の中 (`data-bml-window`) では動かさない。
     * 操作バーと重ならず、ずらすと小窓の端で切れる
     */
    const offsetIn = (el: HTMLElement): number | null => {
      if (el.closest("[data-bml-window]") !== null) return null;
      let y = 0;
      let at: Element | null = el;
      while (at instanceof HTMLElement && at !== stage) {
        y += at.offsetTop;
        at = at.offsetParent;
      }
      return at === stage ? y : null;
    };
    const lift = () => {
      const bar = stage.querySelector<HTMLElement>(":scope > [data-stage-bar]");
      const barTop =
        lifting && bar !== null ? bar.offsetTop : Number.POSITIVE_INFINITY;
      const canvases = stage.querySelectorAll<HTMLElement>("canvas[data-ink]");
      for (const canvas of canvases) {
        const [inkTop = 0, inkBottom = 0] = (canvas.dataset["ink"] ?? "")
          .split(",")
          .map(Number);
        const y = offsetIn(canvas);
        let by = 0;
        if (y !== null) {
          const overlap = y + inkBottom * canvas.offsetHeight - barTop + 4;
          const room = Math.max(0, y + inkTop * canvas.offsetHeight);
          by = Math.round(Math.min(Math.max(0, overlap), room));
        }
        canvas.style.translate = by > 0 ? `0 ${-by}px` : "";
      }
    };
    lift();
    // 字幕が替わった・大きさが変わった・小窓へ出入りした・canvas が足されたときに測り直す
    const inks = new MutationObserver(lift);
    inks.observe(stage, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-ink", "data-bml-window"],
    });
    const sizes = new ResizeObserver(lift);
    sizes.observe(stage);
    const bar = stage.querySelector(":scope > [data-stage-bar]");
    if (bar !== null) sizes.observe(bar);
    for (const canvas of stage.querySelectorAll("canvas"))
      sizes.observe(canvas);
    return () => {
      inks.disconnect();
      sizes.disconnect();
      for (const canvas of stage.querySelectorAll<HTMLElement>(
        "canvas[data-ink]",
      ))
        canvas.style.translate = "";
    };
  });
</script>

{#if ambient && tabletop.current}
  <!-- 反射は下の段に固定して置く (`FoldReflection`)。右の列はその上に重なる -->
  <FoldReflection
    {ambient}
    stage={element}
    {aspect}
    fullscreen={fullscreen.active && !fullscreen.whole}
    testid="{testid}-reflection"
  />
{:else if ambient}
  <!-- 光は枠の置き場より前に置く。位置を持つ枠のほうが後ろなので、光の上に描かれる -->
  <AmbientGlow
    {ambient}
    stage={element}
    fullscreen={fullscreen.active}
    bind:shown={glowing}
    testid="{testid}-ambient"
  />
{/if}
<!-- 枠の置き場。二段組では、枠が使える広さをここで測る (下の style の `container-type`) -->
<div class="room" bind:this={room}>
  {#if ambient && !tabletop.current && glowing}
    <!-- 枠より前に置く。位置を持つ枠のほうが後ろなので、外を流れるコメントは枠の下・光の上になる -->
    <div
      bind:this={outside}
      class="outside"
      aria-hidden="true"
      data-testid="{testid}-outside"
    ></div>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!--
    映像の周りは黒 (letterbox の帯にテーマ色を出さない)。低くしすぎない (224px。それより低いと、上下と右に重ねる操作バーどうしが重なる)
  -->
  <div
    bind:this={element}
    class={["stage", { quiet: !controls.shown }]}
    style:--dp-aspect={aspect}
    style:--stage-bar="{barHeight}px"
    data-compact={compact ? "" : undefined}
    data-fold={fold ? "" : undefined}
    data-narrow={slim ? "" : undefined}
    data-pseudo={fullscreen.pseudo ? "" : undefined}
    data-filled={fullscreen.filled ? "" : undefined}
    data-pip={pip ? "" : undefined}
    onpointermove={controls.wake}
    onpointerdown={controls.wake}
    onpointerleave={controls.away}
    onfocusin={(event) => {
      // キーボードで来たときだけ残す (`focusin` はマウスで押しても飛ぶので `:focus-visible` で見分ける)
      const target = event.target;
      controls.keyboard =
        target instanceof Element && target.matches(":focus-visible");
    }}
    onfocusout={() => (controls.keyboard = false)}
    data-testid={testid}
  >
    {@render children({ fold })}
    {#if pip}
      <div class="pip-note" role="status" data-testid="{testid}-pip-note">
        小窓で再生中
      </div>
    {/if}
    {#if notes}
      <div class="notes" data-testid="{testid}-notes">{@render notes()}</div>
    {/if}
  </div>
</div>

<style>
  .stage {
    position: relative;
    overflow: hidden;
    background: var(--dp-video);
    aspect-ratio: 16 / 9;
    max-height: 100%;
    min-height: 14rem;
  }
  /*
   * **小窓を出している間は、舞台の映像と字幕を隠す。** 同じ映像を 2 か所で描くと、非力な端末で重くなる。
   * 隠すだけで止めない (小窓は同じ `<video>` や worker が描くフレームを出している)
   */
  .stage[data-pip] :global(:is(video, canvas)) {
    visibility: hidden;
  }
  .pip-note {
    position: absolute;
    inset: 0;
    z-index: var(--dp-z-stage-comments);
    display: grid;
    place-items: center;
    color: var(--dp-on-video-muted);
    font-size: var(--dp-text-sm);
    pointer-events: none;
  }
  /* 置き場は箱を持たない (狭い画面・横にしたスマホ・広げた全画面。下で二段組だけ箱にする) */
  .room {
    display: contents;
  }
  /*
   * 枠の外を流れるコメントの所 (`outside`)。二段組 (下) のほかでは出さない。縦に積むときは枠がウィンドウの幅いっぱいで外が無く、
   * 置き場が箱を持たないので、置くとウィンドウの別の所に出る
   */
  .outside {
    display: none;
  }
  /*
   * 二段組では、枠を映像の形にして使える広さに収める (上の `aspect`)。幅は列の幅 (`100cqw`) と
   * 「高さ × 縦横比」(`100cqh`) の小さいほう。上に寄せて横は真ん中 (E2E の `expectSideFrame`)。
   * 測る箱は `.room`。`<main>` の列にすると `position: absolute` の基準になり、`AmbientGlow` の位置がずれる。
   * 横にしたスマホ (下) は 1000px を超えても二段組にしないので、ここから外す (`PlayerLayout` の `PHONE_LANDSCAPE`)
   */
  @media (min-width: 1000px) and (not ((orientation: landscape) and (max-height: 500px) and (pointer: coarse))) {
    .room {
      position: relative;
      display: flex;
      flex: 1 1 0%;
      min-height: 0;
      flex-direction: column;
      align-items: center;
      container-type: size;
    }
    /*
     * 枠の外を流れるコメント (上の `outside`)。縦は置き場の中、横はウィンドウの端から端まで (左と幅は上の `place` が書く)。
     * はみ出したぶんは切る。右の列 (位置を持つ。`AmbientGlow`) より上に描くため `z-index: 1` にし、
     * 枠も同じ 1 にして文書の順で上に保つ (外のコメントは枠の下)
     */
    .stage {
      z-index: 1;
      aspect-ratio: var(--dp-aspect, 16 / 9);
      width: min(100cqw, max(100cqh, 14rem) * var(--dp-aspect, 16 / 9));
    }
    .outside {
      display: block;
      position: absolute;
      top: 0;
      bottom: 0;
      z-index: 1;
      overflow: hidden;
      pointer-events: none;
    }
  }
  /*
   * テーブルトップ (`#lib/phone-form.ts` の `TABLETOP`) では、上の段の幅と高さいっぱいに収める (縦横比は保つ。object-fit: contain と同じ)。
   * 段が低いので高さの下限は外し、真ん中に置く。上下か左右の余りは上の段の黒い地 (`PlayerLayout`)。幅を問わず当てる
   */
  @media (device-posture: folded) and (vertical-viewport-segments: 2) {
    .room {
      display: flex;
      flex: 1 1 0%;
      min-height: 0;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      container-type: size;
    }
    .stage {
      aspect-ratio: var(--dp-aspect, 16 / 9);
      width: min(100cqw, 100cqh * var(--dp-aspect, 16 / 9));
      min-height: 0;
      margin-inline: 0;
    }
  }
  .quiet {
    cursor: none;
  }
  /* 字幕の持ち上げ (上の `lift`)。場所が動いて戻るので `--dp-duration-move` とばね (docs/design.md の「動き」。動きを減らす設定では止まる) */
  .stage :global(canvas[data-ink]) {
    transition: translate var(--dp-duration-move) var(--dp-ease-spring);
  }
  /* 通知の列。押せない (下の映像を押せるように)。押せる通知は自分で戻す */
  .notes {
    pointer-events: none;
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: var(--dp-z-stage-controls);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--dp-space-1);
    /* 右端の縦の列 (`ControlBar`。右の余白 8px・48px の丸・間の 8px で 4rem) に掛けない。真ん中に置くので左も同じだけ空ける */
    padding: calc(var(--dp-space-2) + var(--stage-safe-top, 0px)) 4rem
      var(--dp-space-2);
  }
  .notes:empty {
    display: none;
  }
  /*
   * 縦に積む幅 (1000px 未満。横にしたスマホは下) では映像を画面の端から端まで (余白 `--dp-gutter` のぶんはみ出させる。
   * スマホの 358px の枠では小さく、周りが黒く縁取られて見えた)。高さの下限も外して枠をちょうど 16:9 にする。全画面では下の指定が margin を消す
   */
  @media (max-width: 999.98px) and (not ((orientation: landscape) and (max-height: 500px) and (pointer: coarse))) {
    .stage {
      margin-inline: calc(-1 * var(--dp-gutter, 1rem));
      min-height: 0;
    }
  }
  /*
   * 縦長の画面で縦に積むときは、枠をウィンドウの上 (上の安全域のすぐ下) に留め、下の右の列を枠の裏へ流す (#2754)。
   * 留まる範囲を外枠にする指定と、横長の画面を外す理由は `PlayerLayout` (条件も同じ)。右の列 (位置を持つ。`AmbientGlow`) より
   * 上に描くため、ページの中で貼り付くものの段 (`--dp-z-pagebar`) にする。広げた全画面 (下の `[data-pseudo]`) はこれより強く当たる。
   * テーブルトップでは枠の置き場 (`.room`) が箱なので、貼り付いても動かない
   */
  @media (max-width: 999.98px) and (orientation: portrait) {
    .stage {
      position: sticky;
      top: env(safe-area-inset-top, 0px);
      z-index: var(--dp-z-pagebar);
    }
  }
  /*
   * 横にしたスマホでは、枠を 16:9 にして真ん中に置く (画面の幅いっぱいだと左右の黒帯の上に操作バーの端が出て
   * 潜って見えた)。条件は `PlayerLayout` の `PHONE_LANDSCAPE` と同じ
   */
  @media (orientation: landscape) and (max-height: 500px) and (pointer: coarse) {
    /* 二段組の置き場 (上) は使わない (箱を持たないまま)。枠は `PlayerLayout` の `.main` (画面の高さ) に直に置く */
    .stage:not([data-pseudo], [data-filled]) {
      align-self: center;
      aspect-ratio: 16 / 9;
      width: auto;
      max-width: 100%;
      height: 100%;
    }
  }
  /*
   * 広げた全画面 (`fullscreen.svelte.ts`)。画面いっぱいに被せ、縦横比・高さの上下限・余白は外す。
   * iPhone (`data-pseudo`) の端は安全域の内側で止める (操作バーを指の届く所に置く)。外側は `html[data-stage-fullscreen]` の黒 (`app.css`)
   */
  .stage:is([data-pseudo], [data-filled]) {
    position: fixed;
    inset: 0;
    z-index: var(--dp-z-stage-full);
    width: auto;
    margin: 0;
    aspect-ratio: auto;
    max-height: none;
    min-height: 0;
  }
  /* 本物の全画面 (iPad など) は映像を画面いっぱいのまま、操作バーと通知だけを安全域の内側に置く (`ControlBar`)。下端は iPad のホームバーと重なり、触るとホームへ戻る操作になる */
  .stage[data-filled] {
    --stage-safe-top: env(safe-area-inset-top, 0px);
    --stage-safe-right: env(safe-area-inset-right, 0px);
    --stage-safe-bottom: env(safe-area-inset-bottom, 0px);
    --stage-safe-left: env(safe-area-inset-left, 0px);
  }
  /* Safari のタブで開くと `viewport-fit=cover` が付かず (`app.html`)、安全域は 0 と返る。指の端末ではホームバーの高さ (iPad で 20px) を必ず空ける */
  @media (pointer: coarse) {
    .stage[data-filled] {
      --stage-safe-bottom: max(env(safe-area-inset-bottom, 0px), 20px);
    }
  }
  .stage[data-pseudo] {
    inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px)
      env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
  }
  /* 置き場の箱 (測る箱) は外す。中の `position: fixed` の基準がウィンドウでなくなる */
  .room:has(> :is([data-pseudo], [data-filled])) {
    display: contents;
  }
</style>
