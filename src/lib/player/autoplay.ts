/**
 * ライブ・追っかけの `<video>` を鳴らす (`player/core.svelte.ts` の `play`)。開いた直後は、前回の局を勝手に始めるので
 * 自動再生として扱われる。音を出して断られたら消音で試し直す。
 *
 * 画面に触れる前に開いた扱いのとき (ページが読み込み直された・ブラウザの設定で自動再生しない) は、消音でも断られる
 * (`NotAllowedError`)。そのときは止めたことにして再生ボタンを出し、押されるまで先へ飛ぶのと段の判断を止める (#3432)
 */

/** `<video>` のうち、鳴らすのに使うもの */
export interface AutoplayMedia {
  muted: boolean;
  play(): Promise<void>;
}

/** 鳴らした結果。`played` は指定した音のまま、`muted` は消音にして鳴った、`refused` は消音でも断られた */
export type AutoplayResult = "played" | "muted" | "refused";

/**
 * 鳴らす。`silenced` が true なら初めから消音で鳴らす。断られたら消音にして試し直す。
 * 消音でも断られたときは `media.muted` を true のままにする
 */
export async function autoplay(
  media: AutoplayMedia,
  silenced: boolean,
): Promise<AutoplayResult> {
  media.muted = silenced;
  try {
    await media.play();
    return "played";
  } catch {
    media.muted = true;
  }
  try {
    await media.play();
    return "muted";
  } catch {
    return "refused";
  }
}
