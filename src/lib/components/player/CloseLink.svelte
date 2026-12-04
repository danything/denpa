<script lang="ts">
  import { resolve } from "$app/paths";

  import { markReturn } from "#lib/keep-place.js";

  import Icon from "./Icon.svelte";
  import { CLOSE, OVERLAY, OVERLAY_BTN, OVERLAY_ROUND } from "./icons.js";

  /**
   * 右端の縦の列のいちばん上。**観る画面と追っかけで同じ場所・同じ行き先** (一覧へ戻る)。
   * 一覧から開いていれば、一覧は離れる前に見ていた所を映す (`markReturn`)
   */
  let { testid }: { testid?: string } = $props();
</script>

<a
  class="{OVERLAY_BTN} {OVERLAY_ROUND} {OVERLAY}"
  href={resolve("")}
  aria-label="一覧へ戻る"
  title="一覧へ戻る"
  data-testid={testid}
  onclick={markReturn}
>
  <Icon icon={CLOSE} />
</a>
