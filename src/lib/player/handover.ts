/**
 * **追っかけから観る画面へ移るときに、観ている状態を引き継ぐ** (docs/player.md「追っかけから観る画面への引き継ぎ」)。
 *
 * 追っかけが離れる直前に書き (`handOver`)、観る画面が開くときに 1 度だけ読む (`takeHandover`)。サーバに覚えさせた続きの位置は
 * 最大 15 秒古く、一時停止・消音・全画面は覚えていないので、ページの中で直に渡す。`handOver` を呼ぶのはブラウザの中だけで、サーバで描くときは常に null。
 * DOM には触らない
 */

/** 引き継ぐもの */
export interface Handover {
  /** 録画の ID */
  id: number;
  /** 観ていた位置 (元の TS の秒)。null なら観る画面の決まり (続きの位置か先頭) に任せる */
  at: number | null;
  paused: boolean;
  muted: boolean;
  /** 実際に出ていた速さ。canvas に描いていた間は 1 */
  speed: number;
  /** 選んでいた音声が何番目かと、音声の数。数が違えば引き継がない */
  audio: { index: number; count: number };
  /** 映っていたコマ。観る画面が最初のコマを出すまで覆う。取れなければ null */
  frame: ImageBitmap | HTMLCanvasElement | null;
  /** 枠を広げた全画面 (iPhone) にしていたか。本物の全画面はページごとなので、移っても続く */
  wide: boolean;
  /** エンコードが終わったので自動で移ったか (移ったことを短く知らせる) */
  auto: boolean;
}

/**
 * 渡してから受け取るまでの上限 (ms)。移動が取り消された・失敗したときに残ったものを、あとで同じ録画を開いたときに使わない。
 * 観る画面のデータを読むのを待つぶんは残す
 */
export const HANDOVER_KEEP = 30_000;

let held: { state: Handover; since: number } | null = null;

export function handOver(state: Handover, now = performance.now()): void {
  held = { state, since: now };
}

/** 録画 `id` に渡されたものを受け取る。読んだら忘れる */
export function takeHandover(
  id: number,
  now = performance.now(),
): Handover | null {
  const last = held;
  held = null;
  if (last === null || last.state.id !== id) return null;
  return now - last.since > HANDOVER_KEEP ? null : last.state;
}

/** エンコードが終わったかを読めなかったとき、読み直すまで (ms) */
export const REREAD = 5000;

/**
 * エンコードが終わったかを読む。**読めなければ間をあけて読み直す。** 終わったあとの通知は 1 回しか来ないことがあり、
 * その回を読めないと観る画面へ移れない。`read` は、読めたら true、読み直すなら false を返す (reject も読み直す)
 */
export function encodedCheck(
  read: () => Promise<boolean>,
  wait: number = REREAD,
): { run: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const run = () => {
    clearTimeout(timer);
    if (stopped) return;
    void read()
      .catch(() => false)
      .then((done) => {
        if (done || stopped) return;
        clearTimeout(timer);
        timer = setTimeout(run, wait);
      });
  };
  return {
    run,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** 録れているところの終わりまでがこれより短ければ、自動では移らない (秒)。移ってもすぐ終わる */
export const TAIL = 10;

export interface ChaseNow {
  /** エンコードしたものがあるか */
  encoded: boolean;
  /** 追っかけが止まって続けられないか (元の TS が消えたあとのシークなど) */
  broken: boolean;
  /** 録れているところの終わりまで (秒)。分からなければ null */
  left: number | null;
  /** 終わりまで観たか */
  ended: boolean;
  /** 移ると途中で切れる操作や表示があるか (小窓・裏に回っている・緊急地震速報の文・シークバーをつまんでいる) */
  busy: boolean;
  /** 移れないか (観る画面のデータを読めなかった・サーバが新しくなっていて、移るとページごと読み込む) */
  blocked: boolean;
}

/**
 * 追っかけがいますること。`stay` は何もしない、`link` は観る画面へのリンクを出す、`go` は観る画面へ移る。
 * `busy` が false に戻れば `link` から `go` に変わる
 */
export function chaseNext(now: ChaseNow): "stay" | "link" | "go" {
  if (!now.encoded) return "stay";
  if (now.blocked || now.busy) return "link";
  // 止まったままにするより、その位置からエンコードしたものを観られるようにする
  if (now.broken) return "go";
  return now.ended || (now.left !== null && now.left < TAIL) ? "link" : "go";
}
