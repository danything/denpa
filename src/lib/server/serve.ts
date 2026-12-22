import { recordingFile } from "./recording-io";

/**
 * `Range` を読む。範囲は両端を含む。無い・読めない形式なら null (全部を返す)、大きさに収まらなければ `"unsatisfiable"` (416)。
 * `bytes=100-` も `bytes=-500` (末尾から) も来る
 */
export function parseRange(
  header: string | null,
  size: number,
): { from: number; to: number } | "unsatisfiable" | null {
  const match =
    header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;
  const [, fromRaw, toRaw] = match;
  let from: number;
  let to: number;
  if (fromRaw === "") {
    const suffix = Number(toRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
    from = Math.max(0, size - suffix);
    to = size - 1;
  } else {
    from = Number(fromRaw);
    to = toRaw === "" ? size - 1 : Math.min(Number(toRaw), size - 1);
  }
  if (!Number.isFinite(from) || from >= size || to < from)
    return "unsatisfiable";
  return { from, to };
}

/**
 * 録画のファイルをそのまま返す。Range に対応する。
 *
 * プレイヤーは Range でシークする。対応していないと、
 * プレイヤーによっては全部落とし終わるまで早送りできない。
 *
 * 大きさと中身は、同じく開いたファイルから取る (`recording-io.recordingFile`)。取り込んだ TS が取り込んだときのファイルで
 * なくなっていれば、無いときと同じく 404 にする (理由は recording-io がログに出す)
 */
export function serveFile(
  path: string,
  contentType: string,
  request: Request,
): Response {
  const file = recordingFile(path);
  if (file instanceof Error) return new Response("not found", { status: 404 });
  const { size } = file;

  const base: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
  };
  if (request.method === "HEAD") {
    file.close();
    return new Response(null, {
      headers: { ...base, "Content-Length": String(size) },
    });
  }

  const range = parseRange(request.headers.get("range"), size);
  if (range === "unsatisfiable") {
    file.close();
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  }
  if (range === null) {
    return new Response(file.stream(), {
      headers: { ...base, "Content-Length": String(size) },
    });
  }

  const { from, to } = range;
  // `to` は Range と同じく末尾を含む
  return new Response(file.stream(from, to + 1), {
    status: 206,
    headers: {
      ...base,
      "Content-Length": String(to - from + 1),
      "Content-Range": `bytes ${from}-${to}/${size}`,
    },
  });
}

/** ファイルの ETag (大きさと更新時刻)。中身を読まずに「変わったか」だけを見る */
export function fileEtag(stat: { size: number; mtimeMs: number }): string {
  return `"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"`;
}

/**
 * `If-None-Match` がこの ETag に当たるか。前段の proxy が弱い形式 (`W/"…"`) にしたり、
 * いくつも並べたりしても当たりにする
 */
export function etagMatches(request: Request, tag: string): boolean {
  return (request.headers.get("if-none-match") ?? "")
    .split(",")
    .some((t) => t.trim().replace(/^W\//, "") === tag);
}
