/**
 * **ニコニコと連携していない世帯で、公式のニコニコ実況を匿名で観る接続先を受け取る** (`niconico-live.ts` が使う。受信だけで、書き込めない)。
 *
 * ログインせずに開ける公開の視聴ページを denpa のサーバが読み、ページに埋め込まれた視聴の WebSocket の URL を取り出す。
 * 公開された API ではないので、ページの作りが変わると受けられなくなる。そのときは繋げなかったのと同じ扱いで、ほかのコメントは流れ続ける。
 * 呼ぶのは接続を開くときだけ (局ごとに 1 本。繋げなければ `RETRY_AFTER` 空ける)。URL はそれ自体が資格情報なので、記録に書かない
 */
import { config, userAgent } from "./config";
import type { WatchResult } from "./niconico-live";

/** 公式の実況のある局。https://jk.nicovideo.jp/ に並ぶもの (2026-12-22 に視聴ページの番組名と照らした) */
const PAGES: ReadonlyMap<string, string> = new Map([
  ["jk1", "ch2646436"],
  ["jk2", "ch2646437"],
  ["jk4", "ch2646438"],
  ["jk5", "ch2646439"],
  ["jk6", "ch2646440"],
  ["jk7", "ch2646441"],
  ["jk8", "ch2646442"],
  ["jk9", "ch2646485"],
  ["jk101", "ch2647992"],
  ["jk211", "ch2646846"],
]);

/** 視聴ページを待つ上限 (ms) */
const PAGE_TIMEOUT = 10_000;

/** 匿名で観られる局か */
export function hasOfficial(channel: string): boolean {
  return PAGES.has(channel);
}

/** 視聴ページから視聴の WebSocket の URL を取り出す。放送していない・ページの作りが違えば null */
export function socketUrl(html: string): string | null {
  const props = /id="embedded-data"[^>]*\sdata-props="([^"]*)"/.exec(html)?.[1];
  if (props === undefined) return null;
  try {
    // 属性の値の文字参照を戻す。&amp; は最後 (先に戻すと、元からある「&quot;」の文字まで戻る)
    const data = JSON.parse(
      props
        .replaceAll("&quot;", '"')
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&#39;", "'")
        .replaceAll("&amp;", "&"),
    ) as { site?: { relive?: { webSocketUrl?: unknown } } } | null;
    const url = data?.site?.relive?.webSocketUrl;
    return typeof url === "string" && url !== "" ? url : null;
  } catch {
    return null;
  }
}

/** 匿名の接続先を受け取る。失敗は `error` で返すか投げる (呼ぶ側はどちらも繋げなかったものとして扱う) */
export async function anonymousWatch(channel: string): Promise<WatchResult> {
  const page = PAGES.get(channel);
  if (page === undefined)
    return { error: "公式の実況が無い局です", status: 404 };
  const res = await fetch(`${config.niconicoLiveUrl}/watch/${page}`, {
    headers: { "User-Agent": userAgent() },
    signal: AbortSignal.timeout(PAGE_TIMEOUT),
  });
  if (!res.ok)
    return { error: `視聴ページ HTTP ${res.status}`, status: res.status };
  const url = socketUrl(await res.text());
  return url === null
    ? { error: "視聴ページに接続先がありません", status: 502 }
    : { url };
}
