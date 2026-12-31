<script lang="ts">
  /**
   * Hybridcast のアプリを映像の上に開く ([docs/stream.md](../../../../docs/stream.md#hybridcast))。
   * 開くのはデータ放送が起動を求めたとき (`DataBroadcast` の `hybridcast`)。
   *
   * - アプリの HTML は中継で取り、差し込み (`#lib/hybridcast/shim.ts`) を入れて sandbox の iframe へ渡す
   * - iframe からのリクエスト (通信・記憶・映像の置き場・選局・字幕・閉じる) は postMessage で受ける。
   *   **送り元が自分の iframe かを必ず見る**
   * - 通信は中継 (`/api/bml/proxy`・`/api/bml/post`) を通す。決まり (公開アドレスだけ・10 秒・4 MB・
   *   cookie も UA も受信機を見分けるものも送らない) はデータ放送と同じ
   * - 受信機の記憶はアプリの配信元 (オリジン) ごとに分けて覚える (`storageKey`)
   * - データ放送の Greg と NVRAM を写して渡し、書かれたら戻す (`broadcast`・`onwrite`。`#lib/hybridcast/compat.ts`)
   * - 放送のイベントメッセージ (ストリーム記述子) を渡す (`events`。アプリの `addGeneralEventMessageListener`)
   */

  import { resolve } from "$app/paths";
  import type { ESEventUpdatedMessage } from "@danything/arib/bml-protocol";
  import { onDestroy } from "svelte";

  import type { Service } from "#lib/bml/engine.js";
  import { fetchRelayed } from "#lib/bml/relay.js";
  import {
    decodeHtml,
    EventMessagePicker,
    type FrameMessage,
    frameMessage,
    type HcState,
    prepareApp,
    receiverKey,
    STORAGE_LIMIT,
    storageKey,
    videoHole,
    VIEWPORT,
  } from "#lib/hybridcast/app.js";
  import type { CompatInit } from "#lib/hybridcast/compat.js";
  import compat from "#lib/hybridcast/compat.ts?inject";
  import {
    rewriteLocationBytes,
    scriptable,
  } from "#lib/hybridcast/location.js";
  import { read, write } from "#lib/keep.js";
  import type { HybridcastLink } from "#lib/live.js";

  type Place = Extract<FrameMessage, { type: "video" }>["place"];

  interface Props {
    app: HybridcastLink;
    /** いまの局・番組・字幕。変わったらアプリへ送り直す */
    hc: HcState;
    /** データ放送の Greg と NVRAM (ページを開くたびに読む。前のページが書いた Greg も渡す) */
    broadcast: () => CompatInit;
    /** アプリが Greg・NVRAM に書いた (`who` はいまのページを開いた局) */
    onwrite: (
      change: Extract<FrameMessage, { type: "greg" | "nvram" }>,
      who: CompatInit["who"],
    ) => void;
    /** 閉じてデータ放送へ戻る */
    onclose: () => void;
    /** 選局 (データ放送の epgTune と同じ範囲)。できなければ false */
    ontune: (service: Service) => boolean;
    oncaptions: (on: boolean) => void;
    /** 放送の映像をどこに出すか (アプリの画面 1920x1080 の座標) */
    onvideo: (place: Place) => void;
    /** リモコン (AribKeyCode) を渡す関数 (bind で受け取る)。戻る・d は閉じる */
    press?: ((code: number, down: boolean) => void) | null;
    /** ストリーム記述子 (`esEventUpdated`) を渡す関数 (bind で受け取る)。イベントメッセージをアプリのリスナーへ渡す */
    events?: ((message: ESEventUpdatedMessage) => void) | null;
    /** 映像の上に出す読み込みの通知 (bind で受け取る。読み込めたら空)。出すのは `DataBroadcast` を使う画面 (舞台の通知の列) */
    note?: string;
    /**
     * iframe から切り抜く映像の場所 (iframe に対する割合。`videoHole`)。**映像がページの外にあるときだけ渡す**
     * (テレビのアプリが WebView の下に映す。`/embed/data`)。null なら切り抜かない
     */
    hole?: { left: number; top: number; width: number; height: number } | null;
  }

  let {
    app,
    hc,
    broadcast,
    onwrite,
    onclose,
    ontune,
    oncaptions,
    onvideo,
    press = $bindable(null),
    events = $bindable(null),
    note = $bindable(""),
    hole = null,
  }: Props = $props();

  let box = $state<HTMLDivElement | null>(null);
  let frame = $state<HTMLIFrameElement | null>(null);
  let phase = $state<"loading" | "ready" | "failed">("loading");
  $effect(() => {
    note =
      phase === "loading"
        ? "Hybridcast を読み込んでいます…"
        : phase === "failed"
          ? "Hybridcast のアプリを読み込めませんでした。「戻る」で閉じます"
          : "";
  });
  let scale = $state("scale(1)");
  /** 渡す HTML (取れたら入る) と、iframe が受け取れるようになったか */
  let html: string | null = null;
  let ready = false;
  /**
   * いま開いているページ。**アプリが別のページへ移ったら替わる** (`navigate`。NHK は Hybridcast のトップへ移る)。
   * 同じアプリの続きとして扱う (受信機の記憶・識別は最初のアプリのまま)
   */
  // svelte-ignore state_referenced_locally
  let url = $state(app.url);
  /** iframe を開き直すたびに変える (同じ入れ物を読み直させる) */
  let round = $state(0);
  let gone = false;
  /** 渡したイベントメッセージ。同じものはページごとに 1 回だけ渡す (ページを移ったら、いま送られているものを渡し直す) */
  let picker = new EventMessagePicker();
  /** いまのページを開いた局 (アプリの NVRAM はこの局の領域) */
  let opened: CompatInit["who"] = { originalNetworkId: null, serviceId: null };
  // svelte-ignore state_referenced_locally
  const key = storageKey(app.url);

  function remembered(): Record<string, string> {
    try {
      const value: unknown = JSON.parse(read(key) ?? "{}");
      return value !== null && typeof value === "object"
        ? (value as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }

  function post(
    message: Record<string, unknown>,
    transfer: Transferable[] = [],
  ): void {
    // 中は使い捨てのオリジン ("null") なので相手を名指しできない。送るのはアプリがリクエストしたものとその状態だけ
    frame?.contentWindow?.postMessage({ hc: 1, ...message }, "*", transfer);
  }

  function hand(): void {
    if (!ready || html === null || gone) return;
    post({ type: "html", html });
    html = null;
    phase = "ready";
    picker = new EventMessagePicker();
    frame?.focus();
  }

  async function load(): Promise<void> {
    // 読み込んでいる間に別のページへ移ったら、古いほうは捨てる (後から届いて新しいページを上書きしない)
    const target = url;
    try {
      const { relayed, response } = await fetchRelayed(target);
      if (!relayed || !response.ok) throw new Error(String(response.status));
      const body = new Uint8Array(await response.arrayBuffer());
      const text = decodeHtml(body, response.headers.get("content-type") ?? "");
      const relay = await relayFor(target);
      if (target !== url) return;
      const given = broadcast();
      opened = given.who;
      html = prepareApp(
        text,
        {
          url: target,
          organisationId: app.organisationId,
          applicationId: app.applicationId,
          storage: remembered(),
          state: $state.snapshot(hc),
          relay,
          compat: given,
        },
        compat,
      );
      hand();
    } catch (failure) {
      if (target !== url) return;
      console.warn(
        `[hybridcast] アプリを取得できません: ${target} (${String(failure)})`,
      );
      phase = "failed";
    }
  }

  /**
   * **アプリは denpa 越しに読ませる** (`server/hc-relay.ts`)。
   *
   * - http のアプリは、https の画面から script を読むと Mixed Content として止められる (NHK のアプリは http にしか無い)
   * - **https のアプリも通す。** 中継は script の `location.href = …` などを差し込みへ向ける (`location.ts`)。
   *   通さないと、移るときに iframe ごと外へ行こうとして止められる (NHK の「番組表」は https)
   */
  async function relayFor(
    url: string,
  ): Promise<{ root: string; origin: string }> {
    const target = new URL(url);
    const response = await fetch(resolve("api/bml/hc"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (!response.ok)
      throw new Error(`中継を用意できません (${response.status})`);
    const { root } = (await response.json()) as { root: string };
    return {
      root: new URL(resolve(root as "/"), location.href).href,
      origin: target.origin,
    };
  }

  /** アプリの通信を中継へ。中継が断った・相手まで行けなかったら error */
  async function relay(
    message: Extract<FrameMessage, { type: "fetch" }>,
  ): Promise<void> {
    /*
     * **移る前のページのレスポンスは捨てる。** 入れ物を読み直しても `contentWindow` は同じで、
     * 新しいページは id を 1 から数え直すので、届けると別の通信のレスポンスとして受け取られる
     */
    const mine = round;
    const reply = (
      message: Record<string, unknown>,
      transfer: Transferable[] = [],
    ) => {
      if (mine === round) post(message, transfer);
    };
    try {
      const target = new URL(message.url);
      if (target.protocol !== "http:" && target.protocol !== "https:")
        throw new Error(target.protocol);
      if (
        message.method !== "GET" &&
        message.method !== "HEAD" &&
        message.method !== "POST"
      )
        throw new Error(message.method);
      const { relayed, response } = await fetchRelayed(
        target.href,
        message.method === "POST"
          ? {
              contentType: message.contentType,
              body: message.body ?? new ArrayBuffer(0),
            }
          : undefined,
      );
      if (!relayed) throw new Error(String(response.status));
      const contentType =
        response.headers.get("content-type") ?? "application/octet-stream";
      // 通信で取って実行する script (jQuery の `getScript` など) も、中の `location.*` をアプリの元の場所に (`location.ts`)
      const got = await response.arrayBuffer();
      const body = scriptable(contentType)
        ? rewriteLocationBytes(new Uint8Array(got)).slice().buffer
        : got;
      reply(
        {
          type: "response",
          id: message.id,
          status: response.status,
          contentType,
          body,
        },
        [body],
      );
    } catch (failure) {
      console.warn(
        `[hybridcast] 通信を中継できません: ${message.method} ${message.url} (${String(failure)})`,
      );
      reply({ type: "response", id: message.id, error: true });
    }
  }

  function receive(event: MessageEvent): void {
    // **自分の iframe から来たものだけ**
    if (frame === null || event.source !== frame.contentWindow) return;
    const message = frameMessage(event.data);
    if (message === null) return;
    switch (message.type) {
      case "ready":
        ready = true;
        hand();
        break;
      case "fetch":
        void relay(message);
        break;
      case "store": {
        const json = JSON.stringify(message.items);
        if (json.length <= STORAGE_LIMIT) write(key, json);
        else
          console.warn(
            `[hybridcast] 受信機の記憶が上限を超えたので覚えません (${json.length} 文字)`,
          );
        break;
      }
      case "video":
        onvideo(message.place);
        break;
      case "tune":
        if (
          !ontune({
            originalNetworkId: message.onid,
            transportStreamId: message.tsid,
            serviceId: message.sid,
          })
        )
          console.warn("[hybridcast] 選局できません");
        break;
      case "captions":
        oncaptions(message.on);
        break;
      case "close":
        onclose();
        break;
      case "log":
        console.warn(`[hybridcast] ${message.message}`);
        break;
      case "greg":
      case "nvram":
        onwrite(message, opened);
        break;
      case "navigate":
        navigate(message.url);
        break;
    }
  }

  /** アプリが別のページへ移った。入れ物を読み直して、そのページを同じ手順 (中継・差し込み) で開く */
  function navigate(next: string): void {
    console.warn(`[hybridcast] 別のページへ移ります: ${next}`);
    url = next;
    html = null;
    ready = false;
    phase = "loading";
    round += 1;
    void load();
  }

  // いまの局・番組・字幕が変わったら送り直す
  $effect(() => {
    const state = $state.snapshot(hc);
    if (phase === "ready") post({ type: "state", state });
  });

  // 枠に合わせて 1920x1080 を伸ばす (縦横を別々に。下の映像と同じだけ伸ばす)
  $effect(() => {
    if (box === null) return;
    const target = box;
    const fit = (): void => {
      const r = target.getBoundingClientRect();
      scale = `scale(${r.width / VIEWPORT.width}, ${r.height / VIEWPORT.height})`;
    };
    fit();
    const watcher = new ResizeObserver(fit);
    watcher.observe(target);
    return () => watcher.disconnect();
  });

  /** リモコンの戻ると d。`AribKeyCode` (`bml/engine.ts` の `KEY`) と同じ値 (番号で書く理由は `Remote.svelte`) */
  const BACK = 19;
  const DATA_BUTTON = 20;
  /*
   * 渡すのは `$effect` の中で。別のアプリへ替えたとき (`DataBroadcast` の `{#key}`)、Svelte は新しい部品を作ってから古いほうを破棄する。
   * 作るときに渡すと、古いほうの後始末の null で消え、新しいアプリにリモコンのキーもイベントメッセージも届かない
   */
  $effect(() => {
    press = (code, down) => {
      if (code === BACK || code === DATA_BUTTON) {
        if (down) onclose();
        return;
      }
      const found = receiverKey(code);
      if (found !== null)
        post({ type: "key", key: found.key, code: found.code, down });
    };

    // 放送のイベントメッセージ。ページを読み込んでいる間は渡さない (放送は繰り返し送るので、読み込み終えてから来たものを渡す)
    events = (message) => {
      if (phase !== "ready") return;
      for (const event of picker.pick(message)) post({ type: "event", event });
    };

    return () => {
      press = null;
      events = null;
    };
  });

  void load();

  onDestroy(() => {
    gone = true;
    onvideo("full");
  });
</script>

<svelte:window onmessage={receive} />

<div
  bind:this={box}
  class="app"
  data-testid="live-hybridcast-app"
  data-state={phase}
  data-url={url}
>
  <iframe
    bind:this={frame}
    title={app.name === "" ? "Hybridcast" : app.name}
    src="{resolve('api/bml/hybridcast')}{round === 0 ? '' : `?page=${round}`}"
    sandbox="allow-scripts"
    allow="autoplay"
    referrerpolicy="no-referrer"
    style:width="{VIEWPORT.width}px"
    style:height="{VIEWPORT.height}px"
    style:transform={scale}
    style:clip-path={hole === null ? undefined : videoHole(hole)}
  ></iframe>
</div>

<style>
  .app {
    pointer-events: auto;
    position: absolute;
    inset: 0;
    overflow: hidden;
  }
  iframe {
    position: absolute;
    left: 0;
    top: 0;
    border: 0;
    transform-origin: top left;
    background: transparent;
    /* 中の文書と揃える (違うとブラウザが iframe を不透明に塗り、下の映像が隠れる) */
    color-scheme: light;
  }
</style>
