<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * 映像の上に浮かせる短い通知。**見た目は 3 画面とデータ放送で同じ**
   * (角丸の黒いラベル。テーマ色を映像に乗せない)。
   *
   * **置き場は持たない。** 舞台の「通知の列」(`PlayerStage` の `notes`) に積むので、同時にいくつ出ても重ならずに縦に並ぶ。
   * データ放送の「データ取得中…」も同じ列に積む (出す間は `DataBroadcast` が通知する)。
   * 緊急地震速報の文 (`EewNote`) だけは字を警報の赤 (`--dp-on-video-danger`) にする (`danger`)
   */
  let {
    testid,
    danger = false,
    children,
  }: {
    testid?: string;
    danger?: boolean;
    children: Snippet;
  } = $props();
</script>

<span class={["stage-note note", { danger }]} data-testid={testid}
  >{@render children()}</span
>

<style>
  /* 見た目は app.css の `.stage-note` (押せる通知も同じ形にする) */
  .note {
    pointer-events: none;
  }
  .danger {
    color: var(--dp-on-video-danger);
  }
</style>
