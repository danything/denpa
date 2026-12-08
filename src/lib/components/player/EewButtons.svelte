<script lang="ts">
  import { closeEew, eewActive, eewUndoable } from "#lib/eew-alert.svelte.js";

  import ControlButton from "./ControlButton.svelte";
  import { BELL_OFF, UNDO } from "./icons.js";

  /**
   * **緊急地震速報の「元に戻す」と「警報を閉じる」** (3 画面共通。右端の縦の列に置く)。文を出している間だけ出す。
   * 観る画面と追っかけの列の先頭には再生を閉じるボタンがあるので、こちらは「警報を閉じる」と名指しして分ける。
   * 「元に戻す」は、この画面が警報で切り替えたときだけ (前の局・前の録画の位置へ戻る。`eewScreen` の `undo`)
   */
  let { undo, prefix }: { undo: () => void; prefix: string } = $props();
</script>

{#if eewActive()}
  {#if eewUndoable() !== null}
    <ControlButton
      icon={UNDO}
      label="元に戻す"
      testid="{prefix}-eew-undo"
      onclick={undo}
    />
  {/if}
  <ControlButton
    icon={BELL_OFF}
    label="警報を閉じる"
    testid="{prefix}-eew-close"
    onclick={closeEew}
  />
{/if}
