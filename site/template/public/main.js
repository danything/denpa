// modern テンプレートが読む設定 (https://dotnet.github.io/docfx/docs/template.html)。
// Amazon のリンクの rel を保ち、axe の指摘を直し、Pagefind の検索欄を本文の上に置く
export default {
  start() {
    const root = new URL("../", import.meta.url).href;
    // Amazon のリンクの rel は site/postbuild.sh が HTML に書き込む。docfx.min.js は start() を呼んだあと、
    // 外へのリンクの rel を "noopener noreferrer nofollow" に書き換えるので、書き換わるたびに sponsored を足し直す
    const amazon = document.querySelectorAll(
      'article a[href^="https://www.amazon.co.jp/"]',
    );
    const sponsor = () =>
      amazon.forEach(
        (a) =>
          a.relList.contains("sponsored") ||
          a.relList.add("sponsored", "nofollow"),
      );
    amazon.forEach((a) =>
      new MutationObserver(sponsor).observe(a, { attributeFilter: ["rel"] }),
    );
    sponsor();

    // axe の指摘への対応。テーマの切り替え (href の無い <a> に aria-expanded) は role="button" にし、
    // 横にスクロールする表 (.table-responsive) はキーボードでフォーカスできるようにする。
    // どちらも docfx.min.js が start() のあとに作るので、できたら付ける
    const fix = () => {
      for (const a of document.querySelectorAll(
        "header a.dropdown-toggle:not([role])",
      ))
        a.setAttribute("role", "button");
      for (const t of document.querySelectorAll(
        ".table-responsive:not([tabindex])",
      ))
        t.tabIndex = 0;
    };
    new MutationObserver(fix).observe(document.body, {
      childList: true,
      subtree: true,
    });
    fix();

    const box = Object.assign(document.createElement("div"), {
      style: "margin-bottom: 1rem",
    });
    document.querySelector("article")?.prepend(box);
    const css = Object.assign(document.createElement("link"), {
      rel: "stylesheet",
      href: `${root}pagefind/pagefind-ui.css`,
    });
    const js = Object.assign(document.createElement("script"), {
      src: `${root}pagefind/pagefind-ui.js`,
    });
    js.onload = () =>
      new window.PagefindUI({
        baseUrl: new URL(root).pathname,
        element: box,
        showSubResults: true,
        showImages: false,
      });
    document.head.append(css, js);
  },
};
