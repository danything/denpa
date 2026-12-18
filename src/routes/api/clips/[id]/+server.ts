import { error, json } from "@sveltejs/kit";

import { parseLayerPatch } from "#lib/clips.js";
import {
  ClipError,
  clipOr404,
  deleteClips,
  setClipLayers,
} from "#lib/server/clips.js";
import { emit } from "#lib/server/events.js";

import type { RequestHandler } from "./$types";

/** 1 枚の情報 (`Clip`)。画像は `/image` (そのまま)・`/small` (一覧用) */
export const GET: RequestHandler = ({ params }) => {
  const { file: _, ...clip } = clipOr404(params.id);
  return json(clip);
};

/**
 * 字幕・コメントを出し入れする。本文は `{ "captions": false }` のように変えたいものだけ (`parseLayerPatch`)。
 * 元の画像から重ね直して `Clip` を返す。持っていない重ねなら 400、元の画像が無いか途中で消されたら 404
 */
export const PATCH: RequestHandler = async ({ params, request }) => {
  const clip = clipOr404(params.id);
  const patch = parseLayerPatch(await request.json().catch(() => null));
  if (patch === null)
    error(400, "captions・comments を true か false で送ってください");
  try {
    const { file: _, ...changed } = await setClipLayers(clip.id, patch);
    emit("clips");
    return json(changed);
  } catch (thrown) {
    if (thrown instanceof ClipError) error(thrown.status, thrown.message);
    throw thrown;
  }
};

/** 1 枚消す。画像も一緒に。もう無ければ 404 */
export const DELETE: RequestHandler = ({ params }) => {
  const clip = clipOr404(params.id);
  try {
    deleteClips([clip.id]);
  } catch (thrown) {
    if (thrown instanceof ClipError) error(thrown.status, thrown.message);
    throw thrown;
  }
  emit("clips");
  return new Response(null, { status: 204 });
};
