/**
 * **書き出しが進まなくなった ffmpeg を止める** (#3618)。録画のエンコードの中で、時間の上限を持たない ffmpeg
 * (エンコードする ffmpeg と、途中から現れる音声を Opus にする ffmpeg) に使う。
 *
 * 時間の上限は付けない。正しいエンコードでも、録画の長さと方式によって何時間もかかる。代わりに `-progress` の
 * `total_size` (出力に書いたバイト数) を見て、`STALL_MS` のあいだ増えなければ止める。
 *
 * - 見るのはコマ数 (`frame`) ではなく出力の大きさ。中身がまだ来ない音声を map すると、ffmpeg は中身が来るまで
 *   ほかのトラックも書き出さない (`late-audio.ts` の試験)。そのとき増えないのは出力に書いた量
 * - `total_size` が数でなければ (出力が大きさを持たないとき) `frame` を見る
 * - ffmpeg そのものが固まって行が来なくなっても止まるよう、行が来るのを待たずに時計で確かめる
 * - 確かめる間隔が大きく空いたら、その間 PC がスリープしていたとみなして、そこから数え直す。スリープしていた時間も数えると、
 *   復帰した直後に、続きから進められる ffmpeg を止めてエンコードを失敗にする
 */

/**
 * 出力が増えないまま待つ上限 (ms)。**20 分。**
 *
 * - 最初に書くまでに、ffmpeg は先頭の探り (`ts-probe.tsProbe`。多くて約 270 MB) を読む。毎秒 0.5 MB しか読めない共有では
 *   これだけで 9 分かかる (`cm.PROBE_TIMEOUT` と同じ見積もり)
 * - 先読みのあるエンコーダは、先読みのぶんのコマが揃うまで最初のパケットを出さない。いちばん遅いソフトウェアのエンコードでは数分かかる
 *
 * 動き出したエンコードは数秒ごとに書くので、この 2 つに倍の余裕を見た長さにしてある
 */
export const STALL_MS = 20 * 60_000;

/** 時計で確かめる間隔 (ms)。止めるのは `STALL_MS` から多くてこれだけ遅れる */
const CHECK_MS = 30_000;

/** 確かめる間隔のこの倍より長く空いたら、スリープしていたとみなす */
const SLEPT_CHECKS = 4;

/** 止めたときの理由の文。失敗したジョブの理由とログに出る */
export function stallReason(ms = STALL_MS): string {
  return `出力が ${Math.round(ms / 60_000)} 分増えなかったため、ffmpeg を止めました`;
}

/** `-progress` の 1 区切りから、進んだかを見る値。出力の大きさ、無ければコマ数 */
function written(block: Record<string, string>): number {
  const size = Number(block["total_size"]);
  if (Number.isFinite(size) && size >= 0) return size;
  const frame = Number(block["frame"]);
  return Number.isFinite(frame) ? frame : Number.NaN;
}

interface StallWatch {
  /** `-progress` の 1 区切り (`progress=` までの key=value) */
  block(block: Record<string, string>): void;
  /** `-progress` の 1 行。`progress=` の行で 1 区切りとして読む */
  line(line: string): void;
  /** 時計で確かめる。ふだんは間隔ごとに呼ばれる。テストから呼ぶため出してある */
  check(): void;
  /** ffmpeg が終わったら呼ぶ */
  stop(): void;
  /** 止めたか */
  readonly stalled: boolean;
}

/**
 * 監視を始める。`STALL_MS` のあいだ出力が増えなければ `onStall` を 1 回呼ぶ (呼ぶ側が ffmpeg を止める)。
 * 待つ長さは ffmpeg を起こしたときから数える (最初の行が来ないまま固まったときも止める)
 */
export function stallWatch(
  onStall: () => void,
  options: { ms?: number; every?: number; now?: () => number } = {},
): StallWatch {
  const ms = options.ms ?? STALL_MS;
  const every = options.every ?? CHECK_MS;
  const now = options.now ?? Date.now;
  let most = Number.NEGATIVE_INFINITY;
  let since = now();
  /** 最後に時計で確かめた時刻 */
  let checked = since;
  let stalled = false;
  let pending: Record<string, string> = {};
  const check = (): void => {
    const at = now();
    if (at - checked > every * SLEPT_CHECKS) since = at;
    checked = at;
    if (stalled || at - since < ms) return;
    stalled = true;
    clearInterval(timer);
    onStall();
  };
  const timer = setInterval(check, every);
  const block = (values: Record<string, string>): void => {
    const value = written(values);
    if (value > most) {
      most = value;
      since = now();
    }
  };
  return {
    block,
    line(line) {
      const sep = line.indexOf("=");
      if (sep === -1) return;
      const key = line.slice(0, sep).trim();
      pending[key] = line.slice(sep + 1).trim();
      if (key !== "progress") return;
      block(pending);
      pending = {};
    },
    check,
    stop() {
      clearInterval(timer);
    },
    get stalled() {
      return stalled;
    },
  };
}
