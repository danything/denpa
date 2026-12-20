// アクセシビリティの検査 (.github/workflows/pages.yml)。組んだ site/_site を /denpa/ の下で配り、
// axe で WCAG 2.1 A/AA の規則を調べ、影響が serious・critical の違反があると失敗する。
// ライト・ダーク × デスクトップ・スマホ (テーマは既定の「自動」のまま。colorScheme で決まる)
// Playwright と axe はリポジトリの依存に入れないので、別の場所に入れて、このファイルをそこに写して走らせる
//   npm i --prefix /tmp/a11y playwright @axe-core/playwright && cp site/a11y.mjs /tmp/a11y/ && node /tmp/a11y/a11y.mjs site/_site
import { AxeBuilder } from "@axe-core/playwright";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { chromium, devices } from "playwright";

// 組んだサイトの場所 (既定はリポジトリの根から見た site/_site)
const root = resolve(process.argv[2] ?? "site/_site");
const pages = [
  "/denpa/README.html",
  "/denpa/docs/install.html",
  "/denpa/docs/screens.html",
  "/denpa/docs/agent.html",
  "/denpa/docs/api.html",
];
const projects = {
  "desktop-light": {
    viewport: { width: 1280, height: 900 },
    colorScheme: "light",
  },
  "desktop-dark": {
    viewport: { width: 1280, height: 900 },
    colorScheme: "dark",
  },
  mobile: { ...devices["Pixel 7"], colorScheme: "light" },
  "mobile-dark": { ...devices["Pixel 7"], colorScheme: "dark" },
};
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = path.startsWith("/denpa/")
    ? join(root, path.slice("/denpa".length))
    : "";
  if (file && existsSync(file) && statSync(file).isDirectory())
    file = join(file, "index.html");
  if (!file || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, {
    "content-type": types[extname(file)] ?? "application/octet-stream",
  });
  createReadStream(file).pipe(res);
}).listen(4321, "127.0.0.1");

const browser = await chromium.launch();
let failed = 0;
for (const [name, options] of Object.entries(projects)) {
  const context = await browser.newContext({
    ...options,
    reducedMotion: "reduce",
  });
  // 外 (GitHub など) には出ない
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  for (const path of pages) {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:4321${path}`);
    await page.waitForLoadState("networkidle");
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((a) => a.finished)),
    );
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    const failures = violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    console.log(`${failures.length ? "NG" : "ok"} ${name} ${path}`);
    for (const v of failures) {
      failed++;
      console.log(`  [${v.impact}] ${v.id}: ${v.help}\n  ${v.helpUrl}`);
      for (const n of v.nodes)
        console.log(
          `    - ${n.target.join(" ")}\n      ${n.failureSummary?.replaceAll("\n", "\n      ")}`,
        );
    }
    await page.close();
  }
  await context.close();
}
await browser.close();
server.close();
if (failed) {
  console.log(`アクセシビリティの違反: ${failed} 件`);
  process.exit(1);
}
