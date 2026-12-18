<script lang="ts">
  /**
   * **画面の高さを、その端末で読むための表示。** URL の `?measure` か、
   * 設定画面のオン/オフで出す (`measure.svelte.ts`)。
   *
   * 縦のはみ出しは**端末でしか起きない**ことがある。ブラウザの自動運転には
   * 引っ込むアドレスバーも、画面の切り欠きも作れないので、
   * 「手元では出ないが実機では出る」を追う手が無かった
   * (実機の PWA で「リロードすると画面全体がスクロールできる」として出た)。
   *
   * 出すのは**どこがはみ出しているか**まで。数だけ見ても、`.shell` が高いのか
   * 中身が高いのか分からない
   */

  import { onMount } from "svelte";

  /** 単位ごとの実際の高さ。**同じ数とは限らない**のが要点 */
  interface Units {
    dvh: number;
    svh: number;
    lvh: number;
    vh: number;
  }

  interface Culprit {
    what: string;
    bottom: number;
  }

  let inner = $state(0);
  let width = $state(0);
  let client = $state(0);
  let scroll = $state(0);
  let units = $state<Units | null>(null);
  let mode = $state("");
  /** `.shell` に当たっている組み方 (`take`) */
  let layout = $state("");
  /**
   * `.shell` の実際の姿。
   *
   * **塞いであるはずのものが塞がっていないことがある。** 二段組の画面では
   * `.shell` (`.shell.fill`、Shell.svelte) に 1000px 以上 (横にしたスマホは 768px 以上) で `height: 100%; overflow: hidden`
   * が当たっていて、当たっていればページごと動きようがない。**はみ出しが出ているのに当たっている**なら、
   * はみ出させているのは `.shell` の外にいるもの (`position: fixed` は塞ぎを
   * すり抜ける)
   */
  let base = $state("");
  /** `.shell` に実際に付いている class。**当たっているかどうかを、結果と別に見る** */
  let rootClass = $state("");
  /** 規則が載っている CSS に本当にあるか。**class が付いていることとは別** */
  let rules = $state("");
  /** `.shell` と同じ置かれ方で `100dvh` を測ったらいくつか。**浮かせた表示との差を見る** */
  let plain = $state(0);
  let culprits = $state<Culprit[]>([]);

  const over = $derived(scroll - client);

  /**
   * その要素を見分ける名前。**class は先頭だけ**。全部出すと表示が画面を覆う。
   *
   * `id` は属性から採る。`<form>` の `.id` は**中の入力欄**を指すことが
   * あり (名前の付いた部品が同名の属性より前に出る古い決まり)、そのまま
   * 出すと `form#[object HTMLInputElement]` になる
   */
  function name(element: Element): string {
    const tag = element.tagName.toLowerCase();
    const attr = element.getAttribute("id");
    const id = attr === null || attr === "" ? "" : `#${attr}`;
    const testid = element.getAttribute("data-testid");
    if (testid !== null) return `${tag}${id}[${testid}]`;
    const cls = element.className;
    const first =
      typeof cls === "string" && cls !== "" ? `.${cls.split(/\s+/)[0]}` : "";
    return `${tag}${id}${first}`;
  }

  /**
   * **その規則が本当に届いているか。**
   *
   * 同じ `@media` の中の 3 つのうち 2 つだけ効く、ということは起こらない。
   * 起きているように見えるなら、**片方の規則がそこに無い** (配られた
   * CSS が古い) を疑う。推測で直す前に、載っている CSS を数える
   */
  function ruleState(): string {
    const sheets = Array.from(document.styleSheets);
    let seen = 0;
    let found = false;
    for (const sheet of sheets) {
      let top: CSSRule[];
      try {
        top = Array.from(sheet.cssRules);
      } catch {
        // 別の出どころの CSS は中身を読めない。数えるだけ
        continue;
      }
      const stack = [...top];
      while (stack.length > 0) {
        const rule = stack.pop();
        if (rule === undefined) break;
        /*
         * **数えるほうが先。** `CSSStyleRule` にも `cssRules` がある
         * (入れ子が書けるようになったため、たいてい空)。潜るほうを
         * 先に見ると**規則が全部そちらへ流れて 0 件になる** (実際に 0 件になった)
         */
        if (rule instanceof CSSStyleRule) {
          seen++;
          // 二段組の `.shell` の規則。Svelte が `.shell.fill.svelte-xxxx` のように印を足すので部分で見る
          if (rule.selectorText.includes(".shell.fill")) found = true;
        }
        /*
         * **入れ子はぜんぶ潜る。** 規則は `@media (min-width: 1000px)` の中にあり、
         * CSS の組み方によっては `@layer` や入れ子の規則にも入るので、そこで止めない
         */
        const inner = (rule as CSSRule & { cssRules?: CSSRuleList }).cssRules;
        if (inner !== undefined) stack.push(...Array.from(inner));
      }
    }
    const href = Array.from(
      document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]"),
    )
      .map((link) => link.href.split("/").pop())
      .join(" ");
    return `.shell.fill ${found ? "有" : "無"} / ${seen} 件 / ${href}`;
  }

  /**
   * 単位ごとの高さを実際に測る。
   *
   * `dvh` (いま見えている) と `lvh` (バーが引っ込んだとき) が食い違う端末では、
   * **片方で組んだ `.shell` にもう片方の中身を入れるとはみ出す**。計算では出せない
   * ので、その場に置いて測る
   */
  function measureUnits(): Units {
    const probe = document.createElement("div");
    probe.style.cssText =
      "position:absolute; visibility:hidden; pointer-events:none; top:0; left:0;";
    document.body.appendChild(probe);
    const one = (unit: string): number => {
      probe.style.height = `100${unit}`;
      return Math.round(probe.getBoundingClientRect().height);
    };
    const found = {
      dvh: one("dvh"),
      svh: one("svh"),
      lvh: one("lvh"),
      vh: one("vh"),
    };
    probe.remove();

    /*
     * **浮かせずにも測る。** 上のものは `position: absolute` で浮いている。
     * `.shell` は流れの中にいるので、置かれ方で答えが変わるならそこが効いている
     */
    const flat = document.createElement("div");
    flat.style.cssText =
      "height:100dvh; visibility:hidden; pointer-events:none;";
    document.body.appendChild(flat);
    plain = Math.round(flat.getBoundingClientRect().height);
    flat.remove();

    return found;
  }

  /**
   * ページごとはみ出している要素。**深いものから 3 つ** (浅いものは親の巻き添え)。
   *
   * **ページが動かないなら何も出さない。** 中で自分だけスクロールする箱
   * (番組表の表など) の中身は、画面の下より深いところにいるのが正しい。
   * それを並べると、はみ出していない画面にまで要素が出る
   */
  function findCulprits(limit: number): Culprit[] {
    if (scroll - client <= 1) return [];
    const found: Culprit[] = [];
    for (const element of document.querySelectorAll("body *")) {
      const box = element.getBoundingClientRect();
      if (box.height === 0) continue;
      const bottom = Math.round(box.bottom + window.scrollY);
      if (bottom <= limit + 1) continue;
      found.push({ what: name(element), bottom });
    }
    return found.slice(-3).reverse();
  }

  function take(): void {
    inner = Math.round(window.innerHeight);
    width = Math.round(window.innerWidth);
    client = document.documentElement.clientHeight;
    scroll = document.documentElement.scrollHeight;
    units = measureUnits();
    mode =
      ["standalone", "fullscreen", "minimal-ui", "browser"].find(
        (m) => matchMedia(`(display-mode: ${m})`).matches,
      ) ?? "?";
    /*
     * `.shell` を画面ぴったりにする線。ここを越えているかで、`.shell` に当たる規則が変わる。
     * 二段組の幅 (1000px) のほか、横にしたスマホも 768px から当たる (Shell.svelte の `@media` と同じ条件)
     */
    layout = matchMedia("(min-width: 1000px)").matches
      ? "二段組 (1000px 以上)"
      : matchMedia(
            "(min-width: 768px) and (orientation: landscape) and (max-height: 500px) and (pointer: coarse)",
          ).matches
        ? "画面ぴったり (横にしたスマホ・768px 以上)"
        : "一段";

    // `.shell` は印 (`data-root`) で探す。形で採っていた頃は、別のものの数を `.shell` として出していた
    const root = document.querySelector("[data-root]");
    if (root === null) {
      base = "[data-root] がありません";
    } else {
      const style = getComputedStyle(root);
      base = `.shell ${Math.round(root.getBoundingClientRect().height)} (h:${style.height} min:${style.minHeight} over:${style.overflowY})`;
      // **規則が当たっているかと、当たった結果は別。** class ごと出す
      rootClass = root.className;
    }

    rules = ruleState();
    culprits = findCulprits(client);
  }

  onMount(() => {
    take();

    /*
     * **測り続ける。** 1 回だけ撮っていた頃は、組み上がる前の姿 (字が届く前・一覧が伸びる前) を出していた。
     * 形が変わったら (`ResizeObserver`) と中身が入れ替わったら (`MutationObserver`) 測り直す。
     * どちらもコマに束ねてから測る。測ること自体が組み直しを呼ぶので、そのままだと止まらない
     */
    let waiting = 0;
    const later = () => {
      if (waiting !== 0) return;
      waiting = requestAnimationFrame(() => {
        waiting = 0;
        take();
      });
    };

    window.addEventListener("resize", take);
    window.addEventListener("scroll", take, { passive: true });
    window.visualViewport?.addEventListener("resize", take);

    /*
     * **測るのは `.shell` の中だけ。** この表示も body の中にあるので、body ごと
     * 測ると**自分が書き換わったことで測り直しに来る**。コマに束ねても
     * 毎コマ回り続けることになる
     */
    const root = document.querySelector("[data-root]");
    const sizes = new ResizeObserver(later);
    sizes.observe(document.documentElement);
    if (root !== null) sizes.observe(root);

    const changes = new MutationObserver(later);
    if (root !== null) {
      changes.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
      });
    }

    return () => {
      if (waiting !== 0) cancelAnimationFrame(waiting);
      window.removeEventListener("resize", take);
      window.removeEventListener("scroll", take);
      window.visualViewport?.removeEventListener("resize", take);
      sizes.disconnect();
      changes.disconnect();
    };
  });
</script>

<!--
  **押せないようにしておく。** 出しているのは読むための数で、下にあるものを
  触れなくしたら本末転倒
-->
<div class="measure" data-testid="measure">
  <div>
    ウィンドウ {width}x{inner} / 表示 {client} / ページ {scroll} =
    <b class={over > 1 ? "bad" : "good"}>はみ出し {over}</b>
  </div>
  <div>{base} / {layout}</div>
  <div class="wrap">class: {rootClass}</div>
  {#if units !== null}
    <div>
      dvh {units.dvh} / svh {units.svh} / lvh {units.lvh} / vh {units.vh} / dvh (static)
      {plain} / {mode}
    </div>
  {/if}
  <div class="wrap">{rules}</div>
  {#each culprits as culprit, index (index)}
    <div>↳ {culprit.what} → {culprit.bottom}</div>
  {/each}
</div>

<style>
  .measure {
    pointer-events: none;
    position: fixed;
    right: var(--dp-space-1);
    bottom: var(--dp-space-1);
    z-index: var(--dp-z-measure);
    max-width: 95vw;
    padding: var(--dp-space-1) var(--dp-space-2);
    border-radius: var(--dp-radius-sm);
    background: var(--dp-video-veil-strong);
    color: var(--dp-on-video);
    font-family: var(--dp-font-mono);
    font-size: var(--dp-text-xs);
    line-height: 1.25;
  }
  .wrap {
    max-width: 70ch;
    word-break: break-all;
  }
  /*
   * 黒の上に出すので、テーマに関わらず明るい側に寄せる
   * (明るいテーマ用の濃い文字色だと、この黒地では読めない)
   */
  .bad {
    color: color-mix(in srgb, var(--dp-rec) 55%, var(--dp-on-video));
  }
  .good {
    color: color-mix(in srgb, var(--dp-ok) 55%, var(--dp-on-video));
  }
</style>
