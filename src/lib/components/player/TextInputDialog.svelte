<script lang="ts">
  /**
   * **データ放送の文字入力** (文書の input で決定を押したとき。`bml/input.ts`)。
   * 欄はふつうの `<input>` なので、端末の日本語入力・画面のキーボード・音声入力がそのまま使える。
   * 打てる字の種類は入力の側では縛らず、決めたあとエンジンが合わせる (`fit`)
   */
  import "@sveti/blades/components/modal";
  import { untrack } from "svelte";

  import type { CharacterType, TextInputRequest } from "#lib/bml/engine.js";

  let {
    request,
    ondone,
  }: {
    /** 開く欄。null で閉じる */
    request: TextInputRequest | null;
    /** 決めた字。閉じたら null */
    ondone: (value: string | null) => void;
  } = $props();

  const KINDS: Record<CharacterType, string> = {
    all: "",
    number: "半角数字",
    alphabet: "半角英字と記号",
    hankaku: "半角英数字と記号",
    zenkaku: "全角",
    katakana: "全角カタカナ",
    hiragana: "全角ひらがな",
  };

  let dialog = $state<HTMLDialogElement | null>(null);
  let input = $state<HTMLInputElement | null>(null);
  let value = $state("");
  /** 決定で閉じたか (閉じたときに取消と分ける) */
  let decided = false;

  $effect(() => {
    const next = request;
    const element = dialog;
    if (element === null) return;
    untrack(() => {
      if (next === null) {
        if (element.open) element.close();
        return;
      }
      value = next.value;
      decided = false;
      if (!element.open) {
        element.showModal();
        input?.focus();
      }
    });
  });

  const hint = $derived(
    request === null
      ? ""
      : [`${request.maxLength} 字まで`, KINDS[request.characterType]]
          .filter((part) => part !== "")
          .join("・"),
  );
</script>

<dialog
  bind:this={dialog}
  onclose={() => ondone(decided ? value : null)}
  aria-labelledby="text-input-title"
  data-testid="data-text-input"
>
  <button
    type="button"
    class="modal-backdrop"
    tabindex="-1"
    aria-label="閉じる"
    onclick={() => dialog?.close()}
  ></button>
  <article class="modal-box">
    <h2 id="text-input-title">文字の入力</h2>
    <form
      onsubmit={(event) => {
        event.preventDefault();
        decided = true;
        dialog?.close();
      }}
    >
      <label class="field">
        <span class="field-label">データ放送に入れる文字</span>
        <input
          bind:this={input}
          bind:value
          type={request?.password ? "password" : "text"}
          inputmode={request?.characterType === "number" ? "numeric" : "text"}
          maxlength={request?.maxLength}
          autocomplete="off"
          spellcheck="false"
          data-testid="data-text-input-field"
        />
      </label>
      <p class="small muted hint">{hint}</p>
      <footer class="modal-foot">
        <button
          type="button"
          class="secondary modal-close"
          onclick={() => dialog?.close()}>閉じる</button
        >
        <div class="modal-actions">
          <button type="submit" data-testid="data-text-input-submit"
            >決定</button
          >
        </div>
      </footer>
    </form>
  </article>
</dialog>

<style>
  .hint {
    margin: var(--dp-space-1) 0 0;
  }
</style>
