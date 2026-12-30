import { error } from "@sveltejs/kit";

import { askedTrack } from "#lib/arib.js";
import { parseId } from "#lib/id.js";
import { chaseMedia, chaseStream, parsePlayable } from "#lib/server/live.js";
import { TLV_TYPE } from "#lib/server/tuner.js";
import { askedFormat, liveAudioOnly } from "#lib/server/viewing.js";
import {
  BUSY,
  CODEC_HEADER,
  NO_FORMAT,
  RUNG_HEADER,
} from "#lib/ts/playback.js";

import type { RequestHandler } from "./$types";

/**
 * **追っかけ再生を HTTP で流す** (画面の外のもの向けのエンドポイント。docs/api.md)。テレビのアプリが、
 * 録画中 (とエンコードが終わる前) の録画を観るのに使う。
 *
 * `?codec=` は `h264` (既定) / `av1` / `raw` / `auto`。`h264` と `av1` は画面の追っかけと同じ再エンコードの
 * fMP4、`raw` はエンコードせずに元の TS (MPEG-2) をそのまま。`auto` は端末が再生できる形式 (`?playable=`) から
 * サーバが「自動」の順で選ぶ (H.265 は出さない。`viewing.askedFormat`)。選べなければ 406。どれも中身の形式を `X-Denpa-Codec` で返す
 * (`av1` は、サーバがその場で出せないか CPU に残りが無ければ H.264 にして `h264` を返す。`live.liveCodec`)。
 * `?from=<秒>` で先頭からの位置を選ぶ (シークはリクエストし直す)。`?audio=<音声ID>` (一覧の `audios` の `id`) でエンコードする音声を選ぶ
 * (無いものは主音声、`raw` では効かない)。`?rung=1〜3` で回線に合わせて画質を下げる (`#lib/rungs.ts`。コーデックは `?playable=` から
 * サーバが選ぶ)。伸びているファイルを追い読みし、録り終えて末尾まで読んだら閉じる
 * (`live.ts` の `chaseStream`)。再エンコードはその場の変換の枠 (`server/transcode.ts`) を使い、
 * 埋まっていれば 503。`?audio=only` は音声だけ (AAC の fMP4。ライブの `?audio=only` と同じ。枠を使わない。`?rung=` を付けると音声は 96k)。
 *
 * 4K の局の録画 (`.mmts`) は、`hevc` が放送の HEVC の詰め替え (枠を使わない)、`raw` が 1 局に絞った TLV (`application/x-arib-tlv`)。
 * TS で送る 4K の局の録画 (`.m2ts`。録画の PMT で分かる) は、`hevc` が放送の HEVC を写したもの (枠を使わない)、`raw` が元の TS。
 * どちらも `auto` と段の選び方は 4K の局のもの (`viewing.askedFormat` の `broadcast`。`live.chaseMedia`)
 */
export const GET: RequestHandler = ({ params, url }) => {
  const id = parseId(params.id);
  if (id === null) error(400, "録画 ID が不正です");
  const { transport, broadcast } = chaseMedia(id);
  const asked = liveAudioOnly(url) ?? askedFormat(url, "chase", {}, broadcast);
  if (asked === null) error(406, NO_FORMAT);
  const { codec, rung } = asked;
  const from = Number(url.searchParams.get("from") ?? 0);
  const opened = chaseStream(
    id,
    codec,
    Number.isFinite(from) ? Math.max(0, from) : 0,
    askedTrack(url.searchParams.get("audio")),
    rung,
    parsePlayable(url.searchParams.get("playable")),
  );
  if (opened === null) error(404, "録画がないか、まだ何も録画されていません");
  if (opened === "busy") error(503, BUSY);
  return new Response(opened.stream, {
    headers: {
      // 実際に流す形式で決める。4K の局の録画の raw は 1 局に絞った TLV (ライブの 4K の局の `codec=raw` と同じ)
      "Content-Type":
        opened.codec === "audio"
          ? "audio/mp4"
          : opened.codec !== "raw"
            ? "video/mp4"
            : transport === "tlv"
              ? TLV_TYPE
              : "video/mp2t",
      "Cache-Control": "no-store",
      // CPU に残りが無いなどで AV1 を H.264 に替えたら、替えたほうを返す (`live.liveCodec`)
      [CODEC_HEADER]: opened.codec,
      ...(opened.codec === "raw" ? {} : { [RUNG_HEADER]: String(rung) }),
    },
  });
};
