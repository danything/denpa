// 本番イメージの実行ファイル (`/app/denpa`。Dockerfile の `compiled` 段) の入口。
// ふだんは本体 (server.js) を、`DENPA_AIO=1` のときは denpa-aio の入口 (aio-entrypoint.ts) を動かす。
// 引数が付いていれば `DENPA_AIO=1` でも本体に進む (本体が説明を出して終わる)。
// denpa-aio はこの実行ファイルをそのまま使い、bun も別の実行ファイルも足さない (.github/aio.Dockerfile)
if (process.env.DENPA_AIO === "1" && process.argv.length <= 2)
  await import("./aio-entrypoint.ts");
else await import("../server.js");
