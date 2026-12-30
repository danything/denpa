<script lang="ts">
  import type { SubmitFunction } from "$app/forms";
  import type { Snippet } from "svelte";

  import { submitting } from "#lib/actions.js";
  import { fromAction } from "svelte/attachments";

  /**
   * 押すとアクションを 1 つ送るだけのボタン (`<form method="POST">` + 隠し欄 + 送るボタン)。
   * 送っている間の見た目と二度押し止めは `submitting` が持つ。返事で `disabled` が変わったらボタンを作り直す
   * (同じボタンのままだと、送り終えた `submitting` が押せるように戻す)
   */
  let {
    action,
    fields = {},
    submit,
    class: kind = "",
    testid,
    disabled = false,
    children,
  }: {
    action: string;
    /** 一緒に送る隠し欄 (名前 → 値) */
    fields?: Record<string, string | number>;
    /** 送ったあとの始末 (`submitting` にそのまま渡す) */
    submit?: SubmitFunction;
    /** ボタンの見た目 (app.css の `xs` / `outline` / `danger` など) */
    class?: string;
    testid?: string;
    disabled?: boolean;
    children: Snippet;
  } = $props();
</script>

<form method="POST" {action} {@attach fromAction(submitting, () => submit)}>
  {#each Object.entries(fields) as [name, value] (name)}
    <input type="hidden" {name} {value} />
  {/each}
  {#key disabled}
    <button type="submit" class={kind} {disabled} data-testid={testid}
      >{@render children()}</button
    >
  {/key}
</form>
