import { resolve } from "$app/paths";

import { missedBeforeOpen } from "./live-missed";
import { dataAge, reload } from "./reload.svelte";

/**
 * サーバからの通知を受けて画面を読み直す。
 *
 * 短時間に何度も来ることがある (録画開始とエンコード投入など)ので、
 * 少しまとめてから 1 回だけ読み直す。
 *
 * ## 戻ってきたら繋ぎ直す
 *
 * **ホーム画面から開いたアプリ (PWA) は、閉じても捨てられない。** 端末は画面を
 * 凍らせて残しておき、次に開いたときそのまま見せる。凍っている間に
 * `EventSource` は切られるが、**これは自分では戻ってこない**。繋ぎ直すのは
 * ブラウザが切ったときだけで、凍結からの復帰は `CLOSED` のまま止まる。
 * 結果、**開き直しても通知が二度と来ない**状態になり、リロードするまで
 * 古い一覧を見せ続けていた。
 *
 * 見えるようになったら、閉じているか 60 秒何も届いていなければ開き直す。どちらでもなければ何もしない軽い判定なので、
 * 毎回確かめる。読み直しそのものは `Shell.svelte` が受け持つ。通知を使っていない画面 (番組表・
 * ルール) も同じように古いままだった
 *
 * ## 取りこぼしは「繋ぎ直したら 1 回読み直す」で埋める
 *
 * イベントは「変わった」の 1 ビットで、中身は毎回取得する。だから
 * 切れていた間に何が起きていても、**繋がり直した瞬間に 1 回読み直せば
 * 完全に追いつく**。再送も Last-Event-ID も要らない。
 *
 * **最初に繋がったときは、読み直すのは取りこぼしたときだけ。** 画面を描いたばかりで、たいていは新しい。
 * ただ、画面の中身を読んでから繋がるまでの間 (ハイドレーションの間) に送られた通知は届かない。
 * 再エンコードが 0.1 秒で失敗したときのように、その間に終わった変化は次の通知まで画面に出なかった。
 * サーバは繋がったときに、名前ごとに最後に送ってから経った長さを `hello` で送る (`events.sinceSent`)。
 * 中身を読み始めてから経った長さ (`dataAge`) より新しいものがあれば、1 回読み直す (`missedBeforeOpen`)
 *
 * 切れたことに気付く手段は 3 つある。
 * - **定期チェック** … サーバは 25 秒おきに `ping` を送ってくる (`api/events`)。
 *   60 秒何も届かなければ、開いたまま応答しなくなった接続 (遅い回線で TCP が
 *   何も返さずに切れる) とみなして作り直す
 * - **`error`** … EventSource が繋ぎ直すのをやめた (`CLOSED`)。プロキシが一瞬
 *   エラーを返したときなど。少し置いて作り直す
 * - **`online`** … 回線が戻った合図。待たずにすぐ作り直す
 *
 * @param events 名前が届いたら読み直すイベント
 * @param handlers 中身 (payload) を運ぶイベント。読み直さず、届いた中身を渡す
 */
export function liveUpdates(
  events: string[],
  handlers: Record<string, (payload: unknown) => void> = {},
): void {
  $effect(() => {
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let lastSeen = Date.now();
    let everOpened = false;
    /** 最初の `hello` を受け取った。繋ぎ直したときの `hello` は見ない */
    let greeted = false;

    const refresh = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(reload, 200);
    };

    const connect = () => {
      // `error` のあとに待っている作り直しは要らなくなる。残すと、ここで作った接続をまた作り直す
      if (retry !== null) clearTimeout(retry);
      retry = null;
      source?.close();
      lastSeen = Date.now(); // 新しい接続にも 60 秒待つ
      source = new EventSource(resolve("api/events"));
      source.addEventListener("open", () => {
        lastSeen = Date.now();
        // 切れていた間の通知は届いていない。繋ぎ直したら 1 回読み直して追いつく。
        // 最初の 1 回は要らない。画面を組んだばかりで、もう新しい
        if (everOpened) refresh();
        everOpened = true;
      });
      source.addEventListener("hello", (raw) => {
        lastSeen = Date.now();
        // 繋ぎ直したときは上の `open` で読み直している
        if (greeted) return;
        greeted = true;
        let ages: unknown = null;
        try {
          ages = JSON.parse((raw as MessageEvent).data);
        } catch {
          // 読めない中身は取りこぼしていないとみなす
        }
        if (missedBeforeOpen(ages, events, dataAge())) refresh();
      });
      source.addEventListener("ping", () => {
        lastSeen = Date.now();
      });
      source.addEventListener("error", () => {
        // 途中の揺れは EventSource が自分で繋ぎ直す。やめたとき (`CLOSED`) だけ、こちらで作り直す
        if (source?.readyState !== EventSource.CLOSED) return;
        if (retry !== null) clearTimeout(retry);
        retry = setTimeout(connect, 3000);
      });
      for (const event of events) {
        source.addEventListener(event, () => {
          lastSeen = Date.now();
          refresh();
        });
      }
      for (const [event, handle] of Object.entries(handlers)) {
        source.addEventListener(event, (raw) => {
          lastSeen = Date.now();
          try {
            handle(JSON.parse((raw as MessageEvent).data));
          } catch {
            // 読めない中身は捨てる。次の通知で追いつく
          }
        });
      }
    };
    connect();

    // 定期チェック。ping (25 秒おき) が 2 回続けて見えなければ、応答しなくなった接続とみなす
    const watchdog = setInterval(() => {
      if (document.visibilityState !== "visible") return; // 裏のタブでは作り直さない
      if (Date.now() - lastSeen > 60_000) connect();
    }, 15_000);

    /*
     * 凍らされている間に切られた接続は、開き直しても通知が届かないまま (上の説明)。
     * `CLOSED` にならずに開いたままに見える接続もある (凍っている間に TCP だけ切られたとき。推定)。
     * 定期チェックと同じ 60 秒で見て、戻った時点で作り直す。定期チェックの周期 (15 秒) を待つと、その間は古い一覧のまま。
     * 作り直して繋がったら 1 回読み直す (`open`)
     */
    const revive = () => {
      if (document.visibilityState !== "visible") return;
      if (
        source === null ||
        source.readyState === EventSource.CLOSED ||
        Date.now() - lastSeen > 60_000
      )
        connect();
    };
    document.addEventListener("visibilitychange", revive);
    // Android の Chrome は凍らせた画面を `resume` で戻す。凍って戻るだけの
    // 往復では `visibilitychange` が出ないことがある (`Shell.svelte`)
    document.addEventListener("resume", revive);
    window.addEventListener("pageshow", revive);
    // 回線が戻ったら、定期チェックの周期を待たずにすぐ
    const online = () => connect();
    window.addEventListener("online", online);

    return () => {
      if (timer !== null) clearTimeout(timer);
      if (retry !== null) clearTimeout(retry);
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", revive);
      document.removeEventListener("resume", revive);
      window.removeEventListener("pageshow", revive);
      window.removeEventListener("online", online);
      source?.close();
    };
  });
}

/** 前に届いた中身を持ったままの入れ物 */
interface Held<T> {
  /** 最後に届いた中身。まだ一度も届いていないときだけ undefined */
  readonly value: T | undefined;
}

/**
 * 読み直している間、**前に届いた中身を出したままにする**。
 *
 * 相手待ちの読み込みは promise のまま画面へ渡している (`load` の戻り値)。
 * `{#await}` に直に渡すと、読み直すたびに新しい promise に変わって
 * 待ち状態へ戻るので、**中身がいったん消えてから同じものが描き直される**。
 * 設定の「チューナー」は通知が来るたびに読み直すので、表が数百ミリ秒ごとに
 * 消えては現れ、目に見えてちらついていた。
 *
 * 中身を持っておいて、新しいものが届いたときだけ差し替える。表の行は
 * キー付きで並べてあるので、同じ中身なら Svelte は何も描き直さない。
 */
export function held<T>(source: () => Promise<T>): Held<T> {
  let value = $state<T | undefined>(undefined);

  $effect(() => {
    const promise = source();
    // 追い越しがあると古いほうで上書きしてしまう
    let stale = false;
    promise.then(
      (next) => {
        if (!stale) value = next;
      },
      // 失敗しても前の中身をそのまま出しておく。ここで受け取らないと未処理の
      // 拒否になって、画面と関係のないところでエラーになる
      () => {},
    );
    return () => {
      stale = true;
    };
  });

  return {
    get value() {
      return value;
    },
  };
}
