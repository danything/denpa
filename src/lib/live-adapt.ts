/**
 * **ライブと追っかけで、回線に合わせて段を上げ下げするときの組み立て** (段を決めるのは `adapt.ts` の `RungAdapter`)。
 * 指示に足すもの・`tuned` から読む段・受け取りの速さを、DOM に触らずに組むところだけをここに置く
 * (`player/core.svelte.ts` が使う。docs/stream.md「ライブと追っかけの画面」)。
 *
 * 段 0 は「自動で決まった形式」(家の中なら MPEG-2) のまま。段 1〜3 は変換で、コーデックはサーバが `playable` から選ぶ。
 * 音声だけ (`"audio"`) は `codec: "audio"` で、音声は段 3 と同じ 96k にする (`rung: 3`)
 */

import { LAG_SPAN, type Step, stepOrder } from "./adapt";
import { type LiveCodec, type Notice } from "./live";
import { LOWEST_RUNG, type Rung } from "./rungs";

/** 段を選局と追っかけの指示に足すもの (`TuneCommand`・`ChaseCommand` に重ねる) */
interface StepFields {
  codec?: "audio";
  rung?: Rung;
  playable?: LiveCodec[];
  raw?: false;
}

/**
 * **段から、選局と追っかけの指示に足すものを組む。** 段 0 は端末が再生できるコーデック (`all`) だけを足す (形式はメニューの選択どおり)。
 * サーバはこれで、AV1・H.265 をソフトウェアで出すか H.264 にするかを決める (`server/live.ts` の `liveCodec`)。
 * 段 1〜3 は `rung` と、段を下げて映らなかったものを外した並び (`playable`)。変換なので放送のまま (`raw`) は外す。
 * 音声だけは `codec: "audio"` と、音声を 96k にする `rung: 3`
 */
export function stepFields(
  step: Step,
  playable: LiveCodec[],
  all: LiveCodec[] = playable,
): StepFields {
  if (step === "audio")
    return { codec: "audio", rung: LOWEST_RUNG, raw: false };
  return step === 0 ? { playable: all } : { rung: step, playable, raw: false };
}

/** `tuned` から、いま再生中の段を読む。音声だけなら `"audio"`、放送のままは 0 */
export function servedStep(notice: Extract<Notice, { type: "tuned" }>): Step {
  if (notice.codec === "audio") return "audio";
  return notice.raw ? 0 : notice.rung;
}

/**
 * 答え (`tuned`) の段が低いほうへ届かず、次にリクエストする段をその段に合わせた記録 (`settleStep`)。
 * `from` は合わせる前の段、`to` は合わせた段
 */
export interface SettledStep {
  from: Step;
  to: Step;
}

/**
 * **答えの段 (`served`) から、次にリクエストする段を決める。** `limit` はリクエストした段 (`asked` にデータセーバーの上限を掛けたもの)。
 *
 * - 答えのほうが画質が高ければ、サーバが混んでいて下げられなかったとみなし、答えの段に合わせる (`refused`)
 * - 続けてリクエストすると、前のリクエストへの答えも同じ接続であとから届き、下げられなかったのと見分けられない。
 *   そのあとの答えが、合わせる前の段まで下がっていれば、合わせた段を戻す。戻さないと、次のシークや繋ぎ直しで高い画質をリクエストする
 */
export function settleStep(
  served: Step,
  asked: Step,
  limit: Step,
  before: SettledStep | null,
): { asked: Step; settled: SettledStep | null; refused: boolean } {
  if (stepOrder(served) < stepOrder(limit))
    return {
      asked: served,
      settled: { from: before?.from ?? asked, to: served },
      refused: true,
    };
  if (
    before !== null &&
    asked === before.to &&
    stepOrder(served) >= stepOrder(before.from)
  )
    return { asked: before.from, settled: null, refused: false };
  return { asked, settled: before, refused: false };
}

/**
 * `tuned` が、いま開いている局 (`serviceId`) か追っかけの録画 (`recordingId`) への答えか。開いていないほうは null。
 * 追っかけの答えには `serviceId` が無く、`channel` に録画の番号が入る
 */
export function answersTo(
  notice: Extract<Notice, { type: "tuned" }>,
  serviceId: number | null,
  recordingId: number | null,
): boolean {
  return recordingId === null
    ? serviceId !== null && notice.serviceId === serviceId
    : notice.channelType === "chase" && notice.channel === String(recordingId);
}

/**
 * `restarting` を受けてから、繋ぎ直さずにこれだけたったら、また下げてよい (ms)。サーバは知らせてから 0.2 秒で止まるので、
 * 長く続くのは入れ替えが取り止められたとき。いつまでも下げないままにしない
 */
export const RESTARTING_MOST = 60_000;

/**
 * **回線が細いとして段を下げるのを、いま見送るか** (`player/core.svelte.ts` の `act`)。見送るのは `slow` だけで、
 * サーバが入れ替えで止まると知らせてきてから (`restartingAt`。`RESTARTING_MOST` まで) と、繋ぎ直したあとの `holdUntil` まで。
 * 上げることと、端末のデコードが追いつかずに下げること (`decode`) は見送らない。
 * 上げた段が映らずに戻すとき (`revert`) も見送らない。回線の細さで下げるのではない
 */
export function holdsDown(
  reason: string,
  now: number,
  restartingAt: number | null,
  holdUntil: number,
  revert = false,
): boolean {
  if (revert || reason !== "slow") return false;
  if (restartingAt !== null && now - restartingAt < RESTARTING_MOST)
    return true;
  return now < holdUntil;
}

/** 受け取りの速さを測る窓 (ms) */
export const RATE_WINDOW = 5_000;
/** これより短い間しか測れていなければ、速さは分からないことにする (ms) */
export const RATE_LEAST = 2_000;

/**
 * **受け取った量から、受け取りの速さ (bit/s) を出す** (`AdaptSample.throughput`)。直近 `RATE_WINDOW` の窓で数える。
 * ライブは実時間でしか送られないので、足りているときはストリームのビットレート、足りないときは回線の上限に近い値になる。
 * `adapt.ts` は下げ先を決めるのと、段 0 で足りていたときの速さを覚えるのにだけ使う
 */
export class Throughput {
  #samples: { at: number; bytes: number }[] = [];
  #since = Number.NaN;

  /** 選局し直したとき。前のストリームのぶんは数えない */
  reset(now: number): void {
    this.#samples = [];
    this.#since = now;
  }

  push(now: number, bytes: number): void {
    if (Number.isNaN(this.#since)) this.#since = now;
    this.#samples.push({ at: now, bytes });
    this.#drop(now);
  }

  /** 速さ (bit/s)。測り始めて `RATE_LEAST` に届かなければ null */
  rate(now: number): number | null {
    this.#drop(now);
    if (Number.isNaN(this.#since)) return null;
    const span = Math.min(RATE_WINDOW, now - this.#since);
    if (span < RATE_LEAST) return null;
    const bytes = this.#samples.reduce((sum, s) => sum + s.bytes, 0);
    return (bytes * 8 * 1000) / span;
  }

  #drop(now: number): void {
    const from = now - RATE_WINDOW;
    let i = 0;
    while (i < this.#samples.length && this.#samples[i]!.at < from) i++;
    if (i > 0) this.#samples = this.#samples.slice(i);
  }
}

/**
 * **サーバが軽い組み合わせでエンコードし直したときの断り書き** (`server/live.ts` の `Session.lighten` が `notice` で送る)。
 * 画面は `encode` の文に替えてよいかを見分けるのに使う (`replacesWarning`)
 */
export const LIGHT_NOTE = {
  half: "サーバのエンコードが追いつかないため、30 コマに切り替えました",
  gpu: "サーバのエンコードが追いつかないため、GPU のエンコードに切り替えました",
} as const;

/**
 * **`encode`・`pinned`・`source` の断り書きを、いま出ている断り書き (`warning`) の代わりに出すか。** ほかの理由の断り書きは上書きしない。
 * 出すのは、何も出ていないときと、前に出したこの種類の文 (`standing`) が残っているとき。
 * `encode` は、サーバが軽くしたときの文 (`LIGHT_NOTE`) も替える。軽くしたあとも遅れているなら、その文はもう当たっていないため
 */
export function replacesWarning(
  reason: "encode" | "pinned" | "source",
  warning: string,
  standing: string | null,
): boolean {
  if (warning === "" || warning === standing) return true;
  return (
    reason === "encode" &&
    (Object.values(LIGHT_NOTE) as string[]).includes(warning)
  );
}

/** 1 回渡すあいだにこれより遅れが伸びたら、端が戻ったと見る (秒)。刻みは 0.5 秒なので、届かなくても 0.5 秒しか伸びない */
const LAG_JUMP = 5;
/**
 * 遅れを比べる両端の幅 (ms)。端どうしの、それぞれの中のいちばん小さい遅れを比べる (届き方の揺れを除く)。メインスレッドが
 * 1.5 秒ごとに 0.7 秒塞がる E2E では、塞がったあとの数回の刻みは、溜まった受信を読み終える前の古い端を見る。1 秒の幅では
 * 古い端だけになる刻みがあり、遅れが 0.6 秒伸びて見えたので、塞がる間隔より長い 2 秒にする
 */
const LAG_EDGE = 2_000;

/**
 * 前に渡されてからこれより空いた刻みの端は使わない (ms)。刻みは 0.5 秒ごとなので、空いたのはメインスレッドが塞がっていたとき。
 * 塞がっていた間に届いたものはまだ読まれておらず (WebSocket の受信が後ろに並ぶ)、端は放送より遅れて見える。メインスレッドを
 * 0.7 秒塞いだ E2E では、その刻みだけ遅れが 0.7 秒伸びて見え、回線が細いとして下げていた
 */
export const LAG_LATE = 1_000;

/**
 * **放送に対する遅れの伸びを測る** (`AdaptSample.lag`)。刻むたびに、届いた映像の端の時刻 (メディアの時刻、秒) を渡す。
 * 遅れは「実時間 − 届いた端」で、届く速さが流している段に足りていれば一定、足りなければ足りないぶん伸びていく。
 * バッファがサーバ・中継・カーネル・リバースプロキシのどこにあっても、画面に届くのが遅れれば伸びるので、
 * サーバの `backlog` が 0 のままでも細い回線を見分けられる (手元で 2 Mbit/s に絞って 3 Mbit/s の段を流したとき、
 * `backlog` は 0 のままだった)。
 *
 * 両端 (`LAG_EDGE`) のいちばん小さい遅れどうしを比べる。キーフレームの大きな塊は遅れて届くので、1 回ずつだと揺れる。
 * 前の刻み (端を測れなかった刻みも数える) から `LAG_LATE` より空いた刻みの端は使わない。直近の `LAG_EDGE` に使える端が無ければ、最後に使えた端で比べる。
 * ストリームが替わったら (選局・段の切り替え・作り直し) 物差しが変わるので `reset` する
 */
export class LagMeter {
  #samples: { at: number; lag: number }[] = [];
  /** 最後に渡された時刻 (ms)。使わなかった端も入れる */
  #seenAt = Number.NaN;

  reset(): void {
    this.#samples = [];
    this.#seenAt = Number.NaN;
  }

  /**
   * `now` (ms) の時点で届いている映像の端 (秒)。**端を測れない刻みも null で渡す。** `LAG_LATE` は前の刻みからの間で
   * 決めるので、渡さないと次の刻みが空いたように見えて使われない。canvas の経路で音を使い切って止まると、端が null の刻みが
   * 挟まる。渡さなかった頃は、その次の (読み終えた) 端を捨て、さらに次の塞がった直後の古い端だけが直近の端になって、
   * 遅れが 0.7 秒伸びて見え、E2E で「回線が細いため」と下げていた
   */
  push(now: number, edge: number | null): void {
    const late = now - this.#seenAt > LAG_LATE;
    this.#seenAt = now;
    if (late || edge === null) return;
    const lag = now / 1000 - edge;
    const last = this.#samples.at(-1);
    // 端が戻った (シークで捨てた・別のストリーム)。1 回の刻みで `LAG_JUMP` も伸びることは無いので、前の値とは比べない
    if (last !== undefined && lag - last.lag > LAG_JUMP) this.#samples = [];
    this.#samples.push({ at: now, lag });
    const from = now - LAG_SPAN - LAG_EDGE;
    while (this.#samples.length > 0 && this.#samples[0]!.at < from)
      this.#samples.shift();
  }

  /** ここ `LAG_SPAN` で伸びた遅れ (秒)。縮んでいれば負。まだ `LAG_SPAN` ぶん測れていなければ null */
  growth(now: number): number | null {
    const first = this.#samples[0];
    const last = this.#samples.at(-1);
    if (first === undefined || last === undefined || now - first.at < LAG_SPAN)
      return null;
    let old = Infinity;
    let recent = Infinity;
    for (const s of this.#samples) {
      if (s.at < first.at + LAG_EDGE) old = Math.min(old, s.lag);
      if (s.at > now - LAG_EDGE) recent = Math.min(recent, s.lag);
    }
    // 直近 `LAG_EDGE` に使える端が無い (塞がりが `LAG_EDGE` より長く続いた) ときは、最後に使えた端で比べる。
    // 古い端との比べになるので伸びは小さく出て、回線のせいにしない側に倒れる。塞がった間は端末の処理の詰まりなので、それでよい
    return (Number.isFinite(recent) ? recent : last.lag) - old;
  }
}

/**
 * 詰まりとして数えるまでの長さ (ms)。`<video>` が先を持たない状態 (`readyState` が `HAVE_FUTURE_DATA` 未満) が
 * これだけ続いたら詰まっていると見る。画面が自分で 1 コマ飛んだとき (`unslip`) の短い空きは数えない。
 * `waiting` の通知は、飛んだあと 3 秒数えない (`quiet`) ので、細い回線で止まっては飛ぶのを繰り返すと詰まりが見えなくなっていた
 */
export const STUCK_LEAST = 500;

/** 試しのデータの量を決める長さ (ms)。測りたい速さで、これだけかかる量を取る */
const PROBE_SPAN = 1_000;
/** 試しのデータの量の下限と上限 (バイト)。小さすぎると TCP の立ち上がりで遅く見える。サーバもこの値を使う (`GET /api/playback/probe`) */
export const PROBE_LEAST = 64 * 1024;
export const PROBE_MOST = 4 * 1024 * 1024;
/**
 * 試しのデータを取るのをやめる長さ (ms)。測りたい速さが出ていればこの半分で取り終わる。細い回線で取り続けると、
 * そのぶん再生中の映像が細る
 */
export const PROBE_GIVE_UP = 2 * PROBE_SPAN;

/**
 * 上げる前に取る試しのデータの量 (バイト)。`need` は回線全体に要る速さ (`RungAdapter.wantProbe`)、`stream` はいま再生中の
 * 段の受け取りの速さ (bit/s)。再生中の段のぶんは試しのデータで測らず、残りだけを `PROBE_SPAN` ぶん取る
 */
export function probeBytes(need: number, stream: number): number {
  const rest = Math.max(0, need - stream);
  return Math.round(
    Math.min(PROBE_MOST, Math.max(PROBE_LEAST, (rest * PROBE_SPAN) / 8000)),
  );
}

/**
 * 試しのデータの速さ (bit/s)。時刻は ms。最初の塊が届いてから最後の塊までで割る (最初の塊までは往復の待ちで、回線の
 * 速さではない)。塊が 1 つしか来なかったとき (速い回線で小さく取ったとき) は、取り始めてからで割る (往復のぶん遅く出る)。
 * `PROBE_GIVE_UP` でやめたときは、`lastAt` にやめた時刻を渡し、そこまでに届いた量で割る (足りないと分かれば十分)。
 * 測れなければ null
 */
export function probeRate(o: {
  startAt: number;
  firstAt: number | null;
  firstBytes: number;
  lastAt: number;
  bytes: number;
}): number | null {
  if (o.firstAt !== null && o.lastAt > o.firstAt && o.bytes > o.firstBytes)
    return ((o.bytes - o.firstBytes) * 8 * 1000) / (o.lastAt - o.firstAt);
  if (o.bytes > 0 && o.lastAt > o.startAt)
    return (o.bytes * 8 * 1000) / (o.lastAt - o.startAt);
  return null;
}

/** 試しのデータの量 (`GET /api/playback/probe?bytes=`) を `PROBE_LEAST`〜`PROBE_MOST` に丸める。読めない値は `PROBE_LEAST` */
export function probeSize(asked: string | null): number {
  const n = Number(asked);
  if (asked === null || !Number.isFinite(n)) return PROBE_LEAST;
  return Math.round(Math.min(PROBE_MOST, Math.max(PROBE_LEAST, n)));
}

/**
 * 試しのデータを断られたとき (429) に、次に測ってよいまでの長さ (ms)。`Retry-After` (秒) が無い・読めなければ `fallback`。
 * 無いときを 0 と読むと、次の刻みでまた取得しようとして断られ続ける
 */
export function retryAfterMs(header: string | null, fallback = 10_000): number {
  if (header === null || header.trim() === "") return fallback;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : fallback;
}

/**
 * **音は進むのに映像だけ止まっているか** (`player/core.svelte.ts` の `stuckNow`)。最後にコマが映った時刻 (`frameAt`。
 * 測れない・まだ映っていなければ 0) から `least` たったら止まっていると見る。鳴らしていない・音声だけ・画面が裏
 * (コマを描かない) のときは見ない。`<video>` は `requestVideoFrameCallback` の時刻、canvas は描いたコマ数が増えた時刻を渡す
 */
export function videoFrozen(o: {
  now: number;
  frameAt: number;
  least: number;
  playing: boolean;
  audioOnly: boolean;
  hidden: boolean;
}): boolean {
  return (
    o.frameAt > 0 &&
    o.playing &&
    !o.audioOnly &&
    !o.hidden &&
    o.now - o.frameAt >= o.least
  );
}
