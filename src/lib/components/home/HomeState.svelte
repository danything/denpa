<script lang="ts">
  /**
   * **状態** (保存先・エンコード・空き)。押せない並び。次の録画は「いま」の行に出す (`NowMark`)。広い形はサイドバーのカレンダーの下、
   * スマホの形は「⋯」の先頭に同じものを出す (`where` で testid を分ける)。
   * 保存先に繋がらないときは、設定の「保存先」と同じ文を先頭に出す (`storage-watch.storageNotice`)
   */
  import { encodeLive } from "#lib/encode-live.svelte.js";
  import { encodeDetail } from "#lib/format.js";
  import { STORAGE_WAIT } from "#lib/storage-text.js";

  import type { HomeControls } from "./context";

  let {
    encoding,
    capacity,
    storage,
    where,
  }: Pick<HomeControls, "encoding" | "capacity" | "storage"> & {
    where: "side" | "menu";
  } = $props();

  const running = $derived(
    encoding.find((rec) => rec.job_state === "running") ?? null,
  );
</script>

<dl
  class="side-list a-state"
  data-testid={where === "side" ? "summary" : "menu-summary"}
>
  {#if storage !== null}
    <!-- 文が長いので、ほかの行のように右に寄せず、名前の下に折り返して出す -->
    <div class="side-item static storage-row">
      <dt>保存先</dt>
      <dd
        class="storage-text"
        data-testid={where === "side" ? "storage-alert" : "storage-alert-menu"}
      >
        <span class="text-warn" aria-hidden="true">⚠</span>
        {storage}
      </dd>
    </div>
  {/if}
  {#if encoding.length > 0}
    <div class="side-item static">
      <dt>エンコード</dt>
      <dd
        class="side-sub num"
        data-testid={where === "side" ? "aside-encode" : undefined}
      >
        {#if running !== null}
          <!-- 一覧の行と同じ決まりで出す (`encodeDetail`) -->
          {encodeDetail(encodeLive.entries[running.id], running)}
        {:else}
          {storage !== null ? STORAGE_WAIT : "待ち"}
        {/if}
        {#if encoding.length > 1}<span class="muted"
            >(ほか {encoding.length - 1} 本)</span
          >{/if}
      </dd>
    </div>
  {/if}
  {#if capacity !== null}
    <div class="side-item static">
      <dt>空き</dt>
      <dd
        class="side-sub num"
        data-testid={where === "side"
          ? "recordings-capacity"
          : "recordings-capacity-menu"}
      >
        {capacity.free}{capacity.hours === null ? "" : `・${capacity.hours}`}
      </dd>
    </div>
  {/if}
</dl>

<style>
  .storage-row {
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    gap: var(--dp-space-1);
    padding-block: var(--dp-space-2);
  }
  .storage-text {
    margin: 0;
    color: var(--dp-muted);
  }
</style>
