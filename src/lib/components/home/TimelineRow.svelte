<script lang="ts">
  /**
   * 時間軸の 1 行 (予約・録画・録り逃し)。どれも同じ形にする。(録れたものは) ポスター、
   * 時刻 (まとめて表示では放送日) と番組名、局と尺、右にボタン。状態を言うときだけ下に段を足す (`RowActivity`。2 段まで)。
   * 段に出すのは、いま動いているもの (録画中・エンコード中・端末に保存中) と、出さないと「録れたつもり」になるもの
   * (競合・失敗・欠ける・録画が途中で切れた・ロゴで CM を判定できなかった)
   */
  import "@sveti/blades/components/progress";
  import { resolve } from "$app/paths";
  import Ellipsis from "~icons/lucide/ellipsis";
  import Info from "~icons/lucide/info";
  import Play from "~icons/lucide/play";
  import Trash from "~icons/lucide/trash-2";
  import X from "~icons/lucide/x";

  import { submitting } from "#lib/actions.js";
  import { backgroundDelete } from "#lib/background-delete.svelte.js";
  import ActionButton from "#lib/components/ActionButton.svelte";
  import ArmedDelete from "#lib/components/ArmedDelete.svelte";
  import Menu from "#lib/components/Menu.svelte";
  import Icon from "#lib/components/player/Icon.svelte";
  import { encodeLive } from "#lib/encode-live.svelte.js";
  import {
    badgeClass,
    clipNote,
    date,
    duration,
    durationMs,
    encodeDetail,
    logoUnusable,
    percent,
    quietState,
    recordedDuration,
    recordingLeft,
    rowState,
    size,
    stateLabel,
    time,
    videoLossNote,
    shortDate,
  } from "#lib/format.js";
  import { deleteWithLocal, offline } from "#lib/offline.svelte.js";
  import { type RowStatus, statusLines, toneOf } from "#lib/row-status.js";
  import { STORAGE_WAIT } from "#lib/storage-text.js";

  import { home, type Item, type Rec, type Res } from "./context";
  import Poster from "./Poster.svelte";
  import RowActivity from "./RowActivity.svelte";
  import RowMeta from "./RowMeta.svelte";
  import RowTitle from "./RowTitle.svelte";
  import { fromAction } from "svelte/attachments";

  /** `nested` は、まとめて表示で番組の中に並ぶ行 (一段下げる) */
  let { item, nested = false }: { item: Item; nested?: boolean } = $props();
  const ctx = home();

  /**
   * まとめて表示の行に、時刻の代わりに出す放送日。日付の見出しが無く、毎週同じ時刻の番組では時刻だけだと回を見分けられない (#3983)。
   * これからの予約には開始時刻も添える。録画中の行と日ごとの表示は null (時刻のまま)
   */
  const day = $derived.by(() => {
    if (!ctx.grouped || item.zone === "now") return null;
    const shown = shortDate(item.at, ctx.clock);
    return item.zone === "future" ? `${shown} ${time(item.at)}` : shown;
  });

  /**
   * 置き場の使用量。**主を先に出し、あるものだけ括弧に添える** (`ts_size` は主のぶんだけ。
   * 残りは `+page.server.ts` の `raw_size`・`hevc_size`・`alt_size`)。「消していいのか、どれだけ空くのか」を 1 行で読めるように
   */
  function sizeLabel(rec: Rec): string {
    const extra = [
      rec.hevc_size === null ? "" : `H.265 ${size(rec.hevc_size)}`,
      rec.alt_size === null ? "" : `H.264 ${size(rec.alt_size)}`,
      rec.raw_size === null ? "" : `元の TS ${size(rec.raw_size)}`,
    ].filter((s) => s !== "");
    return extra.length === 0
      ? size(rec.ts_size)
      : `${size(rec.ts_size)} (${extra.join("、")})`;
  }

  /** 欠けたぶん (チューナー不足)。録れたものは「欠けています」、これからのものは「欠けます」 */
  function clipLine(
    row: Parameters<typeof clipNote>[0],
    done = false,
  ): RowStatus[] {
    const note = clipNote(row, done);
    return note === null
      ? []
      : [{ kind: "clip", tone: "warning", label: note }];
  }

  /** 「● 録画中・あと 21 分」(あと何分かは `ctx.now` で分ごとに進む) */
  function recordingLine(
    label: string,
    end: number,
    testid: string,
  ): RowStatus {
    return {
      kind: "recording",
      tone: "rec",
      running: true,
      label,
      detail: recordingLeft(ctx.now, end),
      testid,
    };
  }

  /**
   * 競合している予約とチューナーを取り合っている予約・録画中の予約 (`contends`)。「競合」で絞ったときに、
   * 録れない予約と並ぶ理由を見せる。取り消すかどうかを選ぶのは人なので、問題の色にはしない
   */
  function contendLine(res: Res): RowStatus[] {
    return res.contends && res.state !== "conflict"
      ? [
          {
            kind: "contends",
            tone: "neutral",
            label: "競合している予約とチューナーを取り合っています",
          },
        ]
      : [];
  }

  /** 予約の行の段。見てほしい状態 (競合・失敗・録画しない・取り消し済み) は理由と 1 段に */
  function resLines(res: Res, live: boolean): RowStatus[] {
    if (live)
      return statusLines(
        [
          recordingLine(
            stateLabel("recording"),
            res.end_at,
            "reservation-state",
          ),
        ],
        [...clipLine(res), ...contendLine(res)],
      );
    const problems: RowStatus[] = quietState(res.state)
      ? []
      : [
          {
            kind: res.state,
            tone: toneOf(badgeClass(res.state)),
            label: stateLabel(res.state),
            detail: res.conflict_reason,
            testid: "reservation-state",
          },
        ];
    return statusLines(
      [],
      [...problems, ...clipLine(res), ...contendLine(res)],
    );
  }

  /**
   * 録画の行の段。動いているもの (エンコード・待ち・端末に保存中) が先、
   * 問題 (失敗・欠けた・録画が途中で切れた・ロゴで CM を判定できなかった・端末に保存できなかった) が後
   */
  function recLines(rec: Rec): RowStatus[] {
    const shown = rowState(rec);
    const held = offline.entries[rec.id];
    const activities: RowStatus[] = [];
    const problems: RowStatus[] = [];
    if (rec.job_state === "queued" || rec.job_state === "running") {
      const queued = rec.job_state === "queued";
      const encoding = !queued && rec.job_phase === "encode";
      activities.push({
        kind: queued ? "queued" : "encode",
        tone: queued ? "wait" : "busy",
        running: !queued,
        label: shown.label,
        detail: encoding
          ? encodeLine(rec)
          : queued
            ? ctx.storageDown
              ? STORAGE_WAIT
              : null
            : rec.job_log,
        testid: "recording-state",
        detailTestid: encoding ? "encode-progress" : undefined,
      });
    } else if (!shown.quiet) {
      problems.push({
        kind: rec.state,
        tone: toneOf(shown.badge),
        label: shown.label,
        // 録画の失敗は短い理由を添える。エンコードの失敗は ffmpeg の長い字なので詳細だけ
        detail: rec.state === "failed" ? rec.error : null,
        testid: "recording-state",
      });
    }
    if (held?.state === "downloading") {
      activities.push({
        kind: "download",
        tone: "ok",
        running: true,
        label: "端末に保存中",
        detail:
          [
            held.waiting ? "接続を待っています" : null,
            held.progress === null ? null : percent(held.progress),
          ]
            .filter((part) => part !== null)
            .join("・") || null,
      });
    } else if (held?.state === "ready") {
      problems.push({ kind: "saved", tone: "ok", label: "端末に保存済み" });
    } else if (held?.state === "failed") {
      problems.push({
        kind: "save-failed",
        tone: "error",
        label: "端末に保存できませんでした",
        detail: "詳細から再試行できます",
      });
    }
    problems.push(...clipLine(rec, true));
    const loss = videoLossNote(rec.video_loss);
    if (loss !== null && rec.deleted_at === null) {
      problems.push({
        kind: "video-loss",
        tone: "warning",
        label: loss.label,
        detail: loss.detail,
        testid: "video-loss",
      });
    }
    if (logoUnusable(rec.cm_note) && rec.deleted_at === null) {
      problems.push({
        kind: "logo",
        tone: "warning",
        label: "ロゴで CM を判定できませんでした",
        detail:
          "無音だけで判定しました。判定に使う CM ロゴは、設定の「受信できるチャンネル」の「CM ロゴ」で確かめられます",
      });
    }
    return statusLines(activities, problems);
  }

  /** 「45.0%・あと 3 分 04 秒」。SSE で届く進み具合 (`encode-live`) があればそちら。読み直しを待たずに動く */
  function encodeLine(rec: Rec): string {
    return encodeDetail(encodeLive.entries[rec.id], rec);
  }
</script>

<!-- 予約の行 (これから・録画中・「完了した予約も表示」で出る終わった予約) -->
{#snippet resRow(item: Item & { kind: "res" })}
  {const res = $derived(item.res)}
  <div
    data-testid="reservation-row"
    data-reservation-id={res.id}
    data-program-id={res.program_id}
    data-key={item.key}
    class={["row t-row item", { nested, live: item.zone === "now" }]}
  >
    <div class="row-body" data-testid="row-body">
      <RowTitle
        start={res.start_at}
        end={res.end_at}
        {day}
        state={quietState(res.state) ? stateLabel(res.state) : undefined}
        name={res.name}
        testid="reservation-state"
        open={() => ctx.openReservation(res)}
      />
      <RowMeta
        service={res.service_name}
        parts={[duration(res.start_at, res.end_at)]}
        row={res}
        rule={res.manual ? null : res}
        excerpt={res.description}
      />
      {#each resLines(res, item.zone === "now") as status (status.kind)}
        <RowActivity {status} />
      {/each}
    </div>
    <div class="row-actions">
      {#if res.recording_id !== null}
        <!-- 追っかけ再生 (issue #16)。録っている最中でも先頭から観られる -->
        <a
          class="button"
          href={resolve(`chase/${res.recording_id}`)}
          data-testid="chase-button">追っかけ</a
        >
      {/if}
      {#if ctx.cancelable(res)}
        <ActionButton
          action="?/cancel"
          fields={{ id: res.id }}
          class="outline danger"
          testid="cancel-button"
        >
          <Icon icon={X} size="size-4" /><span class="btn-label">取消</span>
        </ActionButton>
      {:else if res.state === "canceled" && res.end_at > ctx.clock}
        <!-- 取り消した予約は、あとでルールを保存し直すまで作り直さないので、気が変わったときにすぐ戻せるのはここだけ -->
        <ActionButton
          action="?/restore"
          fields={{ id: res.id }}
          class="secondary"
          testid="restore-button"
        >
          戻す
        </ActionButton>
      {/if}
    </div>
    <!--
      録画中は、録り終わるまでの進み具合を行の下端に敷く (あと何分かは 3 段目に出る)。
      いちばん上の録画中の行は、バーの先に「いま」の時刻を出す (「いま」の行の代わり。`TimelineHeading`)
    -->
    {#if item.zone === "now" && res.end_at > res.start_at}
      {const done = $derived(
        Math.min(
          1,
          Math.max(0, (ctx.now - res.start_at) / (res.end_at - res.start_at)),
        ),
      )}
      <progress
        class="row-bar rec"
        value={done}
        max="1"
        aria-label="録画の進み具合"
        data-testid="recording-progress"
      ></progress>
      {#if ctx.firstLiveKey === item.key}
        <span
          class="row-bar-now num"
          style:--done={done}
          aria-hidden="true"
          data-testid="recording-now">{time(ctx.now)}</span
        >
      {/if}
    {/if}
  </div>
{/snippet}

<!-- 録り逃しの行。観るものが無いので、押すと詳細だけ出す。置くのは一覧から消すための削除だけ -->
{#snippet missedRow(item: Item & { kind: "missed" })}
  {const res = $derived(item.res)}
  <div
    data-testid="missed-row"
    data-program-id={res.program_id}
    data-key={item.key}
    class={["row t-row item", { nested }]}
  >
    <span class="t-thumb" aria-hidden="true"></span>
    <div class="row-body" data-testid="row-body">
      <RowTitle
        start={res.start_at}
        end={res.end_at}
        {day}
        name={res.name}
        open={() => ctx.openMissed(res)}
      />
      <RowMeta
        service={res.service_name}
        parts={[duration(res.start_at, res.end_at)]}
        row={res}
        rule={res.manual ? "manual" : res}
        excerpt={res.description}
      />
      <RowActivity
        status={{
          kind: "missed",
          tone: "warning",
          label: stateLabel("missed"),
          testid: "missed-state",
        }}
      />
    </div>
    <div class="row-actions">
      <!-- 2 回押しのキーは負の値にして、録画の ID と混ざらないようにする (deleting は録画と共用) -->
      <ArmedDelete
        deleting={ctx.deleting}
        armKey={-res.id}
        action="?/deleteMissed"
        fields={{ id: res.id }}
        testid="delete-button"
        confirmTestid="delete-confirm"
        icon
      />
    </div>
  </div>
{/snippet}

{#snippet encodeCancelLabel()}
  <Icon icon={X} size="size-4" /><span class="btn-label">エンコード中断</span>
{/snippet}

<!--
  録画の行。押すと再生。中身を読みたいときは行の「詳細」から。
  置き場と尺と切った CM の位置は属性にだけ持たせる (確かめる手段は残しておきたい)
-->
{#snippet recRow(item: Item & { kind: "rec" })}
  {const rec = $derived(item.rec)}
  {const link = $derived(ctx.watchLink(rec))}
  {const shown = $derived(rowState(rec))}
  {const held = $derived(offline.entries[rec.id])}
  {const canDelete = $derived(rec.deleted_at === null && rec.job_id === null)}
  <!-- 観る画面から消して、裏で待っている (`background-delete.svelte.ts`) -->
  {const removing = $derived(backgroundDelete.deleting.has(rec.id))}
  {const openDetail = $derived(() => ctx.openRecording(rec))}
  <!--
    **途中まで観たものは残りを出す。** 観た位置は続きから始めるために持っていて、末尾まで観たものは
    消えるので、残っている = まだ途中。ポスターの下端に細いバー、2 段目に「残り何分」
  -->
  {const progress = $derived(link === null ? null : rec.progress)}
  <div
    data-testid="recording-row"
    data-recording-id={rec.id}
    data-program-id={rec.program_id}
    data-library-path={rec.library_path}
    data-hevc-path={rec.hevc_path}
    data-alt-path={rec.alt_path}
    data-duration-ms={rec.duration_ms}
    data-cm-ranges={rec.cm_ranges === null
      ? null
      : JSON.stringify(rec.cm_ranges)}
    data-key={item.key}
    class={["row t-row item playable", { nested }]}
  >
    <!-- ポスター (読めなければ枠だけ。`Poster`)。再生の印は観られるものだけ -->
    <span
      class="t-thumb"
      data-testid={link === null ? undefined : "play-hint"}
      aria-hidden="true"
    >
      {#if rec.library_path !== null}
        <Poster id={rec.id} />
      {/if}
      {#if link !== null}
        <span class="t-play"><Play class="poster-icon" /></span>
      {/if}
      {#if progress !== null}
        <span class="t-resume" data-testid="resume"
          ><span
            class="resume-fill"
            style="width: {(progress.length > 0
              ? Math.min(1, progress.at / progress.length)
              : 0) * 100}%"
          ></span></span
        >
      {/if}
    </span>
    <div class="row-body" data-testid="row-body">
      <RowTitle
        start={rec.start_at}
        end={rec.end_at}
        {day}
        state={shown.quiet ? shown.label : undefined}
        name={rec.name}
        testid="recording-state"
        open={link ?? openDetail}
        fresh={ctx.unwatched(rec)}
      />
      <RowMeta
        service={rec.service_name}
        parts={[
          recordedDuration(rec),
          sizeLabel(rec),
          rec.deleted_at !== null ? `${date(rec.deleted_at)} に削除` : "",
          progress === null
            ? ""
            : `残り ${durationMs(Math.max(0, progress.length - progress.at))}`,
        ]}
        row={rec}
        rule={rec.from_manual === null
          ? null
          : rec.from_manual
            ? "manual"
            : rec}
        excerpt={rec.description}
      />
      {#each recLines(rec) as status (status.kind)}
        <RowActivity {status} />
      {/each}
    </div>
    <div class="row-actions">
      {#if link !== null || canDelete}
        <!-- 狭い画面では詳細と削除を「⋯」1 つにまとめ、番組名に幅を回す (削除は行の削除と同じ 2 回押し `deleting`) -->
        <div class="row-more">
          <Menu
            side="bottom"
            align="end"
            lazy
            class="row-menu"
            testid="row-menu"
          >
            {#snippet trigger(props)}
              <button
                {...props}
                type="button"
                class="ghost icon"
                title="操作"
                disabled={removing}
                aria-busy={removing ? "true" : undefined}
                data-testid="row-more"
              >
                <Icon icon={Ellipsis} size="size-4" /><span
                  class="visually-hidden">操作</span
                >
              </button>
            {/snippet}
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              onclick={openDetail}
              data-testid="row-menu-detail"
            >
              <Icon icon={Info} size="size-4" />詳細
            </button>
            {#if canDelete}
              <form
                method="POST"
                action="?/delete"
                class="menu-form"
                {@attach fromAction(submitting, () => (input) => {
                  const after = deleteWithLocal(rec.id)(input);
                  return async (options) => {
                    if (typeof after === "function") await after(options);
                    ctx.deleting.fire();
                  };
                })}
              >
                <input type="hidden" name="id" value={rec.id} />
                {#if ctx.deleting.armed === rec.id}
                  <button
                    type="submit"
                    role="menuitem"
                    class="menu-item menu-danger"
                    data-testid="row-menu-delete-confirm"
                  >
                    <Icon icon={Trash} size="size-4" />{held === undefined
                      ? "削除を確定"
                      : "端末とサーバから削除"}
                  </button>
                {:else}
                  <button
                    type="button"
                    role="menuitem"
                    class="menu-item"
                    data-keep-open
                    onclick={() => ctx.deleting.arm(rec.id)}
                    data-testid="row-menu-delete"
                  >
                    <Icon icon={Trash} size="size-4" />削除
                  </button>
                {/if}
              </form>
            {/if}
          </Menu>
        </div>
      {/if}
      {#if link !== null}
        <!-- 行を押すと再生なので、中身を読む入口は別に置く。観られない行は行そのものが詳細の入口 -->
        <button
          type="button"
          class="secondary outline icon row-wide"
          onclick={openDetail}
          aria-label="詳細"
          title="詳細"
          data-testid="detail-button"
        >
          <Icon icon={Info} size="size-4" />
        </button>
      {/if}
      {#if rec.deleted_at === null}
        {#if rec.job_id !== null}
          <!--
            動いている間は中断だけ。裏で ffmpeg が元の TS を読んでいるので、削除するとその ffmpeg も失敗する。
            狭い画面はアイコンだけ (3 段目のエンコードの進み具合に幅を回す。字は読み上げに残す)
          -->
          {#if rec.job_canceling}
            <button
              type="button"
              class="outline danger"
              disabled
              aria-busy="true"
              data-testid="encode-cancel"
            >
              {@render encodeCancelLabel()}
            </button>
          {:else}
            <ActionButton
              action="?/cancelEncode"
              fields={{ id: rec.job_id }}
              class="outline danger"
              testid="encode-cancel"
            >
              {@render encodeCancelLabel()}
            </ActionButton>
          {/if}
        {:else}
          <!-- 狭い画面では「⋯」の中 -->
          <div class="row-wide">
            <ArmedDelete
              deleting={ctx.deleting}
              armKey={rec.id}
              fields={{ id: rec.id }}
              submit={deleteWithLocal(rec.id)}
              testid="delete-button"
              busy={removing}
              confirmTestid="delete-confirm"
              confirmLabel={held === undefined
                ? "削除を確定"
                : "端末とサーバから削除"}
              icon
            />
          </div>
        {/if}
      {/if}
    </div>
    <!-- 進み具合は行の下端いっぱいに敷く。取れないときは動いているだけのバー -->
    {#if rec.job_id !== null}
      {const barPercent = $derived(
        encodeLive.entries[rec.id]?.percent ?? rec.job_percent ?? 0,
      )}
      {const known = $derived(rec.job_state === "running" && barPercent > 0)}
      <progress
        class={["row-bar", { running: known }]}
        value={known ? barPercent : undefined}
        max="1"
        aria-label="エンコードの進み具合"
      ></progress>
    {:else if held?.state === "downloading"}
      <progress
        class={["row-bar success", { running: held.progress !== null }]}
        value={held.progress ?? undefined}
        max="1"
        aria-label="端末への保存の進み具合"
      ></progress>
    {/if}
  </div>
{/snippet}

{#if item.kind === "res"}
  {@render resRow(item)}
{:else if item.kind === "missed"}
  {@render missedRow(item)}
{:else}
  {@render recRow(item)}
{/if}
