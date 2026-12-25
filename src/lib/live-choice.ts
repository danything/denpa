/**
 * **どの形式で観るか** (コーデックのメニュー)。「自動」の順はライブ・追っかけ・録画の観る画面で同じ関数 (`autoOrder`・`autoCodec`) から出す。
 * 録画の観る画面の互換モードは、エンコード済みと同じ形式の詰め替えを先にして、そのあとは互換モードの順 (`ts/playback.ts` の `pickCanvas`。下の `autoOrder` の表)。
 * 画面 (`player/core.svelte.ts`・`ts/playback.ts`) とサーバ (`server/viewing.ts` の先回りと、テレビのアプリ向けの `codec=auto`) が同じ決め方をするので、
 * ここに置く (docs/stream.md「どの形式で流すか」)。
 */

import { CODEC_LABEL, HW_CODECS, type HwCodec } from "./hw";
import { LIVE_CODECS, type LiveCodec } from "./live";

/**
 * メニューで選んだもの。`auto` は端末と開いた場所 (家の中か) に合わせる (`autoCodec`)。
 * `raw` は放送のまま (MPEG-2 の局は MPEG-2、4K の局は HEVC。`BroadcastCodec`)。エンコードするものはメニューに 1 つだけ並ぶ (`shownCodec`)。
 * ライブは**端末ごとに覚える** (`LAST_COOKIE` の `choice`)
 */
export type LiveChoice = "auto" | LiveCodec | "raw";

/** 実際にリクエストする形式。エンコードするもの (AV1・H.265・H.264) か、放送のまま (`raw`) */
export type LiveFormat = LiveCodec | "raw";

/**
 * **放送のコーデック。メニューの「放送のまま」はこれを指す。** MPEG-2 TS の局は MPEG-2 (`raw` で元の TS を送り、端末が WASM でデコードする)、
 * 4K の局 (MMT/TLV) は HEVC (`hevc` で放送の HEVC をエンコードせずに fMP4 に詰め替え、MSE で再生する)。
 * 4K の局の `hevc` は詰め替えだけを指し、H.265 にエンコードすることはしない (docs/stream.md「4K の局のライブ」)
 */
export type BroadcastCodec = "mpeg2" | "hevc";

/** 伝送の形式 (`types.Transport`) から放送のコーデック。TLV は 4K の局 */
export function broadcastCodec(transport: "ts" | "tlv"): BroadcastCodec {
  return transport === "tlv" ? "hevc" : "mpeg2";
}

/** 「放送のまま」で実際にリクエストする形式。MPEG-2 の局は `raw`、4K の局は `hevc` (詰め替え) */
export function broadcastFormat(broadcast: BroadcastCodec): LiveFormat {
  return broadcast === "hevc" ? "hevc" : "raw";
}

/**
 * **録画の観る画面のメニューに並べないコーデック** (`ts/playback.ts` の `codecChoices`)。外すのはメニューだけで、
 * 自動は今までどおり選ぶ。ライブと追っかけのメニューは、サーバがその場でエンコードできるもので決める (`shownCodec`・`hiddenCodecs`)
 */
export const WATCH_HIDDEN_CODECS = ["h264", "hevc"] as const;

/**
 * **ライブと追っかけのメニューに並べる、エンコードするコーデック (1 つだけ)。** サーバがその場でエンコードできる並び
 * (`live`。`server/live.ts` の `liveRealtime`。GPU でエンコードできるものが先で、そのあとにソフトウェアの H.264 と、段 0 で間に合うと測ったソフトウェアの SVT-AV1・x265。
 * それぞれの中は AV1 → H.265 → H.264) の先頭から、
 * この端末で再生できるもの (`plays`)。どれも再生できなければ先頭 (押すと代わりの形式に替えて断り書きを出す)。並びが空なら null。
 * その画面で出せない形式 (追っかけ・互換モード・4K の局の H.265) は、呼ぶ側が `live` から外して渡す
 */
export function shownCodec(
  live: readonly LiveCodec[],
  plays: (codec: LiveCodec) => boolean,
): LiveCodec | null {
  return live.find(plays) ?? live[0] ?? null;
}

/**
 * **テレビのアプリのメニューから外すもの** (`GET /api/playback/options` の `hidden`)。エンコードするコーデックのうち、
 * サーバがその場でエンコードできる並び (`live`) の先頭以外。アプリは端末で再生できるかを見ずにこれを外す
 */
export function hiddenCodecs(live: readonly LiveCodec[]): LiveCodec[] {
  return LIVE_CODECS.map((codec) => codec.id).filter((id) => id !== live[0]);
}

/**
 * **覚えていた選択のうち、いま使うもの。** エンコードするものは、いまメニューに並んでいるもの (`shown`) と同じときだけ使い、
 * 違えば自動として扱う (GPU が変わった・前のバージョンで選んだ・4K の局を開いた)。覚えた値は書き換えないので、また並べば選んだものに戻る
 */
export function keptChoice(
  choice: LiveChoice,
  shown: LiveCodec | null,
): LiveChoice {
  return choice === "auto" || choice === "raw" || choice === shown
    ? choice
    : "auto";
}

/** 形式の名前 (メニューと断り書き)。放送のまま (`raw`) は放送のコーデックの名前 */
export function formatLabel(
  format: LiveFormat,
  broadcast: BroadcastCodec = "mpeg2",
): string {
  if (format === "raw")
    return broadcast === "hevc" ? CODEC_LABEL.hevc : "MPEG-2";
  return LIVE_CODECS.find((codec) => codec.id === format)?.label ?? format;
}

/**
 * 覚えていた選択を読む。**どの選択でもない値・前の形式の cookie (`codec`・`raw` だけで `choice` が無い) は自動。**
 * H.265・H.264 もそのまま読む。いまメニューに並んでいないものを自動として扱うのは `keptChoice`
 */
export function readChoice(value: unknown): LiveChoice {
  return value === "av1" ||
    value === "hevc" ||
    value === "h264" ||
    value === "raw"
    ? value
    : "auto";
}

/** エンコード済みのコーデック (録画の観る画面で選ぶもの)。並びは GPU でエンコードする順 (`HW_CODECS`) と同じ */
type EncodedCodec = HwCodec;

/**
 * **「自動」の順。ライブ・追っかけ・録画の観る画面で、この 1 つで決める。** その画面で出せない形式
 * (追っかけの H.265 など) は呼ぶ側が並びから外すだけにする。
 *
 * | 場面 | 家の中 (`indoor`) | 外 | 互換モード (`compat`。canvas に描く) |
 * | --- | --- | --- | --- |
 * | その場でエンコード (ライブ・追っかけ・録画の観る画面の変換) | MPEG-2 → H.264 → AV1 → H.265 | AV1 → H.265 → H.264 | AV1 → H.264 → MPEG-2 |
 * | 4K の局のライブ (`broadcast` が `hevc`) | HEVC → H.264 → AV1 | AV1 → H.264 | AV1 → H.264 (canvas は HEVC を描かない) |
 * | エンコード済み (`encoded`。録画の観る画面) | AV1 → H.265 → H.264 | AV1 → H.265 → H.264 | 同じ形式の詰め替え → 上の互換モードの順 (`ts/playback.ts` の `pickCanvas`) |
 *
 * - 家の中は**開くまでの速さ**を採る。MPEG-2 はエンコードせずに済み、画質も放送のまま。次はエンコードの立ち上がりが速い H.264
 * - 外は**回線**を採る。放送のままは 1 局で 15 Mbit/s ほどあり太すぎる。同じ画質で小さい順 (AV1 → H.265 → H.264)
 * - 互換モードで MPEG-2 を後ろにするのは、エンコードしたものより canvas に描くのが重いから
 * - エンコード済みは小さい順。もうエンコードしてあるので、開く速さはコーデックで変わらない
 * - **4K の局は、放送のまま (MPEG-2) の場所に HEVC (詰め替え) を入れる。** H.265 にエンコードすることはしないので、
 *   エンコードする H.265 は並べない。外で放送のままを選ばないのは MPEG-2 の局と同じ (4K の HEVC は 1 局で約 33 Mbit/s)
 * - 上の表は GPU の有無を見ない基準の順。外と互換モードのエンコードする形式は、実際にはサーバがその場でエンコードできる並び (GPU が先) で選ぶ (`autoCodec`)
 */
export function autoOrder(scene: "encoded"): readonly EncodedCodec[];
export function autoOrder(scene: {
  indoor: boolean;
  compat: boolean;
  broadcast?: BroadcastCodec;
}): readonly LiveFormat[];
export function autoOrder(
  scene:
    | "encoded"
    | { indoor: boolean; compat: boolean; broadcast?: BroadcastCodec },
): readonly LiveFormat[] {
  if (scene === "encoded") return HW_CODECS;
  if (scene.broadcast === "hevc") {
    if (scene.compat) return ["av1", "h264"];
    return scene.indoor ? ["hevc", "h264", "av1"] : ["av1", "h264"];
  }
  if (scene.compat) return ["av1", "h264", "raw"];
  return scene.indoor
    ? ["raw", "h264", "av1", "hevc"]
    : ["av1", "hevc", "h264"];
}

/**
 * **ライブ・追っかけと、録画の観る画面でその場でエンコードするものの「自動」の形式。** `autoOrder` の順で、使えるもの (`rawOk`・`av1`・`hevc`・`h264`) の先頭。どれも
 * 使えなければ null。
 *
 * `rawOk` は「この端末で MPEG-2 をデコードできて、まだ打ち切っていない」、`av1`・`hevc`・`h264` は「受け取れて (互換モードなら
 * 描けて)、まだ打ち切っていない」。TS の局の追っかけと互換モードでは呼ぶ側が `hevc` を false にする。どれをやめたかは呼ぶ側が持つ。
 * **エンコードする形式は、サーバがその場でエンコードできる並び (`live`。`server/live.ts` の `liveRealtime`) にあるものを先に選ぶ**
 * (メニューの `shownCodec` と同じ並び)。**外と互換モードでは、エンコードする形式を `live` の順に選ぶ。** `live` は GPU に載るものが先なので、
 * GPU で H.265 を出せてソフトウェアの SVT-AV1 も間に合うサーバでは、外でも H.265 から始まる (CPU を録画のエンコードに残す)。
 * `live` の中の順は外の順 (AV1 → H.265 → H.264) と同じなので、GPU だけ・ソフトウェアだけのサーバでは今までと変わらない。
 * 家の中は開くまでの速さを採り、`autoOrder` の順 (MPEG-2 → H.264 → AV1 → H.265) のまま。
 * `live` に使えるものが無ければ、ほかの形式も選ぶ (H.264 を再生できない端末でも、AV1 をソフトウェアでエンコードして流せる)。
 * 4K の局 (`broadcast` が `hevc`) の `hevc` は「放送の HEVC (2160p・10 ビット・HLG) を再生できる」で、詰め替えなので `live` は見ない (`#lib/hevc-4k.ts`)
 */
export function autoCodec(o: AutoScene): LiveFormat | null {
  return autoFormats(o)[0] ?? null;
}

/** 「自動」で選ぶ場面と、使えるもの (`autoCodec`) */
interface AutoScene {
  indoor: boolean;
  rawOk: boolean;
  av1: boolean;
  hevc: boolean;
  h264: boolean;
  compat: boolean;
  live: readonly LiveCodec[];
  broadcast?: BroadcastCodec;
}

/**
 * **「自動」で選ぶ順に並べた、使えるもの全部。** 先頭が `autoCodec`。録画の観る画面は、その場でエンコードするストリームを
 * この順に選ぶ (`ts/playback.ts` の `pickOffer`。端末が受け取れなかったものを飛ばして次へ進むので、先頭だけでなく並びを使う)
 */
export function autoFormats(o: AutoScene): LiveFormat[] {
  const order = autoOrder(o);
  const can = (format: LiveFormat) => (format === "raw" ? o.rawOk : o[format]);
  const listed = order.filter(
    (format) =>
      can(format) &&
      (format === "raw" ||
        o.live.includes(format) ||
        (format === "hevc" && o.broadcast === "hevc")),
  );
  // 外と互換モードは `live` の順 (GPU が先)。`live` に無い形式 (4K の局の H.265 と、互換モードの MPEG-2) は
  // `live` のあとに、`autoOrder` の順で並べる
  const rank = (format: LiveFormat) => {
    const at = format === "raw" ? -1 : o.live.indexOf(format);
    return at === -1 ? o.live.length + order.indexOf(format) : at;
  };
  const first =
    o.indoor && !o.compat
      ? listed
      : [...listed].sort((a, b) => rank(a) - rank(b));
  // `live` に使えるものが無ければ、ほかの形式も `autoOrder` の順に
  return [
    ...first,
    ...order.filter((format) => can(format) && !first.includes(format)),
  ];
}
