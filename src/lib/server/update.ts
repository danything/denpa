/**
 * 新しいバージョンが出ているか。**動いているバージョンと GitHub の最新のリリースを数で比べる。**
 *
 * 動いているバージョン (`config.version`) はリリースのイメージと、Mac・Windows のインストーラが書く
 * 起動スクリプト、Android のリリースの APK にだけ入っている。GitHub の
 * 「最新のリリース」のタグを runtime.ts の `UPDATE_CHECK_INTERVAL` (1 時間) ごとに取り、向こうが新しければ設定の入口に点を付ける
 * (`Shell.svelte`)。Windows の通知領域と Mac のメニューバーのアプリ (`tray/`) は、同じものを `/api/health` で読む。
 *
 * **リリースを消せば通知も消える。**「最新」は消したあとのバージョンになるので、次に
 * 見比べたときに引っ込む。main (develop) のイメージと手元・試験は `dev` で、何も
 * 出さない。main を追いかけている限りリリースより常に先にある。読めないタグ (プレリリースの
 * `v2.0.0-rc1` など) も同じ。繋がらないときは**前に分かっていたことをそのまま持つ**
 * (消すと点滅する)
 */

import { boolean, type Infer, object, optional, read, string } from "../shape";
import { config, userAgent } from "./config";

const RELEASE = object({
  tag_name: string,
  html_url: string,
  draft: optional(boolean),
  prerelease: optional(boolean),
});
type Release = Infer<typeof RELEASE>;

interface Available {
  /** `v1.8.0` の形式。そのまま画面に出す */
  version: string;
  /** リリースのページ */
  url: string;
}

/** 外への通信。試験で差し替えられるように、fetch の要る分だけ */
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

let available: Available | null = null;
/** 繋がらないことを警告したか。警告は 1 回だけ出す (1 時間おきに同じ警告を出さない) */
let warned = false;

/** 直近に見比べた結果。画面はこれを読むだけ */
export function updateAvailable(): Available | null {
  return available;
}

/** `v1.7.1` → `[1, 7, 1]`。読めなければ null (`dev`、プレリリース) */
export function parseVersion(tag: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** a が b より新しいか */
export function newer(
  a: [number, number, number],
  b: [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

/**
 * 見比べる。**外に出る呼び出しはここだけ。** 試験は `fetcher` を差し替える
 *
 * 404 は「リリースが 1 つも無い」なので通知無し。それ以外の失敗は前の結果を持つ
 */
export async function checkForUpdate(
  fetcher: Fetcher = fetch,
): Promise<Available | null> {
  const current = parseVersion(config.version);
  if (current === null) {
    available = null;
    return available;
  }
  try {
    const res = await fetcher(`${config.githubApi}/releases/latest`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": userAgent(),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) {
      // 繋がった (リリースが 1 つも無いだけ)。次に繋がらなくなったら、また警告する
      available = null;
      warned = false;
      return available;
    }
    if (!res.ok)
      throw new Error(`releases/latest が ${res.status} を返しました`);
    const release: Release = read(
      RELEASE,
      await res.json(),
      "GitHub のリリース",
    );
    const latest = parseVersion(release.tag_name);
    available =
      latest !== null &&
      !(release.draft ?? false) &&
      !(release.prerelease ?? false) &&
      newer(latest, current)
        ? { version: release.tag_name, url: release.html_url }
        : null;
    warned = false;
  } catch (error) {
    if (!warned) {
      warned = true;
      console.warn(
        `[update] 新しいバージョンが出ているか確かめられません (${config.githubApi}): ${error}`,
      );
    }
  }
  return available;
}
