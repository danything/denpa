<script module lang="ts">
  import { resolve } from "$app/paths";

  import type { VolumeView } from "#lib/server/storage-check.js";

  /**
   * ボリュームの一覧を取得する (`GET /settings/recording/storage/volumes`)。読めなければ理由の文を返す。
   * 断った理由は SvelteKit の `error` が返す JSON の `message` にある (本文をそのまま出すと JSON の文字列が見える)。JSON でなければ本文を出す
   */
  export async function fetchVolumes(): Promise<VolumeView[] | string> {
    try {
      const res = await fetch(resolve("settings/recording/storage/volumes"));
      if (!res.ok) {
        const text = await res.text();
        let reason = text;
        try {
          const body = JSON.parse(text) as { message?: unknown } | null;
          if (typeof body?.message === "string") reason = body.message;
        } catch {
          // JSON でない本文はそのまま
        }
        throw new Error(reason || `HTTP ${res.status}`);
      }
      return (await res.json()) as VolumeView[];
    } catch (err) {
      return `ボリュームの一覧を読めませんでした (${err instanceof Error ? err.message : String(err)})`;
    }
  }
</script>

<script lang="ts">
  import { volumeFacts } from "#lib/storage-text.js";

  /**
   * **保存先に選べるボリュームの一覧** (1 行 1 件)。設定の「録画」の「保存先」(`Storage.svelte`) と、
   * 「denpa を別の機械へ移す」で録画の入った HDD を選ぶところ (`Transfer.svelte`) が同じものを出す。
   * 一覧の下に「再読み込み」、Windows だけその下にネットワークの共有 (`\\nas\share\denpa`) の欄。
   * 選んだあとに確かめるのは使う側
   */
  let {
    volumes,
    pressed,
    busy,
    reloading,
    windows,
    onpick,
    onreload,
    testid,
    unc = $bindable(""),
  }: {
    /** null はまだ読めていない (一覧を出さない) */
    volumes: VolumeView[] | null;
    /** 選んでいるボリューム (`aria-pressed`) */
    pressed: (volume: VolumeView) => boolean;
    /** 何か動いている間は、どれも押せない */
    busy: boolean;
    /** 一覧を読んでいる間。初めて読む間は「再読み込み」も出さない */
    reloading: boolean;
    windows: boolean;
    onpick: (target: { volume: string } | { unc: string }) => void;
    onreload: () => void;
    /** テスト ID の先頭に付ける (`storage` なら `storage-volume`・`storage-unc` …) */
    testid: string;
    /** ネットワークの共有の欄 (開き直したときに空にできるよう、使う側が持つ) */
    unc?: string;
  } = $props();
</script>

<!-- 1 段目は名前とドライブ、2 段目はファイルシステム・空き・録画の有無 (選べなければ理由) -->
{#if volumes !== null}
  <div
    class="side-list volumes"
    role="group"
    aria-label="ボリューム"
    data-testid="{testid}-volumes"
  >
    {#each volumes as volume (volume.volume)}
      <button
        type="button"
        class="side-item volume"
        aria-pressed={pressed(volume)}
        disabled={!volume.usable || busy}
        onclick={() => onpick({ volume: volume.volume })}
        data-testid="{testid}-volume"
      >
        <span class="volume-label">{volume.label}</span>
        <span class="small muted">{volumeFacts(volume)}</span>
      </button>
    {/each}
  </div>
{/if}
{#if volumes !== null || !reloading}
  <button
    type="button"
    class="small secondary outline reload"
    disabled={busy}
    onclick={onreload}
    data-testid="{testid}-volumes-reload"
    >{reloading ? "読み込んでいます…" : "再読み込み"}</button
  >
{/if}
{#if windows}
  <form
    class="unc"
    onsubmit={(event) => {
      event.preventDefault();
      onpick({ unc: unc.trim() });
    }}
  >
    <label class="field">
      <span class="field-label">ネットワークの共有</span>
      <input
        bind:value={unc}
        name="unc"
        autocomplete="off"
        spellcheck="false"
        class="mono"
        placeholder="\\nas\share\denpa"
        data-testid="{testid}-unc"
      />
    </label>
    <button
      type="submit"
      class="small secondary outline"
      disabled={unc.trim() === "" || busy}
      data-testid="{testid}-unc-check">確認</button
    >
  </form>
{/if}

<style>
  .volumes {
    margin-top: var(--dp-space-2);
  }
  .volume {
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    gap: 0;
    padding-block: var(--dp-space-2);
  }
  .volume:disabled {
    opacity: 1;
    cursor: default;
  }
  .volume:disabled .volume-label {
    color: var(--dp-muted);
  }
  .volume-label {
    font-size: var(--dp-text-base);
  }
  .reload {
    margin-top: var(--dp-space-2);
  }
  .unc {
    display: flex;
    align-items: flex-end;
    gap: var(--dp-space-2);
    margin-top: var(--dp-space-3);
  }
  .unc .field {
    flex: 1;
    margin: 0;
  }
  .unc button {
    margin: 0;
  }
</style>
