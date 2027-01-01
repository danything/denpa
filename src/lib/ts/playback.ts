/**
 * **録画の観方の取り決め** (`GET /api/recordings/<id>/playback` と `/stream`)。画面にもサーバにも依らない。
 *
 * 分担: **サーバは「何を出せるか・どの形式で出すか・時刻の物差し」を決める。画面は「どれを使うか」を
 * 決める** (端末で再生できるか、人が選んだコーデック)。決め方は `server/playback.ts`。
 * テレビのアプリは再生できる形式 (`?playable=`) を送り、サーバが同じ `pickOffer` で選んで `auto` で返す (`autoPick`)
 */

import { CODEC_LABEL } from "../hw";
import { codecsFor, type LiveCodec } from "../live";
import {
  autoFormats,
  autoOrder,
  type BroadcastCodec,
  type LiveFormat,
} from "../live-choice";
import type { Ruler } from "./watch";

/** 出せる映像の形式。H.265 はエンコード済みがあるとき (ファイルそのままと詰め替え) と、4K の局の元の録画 (放送の HEVC の詰め替え) だけ。その場の変換では作らない */
export type PlayCodec = "h264" | "hevc" | "av1" | "mpeg2";

/**
 * 出し方。
 *
 * - `file` … エンコード済みのファイルそのまま (`/api/recordings/<id>/file?source=`)。Range で読む
 * - `stream` … サーバがその場で fMP4 にして流す (`/stream?codec=`)。エンコード済みと同じコーデックなら
 *   詰め替えるだけ、違えばエンコードし直す。シークは `from` を変えてリクエストし直す
 * - `raw` … 元の TS を飛び先から流す (`/stream?codec=mpeg2`)。画面が自分で再生する
 */
type PlayWay = "file" | "stream" | "raw";

/** 配るファイルの名指し (`#lib/source.ts` の `FileSource` のうち、エンコード済み) */
export type EncodedSource = "encoded" | "hevc" | "alt";

export interface PlayOffer {
  codec: PlayCodec;
  way: PlayWay;
  /** `file` のとき、どのファイルか */
  source?: EncodedSource;
  /**
   * 中身の codecs (`avc1.640028,opus`)。`file` は入れ物 (Matroska / WebM) の、`stream` は fMP4 の。
   * 画面が `canPlayType` / `msePlayable` に問い合わせるのに使う。`file` で中身を読めなかったときは無い
   */
  codecs?: string;
}

export interface PlayAudio {
  /** `/stream?audio=` に渡すもの */
  id: string;
  /** 画面に出す名前。無名は空 */
  label: string;
}

/**
 * 時刻の物差し。**1 ページで 1 つ。** 字幕・チャプター (CM 飛ばし)・データ放送・続きの位置・`/stream` の
 * `from` とストリームの時刻は、どれもこれで数える。
 *
 * - `encoded` … エンコード済みのファイルの時刻
 * - `ts` … 元の TS の先頭を 0 とした時刻 (エンコード済みが無い録画)
 */
export type PlayAxis = "encoded" | "ts";

export interface PlaybackInfo {
  /** 尺 (秒)。物差しの上の長さ */
  duration: number;
  axis: PlayAxis;
  audios: PlayAudio[];
  /** 出せるもの。並びに意味は無い (どれを使うかは画面が決める) */
  offers: PlayOffer[];
  /**
   * 物差しの時刻を元の TS の時刻に戻すための情報 (`ts/watch.ts` の `Ruler`。`toTsTime`)。**`axis` が `encoded` のときだけ。**
   * 元の TS の時刻に録画の先頭の放送時刻 (`GET /api/recordings/<id>` の `jikkyo.head`) を足すと、その場面の放送時刻になる
   * (アプリが実況のコメントを場面に合わせる。docs/api.md)
   */
  ruler?: Ruler;
  /** サーバが選んだ観方 (`autoPick`)。**`?playable=` を付けて聞いたときだけ**ある。選べなければ null */
  auto?: AutoPick | null;
  /**
   * 放送のままのコーデック。**4K の局の元の録画 (`.mmts` と、PMT の映像が HEVC の `.m2ts`) だけ** `hevc` (放送の HEVC の詰め替え)。省けば MPEG-2。
   * 録画しか無いときの「自動」の順で、MPEG-2 の場所に HEVC を入れる (`autoOrder`。ライブの 4K の局と同じ)
   */
  broadcast?: BroadcastCodec;
  /**
   * **映像の無い録画 (ラジオ・データ放送の局) だけ** false。`offers` は音声だけの fMP4 (`codecs` が `mp4a.40.2`) 1 つで、
   * `/stream` はどの `codec` をリクエストしても音声だけを返す (音声も無い録画は無音)。画面は段を動かさない
   */
  video?: false;
}

/**
 * **サーバが選んだ観方** (`GET /api/recordings/<id>/playback?playable=` の `auto`。テレビのアプリ向け)。
 * `file` は `file?source=`、`stream` は `stream?codec=`、`raw` は `stream?codec=mpeg2` で開く
 */
type AutoPick =
  | { way: "file"; codec: PlayCodec; source: EncodedSource }
  | { way: "stream"; codec: LiveCodec }
  | { way: "raw"; codec: "mpeg2" };

/**
 * MPEG-2 をそのまま流すときの応答ヘッダ。**物差しの 0 にあたる PTS** (90kHz、0〜2^33-1)。
 * 元の TS が始まる PTS (`ts/seek.ts` の `tsHead`) に、エンコードしたときに先頭で捨てた長さ (`encode_skip`) を足したもの。
 * 画面の時刻 = (PTS − これ) を一周の中で取って 90000 で割ったもの (`ts/seek.ts` の `sinceHead`)
 */
export const ORIGIN_HEADER = "X-Denpa-Origin";

/**
 * MPEG-2 をそのまま流すときの応答ヘッダ。**流し始めたバイト位置** (元の TS の先頭から数える)。
 * 画面はこれに受け取ったバイト数を足しておき、途中で切れたら続きを `?offset=` でリクエストする (`ts/raw-resume.ts`)
 */
export const OFFSET_HEADER = "X-Denpa-Offset";

/**
 * 流すときの応答ヘッダ (`stream`・`chase`・`live`)。**中身の形式** (`h264` / `hevc` / `av1`、音声だけなら `audio`、
 * 放送のままの TS なら `raw`。`stream?codec=mpeg2` も `raw`)。段を下げたとき (`?rung=`) と `codec=auto` はサーバが `?playable=` から
 * 選ぶので、画面はこれで MSE に渡す codecs を決める (`#lib/live.ts` の `codecsFor`)
 */
export const CODEC_HEADER = "X-Denpa-Codec";

/** fMP4 で流すときの応答ヘッダ。**いまの段** (`#lib/rungs.ts`。0〜3)。0 なら下げていない */
export const RUNG_HEADER = "X-Denpa-Rung";

/**
 * `stream` の応答ヘッダ。**送り出しの具合を読む id** (`GET /api/playback/pace?id=`。中身は `#lib/rungs.ts` の `Pace`)。
 * 閉じたあとは 404
 */
export const PACE_HEADER = "X-Denpa-Pace";

/** 音声だけの fMP4 (`?codec=audio`) を MSE に渡す型。サーバは AAC にする (`server/playback.ts` の `audioOnlyArgs`) */
export const AUDIO_TYPE = codecsFor("audio");

/**
 * `CODEC_HEADER` の値から、MSE に渡す型を決める。段を下げた変換 (`?rung=`) はサーバがコーデックを選ぶので、
 * 画面は応答を受けてから型を決める。読めない値なら null
 */
export function typeOfCodec(codec: string | null): string | null {
  if (
    codec === "h264" ||
    codec === "hevc" ||
    codec === "av1" ||
    codec === "audio"
  )
    return codecsFor(codec);
  return null;
}

/** `codec=auto` で、端末が再生できる形式 (`?playable=`) から選べるものが無かったときに返す理由 (406) */
export const NO_FORMAT = "再生できる形式がありません";

/** 混んでいて断ったときに返す理由 (503) */
export const BUSY = "サーバが混んでいます";

/** サーバが「混んでいます」と断ったか (`server/playback.ts` の 503)。デプロイの最中の 503 (前段が返すもの) とは理由の文で見分ける */
export async function busyAnswer(response: Response): Promise<boolean> {
  try {
    return ((await response.json()) as { message?: unknown }).message === BUSY;
  } catch {
    return false;
  }
}

/*
 * ---------------------------------------------------------------------------
 * 切れたときのリクエストし直し。**`<video>` でファイルを読むとき (観る画面の `recover`)・MSE で流すとき
 * (`remux-player.ts`)・canvas に描くとき (`canvas-player.ts`) で同じ数にする**
 * ---------------------------------------------------------------------------
 */

/** 流しているものの様子。流れている・繋ぎ直している・打ち切った・混んでいて断られた */
export type StreamState = "flowing" | "retrying" | "failed" | "busy";

/**
 * 録画を観るときに、続けてリクエストし直す上限 (待ちの合計は約 1 分)。録画は読めない形式・壊れたファイルでも
 * 同じ所で切れるので、読み直し続けずに打ち切り、観られる先を案内する ([watch.md](../../../docs/watch.md))。
 * ライブと追っかけは上限を置かない (`player/core.svelte.ts` の `reconnect`)
 */
export const STREAM_RETRIES = 8;

/** `retries` 回リクエストし直したあと、次にリクエストするまで待つ時間 (ms)。倍々に伸ばして 10 秒で頭打ち (デプロイの入れ替えは数十秒かかる) */
export function retryWait(retries: number): number {
  return Math.min(10_000, 1000 * 2 ** retries);
}

/**
 * 切れたときに、倍々に待ってリクエストし直す (`retryWait`)。続けて `limit` 回を超えたら打ち切る。
 * 3 画面の繋ぎ直しはどれもこれを使う。録画をその場で流すとき (`remux-player.ts`)・canvas に描くとき (`canvas-player.ts`)・
 * ファイルを直に再生するとき (観る画面の `recover`) は `STREAM_RETRIES` 回まで、ライブと追っかけ (`player/core.svelte.ts`) は上限なし
 */
export class StreamRetry {
  private retries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** `retrying` を言わずに繋ぎ直しているか (`schedule` の `quiet`) */
  private quiet = false;

  constructor(
    private readonly state: (state: StreamState) => void,
    private readonly limit = STREAM_RETRIES,
  ) {}

  /** リクエストし直すのを待っている間 */
  get waiting(): boolean {
    return this.timer !== null;
  }

  /** 続けて何回リクエストし直したか。0 でなければ繋ぎ直しの最中 */
  get attempts(): number {
    return this.retries;
  }

  /** 上限まで使い切ったか (次の `schedule` は `failed` になる) */
  get spent(): boolean {
    return this.retries >= this.limit;
  }

  /**
   * 切れた。待ってから `again` を呼ぶ。上限を超えていれば `failed` にして呼ばない。
   * `quiet` なら `retrying` を言わない (手元に溜まっているぶんを再生しながら続きをリクエストするとき)。
   * 手元を使い切ったら、呼ぶ側が `starved` を呼ぶ
   */
  schedule(again: () => void, quiet = false): void {
    if (this.spent) {
      this.quiet = false;
      this.state("failed");
      return;
    }
    const wait = retryWait(this.retries);
    this.retries++;
    this.quiet = quiet;
    if (!quiet) this.state("retrying");
    this.timer = setTimeout(() => {
      this.timer = null;
      again();
    }, wait);
  }

  /** 届き始めた。リクエストし直していたなら数を戻して `flowing` にする */
  flowing(): void {
    if (this.retries === 0) return;
    this.retries = 0;
    this.quiet = false;
    this.state("flowing");
  }

  /** `retrying` を言わずに繋ぎ直している間に、手元を使い切って止まった。ここから `retrying` を言う */
  starved(): void {
    if (!this.quiet) return;
    this.quiet = false;
    this.state("retrying");
  }

  /**
   * 待っているリクエストし直しをやめる (別の位置からリクエストした・閉じた)。数はそのまま。
   * 待っていたものをやめたら `quiet` も戻す (飛んだ先で手元が尽きても、繋ぎ直しの最中ではない)。
   * 待ち終えて呼んだ `again` の中から呼ばれたとき (`remux-player.ts` の `load`) は、繋ぎ直しの最中なので戻さない
   */
  cancel(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.quiet = false;
  }
}

/** リクエストし直せば直りうる失敗か (繋がらない・途中で落ちた・サーバの 5xx)。4xx・読めない中身は何度やっても同じ */
export function retryable(error: unknown): boolean {
  return (
    error instanceof TypeError || String(error).startsWith("Error: HTTP 5")
  );
}

/** 画面が選べるコーデック。`auto` は端末に合わせて決める (`pickOffer`) */
export type CodecChoice = "auto" | "h264" | "hevc" | "av1";

/** ブラウザに問い合わせる関数。**テストで差し替えられるように**受け取る */
export interface MediaAbility {
  /** `<video>` にそのまま渡して読めるか (`canPlayType` が空でない) */
  play(type: string): boolean;
  /** MSE で再生できるか (`#lib/mse-playable.ts` の `msePlayable`)。MediaSource が無ければ false */
  mse(type: string): boolean;
  /** 元の TS (MPEG-2) をこの端末でデコードできるか (`raw/support.ts` の `rawUnsupported`)。省けばできない */
  mpeg2?: boolean;
}

/**
 * どれで観るか。`raw` は元の TS をそのまま流してこの端末でデコードする (`canvas-player.ts` の `ts-mpeg2`。
 * 互換モードと同じく canvas に描く)
 */
export type Picked =
  | { way: "file"; codec: PlayCodec; source: EncodedSource }
  | { way: "stream"; codec: "h264" | "hevc" | "av1"; type: string }
  | { way: "raw"; codec: "mpeg2" };

/** 元の TS をそのまま流せて、この端末でデコードできるか */
function playsRaw(info: PlaybackInfo, can: MediaAbility): boolean {
  return (
    can.mpeg2 === true &&
    info.offers.some((offer) => offer.way === "raw" && offer.codec === "mpeg2")
  );
}

const RAW: Picked = { way: "raw", codec: "mpeg2" };

/**
 * そのままのファイルを読めるか。Matroska と WebM の両方で聞く。Chrome は `video/x-matroska` に答えるが、
 * Safari は WebM としてしか答えない (AV1 の Matroska はそれで読める)。中身が分からないものは false
 */
function playsFile(offer: PlayOffer, can: MediaAbility): boolean {
  if (offer.way !== "file" || offer.codecs === undefined) return false;
  return (
    can.play(`video/x-matroska; codecs="${offer.codecs}"`) ||
    can.play(`video/webm; codecs="${offer.codecs}"`)
  );
}

/** MSE に渡す型 */
function streamType(offer: PlayOffer): string {
  return `video/mp4; codecs="${offer.codecs ?? ""}"`;
}

function playsStream(offer: PlayOffer, can: MediaAbility): boolean {
  return (
    offer.way === "stream" &&
    offer.codecs !== undefined &&
    can.mse(streamType(offer))
  );
}

function asPicked(offer: PlayOffer): Picked | null {
  if (offer.way === "file" && offer.source !== undefined) {
    return { way: "file", codec: offer.codec, source: offer.source };
  }
  if (offer.way === "stream" && offer.codec !== "mpeg2") {
    return { way: "stream", codec: offer.codec, type: streamType(offer) };
  }
  return null;
}

/**
 * エンコード済みを選ぶ順。**AV1 → H.265 → H.264** (小さくなる順。主を選ぶ順 `#lib/hw.ts` の `HW_CODECS` と同じ)。
 * 「自動」の順はライブ・追っかけと同じ関数から出す (`#lib/live-choice.ts` の `autoOrder`)。観る画面・端末に保存・
 * テレビのアプリで同じ順にする
 */
export const ENCODED_ORDER = autoOrder("encoded");

/**
 * **サーバがその場でエンコードできる並び** (GPU に載るものが先。`server/viewing.ts` の `viewingOptions` の `liveCodecs`・`uhdCodecs`)。
 * 変換するストリームの「自動」は、ライブと同じくこの順に選ぶ (`#lib/live-choice.ts` の `autoFormats`)。
 * 4K の局の録画 (`broadcast` が `hevc`) は `uhd` を使う
 */
export interface Realtime {
  live: readonly LiveCodec[];
  uhd: readonly LiveCodec[];
}

/** 並びを渡さないときは、どれもその場でエンコードできるとみる (外の順は AV1 → H.265 → H.264) */
const ALL_REALTIME: Realtime = { live: ENCODED_ORDER, uhd: ENCODED_ORDER };

/** `autoOrder` の形式をコーデックの名前に (放送のままは MPEG-2) */
function asCodecs(order: readonly LiveFormat[]): PlayCodec[] {
  return order.map((format) => (format === "raw" ? "mpeg2" : format));
}

/** `order` の順に並べ替える。並びに無いものは後ろ、同じコーデックの中では元の並びのまま */
function byOrder(
  offers: PlayOffer[],
  order: readonly PlayCodec[],
): PlayOffer[] {
  const rank = (codec: PlayCodec) => {
    const at = order.indexOf(codec);
    return at === -1 ? order.length : at;
  };
  return [...offers].sort((a, b) => rank(a.codec) - rank(b.codec));
}

/**
 * **変換するストリームを選ぶ順。** ライブ・追っかけの「自動」と同じ関数で並べる (`autoFormats`)。家の中は
 * MPEG-2 → H.264 → AV1、外と互換モードはサーバがその場でエンコードできる並び (`realtime`。GPU が先) の順。
 * `streams` はこの端末が受け取れる (互換モードなら描ける) ストリーム、`raw` は元の TS をデコードできるか。
 * `broadcast` は 4K の局の録画で、放送の HEVC の詰め替えを MPEG-2 の場所に入れるときだけ渡す
 */
function transcodeOrder(
  streams: readonly PlayOffer[],
  o: {
    raw: boolean;
    indoor: boolean;
    compat: boolean;
    live: readonly LiveCodec[];
    broadcast?: BroadcastCodec;
  },
): PlayCodec[] {
  const has = (codec: PlayCodec) =>
    streams.some((offer) => offer.codec === codec);
  return asCodecs(
    autoFormats({
      indoor: o.indoor,
      compat: o.compat,
      rawOk: o.raw,
      av1: has("av1"),
      hevc: has("hevc"),
      h264: has("h264"),
      live: o.live,
      ...(o.broadcast === undefined ? {} : { broadcast: o.broadcast }),
    }),
  );
}

/** その録画を変換するときに使う、サーバがその場でエンコードできる並び (`Realtime`) */
function realtimeOf(
  info: PlaybackInfo,
  realtime: Realtime,
): readonly LiveCodec[] {
  return info.broadcast === "hevc" ? realtime.uhd : realtime.live;
}

/**
 * **どれで観るか。** 人が選んだコーデックがあれば、それを観られる方法 (ファイルそのまま → その場で流す。MPEG-2 は元の TS)。
 * 観られなければ、または `auto` なら端末に合わせる。
 *
 * **録画しか無い (エンコード済みが無い) ときは、ライブ・追っかけと同じ「その場でエンコード」の順** (`transcodeOrder`。家の中なら
 * MPEG-2 → H.264 → AV1、外ならサーバがその場でエンコードできる並びの順で GPU に載るものが先。サーバは H.265 に変換しないので、
 * H.265 は選ばれない)。4K の局の録画 (`broadcast` が `hevc`) は MPEG-2 の場所に放送の HEVC の詰め替えが入る (家の中なら HEVC → H.264 → AV1)。
 * エンコード済みがあるときは次の順。
 *
 * 1. **そのまま読めるファイル** (AV1 → H.265 → H.264。小さいほうが先。同じ画質なら回線もディスクも使わない)
 * 2. MSE が受け取れる**詰め替え** (エンコード済みと同じコーデック。サーバは軽い。並びは 1 と同じ)
 * 3. MSE が受け取れる**変換** (ライブ・追っかけと同じ「その場でエンコード」の順。家の中なら H.264 → AV1、外ならサーバがその場で
 *    エンコードできる並びの順。サーバはその場でエンコードする。H.265 のストリームは詰め替えだけなので 2 に入る)
 * 4. 中身が分からないファイル (ffprobe が読めなかった) をそのまま渡す。読めなければ観る画面が観られる先を案内する
 *
 * エンコード済みがあるときの自動は MPEG-2 を選ばない (元の TS が残っていれば、選べば観られる)。何も無ければ null
 *
 * @param indoor 開いた名前が家の中か (`#lib/host.ts` の `indoorHost`)。変換するストリームの順に効く
 * @param realtime サーバがその場でエンコードできる並び。外で変換するストリームの順に効く
 */
export function pickOffer(
  info: PlaybackInfo,
  can: MediaAbility,
  choice: CodecChoice | "mpeg2" = "auto",
  indoor = false,
  realtime: Realtime = ALL_REALTIME,
): Picked | null {
  /*
   * 映像の無い録画は音声だけの fMP4 1 つ。AAC を受け取れない端末は無い (ライブの音声だけと同じ) ので、端末には聞かない。
   * テレビのアプリの `?playable=` も映像のコーデックしか言わないので、聞くと選べない
   */
  if (info.video === false) {
    const offer = info.offers.find((o) => o.way === "stream");
    return offer === undefined || offer.codec === "mpeg2"
      ? null
      : { way: "stream", codec: offer.codec, type: AUDIO_TYPE };
  }
  const files = byOrder(
    info.offers.filter((offer) => offer.way === "file"),
    ENCODED_ORDER,
  );
  const streams = info.offers.filter((offer) => offer.way === "stream");
  const raw = playsRaw(info, can);
  if (choice === "mpeg2") {
    if (raw) return RAW;
  } else if (choice !== "auto") {
    const file = files.find(
      (offer) => offer.codec === choice && playsFile(offer, can),
    );
    const stream = streams.find(
      (offer) => offer.codec === choice && playsStream(offer, can),
    );
    const chosen = file ?? stream;
    if (chosen !== undefined) return asPicked(chosen);
  }
  if (files.length === 0) {
    const playable = streams.filter((offer) => playsStream(offer, can));
    const first = transcodeOrder(playable, {
      raw,
      indoor,
      compat: false,
      live: realtimeOf(info, realtime),
      ...(info.broadcast === undefined ? {} : { broadcast: info.broadcast }),
    })[0];
    if (first === undefined) return null;
    if (first === "mpeg2") return RAW;
    const stream = playable.find((offer) => offer.codec === first);
    return stream === undefined ? null : asPicked(stream);
  }
  const order = [
    ...files.filter((offer) => playsFile(offer, can)),
    ...streamOrder(info, can, indoor, realtime),
    ...files,
  ];
  const first = order[0];
  return first === undefined ? null : asPicked(first);
}

/**
 * MSE が受け取れるストリームを選ぶ順。**詰め替え** (エンコード済みと同じコーデック。AV1 → H.265 → H.264) を先に、
 * そのあと**変換** (ライブ・追っかけと同じ「その場でエンコード」の順。`transcodeOrder`)
 */
function streamOrder(
  info: PlaybackInfo,
  can: MediaAbility,
  indoor: boolean,
  realtime: Realtime,
): PlayOffer[] {
  const streams = info.offers.filter((offer) => playsStream(offer, can));
  return [
    ...byOrder(
      streams.filter((offer) => hasFile(info, offer.codec)),
      ENCODED_ORDER,
    ),
    ...byOrder(
      streams,
      transcodeOrder(streams, {
        raw: false,
        indoor,
        compat: false,
        live: realtimeOf(info, realtime),
      }),
    ),
  ];
}

/**
 * **ファイルをそのまま読めなかったときの行き先** (観る画面の `recover`)。`canPlayType` が読めると答えても、
 * `<video>` が入れ物を読めないことがある (iPhone の Safari は Matroska を WebM としてしか読まない)。
 * 中身が分からないファイル (`pickOffer` の最後の手) も同じ。MSE が受け取れるストリームを `pickOffer` と同じ順で選び、
 * 無ければ元の TS (この端末でデコードできるとき)。どれも無ければ null
 */
export function pickStream(
  info: PlaybackInfo,
  can: MediaAbility,
  indoor = false,
  realtime: Realtime = ALL_REALTIME,
): Picked | null {
  const first = streamOrder(info, can, indoor, realtime)[0];
  if (first !== undefined) return asPicked(first);
  return playsRaw(info, can) ? RAW : null;
}

/** `MediaError` の `code` の名前 (HTML の仕様の定数名) */
const MEDIA_ERRORS: Record<number, string> = {
  1: "MEDIA_ERR_ABORTED",
  2: "MEDIA_ERR_NETWORK",
  3: "MEDIA_ERR_DECODE",
  4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
};

/**
 * **再生できなかった理由を 1 行にする** (観る画面の幕に添える・コンソールに出力する)。`<video>` の `MediaError` があれば
 * その定数名とブラウザの文言、無ければ受け取った例外 (`SourceBuffer` が追加を拒否した、など)
 */
export function failureText(
  media: { code: number; message?: string } | null,
  error?: unknown,
): string {
  if (media !== null) {
    const name = MEDIA_ERRORS[media.code] ?? `MediaError ${media.code}`;
    return media.message ? `${name} (${media.message})` : name;
  }
  if (error instanceof Error)
    return error.name === "Error"
      ? error.message
      : `${error.name}: ${error.message}`;
  return error === undefined ? "" : String(error);
}

/** その場で流すストリームを、何をきっかけにリクエストしたか (`remux-player.ts`。`streamOrigin` が幕に添える) */
export type StreamCause =
  "open" | "seek" | "stall" | "retry" | "audio" | "switch";

const STREAM_CAUSE: Record<StreamCause, string> = {
  open: "開いたとき",
  seek: "飛んだとき",
  stall: "詰まって読み直したとき",
  retry: "繋ぎ直したとき",
  audio: "音声を切り替えたとき",
  switch: "画質を切り替えたとき",
};

/**
 * **その場で流すストリームが止まったときに、幕の 1 行へ添える文** (`failureText` の後ろ)。最後にリクエストしたきっかけと
 * その位置 (`from`)、止まった再生位置 (`at`)。開いた直後か、飛んだ・切り替えたあとかを、報告の画面写真から読み分けるため
 */
export function streamOrigin(
  cause: StreamCause,
  from: number,
  at: number,
): string {
  return `${STREAM_CAUSE[cause]}に ${from.toFixed(1)} 秒から読み、${at.toFixed(1)} 秒で止まりました`;
}

/** 幕に添えるコーデックの名前。エンコードするものは設定と同じ (`#lib/hw.ts` の `CODEC_LABEL`) */
const PLAY_CODEC_LABEL: Record<PlayCodec, string> = {
  ...CODEC_LABEL,
  mpeg2: "MPEG-2",
};

/**
 * **形式の名前** (幕に添える 1 行の中の 1 つ)。`pickedText` と `offersText` は、コーデックと出し方をこの言葉で書く。
 *
 * - `file` … `H.264 のファイル`。端末に保存したものは `端末に保存した H.264 のファイル`
 * - `stream` … `H.264 の詰め替え`。サーバがその場でエンコードするものは「変換」
 * - `raw` … `MPEG-2 (元の TS)`
 */
function formatText(
  info: PlaybackInfo | null,
  format: Picked | PlayOffer,
  local = false,
): string {
  const codec = PLAY_CODEC_LABEL[format.codec];
  if (format.way === "raw") return `${codec} (元の TS)`;
  if (format.way === "stream") {
    const how = info !== null && transcodes(info, format) ? "変換" : "詰め替え";
    return `${codec} の${how}`;
  }
  return local ? `端末に保存した ${codec} のファイル` : `${codec} のファイル`;
}

/**
 * **何を再生しようとしたか** (幕に添える 1 行の前半)。形式の名前 (`formatText`) と中身の codecs。報告の画面写真だけで、
 * どの形式で止まったかを読み分けられるようにする。
 *
 * - `file` … `H.264 のファイル (avc1.640028,opus)`
 * - `stream` … `H.264 の詰め替え (video/mp4; codecs="…")`
 * - `raw` … `MPEG-2 (元の TS)`
 */
export function pickedText(
  info: PlaybackInfo | null,
  picked: Picked,
  local = false,
): string {
  const head = formatText(info, picked, local);
  if (picked.way === "raw") return head;
  if (picked.way === "stream") return `${head} (${picked.type})`;
  const codecs = info?.offers.find(
    (offer) => offer.way === "file" && offer.source === picked.source,
  )?.codecs;
  return codecs === undefined ? head : `${head} (${codecs})`;
}

/**
 * サーバが出せるもの (`offers`) を 1 行に。観られるものが無かったときに幕に添える。
 * 形式の名前は `pickedText` と同じ (`formatText`)
 */
export function offersText(info: PlaybackInfo | null): string {
  if (info === null) return "再生の情報を取得できませんでした";
  if (info.offers.length === 0) return "サーバが出せる形式がありません";
  return `サーバが出せる形式: ${info.offers
    .map((offer) => {
      const head = formatText(info, offer);
      return offer.codecs === undefined ? head : `${head} (${offer.codecs})`;
    })
    .join("、")}`;
}

/** codecs の文字列 (`av01.0.08M.08,opus`) の映像のコーデック。読めなければ null */
function videoCodecOf(type: string): LiveCodec | null {
  const head = /codecs="([^".,]*)/.exec(type)?.[1]?.toLowerCase();
  if (head === "av01") return "av1";
  if (head === "hvc1" || head === "hev1") return "hevc";
  if (head === "avc1" || head === "avc3") return "h264";
  return null;
}

/**
 * **端末が再生できる形式 (`?playable=`) を、`pickOffer` に渡す問い合わせにする。** ファイルそのままも fMP4 も、
 * 映像のコーデックが並びにあれば再生できるとみなす (テレビのアプリは Matroska も fMP4 も同じデコーダで読む)。
 * `raw` は元の TS (MPEG-2)
 */
export function playableAbility(formats: readonly LiveFormat[]): MediaAbility {
  const has = (type: string) => {
    const codec = videoCodecOf(type);
    return codec !== null && formats.includes(codec);
  };
  return { play: has, mse: has, mpeg2: formats.includes("raw") };
}

/**
 * **サーバが選ぶ観方** (`playback?playable=` の `auto`)。ブラウザの「自動」と同じ `pickOffer` で選ぶ。
 * `pickOffer` の最後の手 (中身が分からないファイルをそのまま渡す) は、コーデックが並びにあるときだけ使う。
 * 端末が再生できる形式に無いものは返さない。選べなければ null
 */
export function autoPick(
  info: PlaybackInfo,
  formats: readonly LiveFormat[],
  indoor: boolean,
  realtime: Realtime,
): AutoPick | null {
  const picked = pickOffer(
    info,
    playableAbility(formats),
    "auto",
    indoor,
    realtime,
  );
  if (picked === null) return null;
  if (picked.way === "raw") return picked;
  // 映像の無い録画は音声だけ。映像のコーデックを再生できるかは問わない (`pickOffer`)
  if (info.video === false && picked.way === "stream")
    return { way: "stream", codec: picked.codec };
  if (picked.codec === "mpeg2" || !formats.includes(picked.codec)) return null;
  return picked.way === "file"
    ? { way: "file", codec: picked.codec, source: picked.source }
    : { way: "stream", codec: picked.codec };
}

/**
 * **音声を選ぶために、その場で流すほうへ移るときの行き先。** ファイルをそのまま読んでいて、ブラウザが
 * 入れ物の音声を出さない (`video.audioTracks` が無い。Chrome・Firefox の既定) ときに使う。
 * そのままでは 2 本目の音声 (副音声・解説) を選べない。流すほうはサーバが選んだ 1 本を流す (`/stream?audio=`)。
 *
 * 同じコーデックの詰め替え (サーバは軽い) を先に、無ければサーバが並べた順で先頭の変換。MSE が
 * 受け取れるものが無ければ null (= 移れないので、音声の切り替えは出さない)
 */
export function streamForAudio(
  info: PlaybackInfo,
  can: MediaAbility,
  codec: PlayCodec,
): Picked | null {
  const streams = info.offers.filter((offer) => playsStream(offer, can));
  const chosen = streams.find((offer) => offer.codec === codec) ?? streams[0];
  return chosen === undefined ? null : asPicked(chosen);
}

/**
 * **選んでいる音声 (`audio` 本目) のまま `picked` を観る先。** ファイルをそのまま読むと 1 本目が鳴るので、
 * ほかを選んでいれば同じコーデックの詰め替えにする。詰め替えが無ければ (サーバに変換させることになる) ファイルのまま
 */
export function withAudio(
  info: PlaybackInfo,
  can: MediaAbility,
  picked: Picked,
  audio: number,
): Picked {
  if (picked.way !== "file" || audio === 0) return picked;
  const stream = streamForAudio(info, can, picked.codec);
  return stream === null || transcodes(info, stream) ? picked : stream;
}

/**
 * **コーデックのメニューの並び。** `ENCODED_ORDER` (AV1 → H.265 → H.264) の後ろに MPEG-2。
 * ライブ・追っかけのメニュー (`components/player/settings.ts` の `liveCodecs`) と同じ並びにする。
 * 選ぶ順 (`pickOffer`・`pickCanvas`) とは別で、並べるだけに使う
 */
export const MENU_ORDER: readonly PlayCodec[] = [...ENCODED_ORDER, "mpeg2"];

/**
 * **コーデックのメニューに並べるもの。** この端末で観られる方法があるコーデックを `MENU_ORDER` の順に。
 * H.265 はエンコード済みがある録画と 4K の局の元の録画にだけある (その場の変換では作らない)。MPEG-2 は元の TS が残っていて、この端末で
 * デコードできるときだけ。`hidden` は並べない (メニューは `#lib/live-choice.ts` の `WATCH_HIDDEN_CODECS` を渡す。
 * 混んでいるときに勧めるものは全部から選ぶので渡さない)。外すのはメニューだけで、自動 (`pickOffer`) は今までどおり選ぶ
 */
export function codecChoices(
  info: PlaybackInfo,
  can: MediaAbility,
  hidden: readonly PlayCodec[] = [],
): PlayCodec[] {
  // 映像の無い録画は音声だけなので、映像のコーデックは並べない
  if (info.video === false) return [];
  return MENU_ORDER.filter((codec) =>
    codec === "mpeg2"
      ? playsRaw(info, can)
      : !hidden.includes(codec) &&
        info.offers.some(
          (offer) =>
            offer.codec === codec &&
            (playsFile(offer, can) || playsStream(offer, can)),
        ),
  );
}

/*
 * ---------------------------------------------------------------------------
 * 互換モード (`canvas-video.ts`)。**`<video>` を使わず canvas に描く** (`canvas-player.ts`)。
 * サーバから使えるのは流すもの (`stream` の fMP4 と `raw` の元の TS) だけで、ファイルそのままは使わない
 * (端末に保存した Matroska は別の経路で読む。`src/lib/mkv-source.ts`)
 * ---------------------------------------------------------------------------
 */

/**
 * 互換モードで描く形式。**H.265 は描かない。** 描く側 (`raw/support.ts`) は H.264・AV1・MPEG-2 しか
 * 問い合わせない (`ts/fmp4.ts` は H.265 も読むが、サーバが送り出した映像の長さを数えるため)。
 * H.265 だけの録画も、AV1 か H.264 に変換して流せば描ける
 */
export type CanvasCodec = Exclude<PlayCodec, "hevc">;

/** この端末で描ける形式 (`raw/support.ts` の `canvasSupport` と `rawUnsupported`) */
export type CanvasAbility = Record<CanvasCodec, boolean>;

/** 互換モードのメニューに並べるもの。**出せるものは描けなくても並べる** (押せなくして、理由を添える) */
export function canvasChoices(
  info: PlaybackInfo,
  can: CanvasAbility,
): { codec: CanvasCodec; drawable: boolean }[] {
  return (["h264", "av1", "mpeg2"] as const)
    .filter((codec) =>
      info.offers.some(
        (offer) =>
          offer.codec === codec &&
          offer.way === (codec === "mpeg2" ? "raw" : "stream"),
      ),
    )
    .map((codec) => ({ codec, drawable: can[codec] }));
}

/**
 * **互換モードでどれで観るか。** 選んだものが描ければそれ。`auto` か、選んだものが描けなければ次の順。
 *
 * 1. エンコード済みと同じ形式の fMP4 (詰め替え。サーバは軽い)
 * 2. ライブの互換モードと同じ順 (`autoFormats`)。変換する AV1・H.264 を、サーバがその場でエンコードできる並び (`realtime`。GPU が先) の順に。
 *    そのあと元の TS の MPEG-2
 *
 * `avoid` は打ち切った形式 (描いている途中で間に合わなくなった)。何も描けなければ null
 */
export function pickCanvas(
  info: PlaybackInfo,
  can: CanvasAbility,
  choice: CodecChoice | "mpeg2" = "auto",
  avoid: readonly CanvasCodec[] = [],
  realtime: Realtime = ALL_REALTIME,
): CanvasCodec | null {
  const usable = canvasChoices(info, can)
    .filter((item) => item.drawable && !avoid.includes(item.codec))
    .map((item) => item.codec);
  if (choice !== "auto" && choice !== "hevc" && usable.includes(choice))
    return choice;
  const light = usable.filter((c) => c !== "mpeg2" && hasFile(info, c));
  // 互換モードの順は家の中か外かで変わらない
  const rest = asCodecs(
    autoFormats({
      indoor: false,
      compat: true,
      rawOk: usable.includes("mpeg2"),
      av1: usable.includes("av1"),
      hevc: false,
      h264: usable.includes("h264"),
      live: realtimeOf(info, realtime),
    }),
  ).filter((c): c is CanvasCodec => c !== "hevc");
  return [...light, ...rest][0] ?? null;
}

/** その形式のエンコード済みのファイルがあるか (無ければ、流すときにサーバがその場でエンコードする) */
function hasFile(info: PlaybackInfo, codec: PlayCodec): boolean {
  return info.offers.some(
    (offer) => offer.way === "file" && offer.codec === codec,
  );
}

/** 互換モードで、その形式で観るとサーバがその場でエンコードするか (枠を使う。混んでいると断られる) */
export function canvasTranscodes(
  info: PlaybackInfo,
  codec: CanvasCodec,
): boolean {
  return codec !== "mpeg2" && !hasFile(info, codec);
}

/**
 * 選んだもので観るとき、サーバがその場でエンコードするか (枠を使う。混んでいると断られる)。
 * 4K の局の元の録画にある H.265 (`broadcast` が `hevc`) は放送の HEVC の詰め替えで、エンコードしない
 */
export function transcodes(
  info: PlaybackInfo,
  picked: Picked | PlayOffer,
): boolean {
  if (picked.way !== "stream" || hasFile(info, picked.codec)) return false;
  return !(picked.codec === "hevc" && info.broadcast === "hevc");
}

/** `TimeRanges` を配列にしたもの (`[始まり, 終わり]` 秒) */
export type Ranges = readonly (readonly [number, number])[];

/**
 * 区間どうしの小さな隙間は無いものと見る (秒)。映像と音声の先頭が数十 ms ずれるぶん
 * (音声の先頭は AAC の前置きぶん早い) と、ブラウザが跨いで再生する程度の隙間
 */
const GAP = 0.5;

/** `t` を含む区間の終わり (秒)。含む区間が無ければ null */
function endAround(ranges: Ranges, t: number): number | null {
  for (const [start, end] of ranges) {
    if (start <= t + GAP && t < end) return end;
  }
  return null;
}

/** `t` を含む区間の、`t` から先に溜まっている長さ (秒)。含む区間が無ければ 0 */
export function aheadOf(ranges: Ranges, t: number): number {
  const end = endAround(ranges, t);
  return end === null ? 0 : end - t;
}

/** `t` が溜まっている区間に入っているか。始まりは `GAP` だけ手前も、終わりはちょうど (読み終えた所) も入れる */
export function holds(ranges: Ranges, t: number): boolean {
  return ranges.some(([start, end]) => start <= t + GAP && t <= end);
}

/**
 * 飛んだ先 `t` を、**リクエストし直さずに待てば届くか。**
 *
 * - いま溜まっている区間の中なら、そのまま
 * - 読んでいる最中 (`from` からリクエストしたストリームが伸びている) で、その伸びる先の少し先
 *   (`slack` 秒) までなら待つ。10 秒送りのたびにリクエストし直すと、毎回キーフレームまで戻って
 *   詰め直すぶん遅い
 *
 * @param from 読んでいるストリームのリクエストした位置。読んでいなければ null
 */
export function covers(
  ranges: Ranges,
  t: number,
  from: number | null,
  slack: number,
): boolean {
  if (aheadOf(ranges, t) > 0) return true;
  if (from === null || t < from - GAP) return false;
  // リクエストした位置から伸びている区間の末尾。まだ何も届いていなければリクエストした位置
  let end = from;
  for (const [start, stop] of ranges) {
    if (start <= from + GAP && stop >= from) end = Math.max(end, stop);
  }
  return t <= end + slack;
}

/**
 * **段を切り替えるときに、新しいストリームを始める位置** (`remux-player.ts` の `switchTo`)。いまの位置を含む区間の末尾で、
 * それより前に溜まっているものはそのまま再生する。いまの位置が溜まっていなければ、いまの位置。
 *
 * 区間の途中で切ると、残したコマが参照するコマ (後ろの P フレーム) まで消えることがある。末尾なら、残すものは揃っている
 */
export function switchPoint(ranges: Ranges, t: number): number {
  return endAround(ranges, t) ?? t;
}
