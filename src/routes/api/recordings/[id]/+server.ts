import { error, json } from "@sveltejs/kit";

import { removeRecording } from "#lib/server/files.js";
import { recordingJikkyo } from "#lib/server/jikkyo.js";
import { encodedFile } from "#lib/server/library.js";
import { recordingOr404 } from "#lib/server/recording.js";

import type { RequestHandler } from "./$types";

/**
 * 録画の状態を返す。**追っかけ再生の画面が「エンコードが終わったか」を問い合わせる API。**
 * 開いたまま録り終えても追っかけで観続けられるが、エンコードが終われば普通の観る画面
 * (シークも字幕も揃う) に移りたい。
 * 画面は `recordings` の通知 (SSE) を受けるたびにここを読む。
 * 中身は行そのものではなく、判断に要るもの (エンコードできたか・状態・録れた長さ) だけ。
 * `encoded` は**エンコード済みのファイルがあるか**。「エンコードしない」録画は置き場にあるのが
 * 元の TS なので、置き終えても false のまま。
 * `durationMs` は一覧 (`GET api/recordings`) と同じもの。テレビのアプリの追っかけは、ストリームが終わったときに
 * これで「録り終えて最後まで観たか」を確かめる (一覧を丸ごと取り直さずに済む)。
 * `jikkyo` は実況のチャンネルと、元の TS の先頭と録画の終わりの放送時刻 (`{ channel, head, end }`。`server/jikkyo.ts`)。
 * 世帯の設定がオフ・実況の無い局は null。コメントは端末が `GET /api/jikkyo/kakolog` で取得する (録り終えたときに保存したものと denpa-hub の過去ログ)
 */
export const GET: RequestHandler = ({ params }) => {
  const recording = recordingOr404(params.id);
  return json({
    id: recording.id,
    encoded: encodedFile(recording) !== null,
    state: recording.state,
    durationMs: recording.duration_ms,
    jikkyo: recordingJikkyo(recording),
  });
};

/**
 * 録画を消す。**オフライン視聴の後片付けの API** ([docs/offline.md](../../../../../docs/offline.md))。
 *
 * 画面の削除はフォーム (2 回クリックの確認つき) で、これは端末側が
 * 「オフラインで消しておいたものを、オンラインに戻ったときにサーバからも消す」
 * ために呼ぶ (`offline.svelte.ts` の flush)。
 *
 * **何度呼んでも結果は同じ。** outbox は失敗すると再送するので、
 * 既に消えているもの (deleted) には 204 を返して「済んだ」と伝える。
 * 行そのものが無ければ 404 (呼んだ側はこれも「済んだ」と読む)。
 */
export const DELETE: RequestHandler = async ({ params }) => {
  // 消した行も引く (deleted)。「もう消えている」を 204 で伝えるため
  const recording = recordingOr404(params.id, true);
  if (recording.deleted_at !== null) return new Response(null, { status: 204 });

  const refused = removeRecording(recording, "端末から削除");
  if (refused !== null) error(409, refused);
  return new Response(null, { status: 204 });
};
