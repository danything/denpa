import { format } from "node:util";

import { cut, type LogLevel, type LogLine, stamp } from "../issue-report";

/**
 * **サーバのログの最後の 2000 行を、メモリに持っておく** (設定の「その他」の「ログ」に出し、Issue に貼る)。
 *
 * 本番のイメージにはシェルが無く (distroless)、Mac と Windows ではログがファイルに出るので、
 * 「ログを貼ってください」と言われても集めにくかった。画面から読めるように、`console` を包んで写しを取る。
 *
 * - **出す行の先頭に時刻を付ける** (`2026-10-25 12:34:56`)。Windows と Mac は標準出力をそのままファイル (`denpa.log`) に
 *   足していくので、時刻が無いと、どこで止まったかをファイルから探せない
 * - **写しはメモリだけ。** ファイルにも DB にも書かない。再起動すれば消える
 * - 1 行は `util.format` で `console` と同じ字にする (`%s` やオブジェクトの中身も同じに出る)
 *
 * 包むのは 1 回だけ。`hooks.server.ts` の先頭で読む (起動のログから写す。`server.js` がアプリを読む前に
 * 出す行 (環境変数の警告など) は写らない)。開発中にもう一度
 * 読まれても、置き場は `globalThis` の 1 つを共有する
 */

/** 持つ行数 */
const LOG_LIMIT = 2000;
/** 1 行の上限。巨大なオブジェクトを出した 1 行でメモリを食わないように */
const TEXT_LIMIT = 4000;

/** 決まった数だけ持つリングバッファ。いっぱいになったら古い行から上書きする */
export class LogRing {
  readonly #lines: (LogLine | undefined)[];
  /** 次に書く位置 */
  #next = 0;
  #count = 0;

  constructor(readonly limit = LOG_LIMIT) {
    this.#lines = new Array(limit);
  }

  push(level: LogLevel, text: string, at = Date.now()): void {
    this.#lines[this.#next] = {
      at,
      level,
      text: text.length > TEXT_LIMIT ? `${cut(text, TEXT_LIMIT)}…` : text,
    };
    this.#next = (this.#next + 1) % this.limit;
    this.#count = Math.min(this.#count + 1, this.limit);
  }

  /** 古い順に */
  lines(): LogLine[] {
    const start = (this.#next - this.#count + this.limit) % this.limit;
    const out: LogLine[] = [];
    for (let i = 0; i < this.#count; i++) {
      const line = this.#lines[(start + i) % this.limit];
      if (line !== undefined) out.push(line);
    }
    return out;
  }
}

const KEY = Symbol.for("denpa.logBuffer");
type Holder = { [KEY]?: LogRing };

const LEVELS = {
  debug: "info",
  log: "info",
  info: "info",
  warn: "warn",
  error: "error",
} as const satisfies Record<string, LogLevel>;

/**
 * `console` の 1 つを包む。先頭に時刻を付けて元の出し方で出し、`util.format` で文字列にしたものを写しに残す。
 * 最初の引数が文字列なら、時刻をその前に足す。`%s` などの書式は元のまま効き、Bun の色付きの表示とエラーの表示も残る。
 * 引数が無いときは、今までどおり空の行を出す。時刻は `TZ` (イメージと `denpa.env` の雛形が持つ `Asia/Tokyo`) の時刻で、付くのは 1 回の呼び出しの最初の行だけ (スタックトレースの続きの行には付かない)。
 * 写しが取れなくても、出すほうは止めない
 */
export function stamped(
  original: (...args: unknown[]) => void,
  level: LogLevel,
  ring: LogRing,
  now: () => number = Date.now,
): (...args: unknown[]) => void {
  return (...args) => {
    if (args.length === 0) {
      original();
      return;
    }
    const at = now();
    const [first, ...rest] = args;
    if (typeof first === "string") original(`${stamp(at)} ${first}`, ...rest);
    else original(stamp(at), ...args);
    try {
      ring.push(level, format(...args), at);
    } catch {
      // 文字列にできない引数 (`toString` が例外を送出するオブジェクトなど) は写さない
    }
  };
}

/** 写しを取り始める。2 回目からは何もしない */
function installLogBuffer(): void {
  const holder = globalThis as Holder;
  if (holder[KEY] !== undefined) return;
  const ring = new LogRing();
  holder[KEY] = ring;
  for (const [method, level] of Object.entries(LEVELS) as [
    keyof typeof LEVELS,
    LogLevel,
  ][]) {
    console[method] = stamped(console[method].bind(console), level, ring);
  }
}

/** 持っている行を古い順に。写しを取っていなければ空 */
export function serverLogs(): LogLine[] {
  return (globalThis as Holder)[KEY]?.lines() ?? [];
}

installLogBuffer();
