<script lang="ts">
  import { refreshAll } from "$app/navigation";
  import { onMount } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import ExternalLink from "~icons/lucide/external-link";

  import Lead from "#lib/components/Lead.svelte";
  import Icon from "#lib/components/player/Icon.svelte";
  import { READER_STATE_LABEL, typeNames } from "#lib/format.js";
  import {
    agentSystem,
    CCID_DRIVER,
    deviceText,
    environmentText,
    type LogLine,
    type LogSource,
    sameVersion,
    stamp,
    tunerSource,
    wakeText,
  } from "#lib/issue-report.js";
  import { held } from "#lib/live-updates.svelte.js";
  import { PHONE_FORM } from "#lib/phone-form.js";
  import { loadPlayback, playbackSource } from "#lib/playback-log.js";
  import { redact } from "#lib/redact.js";

  import type { PageData } from "./$types";
  import IssueDialog from "./IssueDialog.svelte";

  /**
   * 設定の「その他」の「バージョンと環境」(`#version`) と「ログ」(`#logs`) の節。前の「診断」の画面。
   * 環境の中身は Issue の報告にも入れるので、2 つの節を 1 つの部品に置く
   */
  let { data }: { data: PageData } = $props();

  /**
   * スマホの形 (下のタブがある形。`#lib/phone-form.ts`) では、ログのボタン (「再読み込み」「Issue にする」) を絞り込みと同じ 1 行に入れる。
   * その 1 行は下のタブの上に浮く (`settings/+layout.svelte` の `.section-bar`)
   */
  const phone = new MediaQuery(PHONE_FORM);

  /** 再読み込みの間も前の中身を出したままにする (`held`。設定の「チューナー」と同じ) */
  const tuners = held(() => data.tuners);
  const card = held(() => data.card);
  /** エージェントごとのログとバージョン (`data.agents` と同じ並び) */
  const agentLogs = held(() => data.agentLogs);
  const abouts = held(() => data.agentAbout);

  /** ブラウザと端末 (ブラウザ・OS・画面の大きさ・指で操作するか)。サーバでは分からないので、開いてから入れる */
  let browser = $state("");
  let device = $state("");
  onMount(() => {
    browser = navigator.userAgent;
    device = deviceText({
      userAgent: navigator.userAgent,
      screen: { width: screen.width, height: screen.height },
      viewport: { width: innerWidth, height: innerHeight },
      pixelRatio: devicePixelRatio,
      coarse: matchMedia("(pointer: coarse)").matches,
    });
  });

  const tunerText = $derived(
    tuners.value === undefined
      ? null
      : tuners.value.error !== null
        ? `取得できません (${tuners.value.error})`
        : tuners.value.list.length === 0
          ? "見つかりません"
          : tuners.value.list
              .map(
                (t) =>
                  `${t.name} (${typeNames(t.types)}${t.disabled ? "・無効" : ""}${t.error === null ? "" : `・${t.error}`})`,
              )
              .join("、"),
  );

  const cardText = $derived(
    card.value === undefined
      ? null
      : card.value.readers.length === 0
        ? card.value.message || "見つかりません"
        : card.value.readers
            .map(
              (r) =>
                `${r.name} (${READER_STATE_LABEL[r.state]}${r.error === undefined ? "" : `・${r.error}`})`,
            )
            .join("、"),
  );

  const showVersion = (version: string) =>
    version === "dev" ? "開発ビルド (dev)" : version;
  const versionText = $derived(showVersion(data.environment.version));

  type AboutResult = NonNullable<typeof abouts.value>[number];

  /** エージェントのバージョン。取れなければ理由を出す */
  const agentVersionText = (about: AboutResult | undefined): string | null =>
    about === undefined
      ? null
      : about.about === null
        ? (about.error ?? "—")
        : about.about.version === null
          ? "不明"
          : showVersion(about.about.version);
  /** denpa とエージェントは同じバージョンで使うもの。違えば知らせる */
  const versionMismatch = (about: AboutResult | undefined): boolean => {
    const version = about?.about?.version ?? null;
    return version !== null && !sameVersion(data.environment.version, version);
  };

  // ---- ログ ----

  /** `agent` はエージェントの行の ID (サーバの行は null) */
  type Row = LogLine & {
    source: "server" | "agent";
    agent: number | null;
    key: string;
  };

  const agentName = (id: number | null): string =>
    data.agents.find((a) => a.id === id)?.name ?? "エージェント";

  let showServer = $state(true);
  /** 外したエージェント (行の ID)。どれも外していなければ空 */
  let hiddenAgents = $state<number[]>([]);
  let problemsOnly = $state(false);
  let query = $state("");
  /** 一度に描く行の数。足りなければ「もっと見る」で増やす */
  const STEP = 300;
  let shown = $state(STEP);

  const rows = $derived.by((): Row[] => {
    const all: Row[] = [
      ...(showServer
        ? data.serverLogs.map((line, i) => ({
            ...line,
            source: "server" as const,
            agent: null,
            key: `s${i}`,
          }))
        : []),
      ...data.agents.flatMap(({ id }, at) =>
        hiddenAgents.includes(id)
          ? []
          : (agentLogs.value?.[at]?.lines ?? []).map((line, i) => ({
              ...line,
              source: "agent" as const,
              agent: id,
              key: `a${id}-${i}`,
            })),
      ),
    ];
    const words = query.trim().toLowerCase();
    return all
      .filter((row) => !problemsOnly || row.level !== "info")
      .filter((row) => words === "" || row.text.toLowerCase().includes(words))
      .sort((a, b) => b.at - a.at);
  });

  // 絞り方を変えたら、描く行の数を戻す
  $effect(() => {
    void [showServer, hiddenAgents, problemsOnly, query];
    shown = STEP;
  });

  const LEVEL_MARK = { warn: "⚠ 警告", error: "✕ エラー" } as const;

  let reloading = $state(false);
  async function reload(): Promise<void> {
    reloading = true;
    try {
      await refreshAll();
    } finally {
      reloading = false;
    }
  }

  // ---- Issue にする ----

  let report = $state.raw<{
    version: string;
    environment: string;
    sources: LogSource[];
  } | null>(null);
  let preparing = $state(false);

  /** **伏せてから渡す。** ダイアログに見えるものが、そのまま GitHub に入る */
  async function openIssue(): Promise<void> {
    preparing = true;
    try {
      const known = { hosts: data.hosts };
      // エージェント待ちのものが届くまで待つ (`held` が先に受け取るので、待ったあとは中身が入っている)
      await Promise.allSettled([
        data.agentLogs,
        data.agentAbout,
        data.tuners,
        data.card,
      ]);
      const environment = environmentText({
        denpaVersion: data.environment.version,
        server: `${data.environment.os}・${data.environment.runtime}`,
        cpu: data.environment.cpu,
        gpu: data.environment.gpu,
        concurrency: data.environment.concurrency,
        wake: data.wake,
        device: device || "—",
        agents: data.agents.map((agent, at) => ({
          name: agent.name,
          about: abouts.value?.[at],
        })),
        tuners: tunerText ?? "—",
        card: cardText ?? "—",
        browser: browser || "—",
      });
      const scrub = (lines: LogLine[]): LogLine[] =>
        lines.map((line) => ({ ...line, text: redact(line.text, known) }));
      const agentSources = data.agents.map((agent, at): LogSource => {
        const logs = agentLogs.value?.[at];
        const source: LogSource = {
          label: redact(`エージェント「${agent.name}」`, known),
          tagged: false,
          lines: scrub(logs?.lines ?? []),
        };
        if (logs?.error) source.note = `(${redact(logs.error, known)})`;
        return source;
      });
      if (data.agentsError !== null)
        agentSources.push({
          label: "エージェント",
          tagged: false,
          lines: [],
          note: `(${redact(data.agentsError, known)})`,
        });
      // この端末の再生の記録 (`playback-log.ts`) と、チューナーの様子・機材の異常。URL に入りきらないときはこの 2 つを先に選ぶ
      const playback = playbackSource(loadPlayback());
      const tuner = tunerSource(
        tuners.value,
        data.faults.map((fault) => ({
          agentName: agentName(fault.agent),
          at: fault.at,
          text: fault.text,
        })),
        Date.now(),
      );
      const scrubSource = (source: LogSource): LogSource => ({
        ...source,
        lines: scrub(source.lines),
        ...(source.note === undefined
          ? {}
          : { note: redact(source.note, known) }),
      });
      report = {
        version: data.environment.version,
        environment: redact(environment, known),
        sources: [
          scrubSource(playback),
          scrubSource(tuner),
          {
            label: "サーバ",
            tagged: true,
            lines: scrub(data.serverLogs),
          },
          ...agentSources,
        ],
      };
    } finally {
      preparing = false;
    }
  }
</script>

<!-- 節の並びと名前は `#lib/settings-sections.ts`。`id` は左の一覧から飛ぶ先 -->
<div id="version" data-part>
  <div class="sections readable">
    <!--
      **動いているバージョンと、バグを報告するときに聞かれるもの。** denpa とエージェントのバージョン・OS・
      サーバの CPU と GPU・チューナー・カードリーダー・端末 (ブラウザ・OS・画面の大きさ・指で操作するか)・ブラウザ (UA)。エージェントのことは `GET /denpa/about` から。macOS のエージェントなら CCID ドライバも。
      **新しいバージョンのリンクは denpa のバージョンのすぐ下に出す** (`server/update.ts`)。スマホの形ではヘッダーを隠すので、
      ここが置き場になる。出ている間は設定の入口 (下のタブ・ヘッダー・左の一覧の「その他」) に同じ点を付ける (`.fresh-dot`)。
      main のイメージと手元は `dev` で、リリースと見比べない
    -->
    <section class="section" data-testid="diagnostics-environment">
      <div class="section-head">
        <h2>バージョンと環境</h2>
      </div>
      {#if data.environment.version === "dev"}
        <Lead>開発ビルドなので、新しいリリースとは見比べません</Lead>
      {:else}
        <Lead
          >新しいバージョンが公開されたら、ここにリンクが出ます
          (設定の入口に点が付きます)</Lead
        >
      {/if}
      <div class="setting-rows">
        <div class="field">
          <span class="field-label">denpa のバージョン</span>
          <span class="small" data-testid="diag-version">{versionText}</span>
          {#if data.update !== null}
            <a
              class="update small"
              href={data.update.url}
              target="_blank"
              rel="noopener noreferrer"
              title="GitHub のリリースを開く"
              data-testid="settings-update"
            >
              <span class="fresh-dot" aria-hidden="true"></span>
              {data.update.version} が公開されています
              <Icon icon={ExternalLink} size="size-3.5" />
            </a>
          {/if}
        </div>
        <div class="field">
          <span class="field-label">サーバ</span>
          <span class="small" data-testid="diag-server">
            {data.environment.os}・{data.environment.runtime}
          </span>
        </div>
        <div class="field">
          <span class="field-label">CPU</span>
          <span class="small" data-testid="diag-cpu"
            >{data.environment.cpu}</span
          >
        </div>
        <div class="field">
          <span class="field-label">GPU</span>
          <span class="small" data-testid="diag-gpu"
            >{data.environment.gpu}</span
          >
        </div>
        <!-- 同時に動かす本数 (録画のエンコードとその場の変換。測った値から出す。`server/transcode.ts`) -->
        <div class="field">
          <span class="field-label">同時に動かす本数</span>
          <span class="small" data-testid="diag-concurrency"
            >{data.environment.concurrency}</span
          >
        </div>
        <!-- 録画の前にスリープから起こすか (Windows と Mac だけ。power.ts の wakeStatus)。起こせなければ理由を出す。文言は報告と同じ (wakeText) -->
        {#if data.wake !== null}
          <div class="field">
            <span class="field-label">スリープからの復帰</span>
            <span class="small" data-testid="diag-wake">
              {#if data.wake.problem !== null}
                <span class="mismatch">{wakeText(data.wake)}</span>
              {:else}
                {wakeText(data.wake)}
              {/if}
            </span>
          </div>
        {/if}
        <!-- エージェントは 1 台ずつ、名前を付けた行にする (1 台でも同じ形) -->
        {#if data.agentsError !== null}
          <div class="field">
            <span class="field-label">エージェント</span>
            <span class="small" data-testid="diag-agent-version">
              {data.agentsError}
            </span>
          </div>
        {/if}
        {#each data.agents as agent, at (agent.id)}
          {const about = $derived(abouts.value?.[at])}
          <div class="field" data-agent={agent.id}>
            <span class="field-label">エージェント「{agent.name}」</span>
            <span class="small" data-testid="diag-agent-version">
              {agentVersionText(about) ?? "エージェントから取得しています…"}
              {#if versionMismatch(about)}
                <span class="mismatch" data-testid="diag-version-mismatch">
                  ⚠ denpa ({data.environment.version})
                  とバージョンが違います。同じバージョンに揃えてください
                </span>
              {/if}
            </span>
          </div>
          {#if about?.about}
            <div class="field" data-agent={agent.id}>
              <span class="field-label">「{agent.name}」の OS</span>
              <span class="small" data-testid="diag-agent-system">
                {agentSystem(about.about)}
              </span>
            </div>
            {#if about.about.ccidDriver}
              <div class="field" data-agent={agent.id}>
                <span class="field-label">「{agent.name}」の CCID ドライバ</span
                >
                <span class="small" data-testid="diag-ccid-driver">
                  {CCID_DRIVER[about.about.ccidDriver]}
                </span>
              </div>
            {/if}
          {/if}
        {/each}
        <div class="field">
          <span class="field-label">チューナー</span>
          <span class="small" data-testid="diag-tuners">
            {tunerText ?? "エージェントから取得しています…"}
          </span>
        </div>
        <div class="field">
          <span class="field-label">カードリーダー</span>
          <span class="small" data-testid="diag-card">
            {cardText ?? "エージェントから取得しています…"}
          </span>
        </div>
        <div class="field">
          <span class="field-label">端末</span>
          <span class="small" data-testid="diag-device">{device || "—"}</span>
        </div>
        <div class="field">
          <span class="field-label">ブラウザ</span>
          <span class="small ua" data-testid="diag-browser"
            >{browser || "—"}</span
          >
        </div>
      </div>
    </section>
  </div>
</div>

<!-- ログのボタン。広い画面では見出しの行の右、スマホの形では絞り込みの 1 行の先頭 (上の `phone`) -->
{#snippet logActions()}
  <button
    type="button"
    class="small secondary"
    onclick={reload}
    disabled={reloading}
    data-testid="logs-reload"
  >
    {reloading ? "読み込んでいます…" : "再読み込み"}
  </button>
  <button
    type="button"
    class="small"
    onclick={openIssue}
    disabled={preparing}
    data-testid="issue-start"
  >
    Issue にする
  </button>
{/snippet}

<div id="logs" data-part>
  <div class="sections">
    <section class="section" data-testid="diagnostics-logs">
      <div class="section-head">
        <h2>ログ</h2>
        {#if !phone.current}
          <div class="head-actions">{@render logActions()}</div>
        {/if}
      </div>
      <Lead>
        新しい順。サーバとエージェントのそれぞれ最後の 2000 行です
        {#snippet more()}
          <p>
            サーバのログはメモリにだけ持っていて、再起動すると消えます。「Issue
            にする」では、カードの番号・IP
            アドレス・ホスト名・トークンなどを伏せた報告を作り、確かめてから
            GitHub で開きます。denpa からは何も送りません。
          </p>
          <p>
            報告には、ログのほかに、この端末で画質を下げたり上げたりしたときの理由と受け取りの速さ
            (新しいほうから 40 件。この端末にだけ覚えています)
            と、チューナーの受信の状態・機材の異常も入ります。
          </p>
          <p>
            エージェントのログにはレベル (警告・エラー)
            が無いので、「警告とエラーだけ」は字
            (「失敗」「エラー」「できません」など) から見分けています。
          </p>
        {/snippet}
      </Lead>

      <div class="filters section-bar dock" data-testid="logs-filters">
        {#if phone.current}{@render logActions()}{/if}
        <div class="chips">
          <label class="chip">
            <input
              type="checkbox"
              bind:checked={showServer}
              data-testid="logs-server"
            />
            サーバ
          </label>
          {#each data.agents as agent (agent.id)}
            <label class="chip">
              <input
                type="checkbox"
                checked={!hiddenAgents.includes(agent.id)}
                onchange={(event) => {
                  hiddenAgents = event.currentTarget.checked
                    ? hiddenAgents.filter((id) => id !== agent.id)
                    : [...hiddenAgents, agent.id];
                }}
                data-agent={agent.id}
                data-testid="logs-agent"
              />
              {agent.name}
            </label>
          {/each}
        </div>
        <label class="check">
          <input
            type="checkbox"
            role="switch"
            bind:checked={problemsOnly}
            data-testid="logs-problems"
          />
          <span>警告とエラーだけ</span>
        </label>
        <input
          type="search"
          class="search"
          placeholder="ログを検索"
          aria-label="ログを検索"
          bind:value={query}
          data-testid="logs-search"
        />
      </div>

      {#if data.agentsError !== null}
        <p class="small muted" data-testid="agent-logs-error">
          ⚠ {data.agentsError}
        </p>
      {/if}
      {#each data.agents as agent, at (agent.id)}
        {const error = $derived(agentLogs.value?.[at]?.error)}
        {#if error}
          <p
            class="small muted"
            data-agent={agent.id}
            data-testid="agent-logs-error"
          >
            ⚠ {agent.name}: {error}
          </p>
        {/if}
      {/each}

      {#if rows.length === 0}
        <p class="small muted" data-testid="logs-empty">
          {query.trim() !== "" ||
          problemsOnly ||
          !showServer ||
          hiddenAgents.length > 0
            ? "当てはまるものはありません"
            : "ログはまだありません"}
        </p>
      {:else}
        <ol class="log-lines" data-testid="log-lines">
          {#each rows.slice(0, shown) as row (row.key)}
            <li
              class="log-line"
              data-source={row.source}
              data-level={row.level}
              data-testid="log-line"
            >
              <time class="at" datetime={new Date(row.at).toISOString()}
                >{stamp(row.at).slice(5)}</time
              >
              <span class="from"
                >{row.source === "server"
                  ? "サーバ"
                  : agentName(row.agent)}</span
              >
              {#if row.level !== "info"}
                <span class="level">{LEVEL_MARK[row.level]}</span>
              {/if}
              <span class="text">{row.text}</span>
            </li>
          {/each}
        </ol>
        {#if rows.length > shown}
          <button
            type="button"
            class="small ghost more"
            onclick={() => (shown += STEP)}
            data-testid="logs-more"
          >
            もっと見る (残り {rows.length - shown} 行)
          </button>
        {/if}
      {/if}
    </section>
  </div>
</div>

<IssueDialog {report} onclose={() => (report = null)} />

<style>
  .head-actions {
    display: flex;
    gap: var(--dp-space-2);
    margin-left: auto;
  }
  .ua {
    overflow-wrap: anywhere;
  }
  /* 印と言葉を添えて状態の色で (色だけに頼らない。ログの警告と同じ) */
  .mismatch {
    display: block;
    color: var(--dp-warn-text);
  }
  /*
   * 新しいバージョンのリンク。事実なのでバッジにせず控えた字のまま、外へ出る印を添える
   * (ヘッダーの「… が公開されています」と同じ。指を乗せたら本文の色)。指で押すので高さは 40px を取る
   */
  .update {
    display: inline-flex;
    align-self: flex-start;
    align-items: center;
    gap: 0.375rem;
    min-height: 2.5rem;
    color: var(--dp-muted);
    text-decoration: none;
  }
  .update:hover {
    color: var(--dp-fg);
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--dp-space-2) var(--dp-space-4);
  }
  .filters .check {
    margin: 0;
  }
  .search {
    flex: 1 1 12rem;
    max-width: 20rem;
    margin: 0;
  }
  /* スマホの形 (`#lib/phone-form.ts`。`<html data-phone>`) では横にスクロールする 1 行の中なので、検索の欄は決まった幅 */
  :global(:where(html[data-phone])) .search {
    flex: 0 0 10rem;
  }
  /*
   * **1 行ずつ地の上に並べる** (1 行の並びは地。docs/design.md「3 つの層」)。線で区切らず、詰めて読む。
   * 警告とエラーは印と言葉を添えて状態の色で (色だけに頼らない)
   */
  .log-lines {
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--dp-text-xs);
    line-height: 1.5;
  }
  .log-line {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--dp-space-2);
    margin: 0;
    padding: 0.125rem 0;
  }
  .at,
  .from {
    flex-shrink: 0;
    color: var(--dp-muted);
    font-variant-numeric: tabular-nums;
  }
  .from {
    min-width: 5.5em;
  }
  .level {
    flex-shrink: 0;
    font-weight: var(--dp-weight-bold);
  }
  [data-level="warn"] .level {
    color: var(--dp-warn-text);
  }
  [data-level="error"] .level {
    color: var(--dp-rec-text);
  }
  .text {
    flex: 1 1 20rem;
    min-width: 0;
    font-family: var(--pico-font-family-monospace);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .more {
    align-self: flex-start;
  }
</style>
