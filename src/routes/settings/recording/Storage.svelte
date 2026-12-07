<script lang="ts">
  import { deserialize } from "$app/forms";
  import { invalidateAll } from "$app/navigation";
  import { resolve } from "$app/paths";

  import { arming } from "#lib/arming.svelte.js";
  import ActionButton from "#lib/components/ActionButton.svelte";
  import Lead from "#lib/components/Lead.svelte";
  import type { StorageCheck, VolumeView } from "#lib/server/storage-check.js";
  import type { StorageView } from "#lib/server/storage-move.js";
  import {
    storageAlert,
    storageBytes,
    storageProgress,
  } from "#lib/storage-text.js";

  /**
   * **録画の保存先** (`ENCODED_DIR`。docs/library.md の「置き場を別のディスクに移す」)。1 行目に今の保存先のパスと空き、見出しの右に「変更」。
   *
   * - 「変更」で開くダイアログに、サーバが並べたボリュームを 1 行 1 件で出す (`GET /settings/recording/storage/volumes`)。
   *   フォルダはたどらない。一覧の下の「再読み込み」で取得し直す。Windows だけ、一覧の下にネットワークの共有 (`\\nas\share\denpa`) を入れる欄を置く
   * - 選ぶと確かめた結果を出し (`storageCheck`)、「開始」で移し始める (`storageMove`)。移さずに切り替える・選び直すときは
   *   「切り替え」→「切り替えを確定」の 2 回押し (`confirm`)
   * - 移している途中の進み具合・待っているもの・「再試行」「中断」、前の保存先の「片付けを中断」、切り替えを待つ間の「取消」は節の中に出す
   * - Docker・Helm と Linux の上で直に動かす denpa (`choosable` が偽) は、パスと空きを出すだけで「変更」を出さない
   *
   * サーバが進み具合や状態を変えたら (`emit("storage")`)、画面が読み直す (`+page.svelte` の `liveUpdates`)
   */
  let { storage }: { storage: StorageView } = $props();

  const alert = $derived(storageAlert(storage.state, storage.path));
  /** 移動と切り替えを待つ間が両方あるときは、切り替えを待つ間を出す */
  const move = $derived(storage.pending === null ? storage.move : null);
  const cleanup = $derived(storage.cleanup);
  /** どちらかの保存先が外れたままの片付け。「片付けを中断」を出す */
  const cleanupStuck = $derived(
    cleanup !== null && (!cleanup.fromReachable || !cleanup.currentReachable),
  );

  let dialog = $state<HTMLDialogElement | null>(null);
  let volumes = $state<VolumeView[] | null>(null);
  /** 選んだもの。ボリュームの値 (`volume`) か、Windows のネットワークの共有 (`unc`) */
  let chosen = $state<{ volume: string } | { unc: string } | null>(null);
  let unc = $state("");
  let check = $state<StorageCheck | null>(null);
  /** 断られた理由・読めなかった理由 */
  let message = $state<string | null>(null);
  /** 送っている操作 (一覧・確かめる・開始) */
  let busy = $state<"list" | "check" | "move" | null>(null);
  /** 「切り替え」の 2 回押し。押す場所は 1 つなので `armKey` は 0 */
  const confirming = arming('[data-testid^="storage-switch"]');

  async function open(): Promise<void> {
    volumes = null;
    chosen = null;
    check = null;
    message = null;
    unc = "";
    confirming.fire();
    dialog?.showModal();
    await loadVolumes();
  }

  /**
   * ボリュームの一覧を取得する (開いたときと「再読み込み」)。読み直したら、選んでいたボリュームと確かめた結果を捨てる
   * (選んだボリュームが見つからないと断られたときに押す)
   */
  async function loadVolumes(): Promise<void> {
    if (chosen !== null && "volume" in chosen) {
      chosen = null;
      check = null;
    }
    message = null;
    confirming.fire();
    busy = "list";
    try {
      const res = await fetch(resolve("settings/recording/storage/volumes"));
      if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
      volumes = (await res.json()) as VolumeView[];
    } catch (err) {
      message = `ボリュームの一覧を読めませんでした (${err instanceof Error ? err.message : String(err)})`;
    } finally {
      busy = null;
    }
  }

  /** 選んだものをフォームの欄にする */
  function fields(target: { volume: string } | { unc: string }): FormData {
    const form = new FormData();
    if ("volume" in target) form.set("volume", target.volume);
    else form.set("unc", target.unc);
    return form;
  }

  /** action を送り、答え (`success`・`failure` の中身) を返す */
  async function post(
    action: string,
    form: FormData,
  ): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
    const res = await fetch(`?/${action}`, { method: "POST", body: form });
    const data = deserialize(await res.text());
    const payload =
      data.type === "success" || data.type === "failure"
        ? (data.data ?? {})
        : {};
    return { ok: data.type === "success", payload };
  }

  /** 選んだ場所を確かめる。移し始めない */
  async function pick(target: { volume: string } | { unc: string }) {
    if (busy !== null) return;
    chosen = target;
    check = null;
    message = null;
    confirming.fire();
    busy = "check";
    try {
      const { ok, payload } = await post("storageCheck", fields(target));
      if (ok) check = payload["storage"] as StorageCheck;
      else message = String(payload["message"] ?? "確かめられませんでした");
    } catch (err) {
      message = String(err);
    } finally {
      busy = null;
    }
  }

  /** 確かめた場所に決める。済んだら閉じて読み直す */
  async function start(): Promise<void> {
    if (busy !== null || chosen === null || check === null) return;
    const form = fields(chosen);
    if (check.needsConfirm) form.set("confirm", "1");
    confirming.fire();
    busy = "move";
    try {
      const { ok, payload } = await post("storageMove", form);
      if (ok) {
        dialog?.close();
        await invalidateAll();
        return;
      }
      message = String(payload["message"] ?? "始められませんでした");
      const again = payload["storage"];
      if (again !== undefined) check = again as StorageCheck;
    } catch (err) {
      message = String(err);
    } finally {
      busy = null;
    }
  }

  /** 一覧の行の 2 段目 (「exFAT・空き 3.6 TB・denpa の録画があります」)。選べないものは理由 */
  function facts(volume: VolumeView): string {
    const parts: string[] = [];
    if (volume.fs !== "") parts.push(volume.fs);
    parts.push(`空き ${storageBytes(volume.free)}`);
    if (volume.reason !== null) parts.push(volume.reason);
    else if (volume.library === "ours") parts.push("この denpa の保存先です");
    else if (volume.library === "unmarked")
      parts.push("denpa の録画があります");
    else if (volume.library === "moving") parts.push("止まった移動の先です");
    else if (volume.library === "other") parts.push("別の denpa の保存先です");
    if (volume.count !== null && volume.count.total > 0)
      parts.push(
        `${volume.count.total} 本中 ${volume.count.found} 本が見つかりました`,
      );
    return parts.join("・");
  }

  const selected = (volume: string) =>
    chosen !== null && "volume" in chosen && chosen.volume === volume;
</script>

<svelte:window onclick={confirming.stand} />

<!-- **選ぶのは保存先の 1 つだけ。** 移す・確かめる・切り替える・前のものを消すのは denpa がする (docs/library.md) -->
<div class="sections readable">
  <section class="section" data-testid="storage-section">
    <div class="section-head spread">
      <h2>保存先</h2>
      {#if storage.choosable}
        <div class="cluster section-bar dock">
          <button
            type="button"
            class="small"
            onclick={() => void open()}
            data-testid="storage-change">変更</button
          >
        </div>
      {/if}
    </div>
    <Lead>
      保存先を世帯の外から見られる場所 (共有リンク・クラウドへの同期)
      にすると、録画をファイルとして世帯の外へ持ち出せる状態になります
      {#snippet more()}
        <p>
          保存先には、エンコードしたもの・エンコードしない録画と映像の無い録画の
          TS・サムネイル・切り抜きを置きます。録っている途中の TS は元の TS
          の置き場に書くので、保存先が外れている間も録画は続きます。
        </p>
        {#if storage.choosable}
          <p>
            変えると、denpa
            が今の保存先の中身を新しい保存先へコピーし、大きさを確かめてから切り替え、前のものを消します。コピーは録画中も進めます。切り替えは、録画・エンコード・ライブ視聴が無いときに
            denpa を再起動して済ませます。
          </p>
        {/if}
      {/snippet}
    </Lead>

    <p class="storage-now" data-testid="storage-now">
      <span class="mono" data-testid="storage-path">{storage.path}</span>
      {#if storage.free !== null}<span class="muted num"
          >・空き {storageBytes(storage.free)}</span
        >{/if}
    </p>
    {#if alert !== null}
      <p class="notice warning small" data-testid="storage-alert">{alert}</p>
    {/if}
    {#if !storage.choosable}
      <p class="small muted" data-testid="storage-fixed">
        場所はサーバを立てるときに決めます (<a
          href="https://github.com/danything/denpa/blob/main/docs/library.md#置き場を別のディスクに移す"
          target="_blank"
          rel="noreferrer">置き場を別のディスクに移す</a
        >)
      </p>
    {/if}
    {#if storage.rawKept}
      <p class="small muted" data-testid="storage-raw">
        残した元の TS は <span class="mono">{storage.rawDir}</span> に置きます
      </p>
    {/if}
    {#if storage.notice !== null}
      <p class="notice warning small" data-testid="storage-notice">
        {storage.notice}
      </p>
    {/if}

    {#if storage.pending !== null}
      <div class="progress-block" data-testid="storage-pending">
        <p class="small">
          {storage.pending.to} への切り替えを待っています。{storage.pending
            .waitingFor ?? "まもなく再起動して切り替えます"}
        </p>
        <div class="cluster">
          <ActionButton
            action="?/storagePendingCancel"
            class="small secondary outline"
            testid="storage-pending-cancel">取消</ActionButton
          >
        </div>
      </div>
    {:else if move !== null}
      <div class="progress-block" data-testid="storage-move">
        <p class="small">
          {move.state === "copying"
            ? `${move.to} へ移しています`
            : `${move.to} へ移すのを止めました`}
        </p>
        {#if move.total > 0}
          <progress
            value={move.done}
            max={move.total}
            class:running={move.state === "copying"}
          ></progress>
          <div class="tiny muted num" data-testid="storage-progress">
            {storageProgress(move.done, move.total, move.etaMs)}
          </div>
        {/if}
        {#if move.state === "stopped" && move.reason !== null}
          <p class="notice error small" data-testid="storage-move-reason">
            {move.reason}
          </p>
        {/if}
        {#if move.waitingFor !== null}
          <p class="small muted" data-testid="storage-waiting">
            {move.waitingFor}
          </p>
        {/if}
        <div class="cluster">
          {#if move.state === "stopped"}
            <ActionButton
              action="?/storageRetry"
              class="small"
              testid="storage-retry">再試行</ActionButton
            >
          {/if}
          <ActionButton
            action="?/storageCancel"
            class="small secondary outline"
            testid="storage-cancel">中断</ActionButton
          >
        </div>
      </div>
    {/if}

    {#if cleanup !== null}
      <div class="progress-block" data-testid="storage-cleanup">
        <p class="small">前の保存先 ({cleanup.from}) を片付けています</p>
        {#if cleanupStuck}
          <p class="small muted">
            {!cleanup.fromReachable
              ? "前の保存先"
              : "今の保存先"}に繋がらないため、繋がるまで待っています。外れたままにするなら「片付けを中断」を押してください。前の保存先のファイルはそのまま残ります
          </p>
          <div class="cluster">
            <ActionButton
              action="?/storageCleanupCancel"
              class="small secondary outline"
              testid="storage-cleanup-cancel">片付けを中断</ActionButton
            >
          </div>
        {/if}
      </div>
    {/if}
  </section>
</div>

{#if storage.choosable}
  <dialog
    bind:this={dialog}
    aria-labelledby="storage-dialog-title"
    data-testid="storage-dialog"
  >
    <button
      type="button"
      class="modal-backdrop"
      tabindex="-1"
      aria-label="閉じる"
      onclick={() => dialog?.close()}
    ></button>
    <article class="modal-box">
      <h2 id="storage-dialog-title">保存先を変える</h2>
      <p class="small muted intro">
        選んだボリュームの直下の denpa フォルダに置きます。今の保存先の録画は
        denpa が移します
      </p>
      {#if volumes === null && busy === "list"}
        <p class="small muted">読み込んでいます…</p>
      {:else if volumes !== null}
        <div
          class="side-list volumes"
          role="group"
          aria-label="ボリューム"
          data-testid="storage-volumes"
        >
          {#each volumes as volume (volume.volume)}
            <button
              type="button"
              class="side-item volume"
              aria-pressed={selected(volume.volume)}
              disabled={!volume.usable || busy !== null}
              onclick={() => void pick({ volume: volume.volume })}
              data-testid="storage-volume"
            >
              <span class="volume-label">{volume.label}</span>
              <span class="small muted">{facts(volume)}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if volumes !== null || busy !== "list"}
        <button
          type="button"
          class="small secondary outline reload"
          disabled={busy !== null}
          onclick={() => void loadVolumes()}
          data-testid="storage-volumes-reload"
          >{busy === "list" ? "読み込んでいます…" : "再読み込み"}</button
        >
      {/if}
      {#if storage.windows}
        <form
          class="unc"
          onsubmit={(event) => {
            event.preventDefault();
            void pick({ unc: unc.trim() });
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
              data-testid="storage-unc"
            />
          </label>
          <button
            type="submit"
            class="small secondary outline"
            disabled={unc.trim() === "" || busy !== null}
            data-testid="storage-unc-check">確認</button
          >
        </form>
      {/if}
      {#if busy === "check"}
        <p class="small muted">確かめています…</p>
      {/if}
      {#if check !== null}
        <p
          class="notice small {check.ok ? 'info' : 'error'}"
          data-testid="storage-check"
        >
          {check.message}
        </p>
      {/if}
      {#if message !== null}
        <p class="notice error small" role="alert" data-testid="storage-error">
          {message}
        </p>
      {/if}
      <footer class="modal-foot">
        <button
          type="button"
          class="secondary modal-close"
          onclick={() => dialog?.close()}>閉じる</button
        >
        <div class="modal-actions">
          {#if check?.ok && check.needsConfirm}
            {#if confirming.armed === 0}
              <button
                type="button"
                class="danger"
                disabled={busy !== null}
                onclick={() => void start()}
                data-testid="storage-switch-confirm">切り替えを確定</button
              >
            {:else}
              <button
                type="button"
                class="outline danger"
                disabled={busy !== null}
                onclick={() => confirming.arm(0)}
                data-testid="storage-switch">切り替え</button
              >
            {/if}
          {:else}
            <button
              type="button"
              disabled={!check?.ok || busy !== null}
              onclick={() => void start()}
              data-testid="storage-start">開始</button
            >
          {/if}
        </div>
      </footer>
    </article>
  </dialog>
{/if}

<style>
  .storage-now {
    margin: var(--dp-space-2) 0 0;
    overflow-wrap: anywhere;
  }
  .notice {
    margin-top: var(--dp-space-2);
  }
  /* ボリュームは 1 行 1 件。1 段目は名前とドライブ、2 段目はファイルシステム・空き・録画の有無 (選べなければ理由) */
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
