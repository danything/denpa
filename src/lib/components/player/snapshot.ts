import { CLIP_BYTES_MOST } from "#lib/clips.js";
import type { Notice } from "#lib/components/Toasts.svelte";
import { pad } from "#lib/format.js";

/** 写す 1 コマ。`<video>` か、canvas で描いているときに worker から貰ったフレーム (`raw/engine.ts` の `grab`) */
export interface Frame {
  image: CanvasImageSource;
  width: number;
  height: number;
}

/** いま映している `<video>` の 1 コマ。まだフレームが来ていなければ null */
export function videoFrame(video: HTMLVideoElement | null): Frame | null {
  if (video === null || video.videoWidth === 0) return null;
  return { image: video, width: video.videoWidth, height: video.videoHeight };
}

/** `<video>` のいまのコマを、その場で写した canvas。まだ映していない・写せないなら null */
export function copyFrame(
  video: HTMLVideoElement | null,
): HTMLCanvasElement | null {
  const frame = videoFrame(video);
  if (frame === null) return null;
  const copy = document.createElement("canvas");
  copy.width = frame.width;
  copy.height = frame.height;
  try {
    copy.getContext("2d")?.drawImage(frame.image, 0, 0);
  } catch {
    return null;
  }
  return copy;
}

/**
 * **canvas で描いているとき (MPEG-2・互換モード) は worker に 1 枚貰う。** 映像は worker の canvas にあって、
 * `<video>` は空のまま (`raw/engine.ts`)
 */
export async function grabbedFrame(
  bitmap: Promise<ImageBitmap | null>,
): Promise<Frame | null> {
  const image = await bitmap;
  return image === null
    ? null
    : { image, width: image.width, height: image.height };
}

/**
 * ファイル名に使えない字。Windows が断る `\ / : * ? " < > |` と制御文字。
 * 番組名には「／」(全角) や「:」がよく入る。全角は通るので残し、半角だけ替える
 */
const FORBIDDEN = /[\\/:*?"<>|\p{Cc}]/gu;
/** 名前の上限 (字)。**長い番組名で 255 バイトを超えない**ように (日本語は 1 字 3 バイト) */
const NAME_MOST = 60;

/**
 * 切り抜きのファイル名。`番組名_YYYYMMDD-HHMMSS.png` (時刻は撮った瞬間。拡張子は `extension`)。
 *
 * **時刻は秒まで入れる。** 同じ番組を何枚も撮ると名前がぶつかり、ブラウザが「(1)」を
 * 足していくか、共有先 (写真アプリ) で上書きの確認が出る
 */
export function shotName(title: string, at: Date, extension = "png"): string {
  const name =
    title
      .replace(FORBIDDEN, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, NAME_MOST)
      // 末尾の点と空白は Windows が保存するときに削る
      .replace(/[. ]+$/, "") || "denpa";
  const day = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `${name}_${day}-${time}.${extension}`;
}

/**
 * **指の端末では共有に渡す。** スマホで `<a download>` からダウンロードすると「ファイル」の奥に
 * 入るだけで、写真には並ばない (iOS)。共有シートなら「画像を保存」で写真へ、そのまま
 * LINE などへも送れる。PC にも共有の API を持つブラウザがある (Chrome・Safari) が、
 * あちらはダウンロードするほうが早いので使わない
 */
function prefersShare(file: File): boolean {
  if (
    typeof navigator.share !== "function" ||
    typeof navigator.canShare !== "function"
  )
    return false;
  if (!window.matchMedia("(pointer: coarse)").matches) return false;
  try {
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/** ダウンロードする。**URL はすぐには捨てない**。Safari と Firefox は押した直後に捨てるとダウンロードし損ねる */
function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 映像と同じ縦横の空の canvas。作れなければ null */
function blankCanvas(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  return ctx === null ? null : { canvas, ctx };
}

/**
 * いまの 1 コマを 1 枚の canvas に写し、`layers` (映像と同じ縦横の重ね) を下から順に重ねる。
 * 重ねを渡さなければ映像だけ。まだフレームが来ていなければ null
 */
export function composeFrame(
  frame: Frame | null,
  layers: (HTMLCanvasElement | null)[] = [],
): HTMLCanvasElement | null {
  if (frame === null || frame.width === 0) return null;
  const made = blankCanvas(frame.width, frame.height);
  if (made === null) return null;
  const { canvas, ctx } = made;
  ctx.drawImage(frame.image, 0, 0, canvas.width, canvas.height);
  for (const layer of layers)
    if (layer !== null) ctx.drawImage(layer, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** 透けていない画素が 1 つでもあるか (何も描かれていない重ねは送らない) */
function inked(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): boolean {
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) return true;
  return false;
}

/**
 * **字幕の重ね。** 出している字幕の canvas を映像の縦横に引き伸ばして、透明な canvas に写す
 * (重ねたときに観ていた画面と同じ所へ来る)。出していない・何も描かれていなければ null
 */
export function captionLayer(
  caption: HTMLCanvasElement | null,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  if (caption === null || caption.width <= 1) return null;
  const made = blankCanvas(width, height);
  if (made === null) return null;
  made.ctx.drawImage(caption, 0, 0, width, height);
  return inked(made.ctx, width, height) ? made.canvas : null;
}

/** 画面の上の箱 (CSS px) */
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 画面に出ている実況のコメント 1 件 */
interface ShownComment {
  text: string;
  /** いま見えている箱 (CSS px。`getBoundingClientRect`。流れている途中の位置) */
  box: Box;
  /** 字の書体 (canvas の `font` の形式) と色 */
  font: string;
  color: string;
}

/** 重ねに描くコメント 1 件。位置は映像の枠の左上からの CSS px */
interface CommentSpot {
  text: string;
  font: string;
  color: string;
  /** 字の左端と、行の縦の中ほど */
  x: number;
  y: number;
}

/**
 * **コメントの置き場所。** 枠 (`frame`。映像を 16:9 に収めた所) に掛かっているものだけを、枠の左上からの位置にする。
 * 流れて枠の外に出たもの・まだ入ってきていないものは描かない
 */
export function commentSpots(
  frame: Box,
  comments: ShownComment[],
): CommentSpot[] {
  return comments
    .filter(
      ({ box }) =>
        box.width > 0 &&
        box.left < frame.left + frame.width &&
        box.left + box.width > frame.left &&
        box.top < frame.top + frame.height &&
        box.top + box.height > frame.top,
    )
    .map(({ text, font, color, box }) => ({
      text,
      font,
      color,
      x: box.left - frame.left,
      y: box.top - frame.top + box.height / 2,
    }));
}

/** 実況の字の透明度。`JikkyoLayer` の `.comment` と同じ */
const COMMENT_OPACITY = 0.5;
/** 黒い縁の幅 (CSS px)。`JikkyoLayer` の `text-shadow` と同じく斜め 4 方向にずらして描く */
const OUTLINE = 1;
const OUTLINE_SHIFTS = [
  [-OUTLINE, -OUTLINE],
  [OUTLINE, -OUTLINE],
  [-OUTLINE, OUTLINE],
  [OUTLINE, OUTLINE],
] as const;

/** 押した瞬間のコメントの枠 (CSS px) と、そこに掛かっているコメント */
interface CommentScene {
  area: Box;
  spots: CommentSpot[];
}

/**
 * **いま流れているコメントを読む** (押した瞬間に。コメントは動き続けるので、フレームを待つ前に)。
 * 位置は DOM から読む (`getBoundingClientRect`。CSS の `translateX` で動いている途中の所)。
 * コメントの層はプレイヤーに 1 つ (`JikkyoLayer`) なので、画面から探す。流していない・枠に 1 件も無ければ null
 */
export function readComments(): CommentScene | null {
  const frame = document.querySelector<HTMLElement>(
    '[data-testid="jikkyo-layer"] [data-frame]',
  );
  if (frame === null) return null;
  const area = frame.getBoundingClientRect();
  if (area.width <= 0 || area.height <= 0) return null;
  const shown: ShownComment[] = [];
  for (const node of frame.querySelectorAll<HTMLElement>(
    '[data-testid="jikkyo-comment"]',
  )) {
    const style = getComputedStyle(node);
    shown.push({
      text: node.textContent ?? "",
      box: node.getBoundingClientRect(),
      font: `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
      color: style.color,
    });
  }
  const spots = commentSpots(area, shown);
  return spots.length === 0 ? null : { area, spots };
}

/**
 * **実況のコメントの重ね。** 読んでおいたコメント (`readComments`) を、見えていた位置のまま透明な canvas に描く。
 * 枠の CSS px から映像の画素へ引き伸ばす。字の書体・色・黒い縁・透明度は観ている画面と同じ
 * (この端末で書いたものの縦線 `mine-line` は描かない)。コメントが無ければ null
 */
export function commentLayer(
  scene: CommentScene | null,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  if (scene === null) return null;
  const { area, spots } = scene;

  // いったん濃いまま描いて、まとめて透かす (1 件ずつ透かすと、縁と字が重なった所だけ濃くなる)
  const solid = blankCanvas(width, height);
  const layer = blankCanvas(width, height);
  if (solid === null || layer === null) return null;
  const { ctx } = solid;
  ctx.setTransform(width / area.width, 0, 0, height / area.height, 0, 0);
  ctx.textBaseline = "middle";
  for (const spot of spots) {
    ctx.font = spot.font;
    ctx.fillStyle = "#000";
    for (const [dx, dy] of OUTLINE_SHIFTS)
      ctx.fillText(spot.text, spot.x + dx, spot.y + dy);
    ctx.fillStyle = spot.color;
    ctx.fillText(spot.text, spot.x, spot.y);
  }
  layer.ctx.globalAlpha = COMMENT_OPACITY;
  layer.ctx.drawImage(solid.canvas, 0, 0);
  return layer.canvas;
}

export function pngOf(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

/** 画像 (サーバの AVIF など、ブラウザが読める形式) を PNG にし直す。クリップボードに置けるのは PNG だけなので */
export async function pngFromImage(blob: Blob): Promise<Blob | null> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.drawImage(bitmap, 0, 0);
    return await pngOf(canvas);
  } finally {
    bitmap.close();
  }
}

/** 画像をクリップボードに置けるブラウザか (https か localhost で、`ClipboardItem` があるとき) */
export function canCopyImage(): boolean {
  return (
    typeof ClipboardItem !== "undefined" &&
    navigator.clipboard?.write !== undefined
  );
}

/**
 * PNG をクリップボードに置く。置けたら true、断られた・PNG にできなかったら false。
 * **押した直後に呼ぶ。** Safari は押した直後の `clipboard.write` しか通さないので、中身は Promise のまま渡して後から解決する
 */
export function copyImage(png: Promise<Blob | null>): Promise<boolean> {
  const item = png.then(
    (blob) => blob ?? Promise.reject(new Error("PNG にできませんでした")),
  );
  return navigator.clipboard
    .write([new ClipboardItem({ "image/png": item })])
    .then(
      () => true,
      () => false,
    );
}

/** サーバへ送るときの画質 (WebP・JPEG の 0〜1)。上限に収まるまでこの順に下げる */
const QUALITIES = [0.92, 0.85, 0.75, 0.6];

function encoded(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

let webp: Promise<boolean> | null = null;
/**
 * WebP を作れるブラウザか。**1 画素の canvas で一度だけ試す。** 作れないブラウザ (Safari) は PNG を返してくるので、
 * 1080 の 1 コマで試すと、捨てる PNG を作るのに押すたび時間を取られる
 */
function encodesWebp(): Promise<boolean> {
  webp ??= new Promise((resolve) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    canvas.toBlob((blob) => resolve(blob?.type === "image/webp"), "image/webp");
  });
  return webp;
}

/** 送る映像の形式。WebP (作れないブラウザでは JPEG) */
async function uploadType(): Promise<string> {
  return (await encodesWebp()) ? "image/webp" : "image/jpeg";
}

/** いちばん高い画質で 1 回作る。`uploadBlob` に `first` で渡すと、上限を決める前から作り始められる */
function firstUpload(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return uploadType().then((type) => encoded(canvas, type, QUALITIES[0]!));
}

/**
 * **サーバへ送る映像。** PNG は 1080 で数 MB になり、本文の上限 (`CLIP_BYTES_MOST`) を超えるので、
 * WebP (作れないブラウザ (Safari) では JPEG) にして、`most` バイトに収まるまで画質を下げる。
 * サーバは受けたものを AVIF にし直すので、ここは見た目が崩れない程度でよい。収まらなければ null。
 * `first` はいちばん高い画質で作り始めたもの (`firstUpload`)。
 *
 * 細かい映像 (ノイズ・スポーツ・紙吹雪) は 1080 だといちばん高い画質で上限を超える。1 回のエンコードは 200 ms 前後かかり、
 * 1 段ずつ順に作り直すと 1 秒ほど待たせたので、**WebP は超えたら残りの画質をまとめて作り始め**、収まったうちでいちばん高い画質を使う。
 * Chromium は WebP のエンコードを並べて進めるので、待つのは 2 回ぶんほどになる見込み (測っていない)。
 * 収まった後も、低い画質のエンコードは最後まで動いて捨てられる (超えたときだけで、待ち時間を縮めるほうを取る)。
 * JPEG (Safari) は 1 段ずつ作る。WebKit はエンコードをメインスレッドで進めるとみられ (確かめていない)、
 * まとめて作ると映像が長く止まり、速くもならないため
 */
async function uploadBlob(
  canvas: HTMLCanvasElement,
  most = CLIP_BYTES_MOST,
  first: Promise<Blob | null> = firstUpload(canvas),
): Promise<Blob | null> {
  const type = await uploadType();
  const best = await first;
  if (best === null) return null;
  if (best.size <= most) return best;
  const lower = QUALITIES.slice(1);
  const rest =
    type === "image/webp"
      ? lower.map((quality) => encoded(canvas, type, quality))
      : lower.map((quality) => () => encoded(canvas, type, quality));
  for (const blob of rest) {
    const made = await (typeof blob === "function" ? blob() : blob);
    if (made === null) return null;
    if (made.size <= most) return made;
  }
  return null;
}

/** multipart の区切りと部分の先頭のぶん (バイト)。3 つの部分で数百バイトなので、多めに */
const FORM_SLACK = 4 * 1024;
/** 重ねを除いて映像に残したい大きさ。これより狭ければ重ねをやめて 1 枚にする (画質を下げても入らない) */
const FRAME_LEAST = 64 * 1024;

/** 送る重ね (映像と同じ縦横)。出していなかったものは null */
export interface ClipLayerCanvases {
  captions: HTMLCanvasElement | null;
  comments: HTMLCanvasElement | null;
}

/**
 * 映像に使える大きさ (バイト)。本文の上限から区切りのぶんと重ね (PNG) を引いたもの。
 * 重ねが無い・狭すぎて映像が入らないなら null (重ねたものを 1 枚で送る)
 */
export function frameRoom(layerBytes: number[]): number | null {
  if (layerBytes.length === 0) return null;
  const room =
    CLIP_BYTES_MOST - FORM_SLACK - layerBytes.reduce((a, b) => a + b, 0);
  return room >= FRAME_LEAST ? room : null;
}

/**
 * **`POST /api/clips` の本文。** 映像 (`frame`) と、出していた重ね (`captions`・`comments`。透明な PNG) を
 * 分けて送る (あとから出し入れできる)。合わせて本文の上限に収まるよう、重ねの残りで映像の画質を下げる。
 * 映像はいちばん高い画質のものを重ねの PNG と並べて作る (続けて作るより 2〜3 割速い)。
 *
 * 重ねが大きすぎて映像が入らないときは、**重ねたもの (`composite`) を映像として 1 枚だけ送る** (出し入れはできないが、
 * 撮ったものは残る)。それも収まらなければ null
 */
export async function clipForm(
  frame: HTMLCanvasElement,
  layers: ClipLayerCanvases,
  composite: HTMLCanvasElement,
): Promise<FormData | null> {
  const form = new FormData();
  const shown = (["captions", "comments"] as const).filter(
    (name) => layers[name] !== null,
  );
  if (shown.length > 0) {
    const first = firstUpload(frame);
    const made = await Promise.all(
      shown.map(async (name) => [name, await pngOf(layers[name]!)] as const),
    );
    const pngs = made.filter(
      (entry): entry is readonly [(typeof shown)[number], Blob] =>
        entry[1] !== null,
    );
    const room = frameRoom(pngs.map(([, png]) => png.size));
    const blob = room === null ? null : await uploadBlob(frame, room, first);
    if (blob !== null) {
      form.append("frame", blob, `frame.${extensionOf(blob)}`);
      for (const [name, png] of pngs) form.append(name, png, `${name}.png`);
      return form;
    }
  }
  const whole = await uploadBlob(composite, CLIP_BYTES_MOST - FORM_SLACK);
  if (whole === null) return null;
  form.append("frame", whole, `frame.${extensionOf(whole)}`);
  return form;
}

function extensionOf(blob: Blob): string {
  return blob.type === "image/jpeg" ? "jpg" : blob.type.replace("image/", "");
}

/** どこで撮ったか。サーバはこれで番組を引く (`POST /api/clips`) */
export type ClipWhere =
  | {
      place: "watch" | "chase";
      recording: number;
      /** 位置 (秒)。観ているものの物差し */
      at: number;
      /** 観ているもの (`ts` / `encoded` / `hevc` / `alt`。`#lib/source.ts` の `FileSource`)。分からなければ undefined */
      source: string | undefined;
    }
  | {
      place: "live";
      service: number;
      /** 映していたコマの放送時刻 (unix ms)。分からなければ null (サーバが受け取った時刻にする) */
      aired: number | null;
    };

/** `POST /api/clips` の URL の問い合わせ */
export function clipParams(
  where: ClipWhere,
  captions: string,
): URLSearchParams {
  const params = new URLSearchParams({ place: where.place });
  if (where.place === "live") {
    params.set("service", String(where.service));
    if (where.aired !== null)
      params.set("aired", String(Math.round(where.aired)));
  } else {
    params.set("recording", String(where.recording));
    params.set("at", where.at.toFixed(3));
    if (where.source !== undefined) params.set("source", where.source);
  }
  if (captions !== "") params.set("captions", captions);
  return params;
}

/**
 * **端末に保存する** (サーバに置けなかったとき)。PNG にして `keepOnDevice` に渡す。
 * 共有シートを閉じられたら何も残らないので、その旨を通知に出す。
 *
 * 返り値は通知 (トースト)。サーバに置けなかったことは必ず通知する (出さないと、一覧に無い理由が分からない)
 */
export async function saveOnDevice(
  canvas: HTMLCanvasElement,
  title: string,
  key: string,
  /** 撮った瞬間 (ファイル名の時刻。`shotName`)。サーバに置けなかったと分かるのは送ったあと */
  takenAt: Date,
): Promise<Notice> {
  const blob = await pngOf(canvas);
  if (blob === null)
    return {
      key,
      kind: "error",
      text: "サーバにも端末にも保存できませんでした",
    };
  const kept = await keepOnDevice(blob, shotName(title, takenAt));
  return {
    key,
    kind: "info",
    text:
      kept === "canceled"
        ? "サーバに保存できませんでした"
        : "サーバに保存できなかったので端末に保存しました",
  };
}

/**
 * 画像を端末に渡す。**指の端末は共有シート** (写真へ保存・そのまま送る)、PC はダウンロードする。
 * 共有を断られたら (押した直後でなくなった・共有できない形式) ダウンロードに切り替える。閉じられたら `canceled`
 */
export async function keepOnDevice(
  blob: Blob,
  name: string,
): Promise<"shared" | "downloaded" | "canceled"> {
  const file = new File([blob], name, { type: blob.type });
  if (prefersShare(file)) {
    try {
      await navigator.share({ files: [file] });
      return "shared";
    } catch (error) {
      // 閉じた (やめた) なら何も残っていない
      if (error instanceof DOMException && error.name === "AbortError")
        return "canceled";
      // それ以外はダウンロードする
    }
  }
  download(blob, name);
  return "downloaded";
}
