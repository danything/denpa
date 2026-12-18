import { manifest } from "#lib/server/manifest.js";

import type { RequestHandler } from "./$types";

/**
 * PWA のマニフェスト。**静的ファイルではなく、ここで組み立てる。**
 *
 * 表示名を**どの名前で来たかで変えたい**ため (`manifest.ts`)。static に
 * 置いたままだと、外向きと LAN 用で同じものが返り、ホーム画面に同じ名前の
 * アイコンが 2 つ並ぶ。
 */
export const GET: RequestHandler = ({ url, setHeaders }) => {
  /*
   * **覚えさせない。** 名前を変えたときに、古い名前のまま入れ直されるのを
   * 避ける。1 回きりの小さな JSON なので、毎回聞かせても困らない
   */
  setHeaders({ "cache-control": "no-cache" });
  // ライトのときだけページが `?theme=light` を付けてくる (下のジェスチャーバーの色。`manifest.ts` の BACKGROUND)
  const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
  return new Response(JSON.stringify(manifest(url.hostname, theme)), {
    headers: { "content-type": "application/manifest+json" },
  });
};
