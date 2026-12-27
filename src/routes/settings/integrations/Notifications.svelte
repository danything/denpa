<script lang="ts">
  import { submitting, switched } from "#lib/actions.js";
  import { arming } from "#lib/arming.svelte.js";
  import ActionButton from "#lib/components/ActionButton.svelte";
  import ArmedDelete from "#lib/components/ArmedDelete.svelte";
  import Lead from "#lib/components/Lead.svelte";
  import { dateTime } from "#lib/format.js";
  import { EVENT_LABEL } from "#lib/webhook-events.js";

  import type { PageData } from "./$types";
  import { fromAction } from "svelte/attachments";

  let { data }: { data: PageData } = $props();

  /** 通知先の削除は 2 回押させる (録画・ルールと同じ。[arming.svelte.ts](../../../lib/arming.svelte.ts)) */
  const deleting = arming('[data-testid^="webhook-delete"]');
</script>

<svelte:window onclick={deleting.stand} />

<div class="sections readable">
  <section class="section">
    <div class="section-head">
      <h2>通知</h2>
    </div>
    <Lead>
      録画の開始・完了・失敗などを外部に通知します
      {#snippet more()}
        <p>
          Discord や Slack の Incoming Webhook の URL をそのまま入れられます。
        </p>
        <p>
          録画の失敗は画面を開くまで分かりません。「録画失敗」を送れば、失敗したときにすぐ気づけます。
        </p>
      {/snippet}
    </Lead>

    <!-- 新しく足す操作なので「追加」のボタンのまま (その場では保存しない) -->
    <form
      method="POST"
      action="?/addWebhook"
      {@attach fromAction(submitting)}
      class="fields setting-rows"
    >
      <label class="field">
        <span class="field-label">URL</span>
        <input name="url" placeholder="https://..." data-testid="webhook-url" />
      </label>
      <div class="field">
        <span class="field-label">送る通知</span>
        <div class="events" data-testid="webhook-events">
          {#each data.events as event (event)}
            <label class="check">
              <input type="checkbox" name="events" value={event} />
              <span class="small">{EVENT_LABEL[event]}</span>
            </label>
          {/each}
        </div>
        <span class="hint">1 つも選ばなければ全部送ります</span>
      </div>
      <!-- 欄と同じ右の列に置く (`.field` の中身は右の列) -->
      <div class="field">
        <div>
          <button type="submit" class="small" data-testid="webhook-add"
            >追加</button
          >
        </div>
      </div>
    </form>

    {#if data.webhooks.length > 0}
      <!--
        1 件を URL・送る通知・直近の結果・ボタンの順に縦に積む。幅がいくらでも横には出ない
        (URL だけは `text-overflow: ellipsis` で止める)
      -->
      <div class="item-list">
        {#each data.webhooks as webhook (webhook.id)}
          <div class="webhook item" data-testid="webhook-row">
            <div class="url-line">
              <!-- 状態のバッジは止めているときだけ (オンは塗らない。docs/design.md の「印の意味」。ルールの一覧と同じ) -->
              {#if !webhook.enabled}<span class="tag">無効</span>{/if}
              <span class="truncate mono">{webhook.url}</span>
              <!-- 送るかどうかはスイッチ (1 つのことのオン/オフ。docs/design.md の「オン/オフと選ぶもの」。ルールの一覧の行と同じ) -->
              <form
                method="POST"
                action="?/toggleWebhook"
                class="switch"
                {@attach fromAction(submitting, () => switched())}
              >
                <input type="hidden" name="id" value={webhook.id} />
                <input
                  type="checkbox"
                  role="switch"
                  name="enabled"
                  checked={webhook.enabled}
                  aria-label="「{webhook.url}」に送る"
                  onchange={(event) =>
                    event.currentTarget.form?.requestSubmit()}
                  data-testid="webhook-toggle"
                />
              </form>
            </div>
            <div class="small">
              <span class="muted">送る通知:</span>
              {webhook.events.length === 0
                ? "すべて"
                : webhook.events.map((e) => EVENT_LABEL[e] ?? e).join("・")}
            </div>
            <div class="small">
              <span class="muted">直近の結果:</span>
              {#if webhook.last_sent_at}
                <span class={webhook.last_status === "ok" ? "" : "text-error"}>
                  {webhook.last_status === "ok" ? "成功" : webhook.last_status}
                </span>
                <span class="muted">
                  {dateTime(webhook.last_sent_at)}
                </span>
              {:else}
                <span class="muted">未送信</span>
              {/if}
            </div>
            <div class="cluster row-actions">
              <ActionButton
                action="?/testWebhook"
                fields={{ id: webhook.id }}
                class="small secondary"
                testid="webhook-test"
              >
                テスト送信
              </ActionButton>
              <ArmedDelete
                {deleting}
                armKey={webhook.id}
                action="?/deleteWebhook"
                fields={{ id: webhook.id }}
                class="small"
                testid="webhook-delete"
              />
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>
</div>

<style>
  /* 1 件が 3〜4 行あるので件の面 (`app.css` の `.item`) に乗せ、並べ方は `.item-list` (docs/design.md の「何行かある一覧」) */
  .events {
    display: flex;
    flex-wrap: wrap;
    gap: var(--dp-space-2) var(--dp-space-4);
    margin-top: var(--dp-space-1);
  }
  .webhook {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-2);
    padding: var(--dp-space-3);
  }
  .url-line {
    display: flex;
    align-items: center;
    gap: var(--dp-space-2);
  }
  .url-line .tag {
    flex-shrink: 0;
  }
  /* スイッチは行の右端 (URL が長ければ URL のほうを縮める) */
  .switch {
    display: flex;
    flex-shrink: 0;
    margin: 0 0 0 auto;
  }
  .switch input {
    margin: 0;
  }
</style>
