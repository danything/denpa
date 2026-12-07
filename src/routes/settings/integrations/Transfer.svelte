<script lang="ts">
  import "@sveti/blades/components/accordion";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";

  import { arming } from "#lib/arming.svelte.js";
  import JobProgress from "#lib/components/JobProgress.svelte";
  import Lead from "#lib/components/Lead.svelte";
  import { byteScale, dateTime } from "#lib/format.js";
  import type { VolumeView } from "#lib/server/storage-check.js";
  import type { CheckResult } from "#lib/server/transfer.js";
  import { storageBytes } from "#lib/storage-text.js";

  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();

  /** 1 回に送る大きさ。リクエストの本文の上限 (`BODY_SIZE_LIMIT`、既定 512K) に収める */
  const CHUNK = 256 * 1024;
  /** 再起動を待つ上限。過ぎたら「再起動してください」を出す */
  const RESTART_WAIT = 90_000;

  const status = $derived(data.transfer);
  /** 取り込んで再起動したところ (`waitForRestart` が付けて開き直す) */
  const imported = $derived(
    page.url.searchParams.get("transfer") === "imported",
  );
  /** 書き出しで断られたとき (フォームの送信なので、理由は URL に載って戻ってくる) */
  const exportError = $derived(page.url.searchParams.get("transfer_error"));

  let file = $state<File | null>(null);
  let sent = $state(0);
  let total = $state(0);
  let phase = $state<
    "idle" | "sending" | "checking" | "checked" | "applying" | "restarting"
  >("idle");
  let result = $state<CheckResult | null>(null);
  let error = $state<string | null>(null);
  /**
   * 置き場に無い録画があるときの「このまま取り込む」も 2 回押させる (`arming`。取消・削除と同じ)。
   * 5 秒たつか、ほかの所を押したら 1 回目に戻る。押す場所は 1 つなので、`armKey` は 0 で足りる
   */
  const forcing = arming('[data-testid^="transfer-force"]');
  /** 再起動を待ちきれなかった (自動で再起動しない環境) */
  let restartLate = $state(false);

  const endpoint = (name: string) =>
    resolve(`settings/integrations/transfer/${name}`);

  async function call<T>(name: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(endpoint(name), { method: "POST", ...init });
    const body = (await response.json().catch(() => ({}))) as T & {
      message?: string;
      offset?: number;
    };
    if (!response.ok) {
      throw Object.assign(
        new Error(body.message ?? `HTTP ${response.status}`),
        { offset: body.offset, status: response.status },
      );
    }
    return body;
  }

  /** 選んだファイルを小分けにして送る。止まったら、サーバが持っている位置から送り直す */
  async function send(): Promise<void> {
    if (file === null) return;
    error = null;
    result = null;
    forcing.fire();
    phase = "sending";
    total = file.size;
    try {
      const begun = await call<{ offset: number }>("upload", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
        }),
      });
      sent = begun.offset;
      let retries = 0;
      while (sent < file.size) {
        try {
          const next = await call<{ offset: number }>(`upload?offset=${sent}`, {
            method: "PUT",
            headers: { "content-type": "application/octet-stream" },
            body: file.slice(sent, sent + CHUNK),
          });
          sent = next.offset;
          retries = 0;
        } catch (failure) {
          const { offset, status: code } = failure as {
            offset?: number;
            status?: number;
          };
          // 位置が食い違った。サーバの持っている位置から続ける
          if (code === 409 && typeof offset === "number") {
            sent = offset;
            continue;
          }
          // 繋がらない・途中で切れた (status が無い) ときは、少し置いて同じ位置から
          if (code === undefined && retries < 5) {
            retries++;
            await new Promise((r) => setTimeout(r, 1000 * retries));
            continue;
          }
          throw failure;
        }
      }
      await recheck();
    } catch (failure) {
      error = (failure as Error).message;
      phase = "idle";
    }
  }

  /** 確かめる (送り終えたあとと「再確認」) */
  async function recheck(): Promise<void> {
    error = null;
    forcing.fire();
    phase = "checking";
    try {
      result = await call<CheckResult>("check");
      phase = "checked";
    } catch (failure) {
      error = (failure as Error).message;
      result = null;
      phase = "idle";
      file = null;
      sent = 0;
    }
  }

  async function apply(force: boolean): Promise<void> {
    error = null;
    phase = "applying";
    try {
      await call("apply", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ force }),
      });
    } catch (failure) {
      error = (failure as Error).message;
      phase = "checked";
      forcing.fire();
      return;
    }
    phase = "restarting";
    await waitForRestart();
  }

  /**
   * 再起動を待って開き直す。先にサーバが止まるのを待ち (止まる前の返事を「起動した」と取り違えない)、
   * それから返事が来るまで待つ。来なければ「再起動してください」
   */
  async function waitForRestart(): Promise<void> {
    const until = Date.now() + RESTART_WAIT;
    const alive = async () => {
      try {
        const response = await fetch(resolve("api/health"), {
          cache: "no-store",
          signal: AbortSignal.timeout(3000),
        });
        return response.ok;
      } catch {
        return false;
      }
    };
    let wentDown = false;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1000));
      const up = await alive();
      if (!up) wentDown = true;
      // 再起動が速くて止まったことを確かめられなくても、10 秒たてば開き直す
      else if (wentDown || Date.now() > until - RESTART_WAIT + 10_000) {
        const url = new URL(location.href);
        url.searchParams.delete("transfer_error");
        url.searchParams.set("transfer", "imported");
        url.hash = "transfer";
        location.replace(url);
        return;
      }
    }
    restartLate = true;
  }

  async function cancel(): Promise<void> {
    error = null;
    try {
      await call("cancel");
    } catch (failure) {
      error = (failure as Error).message;
      return;
    }
    file = null;
    sent = 0;
    total = 0;
    result = null;
    forcing.fire();
    phase = "idle";
    // 送りかけの表示 (load の `upload`) を消す
    location.reload();
  }

  /** 開き直したときに、送りかけ・確かめ終えたものがあれば続きから */
  const resumable = $derived(
    phase === "idle" && file === null && status.upload !== null,
  );
  const busy = $derived(
    phase === "sending" ||
      phase === "checking" ||
      phase === "applying" ||
      phase === "restarting",
  );
  const bytes = $derived(byteScale(total));

  /**
   * **録画をコピーせずに使う保存先** (古い機械から挿し替えた HDD。Windows は NAS の共有も)。選んだ場所は
   * 取り込むまで `transfer/storage.json` にだけ持ち、サーバが確かめ直した結果 (`CheckResult`) が返る。
   * 一覧は設定の「録画」の「保存先」と同じもの (`GET /settings/recording/storage/volumes`)
   */
  let volumes = $state<VolumeView[] | null>(null);
  let storageBusy = $state<"list" | "choose" | null>(null);
  let storageError = $state<string | null>(null);
  /** 選んだボリューム (`aria-pressed`)。開き直したあとと、共有を選んだあとは null */
  let picked = $state<string | null>(null);
  let unc = $state("");

  async function loadVolumes(): Promise<void> {
    storageError = null;
    storageBusy = "list";
    try {
      const response = await fetch(
        resolve("settings/recording/storage/volumes"),
      );
      if (!response.ok) {
        // 断った理由は SvelteKit の `error` が返す JSON の `message` にある
        const body = (await response.json().catch(() => null)) as {
          message?: unknown;
        } | null;
        throw new Error(
          typeof body?.message === "string"
            ? body.message
            : `HTTP ${response.status}`,
        );
      }
      volumes = (await response.json()) as VolumeView[];
    } catch (failure) {
      storageError = `ボリュームの一覧を読めませんでした (${failure instanceof Error ? failure.message : String(failure)})`;
    } finally {
      storageBusy = null;
    }
  }

  async function chooseStorage(
    target: { volume: string } | { unc: string },
  ): Promise<void> {
    storageError = null;
    storageBusy = "choose";
    forcing.fire();
    try {
      result = await call<CheckResult>("storage", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(target),
      });
      picked = "volume" in target ? target.volume : null;
    } catch (failure) {
      storageError = (failure as Error).message;
    } finally {
      storageBusy = null;
    }
  }

  /** 一覧の行の 2 段目 (「exFAT・空き 3.6 TB・denpa の録画があります」)。選べないものは理由 */
  function facts(volume: VolumeView): string {
    const parts: string[] = [];
    if (volume.fs !== "") parts.push(volume.fs);
    parts.push(`空き ${storageBytes(volume.free)}`);
    if (volume.reason !== null) parts.push(volume.reason);
    else if (
      volume.volume !== "default" &&
      (volume.library === "other" ||
        volume.library === "ours" ||
        volume.library === "moving")
    )
      parts.push("denpa の録画があります");
    return parts.join("・");
  }

  /** 選んでいるボリューム。保存先を選んでいなければ「最初の場所」 */
  const pressed = (volume: string) =>
    picked === null
      ? volume === "default" && result?.storage === null
      : picked === volume;

  /**
   * 取消は戻せない (送ったもの・確かめたもの・取り込む用意を捨てる) ので 2 回押させる (`arming`。削除と同じ)。
   * 2 回目は「取消を確定」(docs/writing.md)
   */
  const canceling = arming(
    '[data-testid="transfer-cancel"], [data-testid="transfer-cancel-confirm"]',
  );
</script>

<svelte:window
  onclick={(event) => {
    canceling.stand(event);
    forcing.stand(event);
  }}
/>

{#snippet cancelButton(disabled: boolean)}
  {#if canceling.armed === 0}
    <button
      type="button"
      class="small danger"
      {disabled}
      onclick={() => {
        canceling.fire();
        void cancel();
      }}
      data-testid="transfer-cancel-confirm">取消を確定</button
    >
  {:else}
    <button
      type="button"
      class="small outline danger"
      {disabled}
      onclick={() => canceling.arm(0)}
      data-testid="transfer-cancel">取消</button
    >
  {/if}
{/snippet}

<!-- **たまにしか触らないもの。** 機械を替えるときだけ使う (docs/migrate.md「別の機械へ移す」) -->
<div class="sections readable">
  <section class="section">
    <div class="section-head">
      <h2>denpa を別の機械へ移す</h2>
    </div>
    <Lead>
      ルール・予約・録画の一覧・設定・局ロゴを書き出し、別の機械の denpa
      に取り込みます
      {#snippet more()}
        <p>
          <strong>録画のファイルは入りません。</strong
          >録画のフォルダは、フォルダの形を変えずに新しい機械へ写してください。取り込む前に写し終えておくと、置き場に無い録画を数えて止まらずに済みます。
        </p>
        {#if status.storageChoosable}
          <p>
            録画が外付けの HDD にあり、ボリュームの直下にある <code>denpa</code>
            フォルダに入っているなら、コピーせずに済みます。HDD を新しい機械に挿し、確かめた結果の下で保存先に選んでください。
          </p>
        {/if}
        <p>
          ログインの控え・ペアリングの途中・ニコニコとの連携は入りません
          (移したらログインと連携をし直します)。テレビのアプリはペアリングし直さずに使えます。
        </p>
      {/snippet}
    </Lead>

    <h3>書き出す</h3>
    {#if status.working > 0}
      <!-- 再エンコードは出来上がったときにファイルを置き換え、名前が変われば前のものを消す。その間に写すと、移した先で「置き場に無い」になることがある -->
      <div class="notice warning" data-testid="transfer-working">
        録画中か、エンコード・CM
        検出・スクランブル復号を待っているか処理している録画が {status.working} 件あります。この録画のファイルは書き出したあとも作り直されることがあるので、終わってから書き出し、録画のフォルダを写してください
      </div>
    {/if}
    <!-- ダウンロードとして返すので、素のフォームで送る (`use:enhance` を付けない) -->
    <form method="POST" action={endpoint("export")} class="fields">
      <div class="cluster">
        <button
          type="submit"
          class="small"
          disabled={busy || status.upload !== null}
          data-testid="transfer-export"
        >
          書き出し
        </button>
      </div>
      <span class="hint">
        書き出したら、この denpa を止めてください (動かしたままだと、新しい
        denpa と二重に録ります)。
        {#if status.nextReservation !== null}
          次の予約は <span data-testid="transfer-next">
            {dateTime(status.nextReservation)}</span
          > です。
        {/if}
      </span>
      <span class="hint">
        ファイルには通知先の
        URL・郵便番号・録画の一覧が入ります。人に渡さず、移し終えたら消してください
      </span>
    </form>
    {#if exportError !== null}
      <div class="notice error" data-testid="transfer-export-error">
        {exportError}
      </div>
    {/if}

    <h3>取り込む</h3>
    {#if imported && !status.ready}
      <div class="notice success" data-testid="transfer-imported">
        取り込みました。録画の一覧と、設定の「チャンネル」の受信できるチャンネルを確かめてください
      </div>
    {:else if !status.empty && status.upload === null && !status.ready}
      <p class="small muted" data-testid="transfer-not-empty">
        この denpa
        にはもう録画・ルール・手動予約・録画の履歴のどれかがあるので、取り込めません。取り込めるのは、まだ使っていない
        denpa だけです
      </p>
    {:else if status.swapBlocked !== null && phase !== "restarting"}
      <div class="notice error" data-testid="transfer-swap-blocked">
        {status.swapBlocked}
      </div>
      <div class="cluster">
        {@render cancelButton(false)}
      </div>
    {:else if status.ready || phase === "restarting"}
      <div class="notice info" data-testid="transfer-restarting">
        {#if phase === "restarting" && !restartLate}
          再起動しています…
        {:else}
          再起動してください。起動の最初で取り込んだものに入れ替わります
        {/if}
      </div>
      {#if phase !== "restarting"}
        <div class="cluster">
          {@render cancelButton(false)}
        </div>
      {/if}
    {:else}
      <div class="fields">
        <label class="field">
          <span class="field-label">書き出したファイル</span>
          <input
            type="file"
            accept=".zst"
            disabled={busy}
            data-testid="transfer-file"
            onchange={(event) => {
              file = event.currentTarget.files?.[0] ?? null;
              result = null;
              error = null;
            }}
          />
          <span class="hint">
            古い denpa で書き出した <code>denpa-export-….tar.zst</code
            >。止まっても、同じファイルを選び直せば続きから送ります
          </span>
        </label>
        <div class="cluster">
          <button
            type="button"
            class="small"
            disabled={file === null || busy}
            onclick={send}
            data-testid="transfer-send"
          >
            {phase === "sending"
              ? "送っています…"
              : phase === "checking"
                ? "確かめています…"
                : "送って確かめる"}
          </button>
          {#if resumable && status.upload !== null}
            <!-- 単位は送りかけのファイルの大きさで決める (まだ選んでいないので `total` は 0) -->
            {@const upload = byteScale(status.upload.size)}
            <span class="small muted" data-testid="transfer-resume">
              {status.upload.name} ({upload.scaled(status.upload.received)} / {upload.scaled(
                status.upload.size,
              )}
              {upload.unit})
              を送りかけています。同じファイルを選ぶと続きから送ります
            </span>
          {/if}
          {#if status.upload !== null || result !== null || phase === "sending"}
            {@render cancelButton(phase === "applying")}
          {/if}
        </div>
        {#if resumable && status.prepared}
          <div class="cluster">
            <button
              type="button"
              class="small outline"
              onclick={recheck}
              data-testid="transfer-recheck">再確認</button
            >
          </div>
        {/if}
      </div>

      {#if phase === "sending" && total > 0}
        <div class="progress-block">
          <JobProgress
            done={bytes.scaled(sent)}
            total={bytes.scaled(total)}
            unit={bytes.unit}
            testid="transfer-progress"
          />
        </div>
      {/if}

      {#if error !== null}
        <div class="notice error" data-testid="transfer-error">{error}</div>
      {/if}

      {#if result !== null}
        <div class="progress-block" data-testid="transfer-result">
          <div class="cluster small">
            {#if result.manifest !== null}
              <span data-testid="transfer-source">
                denpa {result.manifest.version}・{dateTime(
                  result.manifest.exportedAt,
                )} に書き出し
              </span>
            {/if}
            <span data-testid="transfer-counts">
              ルール {result.counts.rules} 件 / 予約 {result.counts
                .reservations} 件 / 録画 {result.counts.recordings} 件 / 局ロゴ {result
                .counts.logos} 件
            </span>
          </div>
          <div class="cluster small">
            <span data-testid="transfer-files">
              置き場にある録画 {result.files.present} 件
            </span>
            {#if result.files.missing > 0}
              <span data-testid="transfer-missing">
                エンコードしたものが無い {result.files.missing} 件
              </span>
            {/if}
            {#if result.files.rawMissing > 0}
              <span>元の TS が無い {result.files.rawMissing} 件</span>
            {/if}
            {#if result.files.outside > 0}
              <span
                >置き場の外にあって見つからない {result.files.outside} 件</span
              >
            {/if}
            {#if result.files.jobsMissing > 0}
              <span>
                元の TS が無いエンコード待ち {result.files.jobsMissing} 件
              </span>
            {/if}
          </div>

          {#if status.storageChoosable && (result.blocked || result.storage !== null)}
            <div class="storage" data-testid="transfer-storage">
              {#if result.storage !== null}
                <p class="small" data-testid="transfer-storage-path">
                  保存先: <span class="mono">{result.storage}</span
                  >。録画をコピーせずにそのまま使います
                </p>
              {:else}
                <p class="small muted">
                  録画の入った HDD
                  を挿していれば、保存先に選ぶと録画をコピーせずに使えます
                </p>
              {/if}
              {#if volumes === null}
                <div class="cluster">
                  <button
                    type="button"
                    class="small secondary outline"
                    disabled={busy || storageBusy !== null}
                    onclick={() => void loadVolumes()}
                    data-testid="transfer-storage-open"
                  >
                    {storageBusy === "list"
                      ? "ボリュームを読んでいます…"
                      : "保存先を選ぶ"}
                  </button>
                </div>
              {:else}
                <div
                  class="side-list volumes"
                  role="group"
                  aria-label="ボリューム"
                  data-testid="transfer-volumes"
                >
                  {#each volumes as volume (volume.volume)}
                    <button
                      type="button"
                      class="side-item volume"
                      aria-pressed={pressed(volume.volume)}
                      disabled={!volume.usable || busy || storageBusy !== null}
                      onclick={() =>
                        void chooseStorage({ volume: volume.volume })}
                      data-testid="transfer-volume"
                    >
                      <span class="volume-label">{volume.label}</span>
                      <span class="small muted">{facts(volume)}</span>
                    </button>
                  {/each}
                </div>
                <div class="cluster reload">
                  <button
                    type="button"
                    class="small secondary outline"
                    disabled={busy || storageBusy !== null}
                    onclick={() => void loadVolumes()}
                    data-testid="transfer-volumes-reload"
                  >
                    {storageBusy === "list"
                      ? "読み込んでいます…"
                      : "再読み込み"}
                  </button>
                </div>
                {#if status.storageUnc}
                  <form
                    class="unc"
                    onsubmit={(event) => {
                      event.preventDefault();
                      void chooseStorage({ unc: unc.trim() });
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
                        data-testid="transfer-unc"
                      />
                    </label>
                    <button
                      type="submit"
                      class="small secondary outline"
                      disabled={unc.trim() === "" ||
                        busy ||
                        storageBusy !== null}
                      data-testid="transfer-unc-check">確認</button
                    >
                  </form>
                {/if}
              {/if}
              {#if storageBusy === "choose"}
                <p class="small muted">確かめています…</p>
              {/if}
              {#if storageError !== null}
                <p
                  class="notice error small"
                  role="alert"
                  data-testid="transfer-storage-error"
                >
                  {storageError}
                </p>
              {/if}
            </div>
          {/if}

          {#if result.blocked}
            <div class="notice warning" data-testid="transfer-blocked">
              置き場に無い録画があります。録画のフォルダを写してから「再確認」を押してください{status.storageChoosable
                ? "。録画の入った HDD があれば、上で保存先に選べます"
                : ""}。このまま取り込むと、無いものは起動のすぐあとに削除済みになります
            </div>
            {#if result.files.list.length > 0}
              <details class="log">
                <summary class="small">
                  無いもの ({result.files.list.length} 件{result.files.list
                    .length <
                  result.files.missing +
                    result.files.rawMissing +
                    result.files.outside
                    ? "まで"
                    : ""})
                </summary>
                <pre data-testid="transfer-missing-list">{result.files.list
                    .map((item) => `${item.name}  ${item.path}`)
                    .join("\n")}</pre>
              </details>
            {/if}
            <div class="cluster">
              <button
                type="button"
                class="small"
                disabled={busy}
                onclick={recheck}
                data-testid="transfer-recheck">再確認</button
              >
              {#if forcing.armed === 0}
                <button
                  type="button"
                  class="small danger"
                  disabled={busy}
                  onclick={() => {
                    forcing.fire();
                    void apply(true);
                  }}
                  data-testid="transfer-force-confirm">取り込みを確定</button
                >
              {:else}
                <button
                  type="button"
                  class="small outline danger"
                  disabled={busy}
                  onclick={() => forcing.arm(0)}
                  data-testid="transfer-force">このまま取り込む</button
                >
              {/if}
            </div>
          {:else}
            <div class="cluster">
              <button
                type="button"
                class="small"
                disabled={busy}
                onclick={() => apply(false)}
                data-testid="transfer-apply"
              >
                {phase === "applying" ? "取り込んでいます…" : "取り込み"}
              </button>
              <span class="hint">
                この denpa の今の DB
                とロゴは別の名前で残してから入れ替えます。押すと再起動します
              </span>
            </div>
          {/if}
        </div>
      {/if}
    {/if}
  </section>
</div>

<style>
  h3 {
    margin: var(--dp-space-4) 0 var(--dp-space-1);
  }
  .storage {
    margin-top: var(--dp-space-3);
  }
  .storage p {
    overflow-wrap: anywhere;
  }
  /* ボリュームは 1 行 1 件。設定の「録画」の「保存先」(Storage.svelte) と同じ形 */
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
  .reload {
    margin-top: var(--dp-space-2);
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
