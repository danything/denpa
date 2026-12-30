<script lang="ts">
  import { afterNavigate, beforeNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import SearchIcon from "~icons/lucide/search";

  import Icon from "#lib/components/player/Icon.svelte";
  import {
    resultsHref,
    type SuggestGroup,
    suggestGroups,
    type SuggestResponse,
  } from "#lib/search-suggest.js";

  /**
   * **サイト全体の検索の欄** (`/search?q=`)。広い形はヘッダーの真ん中、スマホの形は検索の画面で上の 1 行に
   * 同じものを置く (`Shell.svelte`)。`/` と Ctrl/⌘+K で入る (`data-search-field`。見えている欄を
   * `Shell.svelte` が探す)。
   *
   * **打つそばから候補か結果を出す。** 結果の画面の外 (`live` でない) では、少し待ってから `/api/search` に問い合わせ、
   * 欄の下に節ごとの候補を出す (combobox と listbox の形。↑/↓ で選び、Enter で開く。何も選んでいなければ
   * Enter で結果の画面。Esc で閉じる)。結果の画面 (`live`) では候補を出さず、打つそばから結果の画面そのものを
   * 出し直す (履歴は積まずに置き換える)。どちらも、言葉が変わったら送りかけの問い合わせを止める
   */
  let {
    value = "",
    testid,
    live = false,
  }: {
    /** 入っている言葉。URL が変われば入れ直す (自分で送った言葉が返ってきたときは、打ちかけを残す) */
    value?: string;
    testid: string;
    /** 結果の画面の上にいるか。候補を出さず、結果の画面を出し直す */
    live?: boolean;
  } = $props();

  /** 打ってから問い合わせるまでの間。待たずに問い合わせると、1 字ごとにサーバへ問い合わせることになる */
  const DELAY = 180;

  let typed = $state(untrack(() => value));
  /** 最後に自分で結果の画面に送った言葉。それが `value` で返ってきても、打ちかけを上書きしない */
  let sent: string | null = null;
  $effect(() => {
    const next = value;
    untrack(() => {
      if (next !== sent && next !== typed) typed = next;
      sent = null;
    });
  });

  /** 直しているルール (`?rule=`)。結果の画面で言葉を探し直しても付けたままにし、右の書く欄をそのルールのままにする */
  const rule = $derived(live ? page.url.searchParams.get("rule") : null);

  const listId = $derived(`${testid}-list`);
  let groups = $state<SuggestGroup[]>([]);
  /** 候補を出しているときの言葉。結果の画面へのリンクと「当てはまるものはありません」に使う */
  let answered = $state("");
  let open = $state(false);
  let active = $state(-1);
  let focused = $state(false);
  const options = $derived(groups.flatMap((group) => group.items));
  /** 最後の候補は「すべての結果を見る」(`options` の次の番号) */
  const allIndex = $derived(options.length);
  const optionId = (index: number) =>
    index === allIndex
      ? `${testid}-all`
      : `${testid}-option-${options[index]?.key ?? index}`;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | null = null;

  function cancel(): void {
    clearTimeout(timer);
    controller?.abort();
    controller = null;
  }

  /** 閉じる。欄の言葉と違う言葉の候補は捨てる (↓ や選び直しで開いたときに、前の言葉の候補を出さない) */
  function close(): void {
    open = false;
    active = -1;
    if (answered !== typed.trim()) {
      groups = [];
      answered = "";
    }
  }

  /** 候補を問い合わせる。言葉が変わったら前の問い合わせは止める */
  async function suggest(q: string): Promise<void> {
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    try {
      const res = await fetch(
        `${resolve("api/search")}?${new URLSearchParams({ q })}`,
        {
          signal: mine.signal,
        },
      );
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as SuggestResponse;
      if (controller !== mine) return;
      groups = suggestGroups(body);
      answered = body.q;
      active = -1;
      open = focused;
    } catch {
      // 止めたもの・届かなかったものは何も出さない (Enter で結果の画面は開ける)
    } finally {
      if (controller === mine) controller = null;
    }
  }

  function oninput(): void {
    cancel();
    const q = typed.trim();
    if (live) {
      timer = setTimeout(() => {
        sent = q;
        const next = new URLSearchParams(q === "" ? {} : { q });
        if (rule !== null) next.set("rule", rule);
        void goto(
          next.size === 0 ? resolve("search") : resolve(`search?${next}`),
          {
            replace: true,
            reset: false,
          },
        );
      }, DELAY);
      return;
    }
    if (q === "") {
      close();
      return;
    }
    timer = setTimeout(() => void suggest(q), DELAY);
  }

  function hrefAt(index: number): string {
    return index === allIndex
      ? resultsHref(answered || typed.trim())
      : (options[index]?.href ?? "");
  }

  function choose(index: number): void {
    const href = hrefAt(index);
    cancel();
    close();
    void goto(resolve(href as `search?${string}`));
  }

  function onkeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      // 待っている候補も止める (閉じたあとに届くと、また開く)
      if (!live) cancel();
      if (open) {
        event.preventDefault();
        close();
      }
      return;
    }
    if (live) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!open) {
        if (groups.length > 0 || answered !== "") open = true;
        return;
      }
      event.preventDefault();
      const last = allIndex;
      active =
        event.key === "ArrowDown"
          ? active >= last
            ? 0
            : active + 1
          : active <= 0
            ? last
            : active - 1;
      document
        .getElementById(optionId(active))
        ?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && open && active >= 0) {
      event.preventDefault();
      choose(active);
    }
  }

  /** 送るとき (Enter で何も選んでいない) は、待っている候補を止めて閉じる */
  function onsubmit(): void {
    cancel();
    close();
    if (live) sent = typed.trim();
  }

  /*
   * 画面を移り始めたら、待っている問い合わせと結果の出し直しを止める (打ってすぐほかの画面へ移ると、遅れて検索の画面へ戻していた)。
   * 結果の画面でこの欄が自分で出し直す `goto` でも呼ばれるが、そのときはもうタイマーが鳴り終えていて、
   * 結果の画面では候補を問い合わせない (`controller` が無い) ので、止めるものが無い。移る途中で打ち直した分は、そのあと新しく待つ
   */
  beforeNavigate(cancel);
  // 画面を移ったら閉じる (候補から選んだあと・ブラウザの戻る)
  afterNavigate(() => close());
</script>

<div
  class="search-wrap"
  onfocusin={() => {
    focused = true;
    if (!live && typed.trim() !== "" && (groups.length > 0 || answered !== ""))
      open = true;
  }}
  onfocusout={(event) => {
    // 候補の中へ移っただけなら閉じない
    if (event.currentTarget.contains(event.relatedTarget as Node | null))
      return;
    focused = false;
    close();
  }}
>
  <form
    method="GET"
    action={resolve("search")}
    role="search"
    aria-label="サイト内"
    class="search-field"
    data-testid={testid}
    {onsubmit}
  >
    <Icon icon={SearchIcon} size="size-4" />
    <input
      type="search"
      name="q"
      bind:value={typed}
      {oninput}
      {onkeydown}
      role="combobox"
      aria-expanded={open}
      aria-controls={listId}
      aria-autocomplete={live ? "none" : "list"}
      aria-activedescendant={!live && open && active >= 0
        ? optionId(active)
        : undefined}
      placeholder="番組・録画・切り抜き・予約・ルールを検索"
      aria-label="番組・録画・切り抜き・予約・ルールを検索"
      autocomplete="off"
      enterkeyhint="search"
      data-search-field
      data-testid="{testid}-input"
    />
    {#if rule !== null}
      <input type="hidden" name="rule" value={rule} />
    {/if}
    <kbd class="key" aria-hidden="true">/</kbd>
  </form>

  <!--
    候補。押す・選ぶのは行そのもの (中にボタンは置かない。listbox の行は 1 つの操作)。焦点は欄に置いたまま
    (`aria-activedescendant`)、押した瞬間に欄から焦点が外れて閉じないよう、mousedown では焦点を動かさない。
    結果の画面 (`live`) では出さない (欄の `aria-controls` が指す先として空のまま置く)。
    `item` が null の行は「すべての結果を見る」
  -->
  {#snippet option(index: number, item: SuggestGroup["items"][number] | null)}
    <div
      id={optionId(index)}
      role="option"
      tabindex="-1"
      aria-selected={active === index}
      class={[
        "suggest-option",
        { "suggest-all": item === null, active: active === index },
      ]}
      data-testid={item === null ? `${testid}-all` : `${testid}-option`}
      data-href={item?.href}
      onmousedown={(event) => event.preventDefault()}
      onclick={() => choose(index)}
      onkeydown={(event) => event.key === "Enter" && choose(index)}
      onmousemove={() => (active = index)}
    >
      {#if item === null}
        <span class="small">「{answered}」のすべての結果を見る</span>
      {:else}
        <span class="suggest-text">
          <span
            class={["suggest-label truncate", { broadcast: item.broadcast }]}
            >{item.label}</span
          >
          {#if item.meta !== ""}
            <span class="suggest-meta tiny muted truncate">{item.meta}</span>
          {/if}
        </span>
        <span class="suggest-hint tiny muted">{item.hint}</span>
      {/if}
    </div>
  {/snippet}
  <div class="suggest" hidden={live || !open} data-testid="{testid}-suggest">
    <div
      id={listId}
      role="listbox"
      aria-label="検索の候補"
      class="suggest-list"
    >
      {#each groups as group (group.key)}
        <div
          role="group"
          aria-labelledby="{testid}-group-{group.key}"
          class="suggest-group"
        >
          <div class="suggest-title" id="{testid}-group-{group.key}">
            {group.title}
          </div>
          {#each group.items as item (item.key)}
            {@render option(options.indexOf(item), item)}
          {/each}
        </div>
      {/each}
      <!-- 開いている間だけ置く (閉じた候補に残すと、隠れていても画面の同じ文言と並んで見つかる) -->
      {#if open && groups.length === 0}
        <div class="suggest-empty small muted">
          「{answered}」に当てはまるものはありません
        </div>
      {/if}
      {@render option(allIndex, null)}
    </div>
  </div>
  <!-- 読み上げに候補の数を伝える -->
  <span class="visually-hidden" role="status"
    >{open ? `候補 ${options.length} 件` : ""}</span
  >
</div>

<style>
  .search-wrap {
    position: relative;
    width: 100%;
    min-width: 0;
  }
  /*
   * **欄の形は虫眼鏡と字と `/` の印だけ。** 中の input は素のままにし、包んだ `form` を欄の面にする (虫眼鏡も欄の中に見せる)。
   * ほかの入力欄と同じく**線も凹みも無い平らな面** (`app.css` の「入力欄」)。ヘッダー (操作の層) の上でも同じ面。
   * 字を打っている間は外側の 2px の主の色の線
   */
  .search-field {
    display: flex;
    align-items: center;
    gap: var(--dp-space-2);
    width: 100%;
    min-width: 0;
    height: 2.5rem;
    margin: 0;
    padding-inline: var(--dp-space-3) var(--dp-space-2);
    border: 0;
    border-radius: var(--dp-radius);
    background: var(--dp-field);
    color: var(--dp-muted);
  }
  .search-field:focus-within {
    outline: 2px solid var(--pico-primary);
    outline-offset: 2px;
  }
  /* Pico の role=search は中の物を等分に伸ばす。欄だけを伸ばし、虫眼鏡と印は字の幅のまま */
  .search-field > :global(*) {
    flex: none;
  }
  .search-field input {
    flex: 1 1 0%;
    min-width: 0;
    height: auto;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    color: var(--pico-color);
    font-size: var(--dp-text-sm);
    outline: none;
    text-align: start;
  }
  /* 指で押す端末は 16px。それより小さいと iPhone の Safari が押したときに画面を拡大する */
  @media (pointer: coarse) {
    .search-field input {
      font-size: var(--dp-text-base);
    }
  }
  /* 押すキーの印。線は付けず、淡い面だけ (docs/design.md の「メニュー・ダイアログ・検索の候補」) */
  .key {
    padding: 0 0.375rem;
    border: 0;
    border-radius: var(--dp-radius-sm);
    background: var(--dp-subtle);
    color: var(--dp-muted);
    font-size: var(--dp-text-xs);
    line-height: 1.4;
  }
  /* 打っている間と、キーボードの無い端末では印を出さない */
  .search-field:focus-within .key {
    display: none;
  }
  @media (pointer: coarse) {
    .key {
      display: none;
    }
  }

  /*
   * 候補。欄の真下に浮かせ、欄より少し広く取る (ヘッダーの欄が縮んでも読める幅)。
   * 節は小さな見出しと行だけ (カードにしない)。指している行はメニューと同じ地 (`--dp-pop-hover`)。
   * 箱はメニューと同じ面 (`--dp-pop`)・内側の余白 (8px)・項目の余白 (8px × 12px) と間 (2px) に影だけ (縁もぼかしも付けない。docs/design.md)
   */
  .suggest {
    position: absolute;
    top: calc(100% + var(--dp-space-1));
    left: 50%;
    z-index: var(--dp-z-toast);
    width: max(100%, min(36rem, calc(100vw - 2rem)));
    max-height: min(70vh, 36rem);
    overflow-y: auto;
    padding: var(--dp-space-2);
    border: 0;
    border-radius: var(--dp-radius-lg);
    background: var(--dp-pop);
    box-shadow: var(--dp-shadow-pop);
    transform: translateX(-50%);
    transform-origin: top center;
    transition:
      opacity var(--dp-duration-enter) var(--dp-ease),
      transform var(--dp-duration-enter) var(--dp-ease-spring);
  }
  /*
   * **開き方と閉じ方はメニューと同じ** (`app.css` の `.menu`)。少し縮んで少し上にずれた透明な姿からばねで出て、
   * 閉じるときは短く引っ込む。閉じる間も描いておくため、`display` も一緒に移す (`allow-discrete`。対応していないブラウザはすぐ消える)。
   * 引っ込む間は押させない (下の行を押した手を取らない)
   */
  @starting-style {
    .suggest:not([hidden]) {
      opacity: 0;
      transform: translateX(-50%) translateY(-0.375rem) scale(0.94);
    }
  }
  .suggest[hidden] {
    display: none;
    opacity: 0;
    pointer-events: none;
    transform: translateX(-50%) translateY(-0.375rem) scale(0.94);
    transition:
      opacity var(--dp-duration-exit) var(--dp-ease-exit),
      transform var(--dp-duration-exit) var(--dp-ease-exit),
      display var(--dp-duration-exit) allow-discrete;
  }
  /*
   * **節は縦に積む。** Pico は `role="group"` を横並びの組 (inline-flex。角を落とし、間に線) にするので、
   * 打ち消して普通の縦の並びに戻す
   */
  .suggest-group {
    display: flex;
    flex-direction: column;
    width: 100%;
    margin: 0;
    border-radius: 0;
    box-shadow: none;
  }
  .suggest-group > * {
    margin: 0;
    border-left: 0;
  }
  .suggest-group + .suggest-group,
  .suggest-all {
    margin-top: var(--dp-space-2);
  }
  .suggest-title {
    padding: var(--dp-space-2) var(--dp-space-3) var(--dp-space-1);
    color: var(--dp-muted);
    font-size: var(--dp-text-xs);
    font-weight: var(--dp-weight-bold);
  }
  .suggest-option {
    display: flex;
    align-items: center;
    gap: var(--dp-space-3);
    min-height: 2.5rem;
    padding: var(--dp-space-2) var(--dp-space-3);
    /* 箱の角から内側の余白を引いた丸み (入れ子) */
    border-radius: calc(var(--dp-radius-lg) - var(--dp-space-2));
    cursor: pointer;
  }
  .suggest-option + .suggest-option {
    margin-top: 0.125rem;
  }
  .suggest-option.active {
    background: var(--dp-pop-hover);
  }
  .suggest-text {
    display: flex;
    flex: 1 1 0%;
    flex-direction: column;
    min-width: 0;
  }
  .suggest-label {
    font-size: var(--dp-text-sm);
  }
  .suggest-hint {
    flex: none;
  }
  .suggest-empty {
    padding: var(--dp-space-2) var(--dp-space-3);
  }
</style>
