import { enhance, type SubmitFunction } from "$app/forms";
import { tick } from "svelte";

/**
 * `use:enhance` の代わり。**送信中は押したボタンの上に回るものを出し**、
 * そのフォームのボタンを押せなくする。
 *
 * 素の enhance だと、EPG 取得のように数秒かかるアクションでも見た目が変わらず、
 * 二度押し・三度押しできてしまう。
 *
 * ## 押した場所に返す
 *
 * 画面上端のバーでは、どの操作でも同じ場所に同じものが出るので、押した指から遠く、
 * *何が*動いているのかが読み取れない。押したボタンの上で回っていれば、返事が返ってきた先がそのまま分かる。
 *
 * バーは画面遷移だけに使う (`Shell.svelte`)。あちらは押したリンクごと
 * 次の画面に変わってしまうので、押した場所に出しようがない。
 *
 * 回るものの見た目と、**幅を動かさない**ための細工は `app.css` の「読み込み中」。
 */
export function submitting(node: HTMLFormElement, submit?: SubmitFunction) {
  // 型引数は `SubmitFunction` の既定に揃える。省くと `| undefined` 側に推論され、after に渡せない
  return enhance<Record<string, unknown>, Record<string, unknown>>(
    node,
    (input) => {
      /*
       * 中のボタンに加えて、外から `form` 属性で繋いだボタンも (ルール画面の保存。書く欄の外の下の行にある)。
       * `elements` はどちらも含む。もともと押せないボタン (「実行中…」の横の「中断」を押したとき) は、返事のあとに押せるように戻さない
       */
      const buttons = [...node.elements].filter(
        (el): el is HTMLButtonElement =>
          el instanceof HTMLButtonElement && !el.disabled,
      );
      /*
       * 出すのは**押したボタン**。Enter で送ったときは押されたものが無いので、
       * そのフォームの最初の送信ボタンに出す (見ている人が待つのはそこ)。
       * `<input type="submit">` は回るものを載せられないので、同じ扱いで逃がす
       */
      const pressed =
        input.submitter instanceof HTMLButtonElement
          ? input.submitter
          : (buttons.find((button) => button.type === "submit") ?? null);
      pressed?.setAttribute("aria-busy", "true");
      for (const button of buttons) button.disabled = true;

      const after = submit?.(input);

      return async (received) => {
        /*
         * **送ったあとも今の画面にいる** (`navigate: false`)。SvelteKit 3 の既定は
         * 素のフォーム送信をまねて「アクションの URL」へ移る。そこは**サーバから見た
         * パス** (`/rules`) なので、前段が接頭辞を剥がしていると接頭辞の外へ出てしまう
         * (server/paths.ts)。`?edit=` のような今の画面の問い合わせも落ちる。
         * 押したら同じ画面のまま中身だけ変わる、という今までの振る舞いに揃える
         */
        const options = {
          ...received,
          update: (opts?: Parameters<typeof received.update>[0]) =>
            received.update({ navigate: false, ...opts }),
        };
        try {
          // 先に止めると、止まってから一拍おいて画面が変わる。
          // 新しい内容が描き終わるまで回したままにする
          if (typeof after === "function") await after(options);
          else await options.update();
          await tick();
        } finally {
          pressed?.removeAttribute("aria-busy");
          for (const button of buttons) button.disabled = false;
        }
      };
    },
  );
}

/**
 * スイッチ (`role="switch"`) 1 つのフォームを送るときに `submitting` へ渡す (ルールの一覧・ルールとして保存・通知先・設定の「その他」)。
 * **送っている間は押せなくする** (連打で何度も切り替わらない)。断られたら見た目を戻す。
 *
 * `saved` を渡すと、送ったあとにフォームを戻さず (`reset: false`)、断られたらスイッチをサーバの値 (`saved()`) にする。
 * 世帯の設定のスイッチ (季節の演出・ロゴの記録) はフォームを戻すと、再描画までスイッチが一瞬もとに戻って見えるため
 */
export function switched(saved?: () => boolean): SubmitFunction {
  return ({ formElement }) => {
    const box = formElement.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (box !== null) box.disabled = true;
    return async ({ result, update }) => {
      await (saved === undefined ? update() : update({ reset: false }));
      if (box !== null) {
        if (result.type !== "success" && result.type !== "redirect")
          box.checked = saved === undefined ? !box.checked : saved();
        box.disabled = false;
      }
    };
  };
}

/**
 * ドラッグで動かせるスクロール。番組表は縦横どちらにも長いので、
 * スクロールバーを使わずに動かせるほうが早い。
 *
 * 少し動かしただけならクリック扱いにする (番組を開くため)。
 * それ以上動いたらドラッグとみなし、離したときのクリックは無効にする。
 *
 * **手を出すのはマウスのときだけ。** 指とペンは触った時点でブラウザが自分で
 * 動かすので、こちらが `scrollLeft` を入れると**二重に動く**。そのうえ指は
 * 必ず少しずれるので、押しただけのつもりでも「動かした」と読んで**タップを
 * 取りこぼしていた**。スマホで番組表のマスを押しても詳細が出なかったのはこれ
 * (実測: 6px ずれると開かない。指で 6px は普通に起きる)。
 */
export function dragScroll(node: HTMLElement) {
  /**
   * ここを超えたら「動かした」とみなす。
   *
   * **5px では狭すぎた。** マウスでも、押した拍子に数 px 動くことはある。
   * 動かしたぶんが 10px に満たないなら画面はほとんど動いていないので、
   * 押したかったのだと読むほうが当たる
   */
  const THRESHOLD = 10;
  let active = false;
  let dragged = false;
  let startX = 0;
  let startY = 0;
  let fromLeft = 0;
  let fromTop = 0;

  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    // 表の外で離したドラッグにはクリックが来ない。残っていると次に押した 1 回を無視する
    dragged = false;
    // 指とペンはブラウザに任せる (こちらが動かすと二重になる)
    if (event.pointerType !== "mouse") return;
    active = true;
    startX = event.clientX;
    startY = event.clientY;
    fromLeft = node.scrollLeft;
    fromTop = node.scrollTop;
  };

  const move = (event: PointerEvent) => {
    if (!active) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!dragged && Math.hypot(dx, dy) < THRESHOLD) return;
    dragged = true;
    // 箱が `scroll-behavior: smooth` でも滑らせず、つかんだマウスにそのまま付いてくるように
    node.scrollTo({
      left: fromLeft - dx,
      top: fromTop - dy,
      behavior: "instant",
    });
    // ドラッグ中に文字が選択されると使い心地が悪い
    event.preventDefault();
  };

  const up = () => {
    active = false;
  };

  // 局のロゴをつかむとブラウザの画像のドラッグが始まり、`pointerup` が来ない
  const dragstart = (event: DragEvent) => event.preventDefault();

  // ドラッグした後のクリックで番組を開かない
  const click = (event: MouseEvent) => {
    if (!dragged) return;
    event.preventDefault();
    event.stopPropagation();
    dragged = false;
  };

  node.addEventListener("pointerdown", down);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  node.addEventListener("dragstart", dragstart);
  node.addEventListener("click", click, true);

  return {
    destroy() {
      node.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      node.removeEventListener("dragstart", dragstart);
      node.removeEventListener("click", click, true);
    },
  };
}
