// modern テンプレートが読む設定 (https://dotnet.github.io/docfx/docs/template.html)。
// サイトに無いファイル (../src など) へのリンクを GitHub に向け、Amazon のアソシエイトのリンクに rel を付け、
// Pagefind の検索欄を本文の上に置く
export default {
  start() {
    const root = new URL("../", import.meta.url).href;
    for (const a of document.querySelectorAll("article a[href]")) {
      const href = a.getAttribute("href");
      if (/^[a-z]+:|^#|\.html(#|$)|(^|\/)images\//i.test(href)) continue;
      a.href = `https://github.com/danything/denpa/blob/main/${new URL(href, location.href).href.slice(root.length)}`;
    }

    // DocFX は start() のすぐあとで外へのリンクの rel を "noopener noreferrer nofollow" に書き換えるので、そのあとに足す
    setTimeout(() => {
      for (const a of document.querySelectorAll(
        'article a[href^="https://www.amazon.co.jp/"]',
      )) {
        a.relList.add("sponsored", "nofollow");
      }
    });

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
        element: box,
        showSubResults: true,
        showImages: false,
      });
    document.head.append(css, js);
  },
};
