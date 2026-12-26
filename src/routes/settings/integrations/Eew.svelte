<script lang="ts">
  import { arming } from "#lib/arming.svelte.js";
  import ActionButton from "#lib/components/ActionButton.svelte";
  import ArmedDelete from "#lib/components/ArmedDelete.svelte";
  import Lead from "#lib/components/Lead.svelte";
  import { dateTime } from "#lib/format.js";

  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  /** 再発行と削除は 2 回押させる。押し間違えると、気付くまで警報が届かない (`arming`) */
  const confirming = arming(
    '[data-testid^="eew-reissue"], [data-testid^="eew-delete"]',
  );
  /** 2 回押しのキー (同じ `confirming` を分け合う) */
  const REISSUE = 1;
  const DELETE = 2;

  /**
   * 発行した URL。**画面を離れるまでだけ出す** (持つのはハッシュだけで、あとから見返せない)。
   * `form` は同じ画面のほかの節のボタンを押すと入れ替わるので、ここに控える
   */
  let kept = $state<string | null>(null);
  const issued = $derived(kept);
  let copied = $state("");
  $effect(() => {
    if (form === null || !("eewUrl" in form)) return;
    if (typeof form.eewUrl !== "string") return;
    kept = form.eewUrl;
    copied = "";
  });
  // 削除したら (ほかの端末からでも)、もう効かない URL を出さない
  $effect(() => {
    if (!data.eew.issued) kept = null;
  });

  async function copy(url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      copied = "コピーしました";
    } catch {
      copied = "コピーできませんでした。URL を選んでコピーしてください";
    }
  }
</script>

<svelte:window onclick={confirming.stand} />

<!--
  **sonae から緊急地震速報 (警報) を受ける URL** (`server/eew.ts`・docs/api.md の「緊急地震速報を受ける」)。
  発行・再発行・削除はアクセストークン (テレビのアプリ) ではできない (`eew.server.ts`)
-->
<div class="sections readable">
  <section class="section">
    <div class="section-head">
      <h2>緊急地震速報</h2>
    </div>
    <Lead>
      sonae から緊急地震速報 (警報)
      を受けると、観ている画面に警報の文を出し、受信できれば
      NHK総合のライブに切り替えます。切り替わるのは、ライブ・追っかけ・録画を開いて見えている画面だけです。この
      URL を sonae の「通知」の Webhook に追加してください
      {#snippet more()}
        <p>
          どの警報で切り替わるかは、sonae
          の「通知」で選んだ、緊急地震速報を知らせる範囲で決まります。予報では切り替わりません。NHK総合を受信できなければ、文と音だけを出します
        </p>
        <p>
          URL
          を知っている人は、観ている画面に警報を出せます。漏れたと思ったら「再発行」で前の
          URL
          を効かなくしてください。リバースプロキシがアクセスの記録にパスを書くと、URL
          がそこに残ります。信頼するネットワークで使っているなら、リバースプロキシを通さずに
          LAN かクラスタの中の宛先へ送ってください。OIDC
          だけで使っているなら、https
          で送り、リバースプロキシのアクセスの記録から <code>/api/eew/</code>
          を外してください。リバースプロキシで認証している (forward-auth など) なら、<code
            >/api/eew/</code
          > をその認証からも外してください
        </p>
      {/snippet}
    </Lead>

    {#if data.eew.ingress}
      <p class="notice info" data-testid="eew-ingress">
        LAN のアドレスか、Ingress を通らない名前で開き直してから発行してください
      </p>
    {:else if issued !== null}
      <div class="fields setting-rows" data-testid="eew-issued">
        <div class="field">
          <span class="field-label">URL</span>
          <div class="url">
            <input
              readonly
              value={issued}
              class="mono"
              aria-label="緊急地震速報を受ける URL"
              onfocus={(event) => event.currentTarget.select()}
              data-testid="eew-url"
            />
            <button
              type="button"
              class="small secondary"
              onclick={() => copy(issued)}
              data-testid="eew-copy">コピー</button
            >
          </div>
          <span class="hint"
            >この画面を離れると URL は見返せません。先に sonae
            に追加してください</span
          >
          <span class="hint"
            >信頼するネットワークで使っていて、sonae
            からリバースプロキシを通さずに届く宛先 (LAN の IP など)
            があれば、ホストをそれに書き換え、接頭辞を外して追加してください</span
          >
          {#if copied !== ""}
            <span class="hint" role="status">{copied}</span>
          {/if}
        </div>
      </div>
    {/if}

    {#if !data.eew.ingress}
      {#if data.eew.issued}
        <p class="small" data-testid="eew-received">
          <span class="muted">最後に受けた時刻:</span>
          {data.eew.receivedAt === null
            ? "まだ受けていません"
            : dateTime(data.eew.receivedAt)}
        </p>
        <div class="cluster row-actions">
          <ArmedDelete
            deleting={confirming}
            armKey={REISSUE}
            action="?/reissueEew"
            class="small"
            testid="eew-reissue"
            label="再発行"
            confirmLabel="再発行を確定"
          />
          <ArmedDelete
            deleting={confirming}
            armKey={DELETE}
            action="?/deleteEew"
            class="small"
            testid="eew-delete"
          />
        </div>
      {:else}
        <ActionButton action="?/issueEew" class="small" testid="eew-issue"
          >発行</ActionButton
        >
      {/if}
    {/if}
  </section>
</div>

<style>
  .url {
    display: flex;
    gap: var(--dp-space-2);
    align-items: center;
  }
  .url input {
    flex: 1;
    min-width: 0;
    margin: 0;
  }
</style>
