<script lang="ts">
  import type { SubmitFunction } from "$app/forms";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { onMount, tick, untrack } from "svelte";

  import { arming } from "#lib/arming.svelte.js";
  import { clipVersionQuery } from "#lib/clips.js";
  import ActionButton from "#lib/components/ActionButton.svelte";
  import ArmedDelete from "#lib/components/ArmedDelete.svelte";
  import ProgramActions from "#lib/components/ProgramActions.svelte";
  import ProgramDetail from "#lib/components/ProgramDetail.svelte";
  import ProgramState from "#lib/components/ProgramState.svelte";
  import ServiceLogo from "#lib/components/ServiceLogo.svelte";
  import Toasts, {
    errorNotice,
    warningNotice,
  } from "#lib/components/Toasts.svelte";
  import { type DetailSeed, programDetail } from "#lib/detail.svelte.js";
  import {
    badgeClass,
    cancelable,
    clock as timecode,
    dateTime,
    quietState,
    recordedDuration,
    stateLabel,
    time,
  } from "#lib/format.js";
  import { minuteClock } from "#lib/minute-clock.svelte.js";
  import { deleteWithLocal, offline } from "#lib/offline.svelte.js";
  import { RANKING_CONSENT } from "#lib/ranking.js";
  import { loadRecent, pushRecent, saveRecent } from "#lib/recent-searches.js";

  import type {
    AiringState,
    Preview,
    PreviewRow,
    RankingView,
  } from "./+page.server";
  import RuleDraft, {
    DECLINED_LABEL,
    KEPT_LABEL,
    SKIP_LABEL,
  } from "./RuleDraft.svelte";

  let { data, form } = $props();
  /**
   * 探した言葉。**値が変わったときだけ追う** (`$derived`)。予約・取消のあとの読み直しでは `data` ごと
   * 入れ替わるので、`data.q` を直に見ていると、開いた「もっと見る」や打ちかけの欄まで戻っていた
   */
  const q = $derived(data.q);

  /**
   * 節ごとに最初に出す数。「もっと見る」で受け取ったぶん (上限は `+page.server.ts` の `LIMIT`。
   * 人気の番組は `ranking.ts` の `VIEW_LIMIT`) まで広げる
   */
  const FIRST = 5;
  type Key =
    | "programs"
    | "recordings"
    | "captions"
    | "reservations"
    | "rules"
    | "ranking";
  /** 開いた節。言葉が変わったら閉じた形に戻す */
  let expanded = $derived.by<Record<Key, boolean>>(() => {
    void q;
    return {
      programs: false,
      recordings: false,
      captions: false,
      reservations: false,
      rules: false,
      ranking: false,
    };
  });
  function shown<T>(key: Key, rows: T[]): T[] {
    return expanded[key] ? rows : rows.slice(0, FIRST);
  }

  /** 最近の検索。端末ごと (`#lib/recent-searches.ts`)。描いたあとに読む (サーバには送らない) */
  let recent = $state<string[]>([]);
  onMount(() => {
    recent = loadRecent();
  });
  /**
   * **打ち終えてから覚える。** 打つそばから結果を出し直すので、すぐ覚えると「ひ」「ひだ」「ひだま」…と
   * 打ちかけが全部並ぶ。言葉が少しの間変わらなかったら覚える
   */
  const REMEMBER_AFTER = 1500;
  $effect(() => {
    if (q === "") return;
    const word = q;
    const timer = setTimeout(() => {
      // 覚えた並びは読まずに作る (読むとこの効果が自分の書いたものを追って回り続ける)
      const next = pushRecent(loadRecent(), word);
      saveRecent(next);
      recent = next;
    }, REMEMBER_AFTER);
    return () => clearTimeout(timer);
  });
  function clearRecent(): void {
    recent = [];
    saveRecent([]);
  }

  /**
   * **言葉なしで開いたら欄に入る** (下のタブの「検索」から来たとき)。結果を見に来たときは入らない。
   * 狭い画面でキーボードが出て結果を隠す。欄は画面の外 (`SearchField`。広い形はヘッダー、スマホの形は上の 1 行)
   * にあるので、見えているほうに入る
   */
  onMount(() => {
    if (q !== "") return;
    void tick().then(() =>
      [...document.querySelectorAll<HTMLInputElement>("[data-search-field]")]
        .find((input) => input.getClientRects().length > 0)
        ?.focus(),
    );
  });

  const total = $derived(
    data.programs.total +
      data.recordings.total +
      data.captions.total +
      data.reservations.total +
      data.rules.total +
      data.clips.total,
  );

  /** いま放送中かの判定に使う時計。分で刻む (番組表と同じ) */
  const minute = minuteClock();
  const clock = $derived(minute.now);
  const watchable = $derived(new Set(data.watchable));
  /** 番組表に出すが観られない局と、そのわけ (サーバの `unwatchable`。番組表と同じ) */
  const unwatchable = $derived(
    new Map(
      Object.entries(data.unwatchable).map(([id, why]) => [Number(id), why]),
    ),
  );
  /** 切り抜きの節の行き先。同じ言葉のまま切り抜きの画面へ */
  const clipsHref = $derived(resolve(`clips?${new URLSearchParams({ q })}`));

  /**
   * 番組の詳細。ボタン (視聴・予約・取消・ルールを作る。`ProgramActions`) を出すのに、開いた行を覚えておく。
   * 中身は番組表から引く (`detail.svelte.ts`。ホームと同じ)
   */
  interface Opened {
    program_id: number;
    service_id: number;
    start_at: number;
    end_at: number;
    reservation_id: number | null;
    /** 予約の状態。予約が無ければ null */
    reservation_state: string | null;
    copy_never: boolean;
  }
  const detail = programDetail();
  let opened = $state<Opened | null>(null);
  /** 行から詳細を開く。`Opened` の欄は行に同じ名前であるので、違うものだけ書く */
  function show(next: Opened, seed: DetailSeed): void {
    opened = next;
    void detail.open(next.program_id, seed);
  }
  function showProgram(row: (typeof data.programs.rows)[number]): void {
    show({ ...row, program_id: row.id }, row);
  }
  /** 下見の行 (言葉なしでルールを開いたとき) から詳細を開く */
  function showPreview(row: PreviewRow): void {
    show(
      {
        ...row,
        program_id: row.id,
        copy_never: row.skip?.kind === "copy-never",
      },
      row,
    );
  }
  function showReservation(row: (typeof data.reservations.rows)[number]): void {
    show(
      {
        ...row,
        reservation_id: row.id,
        reservation_state: row.state,
        copy_never: false,
      },
      row,
    );
  }
  function close(): void {
    opened = null;
    failedFor = null;
    detail.close();
    // 候補から来た番組 (`?program=`) を閉じたら URL からも外す。読み直しても開き直さない
    if (page.url.searchParams.has("program")) {
      const url = new URL(page.url.href);
      url.searchParams.delete("program");
      void goto(url, { replace: true, shallow: true, state: page.state });
    }
  }
  /**
   * 詳細から送った予約・取消に失敗した番組。理由はこの番組の詳細にだけ出す
   * (`form` は次に送るまで残るので、閉じて別の番組を開くと前の理由や行のボタンの理由が出ていた)
   */
  let failedFor = $state<number | null>(null);
  /**
   * いまの返事 (`form`) が詳細から送ったものか。**失敗の理由は送ったところに 1 か所だけ出す** (番組表と同じ決まり)。
   * 詳細から送ったものは詳細の中 (モーダルは通知より上に出るので、通知では読めない)、行のボタンなど
   * ほかから送ったものは右下の通知。詳細を閉じたあとも、詳細から送った理由を通知に出し直さない
   */
  let fromDetail = $state(false);
  /** 詳細から送って断られた返事。次に送ったものの返事が届くまで `form` に残るので、その間も通知に出さない */
  let detailForm = $state.raw<typeof form>(null);
  /**
   * 詳細の中の予約・取消。失敗したときは開いたままにして、中に理由を出す。
   * 返事を待つ間に別の番組を開いていたら、そちらは閉じない
   */
  const closeOnSuccess: SubmitFunction = () => {
    const sentFor = opened?.program_id ?? null;
    return async ({ result, update }) => {
      // 返事を当てる前に立てる。あとにすると、断られた理由が一瞬だけ通知にも出る
      fromDetail = true;
      await update();
      if (result.type !== "success") failedFor = sentFor;
      else if (opened?.program_id === sentFor) close();
    };
  };

  /**
   * **候補から選んだ番組は、開いたら詳細を出す** (`?program=`。ヘッダーの候補の番組・予約)。
   * 番組が変わったときだけ開く (予約・取消のあとの読み直しでは開き直さない)
   */
  const focusId = $derived(data.focus?.id ?? null);
  $effect(() => {
    if (focusId === null) return;
    const focus = untrack(() => data.focus);
    if (focus !== null) show({ ...focus, program_id: focus.id }, focus);
  });

  /** 削除は 2 回押させる (ホームと同じ。[arming.svelte.ts](../../lib/arming.svelte.ts)) */
  const deleting = arming('[data-testid^="search-delete"]');

  /**
   * 録画を観る画面。録り終えたものは `/watch`、録っている最中は `/chase`。
   * 録画そのものが失敗したものとファイルの無いものは観られない (ホームの一覧と同じ決め方)
   */
  function watchLink(
    rec: (typeof data.recordings.rows)[number],
  ): string | null {
    if (!rec.has_file || rec.state === "failed") return null;
    return resolve(
      rec.finished_at === null ? `chase/${rec.id}` : `watch/${rec.id}`,
    );
  }

  /**
   * 字幕で当たった録画を観る画面。`at` (番組の始めからの秒) があればその場面から (切り抜きの「この場面から観る」と同じ `?at=`)。
   * ファイルの無いもの・録画が失敗したものは観られない
   */
  function sceneLink(
    rec: (typeof data.captions.rows)[number],
    at?: number,
  ): string | null {
    if (!rec.has_file || rec.state === "failed") return null;
    const href = resolve(`watch/${rec.id}`);
    return at === undefined ? href : `${href}?at=${at.toFixed(1)}`;
  }

  /** 字幕の文字を、当たった所 (`marks`) とその外に分ける */
  function pieces(
    text: string,
    marks: [number, number][],
  ): { text: string; hit: boolean }[] {
    const out: { text: string; hit: boolean }[] = [];
    let at = 0;
    for (const [start, end] of marks) {
      if (start > at) out.push({ text: text.slice(at, start), hit: false });
      out.push({ text: text.slice(start, end), hit: true });
      at = end;
    }
    if (at < text.length) out.push({ text: text.slice(at), hit: false });
    return out;
  }

  /**
   * **右の「ルールとして保存」を出すか。** 言葉で探したとき、ルールを直しているとき (`?rule=`)、
   * 書く欄の値を URL に載せて来たとき。何も探していない画面 (最近の検索) には出さない
   */
  const drafting = $derived(
    q !== "" || data.draft.editing !== null || data.draft.seed !== null,
  );
  /** 書く欄のいまの条件での下見 (`RuleDraft`)。行ごとの「録るか」もここ */
  let preview = $state<Preview | null>(null);
  /** 下見を数えている間 (`RuleDraft`)。条件が空か時間帯が読めないと数えず、`preview` は null のまま */
  let counting = $state(true);
  /** スマホの形で書く欄を下から出しているか */
  let sheetOpen = $state(false);
  // 書く欄ごと消えたら閉じておく。残すと、次に探したとき押していないのに開く
  $effect(() => {
    if (!drafting) sheetOpen = false;
  });
  /** 「録るか」を問い合わせる番組。結果の一覧に出しうる行 (「もっと見る」で広げるぶんまで) */
  const programIds = $derived(data.programs.rows.map((row) => row.id));
  /** 一覧の行のうち、いまの条件で録るもの */
  const recordingCount = $derived(
    preview === null || preview.failed !== null
      ? null
      : programIds.filter((id) => verdictOf(id)?.kind === "record").length,
  );
  /** 書く欄が無い間は出さない。`preview` には前の条件の答えが残っていて、「人気の番組」の行に付いてしまう */
  function verdictOf(id: number) {
    return drafting ? (preview?.verdicts[id] ?? null) : null;
  }
  /**
   * 録画を待っている予約か。録画中と録画しない (`skipped`。コピー禁止・同じ回を録画済み) は待っていない
   */
  function waitingToRecord(state: string | null): boolean {
    return state !== "recording" && state !== "skipped";
  }
  /**
   * **行のボタンで取り消せるか** (これからの放送・予約の節・下見の行で同じ)。取り消せる予約 (`cancelable`。
   * サーバ・番組表・詳細と同じ判定) のうち、録画を待っているもの (`waitingToRecord`) だけ。
   * 録画中を行の 1 押しで取り消すと録画が止まり (予約の節は代わりに追っかけを出す)、録画しないものは取り消しても何も変わらない。
   * どちらも詳細の「予約取消」からは取り消せる (`ProgramActions`)
   */
  function rowCancelable(state: string | null, endAt: number): boolean {
    return cancelable(state, endAt, clock) && waitingToRecord(state);
  }

  /** ルールの削除の 2 回押し (書く欄の「削除」) */
  const ruleDeleting = arming('[data-testid^="rule-delete"]');

  const notices = $derived.by(() => {
    // 詳細から送って断られた理由は、詳細の中にだけ出す (`fromDetail`)
    const list = errorNotice(
      fromDetail || form === detailForm ? null : form,
      "search-error",
    );
    // 予約できたが、有料の番組がスクランブルのまま録れるかもしれない。詳細は閉じているので画面の通知に出す
    list.push(...warningNotice(form, "reserve-warning"));
    if (form?.deletedRule !== undefined) {
      const { canceled } = form.deletedRule;
      list.push({
        key: "rule-deleted",
        kind: "success",
        text:
          canceled > 0
            ? `ルールを削除しました (予約 ${canceled} 件を取り消し)`
            : "ルールを削除しました",
      });
    }
    if (form?.rankingDeclined)
      list.push({
        key: "ranking-declined",
        kind: "success",
        text: "番組ランキングに参加しません。設定の「連携」で変えられます",
      });
    if (form?.toggled)
      list.push({
        key: "rule-toggled",
        kind: "success",
        // 送ったあとの読み直しで `draft.editing` は切り替えたあとの状態になっている
        text:
          data.draft.editing?.enabled === false
            ? "ルールを無効にしました"
            : "ルールを有効にしました",
      });
    return list;
  });
</script>

<svelte:window
  onclick={(event) => {
    deleting.stand(event);
    ruleDeleting.stand(event);
  }}
  onsubmitcapture={() => {
    // どこから送っても、まず「詳細からではない」に戻す。詳細から送ったものは返事のあとで立て直す (`closeOnSuccess`)
    if (fromDetail) detailForm = form;
    fromDetail = false;
  }}
/>

<Toasts {notices} source={form} />

<!--
  **結果と、右の「ルールとして保存」** (`RuleDraft`)。広い形では右の列、スマホの形では
  下のボタンで下から出す。書く欄の条件を変えると、結果の「これからの放送」の行ごとに録るかが出る
-->
<div class={["search-layout", { drafting }]}>
  <div class="search-page">
    <!-- 検索の欄はこの画面には置かない。ヘッダー (スマホの形では上の 1 行) の欄がそのまま言葉を持っている -->
    {#if q === ""}
      {#if drafting}
        <!--
          **言葉なしでルールを開いたとき** (`?rule=`)。結果の代わりに、そのルールで録る番組を出す
          (下見の行。予約を立てるときと同じ判定)
        -->
        {@render rulePreview()}
      {:else}
        {#if recent.length > 0}
          <section class="hits-section" aria-labelledby="recent-head">
            <div class="hits-head">
              <h2 id="recent-head">最近の検索</h2>
              <button
                type="button"
                class="small ghost"
                onclick={clearRecent}
                data-testid="recent-clear">履歴を削除</button
              >
            </div>
            <!-- 1 行の並びなので件の面に乗せず、地に並べる (サイドバーと同じ行。docs/design.md の「3 つの層」) -->
            <ul class="side-list recent-list" data-testid="recent-searches">
              {#each recent as word (word)}
                <li>
                  <a
                    class="side-item"
                    href={resolve(`search?q=${encodeURIComponent(word)}`)}
                    ><span class="truncate">{word}</span></a
                  >
                </li>
              {/each}
            </ul>
          </section>
        {/if}
        <!-- 番組ランキングに参加している世帯だけ。hub を待つ間も画面は出し、節だけあとから埋める。まだ決めていない世帯には参加の案内 -->
        {#if data.ranking !== null}
          {#await data.ranking}
            {@render rankingSection(null)}
          {:then view}
            {@render rankingSection(view)}
          {/await}
        {:else if data.rankingInvite}
          {@render rankingInvite()}
        {/if}
      {/if}
    {:else}
      <p class="summary muted small" role="status" data-testid="search-summary">
        「<span class="bold">{q}</span>」の検索結果 {total}{data.captions.more
          ? "+"
          : ""} 件
      </p>

      <!-- これからの放送 (番組表)。予約の入口で、右の書く欄の条件で録るかどうかも行に出す -->
      <section
        class="hits-section"
        aria-labelledby="programs-head"
        data-testid="search-programs"
      >
        <div class="hits-head">
          <h2 id="programs-head">
            これからの放送 <span class="count">{data.programs.total}</span>
          </h2>
          {#if recordingCount !== null && data.programs.total > 0}
            <span class="small muted" data-testid="search-recording-count">
              いまの条件で録るのは <span class="bold">{recordingCount}</span>
              件{data.programs.total > data.programs.rows.length
                ? ` (先頭 ${data.programs.rows.length} 件のうち)`
                : ""}
            </span>
          {/if}
        </div>
        {#if data.programs.total === 0}
          <p class="none small muted">番組表に一致する番組はありません</p>
        {:else}
          <ul class="item-list">
            {#each shown("programs", data.programs.rows) as program (program.id)}
              {@render programHit(program, null)}
            {/each}
          </ul>
          {@render more(
            "programs",
            data.programs.rows.length,
            data.programs.total,
          )}
        {/if}
      </section>

      <section
        class="hits-section"
        aria-labelledby="recordings-head"
        data-testid="search-recordings"
      >
        <div class="hits-head">
          <h2 id="recordings-head">
            録画 <span class="count">{data.recordings.total}</span>
          </h2>
        </div>
        {#if data.recordings.total === 0}
          <p class="none small muted">一致する録画はありません</p>
        {:else}
          <ul class="item-list">
            {#each shown("recordings", data.recordings.rows) as rec (rec.id)}
              {const link = $derived(watchLink(rec))}
              <li
                class="hit item"
                data-testid="search-recording"
                data-recording-id={rec.id}
              >
                <svelte:element
                  this={link === null ? "div" : "a"}
                  class="hit-main"
                  href={link ?? undefined}
                  data-testid="search-play"
                >
                  <span class="hit-title">
                    {#if !quietState(rec.state)}{@render stateTag(
                        rec.state,
                      )}{/if}
                    <span class="truncate broadcast">{rec.name}</span>
                  </span>
                  <span class="hit-meta small muted">
                    {@render service(rec)}<span class="num"
                      >{dateTime(rec.start_at)}・{recordedDuration(rec)}</span
                    >
                  </span>
                </svelte:element>
                {#if rec.state !== "recording" && rec.job_id === null}
                  <div class="row-actions">
                    <ArmedDelete
                      {deleting}
                      armKey={rec.id}
                      fields={{ id: rec.id }}
                      submit={deleteWithLocal(rec.id)}
                      class="small"
                      testid="search-delete"
                      confirmLabel={offline.entries[rec.id] === undefined
                        ? "削除を確定"
                        : "端末とサーバから削除"}
                    />
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
          {@render more(
            "recordings",
            data.recordings.rows.length,
            data.recordings.total,
          )}
        {/if}
      </section>

      <!--
        録画の字幕 (`search.searchCaptions`)。1 件は録画 1 本で、当たった場面を時刻の順に 3 か所まで、前後の 1 枚を添えて並べる。
        場面を押すとその場面から、録画の行を押すと初めから観る画面へ
      -->
      <section
        class="hits-section"
        aria-labelledby="captions-head"
        data-testid="search-captions"
      >
        <div class="hits-head">
          <h2 id="captions-head">
            録画の字幕 <span class="count"
              >{data.captions.total}{data.captions.more ? "+" : ""}</span
            >
          </h2>
        </div>
        {#if data.captions.pending > 0}
          <p class="none small muted" data-testid="search-captions-pending">
            字幕を探せるようにしています (あと {data.captions.pending} 本)
          </p>
        {/if}
        {#if data.captions.short}
          <p class="none small muted">字幕は 2 文字から探します</p>
        {:else if data.captions.total === 0}
          <p class="none small muted">字幕が一致する録画はありません</p>
        {:else}
          <ul class="item-list">
            {#each shown("captions", data.captions.rows) as rec (rec.id)}
              {const link = $derived(sceneLink(rec))}
              <li
                class="caption-hit item"
                data-testid="search-caption"
                data-recording-id={rec.id}
              >
                <svelte:element
                  this={link === null ? "div" : "a"}
                  class="hit-main"
                  href={link ?? undefined}
                >
                  <span class="hit-title">
                    <span class="truncate broadcast">{rec.name}</span>
                  </span>
                  <span class="hit-meta small muted">
                    {@render service(rec)}<span class="num"
                      >{dateTime(rec.start_at)}</span
                    >{#if rec.hits_total > rec.hits.length}・この録画で {rec.hits_total}
                      か所{/if}
                  </span>
                </svelte:element>
                <ul class="scenes">
                  <!-- 位置をキーにしない。番組の始まりより前の当たりはどれも 0:00 になる -->
                  {#each rec.hits as hit, i (i)}
                    {const scene = $derived(sceneLink(rec, hit.at))}
                    <li>
                      <svelte:element
                        this={scene === null ? "div" : "a"}
                        class="scene small"
                        href={scene ?? undefined}
                        data-testid="search-caption-scene"
                      >
                        <span class="num scene-at">{timecode(hit.at)}</span>
                        <span class="scene-text"
                          >{#if hit.before !== ""}<span class="muted"
                              >{hit.before}</span
                            >{" "}{/if}{#each pieces(hit.text, hit.marks) as piece, n (n)}{#if piece.hit}<mark
                                >{piece.text}</mark
                              >{:else}{piece.text}{/if}{/each}{#if hit.after !== ""}{" "}<span
                              class="muted">{hit.after}</span
                            >{/if}</span
                        >
                      </svelte:element>
                    </li>
                  {/each}
                </ul>
              </li>
            {/each}
          </ul>
          {@render more(
            "captions",
            data.captions.rows.length,
            data.captions.total,
          )}
        {/if}
      </section>

      <!-- 切り抜き (番組名・局名・字幕)。先頭の数枚だけ並べ、続きは切り抜きの画面で同じ言葉のまま -->
      <section
        class="hits-section"
        aria-labelledby="clips-head"
        data-testid="search-clips"
      >
        <div class="hits-head">
          <h2 id="clips-head">
            切り抜き <span class="count">{data.clips.total}</span>
          </h2>
          {#if data.clips.total > 0}
            <a class="small" href={clipsHref} data-testid="search-clips-all"
              >切り抜きの画面で見る</a
            >
          {/if}
        </div>
        {#if data.clips.total === 0}
          <p class="none small muted">一致する切り抜きはありません</p>
        {:else}
          <ul class="clip-strip">
            {#each data.clips.rows as clip (clip.id)}
              <li>
                <a href={clipsHref} data-testid="search-clip">
                  <img
                    src="{resolve(
                      `api/clips/${clip.id}/small`,
                    )}{clipVersionQuery(clip)}"
                    alt={clip.programName || clip.serviceName}
                    width={clip.width}
                    height={clip.height}
                    loading="lazy"
                    decoding="async"
                  />
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section
        class="hits-section"
        aria-labelledby="reservations-head"
        data-testid="search-reservations"
      >
        <div class="hits-head">
          <h2 id="reservations-head">
            予約 <span class="count">{data.reservations.total}</span>
          </h2>
        </div>
        {#if data.reservations.total === 0}
          <p class="none small muted">一致する予約はありません</p>
        {:else}
          <ul class="item-list">
            {#each shown("reservations", data.reservations.rows) as res (res.id)}
              <li
                class="hit item"
                data-testid="search-reservation"
                data-program-id={res.program_id}
              >
                <button
                  type="button"
                  class="hit-main"
                  onclick={() => showReservation(res)}
                >
                  <span class="hit-title">
                    {#if !quietState(res.state)}{@render stateTag(
                        res.state,
                      )}{/if}
                    <span class="truncate broadcast">{res.name}</span>
                  </span>
                  <span class="hit-meta small muted">
                    {@render service(res)}<span class="num"
                      >{dateTime(res.start_at)}〜{time(res.end_at)}</span
                    >・{res.manual
                      ? "手動予約"
                      : `ルール: ${res.rule_name ?? "(削除済み)"}`}
                  </span>
                </button>
                <div class="row-actions">
                  {#if res.recording_id !== null}
                    <a
                      class="button small"
                      href={resolve(`chase/${res.recording_id}`)}>追っかけ</a
                    >
                  {:else if rowCancelable(res.state, res.end_at)}
                    <ActionButton
                      action="?/cancel"
                      fields={{ reservationId: res.id }}
                      class="small outline danger"
                      testid="search-reservation-cancel"
                    >
                      取消
                    </ActionButton>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
          {@render more(
            "reservations",
            data.reservations.rows.length,
            data.reservations.total,
          )}
        {/if}
      </section>

      <section
        class="hits-section"
        aria-labelledby="rules-head"
        data-testid="search-rules"
      >
        <div class="hits-head">
          <h2 id="rules-head">
            ルール <span class="count">{data.rules.total}</span>
          </h2>
        </div>
        {#if data.rules.total === 0}
          <p class="none small muted">一致するルールはありません</p>
        {:else}
          <ul class="item-list">
            {#each shown("rules", data.rules.rows) as rule (rule.id)}
              <li class="hit item" data-testid="search-rule">
                <a class="hit-main" href={resolve(`search?rule=${rule.id}`)}>
                  <span class="hit-title">
                    {#if !rule.enabled}<span class="tag">無効</span>{/if}
                    <span class="truncate">{rule.name}</span>
                  </span>
                  <span class="hit-meta small muted">
                    {#if rule.keyword !== ""}キーワード: {rule.keyword}・{/if}優先度
                    {rule.priority}・予約 {rule.reservations} 件
                  </span>
                </a>
              </li>
            {/each}
          </ul>
          {@render more("rules", data.rules.rows.length, data.rules.total)}
        {/if}
      </section>
    {/if}
  </div>
  {#if drafting}
    <RuleDraft
      draft={data.draft}
      {q}
      ids={programIds}
      refresh={data}
      deleting={ruleDeleting}
      bind:preview
      bind:counting
      bind:open={sheetOpen}
    />
    <!-- スマホの形だけ。書く欄を下から出す (下のタブの上に貼り付ける) -->
    <div class="sheet-bar">
      <button
        type="button"
        onclick={() => (sheetOpen = true)}
        data-testid="rule-draft-open"
      >
        {data.draft.editing === null
          ? "ルールとして保存"
          : `ルール「${data.draft.editing.name}」を直す`}
      </button>
    </div>
  {/if}
</div>

<!-- 言葉なしでルールを開いたときの、そのルールで録る番組 (`rule-preview.ts` の行) -->
{#snippet rulePreview()}
  <section
    class="hits-section"
    aria-labelledby="rule-preview-head"
    data-testid="rule-preview"
  >
    <div class="hits-head">
      <h2 id="rule-preview-head">
        この条件で録る番組 <span class="count"
          >{preview === null || preview.failed !== null
            ? "…"
            : preview.total}</span
        >
      </h2>
      {#if preview !== null && preview.skipped > 0}
        <span class="small muted">うち {preview.skipped} 件は録りません</span>
      {/if}
    </div>
    {#if preview === null}
      <p class="none small muted">
        {counting ? "数えています…" : "条件がそろうと、録る番組が並びます"}
      </p>
    {:else if preview.failed !== null}
      <!-- 理由は書く欄の下に出る (`RuleDraft`)。失敗を「1 件も一致しません」に見せない -->
      <p class="none small muted">数えられませんでした</p>
    {:else if preview.programs.length === 0}
      <p class="none small muted">いまの番組表では 1 件も一致しません</p>
    {:else}
      <ul class="item-list">
        {#each preview.programs as row (row.id)}
          <li
            class={[
              "hit item",
              { dim: row.skip !== null || (!row.matched && row.kept === null) },
            ]}
            data-testid="preview-row"
            data-program-id={row.id}
          >
            <button
              type="button"
              class="hit-main"
              onclick={() => showPreview(row)}
              data-testid="preview-open"
            >
              <span class="hit-title">
                {#if row.skip === null && row.matched && row.reservation_state !== null}
                  {@render stateTag(row.reservation_state)}
                {/if}
                <span class="truncate broadcast">{row.name}</span>
              </span>
              <!-- 録るかどうかは事実なので補足の字で (docs/design.md の「印の意味」)。録らない行は薄くもなる (`.dim`) -->
              <span class="hit-meta small muted">
                {@render service(row)}<span class="num"
                  >{dateTime(row.start_at)}〜{time(row.end_at)}</span
                >{#if !row.matched}{#if row.kept === null}・録らない
                    (条件から外れました){:else}・録る ({KEPT_LABEL[
                      row.kept
                    ]}){/if}{:else if row.skip !== null}・録らない ({SKIP_LABEL[
                    row.skip.kind
                  ]}){:else if row.declined}・{DECLINED_LABEL}{:else if row.reservation_state === null}・録る{/if}{#if row.conflicts.length > 0 || row.conflict_reason !== null}・<span
                    class="text-error"
                    >{row.conflict_reason ??
                      `チューナーの競合 ${row.conflicts.length} 件`}</span
                  >
                {/if}
              </span>
            </button>
            <!-- 1 件ずつ: 取り消せる予約 (`rowCancelable`) は取り消し、録る行はその 1 本だけ予約できる (ホーム・結果の行と同じ action) -->
            <div class="row-actions">
              {#if row.reservation_id !== null && rowCancelable(row.reservation_state, row.end_at)}
                <ActionButton
                  action="?/cancel"
                  fields={{ reservationId: row.reservation_id }}
                  class="small outline danger"
                  testid="preview-cancel"
                >
                  取消
                </ActionButton>
              {:else if row.reservation_id === null && row.matched && row.skip === null}
                <ActionButton
                  action="?/reserve"
                  fields={{ programId: row.id }}
                  class="small outline"
                  testid="preview-reserve"
                >
                  予約
                </ActionButton>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
      {#if preview.total > preview.programs.length}
        <p class="none tiny muted">
          先頭の {preview.programs.length} 件を表示しています
        </p>
      {/if}
    {/if}
  </section>
{/snippet}

<!--
  **人気の番組** (番組ランキング。言葉なしで開いたとき。`server/ranking.ts`)。これから・放送中・終わって 24 時間以内の番組を、hub の順位のまま混ぜて出す。
  行は「これからの放送」と同じで、1 段目の先頭に順位、2 段目の先頭に放送の状態 (放送中・放送済み)、最後に「120 世帯」。
  受信できない局の番組はボタンを出さず、押しても詳細を開かない (手元の番組表に無い)。`view` が null の間は hub を待っている
-->
{#snippet rankingSection(view: RankingView | null)}
  <section
    class="hits-section"
    aria-labelledby="ranking-head"
    data-testid="search-ranking"
  >
    <div class="hits-head">
      <h2 id="ranking-head">人気の番組</h2>
    </div>
    {#if view === null}
      <p class="none small muted">読み込んでいます…</p>
    {:else if !view.ok}
      <p class="none small muted" data-testid="search-ranking-error">
        いまはランキングを読めません
      </p>
    {:else if view.rows.length === 0}
      <p class="none small muted">当てはまるものはありません</p>
    {:else}
      <ul class="item-list">
        {#each shown("ranking", view.rows) as row, i (`${row.rank}:${i}`)}
          {#if row.program !== null}
            {@render programHit(row.program, row)}
          {:else}
            <li
              class="hit item"
              data-testid="search-ranking-away"
              data-rank={row.rank}
            >
              <div class="hit-main">
                <span class="hit-title">
                  {@render rank(row.rank)}
                  <span class="truncate broadcast">{row.away.name}</span>
                </span>
                <!-- 系列のある地上波は系列と地域の数 (「TBS 系・関東広域ほか 12 地域」)、独立局と BS・CS は局名と地域 -->
                <span class="hit-meta small muted"
                  >{@render airingState(
                    row.state,
                  )}受信できない局・{#if row.away.affiliation !== null}{row.away
                      .affiliation}{:else}<span class="broadcast"
                      >{row.away.service_name}</span
                    >{/if}{#if row.away.region !== null}・{row.away
                      .region}{#if row.away.affiliation !== null && row.away.others > 0}ほか
                      <span class="num">{row.away.others}</span> 地域{/if}{/if}・<span
                    class="num">{dateTime(row.away.start_at)}</span
                  >・{@render votes(row.votes)}</span
                >
              </div>
            </li>
          {/if}
        {/each}
      </ul>
      {@render more("ranking", view.rows.length, view.rows.length)}
    {/if}
  </section>
{/snippet}
<!--
  **参加の案内** (参加しておらず、まだ決めていない家。`ranking.rankingInvite`)。節「人気の番組」の場所に出す。
  文は設定の説明の 1 行目と同じ同意の文 (`#lib/ranking.ts`)。「参加」は設定のスイッチをオンにしたときと同じで、
  参加できたら順位の節に替わる。「参加しない」を押すと、どの端末にも二度と出さない (世帯の設定)
-->
{#snippet rankingInvite()}
  <section
    class="hits-section"
    aria-labelledby="ranking-invite-head"
    data-testid="search-ranking-invite"
  >
    <div class="hits-head">
      <h2 id="ranking-invite-head">人気の番組</h2>
    </div>
    <div class="empty-state glow">
      <p class="bold">番組ランキングに参加すると、ここに人気の番組が並びます</p>
      <p class="small muted">
        {RANKING_CONSENT}
        <a
          href={`${resolve("settings/integrations")}#ranking`}
          data-testid="search-ranking-invite-more">詳しく</a
        >
      </p>
      <div class="actions">
        <ActionButton
          action="?/joinRanking"
          class="small"
          testid="search-ranking-join"
        >
          参加
        </ActionButton>
        <ActionButton
          action="?/declineRanking"
          class="secondary outline small"
          testid="search-ranking-decline"
        >
          参加しない
        </ActionButton>
      </div>
    </div>
  </section>
{/snippet}
{#snippet rank(value: number)}
  <span class="rank num" data-testid="search-rank">{value}</span>
{/snippet}
{#snippet votes(value: number)}
  <span data-testid="search-votes"><span class="num">{value}</span> 世帯</span>
{/snippet}
<!-- 放送中と終わった番組は、2 段目の先頭に状態を書く。これからの番組には書かない (時刻で分かる) -->
{#snippet airingState(state: AiringState)}
  {#if state === "onair"}<span data-testid="search-airing-state">放送中</span
    >・{:else if state === "ended"}<span data-testid="search-airing-state"
      >放送済み</span
    >・{/if}
{/snippet}

<!--
  「これからの放送」の 1 行 (人気の番組の節も同じ)。行から予約・取消、押すと番組の詳細。
  `ranked` があれば 1 段目の先頭に順位、2 段目に放送の状態と家の数を足す。放送中の番組は予約の代わりに「視聴」(その局のライブ)、
  終わった番組は録画があれば「再生」を出す
-->
{#snippet programHit(
  program: (typeof data.programs.rows)[number],
  ranked: {
    rank: number;
    votes: number;
    state: AiringState;
    recording: number | null;
  } | null,
)}
  {const verdict = $derived(verdictOf(program.id))}
  <li
    class={[
      "hit item",
      { dim: verdict?.kind === "skip" && program.reservation_state === null },
    ]}
    data-testid="search-program"
    data-program-id={program.id}
    data-verdict={verdict?.kind}
  >
    <button
      type="button"
      class="hit-main"
      onclick={() => showProgram(program)}
      data-testid="search-open"
    >
      <span class="hit-title">
        {#if ranked !== null}{@render rank(ranked.rank)}{/if}
        <!-- 立っている予約は本当のこととして状態のバッジで先に出す -->
        {#if program.reservation_state !== null}
          {@render stateTag(program.reservation_state, "search-program-state")}
        {/if}
        <span class="truncate broadcast">{program.name}</span>
      </span>
      <span class="hit-meta small muted">
        {#if ranked !== null}{@render airingState(
            ranked.state,
          )}{/if}{@render service(program)}<span class="num"
          >{dateTime(program.start_at)}〜{time(program.end_at)}</span
        >{#if ranked !== null}・{@render votes(
            ranked.votes,
          )}{/if}<!-- 予約が無ければ、書く欄の条件で録るか。事実なので補足の字で (docs/design.md の「印の意味」) -->{#if program.reservation_state === null && verdict !== null}・<span
            data-testid="search-verdict"
            >{verdict.kind === "record"
              ? verdict.declined
                ? DECLINED_LABEL
                : "録る"
              : "録らない"}</span
          >
          {#if verdict.kind === "skip"}
            (<span data-testid="search-verdict-reason"
              >{SKIP_LABEL[verdict.reason]}</span
            >)
          {/if}
        {/if}
      </span>
    </button>
    <div class="row-actions">
      {#if ranked !== null && ranked.state === "onair"}
        <!-- 選局は押した先でやり直すのでリンクにする (番組の詳細の「視聴」と同じ) -->
        {#if watchable.has(program.service_id)}
          <a
            class="button small outline"
            href={resolve(`live?service=${program.service_id}`)}
            data-testid="search-watch">視聴</a
          >
        {/if}
      {:else if ranked !== null && ranked.state === "ended"}
        {#if ranked.recording !== null}
          <a
            class="button small outline"
            href={resolve(`watch/${ranked.recording}`)}
            data-testid="search-ranking-play">再生</a
          >
        {/if}
      {:else if program.reservation_id !== null}
        <!-- 取り消せるかは「予約」の節・下見の行と同じ決め方 (`rowCancelable`) -->
        {#if rowCancelable(program.reservation_state, program.end_at)}
          <ActionButton
            action="?/cancel"
            fields={{ reservationId: program.reservation_id }}
            class="small outline danger"
            testid="search-cancel"
          >
            取消
          </ActionButton>
        {/if}
      {:else if !program.copy_never && !unwatchable.has(program.service_id)}
        <ActionButton
          action="?/reserve"
          fields={{ programId: program.id }}
          class="small outline"
          testid="search-reserve"
        >
          予約
        </ActionButton>
      {/if}
    </div>
  </li>
{/snippet}

<!-- 行の 2 段目の先頭 (局のロゴと名前。ロゴの大きさと間はホームの行の `RowMeta` と同じ) と、状態のバッジ -->
{#snippet service(row: {
  service_id: number;
  has_logo: boolean | null;
  service_name: string;
})}
  <ServiceLogo
    id={row.service_id}
    has={row.has_logo}
    style="height: 1rem; margin-right: 0.375rem; vertical-align: -0.1875rem"
  /><span class="broadcast">{row.service_name}</span>・
{/snippet}
{#snippet stateTag(state: string, testid?: string)}
  <span class="tag {badgeClass(state)}" data-testid={testid}
    >{stateLabel(state)}</span
  >
{/snippet}

<!-- 「もっと見る」。数は開くと増えるぶん (受け取った 100 件まで)。出し切っても残りがあれば、言葉を足してもらう -->
{#snippet more(key: Key, received: number, all: number)}
  {#if !expanded[key] && received > FIRST}
    <button
      type="button"
      class="small ghost more"
      onclick={() => (expanded = { ...expanded, [key]: true })}
      data-testid="search-more-{key}"
    >
      もっと見る ({received - FIRST} 件)
    </button>
  {:else if expanded[key] && all > received}
    <p class="none tiny muted">
      先頭の {received} 件を表示しています。言葉を足して絞ってください
    </p>
  {/if}
{/snippet}

{#if detail.current}
  <ProgramDetail program={detail.current} onclose={close}>
    {#snippet status()}
      {#if opened !== null}
        <ProgramState
          state={opened.reservation_state}
          ended={opened.end_at <= clock}
        />
      {/if}
    {/snippet}
    {#snippet actions()}
      <!-- 何を出すか・どれを主にするかは番組表の詳細と同じ (`ProgramActions`)。録画の再生は出さない (結果の録画の節から観る) -->
      {#if opened !== null}
        <ProgramActions
          program={{ ...opened, id: opened.program_id }}
          cancel={opened.reservation_id === null
            ? {}
            : { reservationId: opened.reservation_id }}
          watchable={watchable.has(opened.service_id)}
          refusal={unwatchable.get(opened.service_id) ?? null}
          {clock}
          message={fromDetail && failedFor === opened.program_id
            ? (form?.message ?? null)
            : null}
          onsubmit={closeOnSuccess}
        />
      {/if}
    {/snippet}
  </ProgramDetail>
{/if}

<style>
  .search-page {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-5);
    width: 100%;
    max-width: 48rem;
    margin-inline: auto;
  }
  /*
   * **広い形では右に書く欄の列** (`RuleDraft`)。列は右と下を main の余白の外まで出して画面の右端に付け、
   * ヘッダーの下に貼り付ける。結果は残りの幅の真ん中 (48rem まで) で、ページごとスクロールして浮いたヘッダーの裏を流れる。
   * 広い形とスマホの形は `#lib/phone-form.ts` (`<html data-phone>`) で分ける。テーブルトップは 1000px 以上でもスマホの形
   */
  :global(:where(html:not([data-phone]))) .search-layout.drafting {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 25rem;
    align-items: start;
    gap: var(--dp-gutter);
    margin-block-end: calc(-1 * var(--dp-gutter));
    margin-inline-end: calc(-1 * var(--dp-gutter));
  }
  :global(:where(html:not([data-phone]))) .drafting > .search-page {
    padding-bottom: var(--dp-gutter);
  }
  :global(:where(html:not([data-phone]))) .sheet-bar {
    display: none;
  }
  /*
   * スマホの形では書く欄を下から出すボタンを、下のタブの上に浮かせる。地も線も敷かず、ボタン (主のボタン) だけが浮く
   * (浮きの上に浮きを重ねない。docs/design.md)。低い画面で読んでいる間は引っ込む (`Shell.svelte` の `data-retract`)。
   * 結果の一覧の最後の行が隠れないよう、ボタンの高さぶんの余白を下に足す
   */
  :global(:where(html[data-phone])) .drafting > .search-page {
    padding-bottom: 4rem;
  }
  :global(:where(html[data-phone])) .sheet-bar {
    position: fixed;
    inset-inline: var(--dp-dock-inset);
    bottom: calc(var(--dp-tabbar, 0px) + var(--dp-dock-gap));
    z-index: var(--dp-z-dock);
    transition: transform var(--dp-duration-move) var(--dp-ease-spring);
  }
  :global(:where(html[data-phone])) .sheet-bar button {
    width: 100%;
    margin: 0;
    border-radius: var(--dp-radius-full);
  }
  :global(:where(html[data-phone]))
    :global([data-retract])
    .sheet-bar:not(:has(:focus-visible)) {
    transform: translateY(
      calc(var(--dp-tabbar, 0px) + var(--dp-dock-gap) + 100%)
    );
  }
  /* 書く欄の条件では録らない行。消さずに出すが、控えた字にして録るものより沈める (透かすと 4.5:1 を割る) */
  .hit.dim {
    color: var(--dp-muted);
  }
  .summary {
    margin: 0;
  }
  /* 最近の検索は節の見出しと字の始まりをそろえる (サイドバーの行は見出しより深く始まるので、その分を外す) */
  .recent-list {
    padding-inline-start: 0;
  }
  /*
   * **節は見出しだけ** (カードで囲まず、線も引かない)。行は名前と小さな説明の 2 段で、
   * ホームの行と同じく 1 件ずつ件の面に乗せ、件の間は `--dp-list-gap`。指を乗せると面が一段変わる (押せる範囲は行の中身いっぱい)
   */
  .hits-section {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-2);
  }
  /* 切り抜きの節は件の面に乗せず、小さな画像を横に並べる (切り抜きの画面のグリッドと同じく平らに) */
  .clip-strip {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
    gap: var(--dp-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .clip-strip > li {
    margin: 0;
    list-style: none;
  }
  .clip-strip a {
    display: block;
  }
  .clip-strip img {
    display: block;
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 9;
    border-radius: var(--dp-radius);
    background: var(--dp-video);
    object-fit: cover;
  }
  .hits-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--dp-space-2) var(--dp-space-3);
    padding-bottom: var(--dp-space-2);
  }
  .hits-head h2 {
    margin: 0;
    font-weight: var(--dp-weight-bold);
  }
  .count {
    margin-inline-start: var(--dp-space-1);
    color: var(--dp-muted);
    font-weight: var(--dp-weight);
    font-variant-numeric: tabular-nums;
  }
  /* 件は件の面 (`app.css` の `.item`) に乗せ、並べ方は `.item-list` */
  .hit {
    display: flex;
    align-items: center;
    gap: var(--dp-space-2);
    padding-inline-end: var(--dp-space-2);
  }
  /* 2 段の件は `--dp-item-h` (docs/design.md の「何行かある一覧」。ホームの行と同じ) */
  .hit:has(.hit-meta) {
    min-height: var(--dp-item-h);
  }
  .hit-main {
    display: flex;
    flex: 1 1 0%;
    flex-direction: column;
    gap: 0.125rem;
    min-width: 0;
    margin: 0;
    padding: var(--dp-space-2) var(--dp-space-3);
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    text-decoration: none;
  }
  :is(a, button).hit-main {
    cursor: pointer;
  }
  .hit-title {
    display: flex;
    align-items: center;
    gap: var(--dp-space-2);
    min-width: 0;
  }
  /* 人気の番組の順位。数はほかの数と同じく本文の字の太字で、2 桁でもタイトルの始まりがそろう幅 */
  .rank {
    flex: none;
    min-inline-size: 2ch;
    font-weight: var(--dp-weight-bold);
    text-align: end;
  }
  .hit-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hit .row-actions {
    flex: none;
  }
  /*
   * 録画の字幕の件。録画の 2 段 (`.hit-main`) の下に、当たった場面を 1 行ずつ。場面の字は 2 段目と同じ控えた大きさ (`.small`) で、
   * 時刻を左にそろえ、字幕は 2 行まで出して切る。当たった所は主の色の下線 (色だけに頼らない。太字は選んでいる件だけに使う)
   */
  .caption-hit {
    display: flex;
    flex-direction: column;
    padding-block-end: var(--dp-space-2);
  }
  .scenes {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* Pico は `li` にも印と余白を付けるので、場面の行からも外す (`.item-list > li` と同じ) */
  .scenes > li {
    margin: 0;
    list-style: none;
  }
  .scene {
    display: flex;
    gap: var(--dp-space-2);
    padding: var(--dp-space-1) var(--dp-space-3);
    color: inherit;
    text-decoration: none;
  }
  a.scene:hover {
    background: var(--dp-hover-soft);
  }
  .scene-at {
    flex: none;
    min-inline-size: 5ch;
    color: var(--dp-muted);
    text-align: end;
  }
  .scene-text {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .scene mark {
    background: transparent;
    color: inherit;
    text-decoration: underline var(--dp-mark) var(--pico-primary);
    text-underline-offset: 0.2em;
  }
  .none {
    margin: 0;
    padding: var(--dp-space-2);
  }
  .more {
    align-self: flex-start;
  }
  /* 狭い画面では操作を名前の下に回す (名前を潰さない) */
  @media (max-width: 639.98px) {
    .hit {
      flex-wrap: wrap;
    }
    .hit .row-actions {
      margin-top: calc(var(--dp-space-2) * -1);
      padding-inline: var(--dp-space-1);
    }
    .hit .row-actions:not(:empty) {
      flex-basis: 100%;
      justify-content: flex-end;
    }
  }
</style>
