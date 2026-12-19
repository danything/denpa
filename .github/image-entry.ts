// 本番イメージの実行ファイル (`/app/denpa`。Dockerfile の `compiled` 段) の入口。
// ふだんは本体 (server.js) を、`DENPA_AIO=1` のときは denpa-aio の入口 (aio-entrypoint.ts) を動かす。
// denpa-aio はこの実行ファイルをそのまま使い、bun も別の実行ファイルも足さない (.github/aio.Dockerfile)
if (process.env.DENPA_AIO === "1") await import("./aio-entrypoint.ts");
else await import("../server.js");
