<script lang="ts" module>
  import type { PreviewRow, Verdict } from "./+page.server";

  /** 録らない理由の短い言葉 (結果の行に添える) */
  export const SKIP_LABEL: Record<
    Extract<Verdict, { kind: "skip" }>["reason"],
    string
  > = {
    repeat: "同じ回",
    recorded: "録画済み",
    earlier: "前の回",
    "copy-never": "コピー禁止",
    simulcast: "本チャンネルと同じ番組",
    "same-broadcast": "同じ放送を別の局で予約済み",
    canceled: "取り消し済み",
    occupied: "ほかの予約がある",
    paused: "無効のルール",
    undecodable: "復号できない局",
    airing: "放送中",
    ignore: "除外",
    service: "局",
    videoless: "映像の無い局",
    hidden: "非表示の局",
    genre: "ジャンル",
    time: "時間帯の外",
    weekday: "曜日の外",
    keyword: "キーワード",
    paid: "契約を確かめていない有料放送",
    empty: "条件なし",
  };

  /** 人が取り消した回で、保存すると引き取って録るときの言葉 (`rule-preview.ts` の `declined`。下見の行と検索の結果の行) */
  export const DECLINED_LABEL = "録る (取り消し済み・保存すると戻す)";

  /** 条件から外れたのに録る理由 (下見の行に添える。`rule-preview.ts` の `kept`) */
  export const KEPT_LABEL: Record<NonNullable<PreviewRow["kept"]>, string> = {
    grace: "条件の外・まもなく始まる",
    retimed: "条件の外・録り始めた番組の続き",
    unlisted: "条件の外・番組表から読めない",
    manual: "条件の外・手動予約に戻る",
    moved: "条件の外・ほかのルールが録る",
  };
</script>

<script lang="ts">
  import "@sveti/blades/components/accordion";
  import { applyAction, deserialize, type SubmitFunction } from "$app/forms";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { untrack } from "svelte";

  import { submitting, switched } from "#lib/actions.js";
  import { GENRE_TREE } from "#lib/arib.js";
  import type { Arming } from "#lib/arming.svelte.js";
  import ArmedDelete from "#lib/components/ArmedDelete.svelte";
  import { SERVICE_TYPE_LABEL, WEEKDAYS } from "#lib/format.js";
  import { clockOf, minutesOf, slotSummary } from "#lib/rule-time.js";
  import {
    parseSearchFields,
    SEARCH_FIELD_LABEL,
    SEARCH_FIELDS,
  } from "#lib/search.js";
  import { ALL_CHANNEL_TYPES } from "#lib/types.js";

  import type { PageData } from "./$types";
  import type { Preview } from "./+page.server";
  import { fromAction } from "svelte/attachments";

  /**
   * **ルールとして保存** (検索画面の右の列。スマホの形では下から出す)。
   *
   * 探した言葉から始めて条件を詰め、その場でルールにする。条件を変えるたびに少し待ってから
   * `?/preview` に送り、結果の一覧の行ごとに「録る / 録らない (理由) / 予約済み」を受け取る
   * (`rule-preview.ts`。予約を立てるときと同じ判定)。返事は `preview` で画面に渡す。
   *
   * **サーバに重ねて送らない。** 送るのは打つのが止まってから `PREVIEW_DELAY` 後。返事を待つ間に
   * 変わったぶんは、返ってから最後の条件で 1 回だけ送る。条件が前と同じなら送らない。空なら数えない
   */
  let {
    draft,
    q,
    ids,
    refresh,
    deleting,
    preview = $bindable(null),
    counting = $bindable(true),
    open = $bindable(false),
  }: {
    draft: PageData["draft"];
    /** 探した言葉。直していないキーワードはこれに付いていく */
    q: string;
    /** 結果の一覧に出している番組。行ごとの「録るか」を問い合わせる */
    ids: number[];
    /** 画面の読み直し (予約・取消・保存のあと)。変わったら数え直す */
    refresh: unknown;
    /** ルールの削除の 2 回押し (画面の `arming`) */
    deleting: Arming;
    preview?: Preview | null;
    /** 数えている間 (開いてから最初の下見が届くまでも) */
    counting?: boolean;
    /** スマホの形で下から出しているか */
    open?: boolean;
  } = $props();

  // ---- 書く欄の値 ----
  let keyword = $state("");
  let ignoreKeyword = $state("");
  let searchFields = $state<string[]>(["name"]);
  let serviceTypes = $state<string[]>([]);
  let serviceIds = $state<number[]>([]);
  let genres = $state<string[]>([]);
  /** 時間帯 (`HH:MM`。空ならいつでも) と曜日 (0 が日曜) */
  let timeFrom = $state("");
  let timeTo = $state("");
  let weekdays = $state<number[]>([]);
  let dedupe = $state(true);
  let skipEarlier = $state(false);
  let priority = $state(1);
  /** キーワードを手で直したか。直すまでは探した言葉に付いていく */
  let typed = false;

  /**
   * **書く欄を初期値から組み直すキー。** 直すルール (`?rule=`) や元の番組 (`?from=`) が変わったときだけ。
   * 予約・取消・保存のあとの読み直しでは組み直さない (打ちかけの欄が戻る)
   */
  const seedKey = $derived(
    `${draft.editing?.id ?? ""}|${page.url.searchParams.get("from") ?? ""}`,
  );
  $effect(() => {
    void seedKey;
    untrack(() => {
      const seed = draft.seed;
      keyword = seed?.keyword ?? q;
      ignoreKeyword = seed?.ignore_keyword ?? "";
      searchFields = parseSearchFields(seed?.search_fields);
      serviceTypes = seed?.service_types ?? [];
      serviceIds = seed?.service_ids ?? [];
      genres = seed?.genres ?? [];
      timeFrom =
        seed?.time_from === null || seed?.time_from === undefined
          ? ""
          : clockOf(seed.time_from);
      timeTo =
        seed?.time_to === null || seed?.time_to === undefined
          ? ""
          : clockOf(seed.time_to);
      weekdays = seed?.weekdays ?? [];
      dedupe = seed?.dedupe ?? true;
      skipEarlier = seed?.skip_earlier ?? false;
      priority = seed?.priority ?? 1;
      typed = false;
      saved = null;
    });
  });
  /**
   * 探した言葉が**変わったら**、手で直していないキーワードも付いていく (直しているルールは除く)。
   * 開いたときの値は初期値 (`draft.seed`。元の番組のシリーズ名のこともある) のまま
   */
  let followed = untrack(() => q);
  $effect(() => {
    const word = q;
    if (word === followed) return;
    followed = word;
    untrack(() => {
      if (draft.editing === null && !typed) keyword = word;
    });
  });

  /**
   * 時間帯の読めない入り方 (片方だけ・始まりと終わりが同じ)。保存はサーバも断る (`rule-form.conditionsOf`)。
   * ここでは送る前に止めて、時間帯の行の中に理由を出す
   */
  const slotError = $derived.by(() => {
    const from = minutesOf(timeFrom);
    const to = minutesOf(timeTo);
    if ((from === null) !== (to === null))
      return "始まりと終わりの両方を入れてください";
    return from !== null && from === to ? "始まりと終わりが同じです" : null;
  });
  /** 閉じた行の右に出す要約 (「いつでも」「金 19:00〜20:00」) */
  const slotText = $derived(
    slotSummary({
      time_from: slotError === null ? minutesOf(timeFrom) : null,
      time_to: slotError === null ? minutesOf(timeTo) : null,
      weekdays,
    }) ?? "いつでも",
  );

  /** 条件が無い。時間帯と曜日は絞り込みなので数えない (`rule-form.conditionsOf`) */
  const empty = $derived(
    keyword.trim() === "" &&
      serviceTypes.length === 0 &&
      serviceIds.length === 0 &&
      genres.length === 0,
  );

  // ---- 下見 ----
  const PREVIEW_DELAY = 300;
  let shownKey: string | null = null;
  let inflight = false;
  let queued = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** いまの書く欄を送る形に (`rule-form.conditionsOf` が読む名前) */
  function body(): FormData {
    const out = new FormData();
    out.set("keyword", keyword);
    out.set("ignoreKeyword", ignoreKeyword);
    for (const field of searchFields) out.append("searchFields", field);
    for (const type of serviceTypes) out.append("serviceTypes", type);
    for (const id of serviceIds) out.append("serviceIds", String(id));
    for (const genre of genres) out.append("genres", genre);
    out.set("timeFrom", timeFrom);
    out.set("timeTo", timeTo);
    for (const day of weekdays) out.append("weekdays", String(day));
    out.append("dedupe", "0");
    if (dedupe) out.append("dedupe", "1");
    out.append("skipEarlier", "0");
    if (skipEarlier) out.append("skipEarlier", "1");
    out.set("priority", String(priority));
    if (draft.editing !== null) out.set("edit", String(draft.editing.id));
    for (const id of ids) out.append("ids", String(id));
    return out;
  }

  async function count(): Promise<void> {
    if (inflight) {
      queued = true;
      return;
    }
    const sent = body();
    const key = new URLSearchParams(
      sent as unknown as Record<string, string>,
    ).toString();
    if (key === shownKey) {
      counting = false;
      return;
    }
    shownKey = key;
    if (empty || slotError !== null) {
      preview = null;
      counting = false;
      return;
    }
    inflight = true;
    counting = true;
    try {
      const response = await fetch(`${resolve("search")}?/preview`, {
        method: "POST",
        body: sent,
        headers: { "x-sveltekit-action": "true" },
      });
      const result = deserialize(await response.text());
      if (result.type !== "success") {
        throw new Error(
          result.type === "failure" ? `${response.status}` : result.type,
        );
      }
      preview =
        (result.data as { preview: Preview | null } | undefined)?.preview ??
        null;
    } catch (error) {
      // 失敗を空の結果に見せない。もう 1 度変えれば送り直す
      preview = {
        total: 0,
        skipped: 0,
        programs: [],
        verdicts: {},
        failed: error instanceof Error ? error.message : String(error),
      };
      shownKey = null;
    } finally {
      inflight = false;
    }
    if (queued) {
      queued = false;
      await count();
    } else {
      counting = false;
    }
  }

  /** 条件・一覧の行・読み直しのどれかが変わったら、少し待ってから数え直す */
  $effect(() => {
    void body();
    void refresh;
    clearTimeout(timer);
    timer = setTimeout(() => void count(), PREVIEW_DELAY);
    return () => clearTimeout(timer);
  });
  /** 読み直したら、条件が同じでも数え直す (行の予約の状態が変わる) */
  $effect(() => {
    void refresh;
    shownKey = null;
  });

  /** 保存すると録る数。同じ回の 2 回目など、録らないものは除く */
  const recordable = $derived(
    preview === null || preview.failed !== null
      ? null
      : preview.total - preview.skipped,
  );

  // ---- 保存 ----
  /** 足した・直したルール。書く欄の下にそのルールへの入口を出す */
  type Saved = { id: number; name: string; created: boolean };
  let saved = $state<Saved | null>(null);
  const saving: SubmitFunction =
    () =>
    async ({ result, update }) => {
      await update({ reset: false });
      if (result.type === "success" && result.data?.["saved"]) {
        saved = result.data["saved"] as Saved;
      }
    };
  /**
   * 直しているルールを消したら、`?rule=` を外して出直す。残すと、無くなったルールの画面が
   * 新しいルールの欄に見える。戻る先の履歴にも残さない。「削除しました」は移ったあとに当てる。
   * スマホの形では書く欄も閉じる (開いたままだと、消したルールの代わりに新しいルールの欄が結果を隠す)
   */
  const leaveDeleted: SubmitFunction =
    () =>
    async ({ result, update }) => {
      if (result.type !== "success") return update();
      open = false;
      const url = new URL(page.url.href);
      url.searchParams.delete("rule");
      await goto(url, { replace: true });
      await applyAction(result);
    };

  // ---- 局とジャンル ----
  /** 局は 50 以上あるので種別ごとにまとめる */
  const grouped = $derived(
    ALL_CHANNEL_TYPES.map((type) => ({
      type,
      services: draft.services.filter((s) => s.type === type),
    })).filter((g) => g.services.length > 0),
  );
  /**
   * 選んでいるのにチェックの出ない局・種別・ジャンル (局の行が無いもの・いま局の無い種別・引き継いだルールの、一覧に無い中分類)。隠し欄で送る。
   * 送らないと、優先度だけ変えて「更新」を押しても条件が消え、全局・全ジャンルのルールになる
   */
  const absentIds = $derived(
    serviceIds.filter((id) => !draft.services.some((s) => s.id === id)),
  );
  const absentTypes = $derived(
    serviceTypes.filter((type) => !grouped.some((g) => g.type === type)),
  );
  const absentGenres = $derived(
    genres.filter(
      (genre) =>
        !GENRE_TREE.some(
          (g) => g.value === genre || g.children.some((c) => c.value === genre),
        ),
    ),
  );
  const serviceSummary = $derived.by(() => {
    if (serviceTypes.length + serviceIds.length === 0) return "全局";
    const names = [
      ...serviceTypes.map((type) => SERVICE_TYPE_LABEL[type] ?? type),
      ...serviceIds.map(
        (id) => draft.services.find((s) => s.id === id)?.name ?? String(id),
      ),
    ];
    return names.length <= 2 ? names.join("・") : `${names.length} 件`;
  });
</script>

<!-- スマホの形で下から出しているときは、ほかのダイアログと同じく Esc でも閉じる (docs/design.md の「メニュー・ダイアログ・検索の候補」) -->
<svelte:window
  onkeydown={(event) => {
    if (open && event.key === "Escape" && !event.defaultPrevented) open = false;
  }}
/>

<aside
  class={["draft", { open }]}
  aria-label="ルールとして保存"
  data-testid="rule-draft"
>
  <div class="draft-head">
    {#if draft.editing !== null}
      <p class="eyebrow small" data-testid="rule-mode">
        <span class="muted">編集中:</span>
        <span class="bold">{draft.editing.name}</span>
        {#if !draft.editing.enabled}<span class="tag">無効</span>{/if}
      </p>
      <h2>ルールを直す</h2>
    {:else}
      <p class="eyebrow small muted">この検索を</p>
      <h2>ルールとして保存</h2>
    {/if}
  </div>

  {#if draft.origin !== null}
    {const what = $derived(draft.origin.kind === "recording" ? "録画" : "番組")}
    <!-- 録画・番組から来たとき。このシリーズを既に録っているルールがあれば、作らずにそちらを案内する -->
    {#if !draft.origin.found}
      <p class="notice warning small" data-testid="rule-origin">
        {what}が見つかりませんでした
      </p>
    {:else if draft.origin.rule !== null}
      <p class="notice info small" data-testid="rule-origin">
        この番組はルール「<a
          href={resolve(`search?rule=${draft.origin.rule.id}`)}
          data-testid="rule-origin-link">{draft.origin.rule.name}</a
        >」で録っています{draft.origin.rule.enabled ? "" : " (いまは無効)"}
      </p>
    {:else}
      <p class="notice info small" data-testid="rule-origin">
        {what}「<span class="broadcast">{draft.origin.name}</span
        >」のシリーズ名から始めました
      </p>
    {/if}
  {/if}

  <form
    method="POST"
    action={draft.editing === null ? "?/createRule" : "?/updateRule"}
    id="rule-draft-form"
    class="draft-body"
    data-testid="rule-form"
    {@attach fromAction(submitting, () => saving)}
  >
    {#if draft.editing !== null}
      <input type="hidden" name="id" value={draft.editing.id} />
    {/if}
    {#each absentIds as id, i (i)}
      <input type="hidden" name="serviceIds" value={id} />
    {/each}
    {#each absentTypes as type, i (i)}
      <input type="hidden" name="serviceTypes" value={type} />
    {/each}
    {#each absentGenres as genre, i (i)}
      <input type="hidden" name="genres" value={genre} />
    {/each}
    <label class="field">
      <span class="field-label">キーワード</span>
      <input
        name="keyword"
        bind:value={keyword}
        oninput={() => (typed = true)}
        placeholder="例: 名探偵"
        data-testid="rule-keyword"
      />
    </label>
    <!-- 当てる範囲。既定は番組名だけ。概要まで広げると番宣で名前が出ただけの番組まで当たる -->
    <div
      class="chips"
      role="group"
      aria-label="キーワードを探す所"
      data-testid="rule-search-fields"
    >
      {#each SEARCH_FIELDS as field (field)}
        <label class="chip">
          <input
            type="checkbox"
            name="searchFields"
            value={field}
            bind:group={searchFields}
          />
          {SEARCH_FIELD_LABEL[field]}
        </label>
      {/each}
    </div>
    <label class="field">
      <span class="field-label">除外する言葉</span>
      <input
        name="ignoreKeyword"
        bind:value={ignoreKeyword}
        placeholder="例: 再放送 総集編"
        data-testid="rule-ignore"
      />
    </label>

    <!--
      同じ回・前の回のスイッチ、局・ジャンル・時間帯と曜日 (条件)、優先度は枠の無い行に (サイドバーの行と同じ形)。
      名前は左、いまの値は右。**スイッチを条件より上に置く**。同じ回を最初の放送だけにすれば局を絞らずに済むので、
      先に目に入るように。条件はたたんでおき、閉じていても右の要約で中身が分かる
    -->
    <div class="rows side-list">
      <label class="row side-item">
        <span>同じ回は最初の放送だけ</span>
        <!-- 外したスイッチは何も送らない。「外した」と「指定なし」を分けるための隠し (`rule-form.switchOf`) -->
        <input type="hidden" name="dedupe" value="0" />
        <input
          type="checkbox"
          role="switch"
          name="dedupe"
          value="1"
          bind:checked={dedupe}
          data-testid="rule-dedupe"
        />
      </label>
      <label class="row side-item">
        <span
          >前の回は録らない <span class="tiny muted"
            >(4 話まで録ったあとの 1〜3 話など)</span
          ></span
        >
        <input type="hidden" name="skipEarlier" value="0" />
        <input
          type="checkbox"
          role="switch"
          name="skipEarlier"
          value="1"
          bind:checked={skipEarlier}
          data-testid="rule-skip-earlier"
        />
      </label>
    </div>
    <div class="rows side-list">
      <details class="row picker">
        <summary class="side-item" data-testid="channel-summary">
          <span>局</span>
          <span class="value">{serviceSummary}</span>
        </summary>
        <div class="picker-body">
          <div class="group-title">まとめて選ぶ</div>
          <div class="chips" data-testid="rule-types">
            {#each grouped as group (group.type)}
              <label class="chip">
                <input
                  type="checkbox"
                  name="serviceTypes"
                  value={group.type}
                  bind:group={serviceTypes}
                />
                {SERVICE_TYPE_LABEL[group.type] ?? group.type} ({group.services
                  .length})
              </label>
            {/each}
          </div>
          <div class="group-title">個別に選ぶ</div>
          <div class="pick-list" data-testid="rule-services">
            {#each grouped as group (group.type)}
              <div>
                <div class="group-title">
                  {SERVICE_TYPE_LABEL[group.type] ?? group.type}
                </div>
                {#each group.services as service (service.id)}
                  <label class="check">
                    <input
                      type="checkbox"
                      name="serviceIds"
                      value={service.id}
                      bind:group={serviceIds}
                    />
                    <span class="truncate small broadcast">{service.name}</span>
                  </label>
                {/each}
              </div>
            {:else}
              <p class="small muted">
                局がまだありません。<a
                  href={`${resolve("settings/reception")}#channels`}
                  >チャンネルスキャン</a
                >をしてください
              </p>
            {/each}
          </div>
        </div>
      </details>
      <!-- ジャンルはたたんでおく (シリーズ名で足りる)。データとしては残している -->
      <details class="row picker">
        <summary class="side-item" data-testid="genre-summary">
          <span>ジャンル</span>
          <span class="value"
            >{genres.length === 0 ? "すべて" : `${genres.length} 件`}</span
          >
        </summary>
        <div class="picker-body pick-list" data-testid="rule-genres">
          {#each GENRE_TREE as group (group.value)}
            <div>
              <label class="check">
                <input
                  type="checkbox"
                  name="genres"
                  value={group.value}
                  bind:group={genres}
                />
                <span class="small bold">{group.label}</span>
                <span class="tiny muted">(すべて)</span>
              </label>
              {#if group.children.length > 0}
                <div class="children">
                  {#each group.children as child (child.value)}
                    <label class="check">
                      <input
                        type="checkbox"
                        name="genres"
                        value={child.value}
                        bind:group={genres}
                      />
                      <span class="truncate tiny">{child.label}</span>
                    </label>
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </details>
      <!-- 時間帯と曜日もたたんでおく。見るのは番組の始まる時刻 (日本時間)。決め方は `rule-time.ts` -->
      <details class="row picker">
        <summary class="side-item" data-testid="slot-summary">
          <span>時間帯と曜日</span>
          <span class={["value", { "text-error": slotError !== null }]}
            >{slotError === null ? slotText : "時刻を直してください"}</span
          >
        </summary>
        <div class="picker-body" data-testid="rule-slot">
          <div class="group-title">始まる時刻</div>
          <div class="times">
            <label class="time">
              <input
                type="time"
                name="timeFrom"
                bind:value={timeFrom}
                data-testid="rule-time-from"
              />
              <span class="small">から</span>
            </label>
            <label class="time">
              <input
                type="time"
                name="timeTo"
                bind:value={timeTo}
                data-testid="rule-time-to"
              />
              <span class="small">まで</span>
            </label>
          </div>
          {#if slotError !== null}
            <p class="tiny text-error" data-testid="rule-slot-error">
              {slotError}
            </p>
          {/if}
          <div class="group-title">曜日</div>
          <div class="chips" data-testid="rule-weekdays">
            {#each WEEKDAYS as label, day (day)}
              <label class="chip">
                <input
                  type="checkbox"
                  name="weekdays"
                  value={day}
                  bind:group={weekdays}
                />
                {label}
              </label>
            {/each}
          </div>
          <p class="tiny muted">
            終わりが始まりより前なら日をまたぎます (23:00〜02:00
            など)。曜日は始まる日で見ます
          </p>
          {#if timeFrom !== "" || timeTo !== "" || weekdays.length > 0}
            <button
              type="button"
              class="ghost xs clear"
              onclick={() => {
                timeFrom = "";
                timeTo = "";
                weekdays = [];
              }}
              data-testid="rule-slot-clear">時間帯と曜日の指定を外す</button
            >
          {/if}
        </div>
      </details>
    </div>
    <div class="rows side-list">
      <label class="row side-item">
        <span
          >優先度 <span class="tiny muted">(大きいほうを先に録る)</span></span
        >
        <select
          name="priority"
          bind:value={priority}
          data-testid="rule-priority"
        >
          {#each [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as value (value)}
            <option {value}>{value}</option>
          {/each}
        </select>
      </label>
    </div>
    <p class="tiny muted">
      録画のしかたは<a href={resolve("settings/recording")}>設定</a
      >で決めます。有料放送は、カードで契約を確かめた局だけ録ります
    </p>
  </form>

  <div class="draft-foot" aria-busy={counting}>
    <p class="small muted" role="status" data-testid="rule-draft-status">
      {#if empty}
        キーワード・局・ジャンルのどれかを入れると、一覧の番組を録るかどうかが出ます
      {:else if slotError !== null}
        時間帯の{slotError}
      {:else if preview?.failed}
        数えられませんでした ({preview.failed})
      {:else if recordable === 0}
        いまの番組表では、この条件で録る番組はありません
        (これから出てくる番組に当てます)
      {:else}
        一覧の番組に「録る」「録らない」を出します
        (録らない番組は薄い字)。条件を変えるとすぐ変わります
      {/if}
    </p>
    {#if saved !== null}
      <p class="notice success small" data-testid="rule-saved">
        ルール「<a
          href={resolve(`search?rule=${saved.id}`)}
          data-testid="rule-saved-link">{saved.name}</a
        >」を{saved.created ? "保存しました" : "更新しました"}
      </p>
    {/if}
    {#if draft.editing !== null}
      <div class="edit-actions">
        <!--
          有効・無効はスイッチ (1 つのことのオン/オフ。docs/design.md の「オン/オフと選ぶもの」。ルールの一覧の行と同じ)。
          送ったあとは読み直した `draft.editing.enabled` が位置を決め、断られたら `switched` が戻す (e2e の 47-search-rule)
        -->
        <form
          method="POST"
          action="?/toggleRule"
          {@attach fromAction(submitting, () => switched())}
        >
          <input type="hidden" name="id" value={draft.editing.id} />
          <label class="check-row">
            <input
              type="checkbox"
              role="switch"
              name="enabled"
              checked={draft.editing.enabled}
              onchange={(event) => event.currentTarget.form?.requestSubmit()}
              data-testid="rule-toggle"
            />
            <span>有効</span>
          </label>
        </form>
        <ArmedDelete
          {deleting}
          armKey={draft.editing.id}
          action="?/deleteRule"
          fields={{ id: draft.editing.id }}
          submit={leaveDeleted}
          class="small"
          testid="rule-delete"
        />
      </div>
    {/if}
    <!--
      スマホの形で下から出しているときは、ほかのダイアログと同じく左下に「閉じる」、主の保存は右端
      (右上の ✕ は置かない。docs/design.md の「メニュー・ダイアログ・検索の候補」)
    -->
    <div class="foot-actions">
      <button
        type="button"
        class="secondary close"
        onclick={() => (open = false)}
        data-testid="rule-draft-close">閉じる</button
      >
      <button
        type="submit"
        form="rule-draft-form"
        class="save"
        disabled={empty || slotError !== null}
        data-testid={draft.editing !== null ? "rule-update" : "rule-submit"}
      >
        {draft.editing !== null
          ? "更新"
          : recordable === null || recordable === 0
            ? "ルールを保存"
            : `${recordable} 件を録るルールを保存`}
      </button>
    </div>
  </div>
</aside>
<!-- スマホの形で下から出しているときの後ろの幕。押すと閉じる -->
{#if open}
  <button
    type="button"
    class="sheet-backdrop"
    aria-label="閉じる"
    tabindex="-1"
    onclick={() => (open = false)}
  ></button>
{/if}

<style>
  /*
   * **広い形では右の列** (広い形とスマホの形は `#lib/phone-form.ts`。`<html data-phone>`)。画面の右端に付け、ヘッダーの下に貼り付けて、
   * 結果の一覧を下ろしても書く欄と保存のボタンは見えたまま。一覧とは線でも地の色でも分けず、余白だけで分ける (ほかの画面のサイドバーと同じ)。スマホの形で下から出すときだけ `--dp-surface` で塗る
   */
  .draft {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-4);
    min-width: 0;
    padding: var(--dp-space-5) var(--dp-space-5) 0;
    background: var(--dp-surface);
  }
  :global(:where(html:not([data-phone]))) .draft {
    position: sticky;
    background: var(--dp-bg);
    top: var(--dp-header-space, 0px);
    height: calc(100svh - var(--dp-header-space, 0px));
    overflow-y: auto;
    /* ほかのサイドバーと同じく、ヘッダーの下に貼り付けて高さはウィンドウの残りまで (`app.css` の `.side-panel`)。上は空けず、最初の行を左の結果とそろえる */
    padding-top: 0;
  }
  :global(:where(html:not([data-phone]))) .close {
    display: none;
  }
  /*
   * **スマホの形では下から出す** (`open`)。結果の一覧の上半分は見えたままなので、条件を変えると
   * 行の「録る / 録らない」が変わるのも見える。下のタブより上に重ねる。
   * 浮いている一枚なので、中の主のボタン (保存) は浮かせず太字だけ (`app.css` の「ボタン」。浮きの上に浮きを重ねない)
   */
  :global(:where(html[data-phone])) .draft {
    --dp-btn-solid: transparent;
    --dp-btn-solid-hover: var(--dp-btn-tonal-hover);
    --dp-btn-lift: none;
    position: fixed;
    inset: auto 0 0;
    z-index: var(--dp-z-modal);
    max-height: 80svh;
    overflow-y: auto;
    border-radius: var(--dp-radius-lg) var(--dp-radius-lg) 0 0;
    box-shadow: var(--dp-shadow-pop);
    padding-bottom: env(safe-area-inset-bottom);
    transform: translateY(100%);
    visibility: hidden;
    transition:
      transform var(--dp-duration-exit) var(--dp-ease-exit),
      visibility 0s linear var(--dp-duration-exit);
  }
  :global(:where(html[data-phone])) .draft.open {
    transform: none;
    visibility: visible;
    transition: transform var(--dp-duration-enter) var(--dp-ease-spring);
  }
  :global(:where(html[data-phone])) .sheet-backdrop {
    position: fixed;
    inset: 0;
    z-index: calc(var(--dp-z-modal) - 1);
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: var(--dp-backdrop);
  }
  .draft-head h2 {
    margin: 0;
  }
  .eyebrow {
    margin: 0 0 0.125rem;
    overflow-wrap: anywhere;
  }
  .draft-body {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-3);
    margin: 0;
  }
  .field input {
    margin: 0;
  }
  /*
   * 同じ回・前の回・局・ジャンル・時間帯と曜日・優先度。枠の箱にも線にもせず、サイドバーの行 (`app.css` の `.side-item`) と同じ形。
   * 行の塗りは左右に字の余白ぶんはみ出し、字の左端は上の欄の左端にそろえる
   */
  .rows {
    margin-inline: calc(-1 * var(--dp-space-3));
    padding: 0;
  }
  .row {
    margin: 0;
  }
  label.row,
  .row > summary {
    cursor: pointer;
  }
  .row > summary::after {
    flex-shrink: 0;
    float: none;
    margin-inline-start: 0;
  }
  .value {
    margin-inline-start: auto;
    color: var(--dp-muted);
    text-align: end;
  }
  label.row input[role="switch"] {
    margin: 0;
  }
  label.row select {
    width: auto;
    margin: 0;
    padding-block: var(--dp-space-1);
    border: 0;
    background-color: transparent;
    color: var(--dp-muted);
    text-align: end;
  }
  .picker-body {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-2);
    padding: var(--dp-space-1) var(--dp-space-3) var(--dp-space-3);
  }
  .group-title {
    font-size: var(--dp-text-xs);
    color: var(--dp-muted);
  }
  .pick-list {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-2);
  }
  .pick-list .check {
    display: flex;
    margin: 0.125rem 0;
  }
  .children {
    margin-inline-start: var(--dp-space-5);
  }
  /* 時刻の欄は「19:00 から 20:00 まで」と 1 行に。狭い幅では「から」の後ろで折り返す */
  .times {
    display: flex;
    flex-wrap: wrap;
    gap: var(--dp-space-2) var(--dp-space-3);
  }
  .time {
    display: flex;
    align-items: center;
    gap: var(--dp-space-2);
    margin: 0;
  }
  .time input {
    width: auto;
    margin: 0;
  }
  .picker-body p {
    margin: 0;
  }
  .clear {
    align-self: flex-start;
    width: auto;
    margin: 0;
  }
  /* 保存は列の下に貼り付ける。条件が長くても下までスクロールして探さずに済む */
  .draft-foot {
    position: sticky;
    bottom: 0;
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-3);
    margin-top: auto;
    padding-block: var(--dp-space-3) var(--dp-space-5);
    background: var(--dp-surface);
  }
  :global(:where(html:not([data-phone]))) .draft-foot {
    background: var(--dp-bg);
  }
  /*
   * **数えている間 (`aria-busy`) も形を変えない。** Pico の `aria-busy` は 1 行の字に付ける前提で、
   * `white-space: nowrap` と `::before` のスピナーを足す。この箱では案内の字が列の幅からはみ出し、スピナーも 1 行ぶん場所を取る
   */
  .draft-foot[aria-busy="true"] {
    white-space: normal;
  }
  .draft-foot[aria-busy="true"]::before {
    display: none;
  }
  .draft-foot p {
    margin: 0;
  }
  /* 有効のスイッチを左に、削除を右に */
  .edit-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--dp-space-2);
  }
  .edit-actions form {
    margin: 0;
  }
  /* 広い形 (右の列) は保存だけを列の幅いっぱいに。スマホの形は「閉じる」を左端、保存を右端に置き、全幅にしない */
  .foot-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--dp-space-2);
  }
  .foot-actions > button {
    width: auto;
    margin: 0;
  }
  :global(:where(html:not([data-phone]))) .save {
    flex: 1 1 0%;
  }
</style>
