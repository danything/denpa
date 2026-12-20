<script lang="ts">
  import { eewShown } from "#lib/eew-alert.svelte.js";
  import { EEW_CANCELLED, EEW_TITLE, reasonLine } from "#lib/eew.js";
  import { time } from "#lib/format.js";
  import { fixedMediaVolume } from "#lib/native-audio-choice.js";

  import StageNote from "./StageNote.svelte";

  /**
   * **緊急地震速報の文** (3 画面共通。`eew-alert.svelte.ts`)。映像の上の通知の列に、押せない通知として警報の赤で出す
   * (通知は押した指を映像へ通す。ボタンは右端の列の `EewButtons`)。
   *
   * - 見出しは決まった文。取り消されたら「緊急地震速報は取り消されました」だけにする
   * - sonae の文 (`body`) は文字として出す (HTML として読まない)
   * - 繋がったときに送り直された文 (`replay`) には、発表の時刻を添える
   * - 切り替えなかった理由 (`no-service`・`stale`) を 1 行添える
   * - iOS・iPadOS で切り替えたら、音を出す方法を添える。人の操作なしで作った AudioContext は止まったまま始まる
   */
  const shown = $derived(eewShown());
  /** 音量を変えられない端末 (iOS・iPadOS) */
  const ios = $derived(fixedMediaVolume());
</script>

{#each shown as [tag, held] (tag)}
  {const reason = $derived(held.tuned ? null : reasonLine(held.reason))}
  <StageNote danger testid="eew-note">
    <span class="eew" data-state={held.state} data-tag={tag}>
      <strong>{held.state === "cancelled" ? EEW_CANCELLED : EEW_TITLE}</strong
      >{#if held.replayed}<span class="at" data-testid="eew-at"
          >{time(Date.parse(held.at))} の発表</span
        >{/if}
      {#if held.state === "warning"}
        <span class="body" data-testid="eew-body">{held.body}</span>
        {#if reason !== null}
          <span data-testid="eew-reason">{reason}</span>
        {/if}
        {#if held.tuned && ios}
          <span>音を出すには画面を押してください</span>
        {/if}
      {/if}
    </span>
  </StageNote>
{/each}

<style>
  .eew {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-1);
  }
  .eew strong {
    font-size: var(--dp-text-sm);
  }
  /* sonae の文は改行で地域を分けてくる */
  .body {
    white-space: pre-line;
  }
</style>
