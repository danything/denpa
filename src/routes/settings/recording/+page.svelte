<script lang="ts">
  import "@sveti/blades/content/table";
  import type { SubmitFunction } from "$app/forms";

  import { submitting } from "#lib/actions.js";
  import { autosave, SaveState } from "#lib/autosave.svelte.js";
  import CheckRow from "#lib/components/CheckRow.svelte";
  import Lead from "#lib/components/Lead.svelte";
  import SaveNote from "#lib/components/SaveNote.svelte";
  import Toasts, { errorNotice } from "#lib/components/Toasts.svelte";
  import {
    CODEC_LABEL,
    HW_AUTO,
    HW_EVERY,
    HW_SOFTWARE,
    type HwChoice,
    hwUsable,
    manualChoice,
  } from "#lib/hw.js";
  import { liveUpdates } from "#lib/live-updates.svelte.js";

  import Storage from "./Storage.svelte";
  import { fromAction } from "svelte/attachments";

  let { data, form } = $props();

  /** 保存先を移す処理、音声から作る字幕、速さの測定の様子が変わったら読み直す (`server/events.ts`) */
  liveUpdates(["storage", "captions", "measure"]);

  /**
   * 押した結果。**その場で保存した結果はここに出さない**。変えた欄の近く (節の見出しの横。`SaveNote`) に出す
   */
  const notices = $derived.by(() => {
    const list = errorNotice(form, "settings-error");
    if (form?.probed)
      list.push({
        key: "hw-probed",
        kind: "success",
        text: "GPU を確かめ直しました",
      });
    return list;
  });

  /**
   * 録画設定のフォームは bind せず `checked` / `selected` で初期値だけ渡す。
   * 別のフォームを保存して data が読み直されても、値が同じなら Svelte は DOM に
   * 書かない。手元で変えたまま保存していない入力はそのまま残る
   */
  const recording = $derived(data.recording);

  /**
   * 映像コーデックの行。並びは HW_CODECS と同じ (AV1 → H.265 → H.264)。
   * **録画の H.265 は GPU でだけエンコードする**ので、H.265 をエンコードできる GPU があるときだけ行を出す (`gpuOnly`)。
   * ライブはソフトウェアの x265 でも流せるが、手で選ぶ欄は GPU があるときだけ (ソフトウェアのライブは「詳しく」に出す)
   */
  const CODECS = [
    { codec: "av1", label: "AV1 (小さい・遅い)", gpuOnly: false },
    { codec: "hevc", label: "H.265 (録画は GPU だけ)", gpuOnly: true },
    { codec: "h264", label: "H.264 (古いテレビ向け・大きい)", gpuOnly: false },
  ] as const;

  /** 保存の結果 (`autosave`)。節ごとに見出しの横に出す */
  const encodingSave = new SaveState();
  const viewingSave = new SaveState();
  const captionsSave = new SaveState();

  /** 字幕の自動作成の様子 (`server/generated-captions.ts`) */
  const captionsText = $derived.by(() => {
    const now = data.captions;
    const mb = (bytes: number) => Math.round(bytes / 1_000_000);
    switch (now?.state) {
      case "off":
        return `対象は ${now.pending} 本`;
      case "slow":
        return "この機械では作成が間に合わないため、止めました。オフにしてからオンにすると、もう一度試します";
      case "download":
        return `モデルを取得しています (${mb(now.got)} / ${mb(now.total)} MB)`;
      case "download-failed":
        return "モデルを取得できませんでした。1 時間後に再試行します";
      case "working":
        return `作成中・残り ${now.pending} 本`;
      case "waiting":
        return now.pending === 0
          ? "すべて作成しました"
          : `残り ${now.pending} 本`;
      default:
        return "";
    }
  });

  /**
   * 「再確認」は今の値を見せている画面のまま送る。enhance の既定 (成功後に `form.reset()`) だと、
   * 何も変えずに押しただけで欄が初期値に戻って見える
   */
  const keepValues: SubmitFunction = () => async (options) => {
    await options.update({ reset: false });
  };
</script>

<Toasts {notices} source={form} />

<!--
  **節ごとにフォームを分け、変えたらその場で保存する** (`autosave`)。保存のボタンは置かない。
  結果は変えた節の見出しの横に出る。値の渡し方は上の `recording`。
  どの節もすべての録画に効く。ルールや予約ごとには変えられない
-->
<div id="encoding" data-part>
  <div class="sections readable">
    <section class="section">
      <div class="section-head">
        <h2>エンコード</h2>
        <SaveNote status={encodingSave} />
      </div>
      <Lead>すべての録画に効きます。ルールや予約ごとには変えられません</Lead>
      <form
        method="POST"
        action="?/saveEncoding"
        {@attach fromAction(autosave, () => encodingSave)}
        class="fields setting-rows"
      >
        <!--
          **コーデックごとに、エンコーダ (ソフトウェア・GPU) を横に置く。録画とライブで別々に選ぶ** (列の見出し「録画」「ライブ」)。
          選べるのは、そのコーデックを GPU でエンコードできるデバイスがあるときだけ。先頭は「自動 (<自動で選んだもの>)」で、測った結果で選ぶ
          (`server/encode-choice.ts`)。持ち方はコーデックごとの選択 (録画は `hwChoice`、ライブは `liveHwChoice`。自動は書かない)。追っかけと録画のその場の変換もライブの列を使う。チェックを外したコーデックもライブは使うので、
          選ぶ欄はチェックと関係なく出しておく。
          **録画の H.265 は GPU でだけエンコードする**ので、行ごと GPU を確かめてから出し、録画のエンコーダに
          「ソフトウェア」を置かない (録画で外すならチェックを外す)。ライブの列は「ソフトウェア」の代わりに「使わない」を置く。
          選ぶとライブで H.265 を出さない (GPU も、ソフトウェアの x265 も。`live.liveHevc`・`live.softwareFits`)。
          GPU が無いときのソフトウェアの x265 のライブは、手で選ばずに測った結果で決める (「詳しく」に出す)。行を出したときだけ `codecsShown` を送る。
          確かめている最中や GPU が無いときに保存しても、H.265 のチェックは前のまま (saveEncoding)
        -->
        {#snippet codecRow(
          codec: (typeof CODECS)[number]["codec"],
          label: string,
          gpuOnly: boolean,
        )}
          <div class="codec-row">
            <label class="check">
              <input
                type="checkbox"
                name="codecs"
                value={codec}
                checked={recording.codecs.includes(codec)}
                data-testid={`codec-${codec}`}
              />
              <span>{label}</span>
            </label>
            {#await data.hw then hw}
              {const usable = $derived(hwUsable(hw.devices, codec))}
              <!-- 狭い幅では列の見出しが出ないので、欄の前に「録画」「ライブ」を添える (`caption`) -->
              {#snippet encoder(
                prefix: string,
                caption: string,
                testid: string,
                stored: HwChoice,
                off: string | null,
                auto: string | undefined,
              )}
                <!-- 見えなくなったデバイスを選んでいたら、自動として見せる (`manualChoice`) -->
                {const choice = $derived(
                  manualChoice(stored, hw.devices, codec, off !== null),
                )}
                {#if usable.length > 0}
                  <label class="encoder-field">
                    <span class="encoder-caption">{caption}</span>
                    <select
                      name={`${prefix}.${codec}`}
                      class="encoder"
                      aria-label={`${CODEC_LABEL[codec]} の${caption}のエンコーダ`}
                      data-testid={testid}
                    >
                      <option value={HW_AUTO} selected={choice === null}
                        >自動{auto === undefined ? "" : ` (${auto})`}</option
                      >
                      <!-- `off` はソフトウェアの欄の名前 (GPU だけのコーデックの録画は置かない。ライブは「使わない」) -->
                      {#if off !== null}
                        <option
                          value={HW_SOFTWARE}
                          selected={choice === HW_SOFTWARE}>{off}</option
                        >
                      {/if}
                      {#each usable as device (device.path)}
                        <option
                          value={device.path}
                          selected={choice === device.path}
                          >{device.label}</option
                        >
                      {/each}
                      {#if usable.length > 1}
                        <option value={HW_EVERY} selected={choice === HW_EVERY}
                          >GPU を順番に使う</option
                        >
                      {/if}
                    </select>
                  </label>
                {:else if hw.devices.length > 0}
                  <span class="hint encoder-field"
                    ><span class="encoder-caption">{caption}</span
                    >ソフトウェア</span
                  >
                {/if}
              {/snippet}
              {@render encoder(
                "hw",
                "録画",
                `hw-${codec}`,
                recording.hwChoice,
                gpuOnly ? null : "ソフトウェア",
                hw.choice.record[codec],
              )}
              {@render encoder(
                "liveHw",
                "ライブ",
                `live-hw-${codec}`,
                recording.liveHwChoice,
                gpuOnly ? "使わない" : "ソフトウェア",
                hw.choice.live[codec],
              )}
            {/await}
          </div>
        {/snippet}
        <fieldset class="field">
          <span class="field-label">映像コーデック</span>
          <div class="codecs">
            {#await data.hw then hw}
              {#if hw.devices.length > 0}
                <span class="encoder-head"></span>
                <span class="encoder-head">録画</span>
                <span class="encoder-head">ライブ</span>
              {/if}
            {/await}
            {#each CODECS as { codec, label, gpuOnly } (codec)}
              {#if gpuOnly}
                {#await data.hw then hw}
                  {#if hwUsable(hw.devices, codec).length > 0}
                    <input type="hidden" name="codecsShown" value={codec} />
                    {@render codecRow(codec, label, gpuOnly)}
                  {/if}
                {/await}
              {:else}
                {@render codecRow(codec, label, gpuOnly)}
              {/if}
            {/each}
          </div>
          <!-- 列の右側 (欄の下) に置くため、要点の行は div で包む -->
          <div class="hw-line">
            {#await data.hw}
              <span class="hint" data-testid="hw-status"
                >GPU を確かめています…</span
              >
            {:then hw}
              <Lead>
                <span data-testid="hw-status">{hw.message}</span>
                <!--
                  一度だけの操作なので、その場で保存する欄とは別のフォーム (下の `probe-hw`) で送る。
                  `form` で指すので、この節の保存には混ざらない
                -->
                <button
                  type="submit"
                  form="probe-hw"
                  class="text-button"
                  data-testid="hw-probe">再確認</button
                >
                <!-- エンコーダを測り直す。押したあとは、測っているか何を待っているかを出す (`server/encode-measure.ts`) -->
                {#if hw.measure.measuring}
                  <span class="hint" data-testid="encode-measure-status"
                    >測っています…</span
                  >
                {:else}
                  <button
                    type="submit"
                    form="measure-encoders"
                    class="text-button"
                    data-testid="encode-measure">再測定</button
                  >
                  {#if hw.measure.waiting === "conversion" && hw.measure.software}
                    <span class="hint" data-testid="encode-measure-status"
                      >ライブの変換が終わってから、ソフトウェアの AV1・H.265
                      を測ります</span
                    >
                  {:else if hw.measure.waiting === "conversion"}
                    <span class="hint" data-testid="encode-measure-status"
                      >ライブの変換が終わってから測ります</span
                    >
                  {:else if hw.measure.waiting === "encode"}
                    <span class="hint" data-testid="encode-measure-status"
                      >録画のエンコードが終わってから測ります</span
                    >
                  {/if}
                {/if}
                {#snippet more()}
                  <p>
                    使える GPU は Intel・AMD (VA-API)・NVIDIA (NVENC)・Rockchip
                    (MPP)・Raspberry Pi 4 など (V4L2 M2M) です。Windows では
                    Intel (QSV)・AMD (AMF)・NVIDIA (NVENC)、Mac では Apple
                    (VideoToolbox)、Android
                    のアプリでは端末のハードウェアのエンコーダ (MediaCodec)
                    です。
                  </p>
                  <p>
                    「自動」では、録画は同じ画質のうちいちばん小さくなるエンコーダを選び、録画に追いつかないときだけ速いものに替えます。
                    ライブは実時間に間に合う
                    GPU、無ければソフトウェアです。ソフトウェアの AV1・H.265
                    は、実時間の 1.25 倍で間に合う画質 (1080p〜360p)
                    までライブに使います。どれも、録った録画から切り出した 2
                    か所 (1 分ずつ)
                    の映像で測った結果で決めます。失敗したら次の方法でやり直します
                    (録画の H.265 はソフトウェアでエンコードしません)。
                  </p>
                  <p>
                    エンコーダは録画とライブで別々に選べます。追っかけと、録画を別の形式で観るときの変換もライブのエンコーダを使います
                    (チェックを外したコーデックも)。MPEG-2 のデコードまで GPU
                    でできるデバイスでは、ライブはデコードとインターレース解除も
                    GPU で処理します。
                  </p>
                  <p>
                    GPU が 2 枚あれば「録画はこちら、ライブはあちら」「AV1
                    はこちら、H.264 はあちら」のように分けられます。「GPU
                    を順番に使う」では、エンコードのたびに使う GPU
                    を入れ替えます。
                  </p>
                  {#each hw.devices as device (device.path)}
                    <p data-testid="hw-device">
                      <span class="mono">{device.label}</span>: {device.summary}
                    </p>
                  {/each}
                  {#snippet table(
                    title: string,
                    rows: (typeof hw.choice.detail)[number]["rows"],
                    testid: string,
                  )}
                    <div class="table-wrap" data-testid={testid}>
                      <table>
                        <caption>{title}</caption>
                        <thead>
                          <tr>
                            <th>エンコーダ</th>
                            <th>大きさ</th>
                            <th>画質・遅れ</th>
                            <th>速さ</th>
                            <th class="wide">メモ</th>
                          </tr>
                        </thead>
                        <tbody>
                          {#each rows as row (row.label)}
                            <tr>
                              <td>{row.label}</td>
                              <td>{row.size}</td>
                              <td>{row.quality}</td>
                              <td>{row.speed}</td>
                              <td class="wide">{row.note}</td>
                            </tr>
                          {/each}
                        </tbody>
                      </table>
                    </div>
                  {/snippet}
                  <!-- 候補ごとの測った値 (`encode-choice.choiceView`)。大きさは選んだものとの比、画質は目標 (ソフトウェア) との差 -->
                  {#each hw.choice.detail as part (part.codec)}
                    {@render table(
                      `${CODEC_LABEL[part.codec]} (録画)`,
                      part.rows,
                      `encode-detail-${part.codec}`,
                    )}
                  {/each}
                  {#each hw.choice.liveDetail as part (part.codec)}
                    {@render table(
                      `${CODEC_LABEL[part.codec]} (ライブ)`,
                      part.rows,
                      `live-detail-${part.codec}`,
                    )}
                  {/each}
                {/snippet}
              </Lead>
              <!-- 同時に動かす本数 (`server/transcode.ts` の `concurrencyView`)。測った値から出し、絞っていれば理由を続ける -->
              <Lead>
                <span data-testid="encode-concurrency">{hw.concurrency}</span>
                {#snippet more()}
                  <p>
                    録画のエンコードは CPU
                    のコアの数と使えるメモリから、その場の変換
                    (録画を別の形式で再生する・追っかけ再生・画質を下げたライブ)
                    は並べて測った本数から決めます。埋まっているときにリクエストされた再生は断り、エンコード済みの動画か元の
                    TS での再生を勧めます。
                  </p>
                {/snippet}
              </Lead>
              <!-- 選び方の注意 (画質の目標に届かない・追いつかない・測れなかった・測るのを待っている) -->
              {#each hw.choice.notes as note (note)}
                <Lead><span data-testid="encode-note">{note}</span></Lead>
              {/each}
            {/await}
          </div>
          {#if recording.codecs.length === 0}
            <Lead>
              選ばないと<strong>エンコードせず</strong>、元の TS のまま残します
              {#snippet more()}
                <p>CM のチャプターや字幕トラックも付きません。</p>
              {/snippet}
            </Lead>
          {:else if recording.codecs.length > 1}
            <Lead>
              1 本の録画を選んだコーデックの数だけエンコードします
              {#snippet more()}
                <p>
                  再生では AV1 → H.265 → H.264
                  の順に、端末で再生できるものを選びます。
                </p>
              {/snippet}
            </Lead>
          {/if}
          {#if recording.codecs.includes("hevc")}
            <Lead>
              録画の H.265 は GPU でだけエンコードします
              {#snippet more()}
                <p>
                  GPU でエンコードできないときは H.265
                  を飛ばし、ほかに選んだコーデックだけエンコードします。H.265
                  だけを選んでいたらエンコードは失敗し、元の TS が残ります。
                </p>
                <p>
                  ライブは、ライブのエンコーダが GPU のときと、ソフトウェアの
                  x265 で間に合うと測ったときに H.265
                  でも流します。ソフトウェアの H.265 は、AV1
                  を再生できない端末にだけ送ります。追っかけと録画のその場の変換は、回線に合わせて画質を下げるときだけ
                  H.265 を使います。
                </p>
              {/snippet}
            </Lead>
          {/if}
        </fieldset>
        <div class="field">
          <span class="field-label">元の TS</span>
          <CheckRow
            name="keepOriginal"
            checked={recording.keepOriginal}
            title="元の TS も残す"
            hint="エンコードしたあとも元の TS を消しません。容量を多く使います"
          />
        </div>
      </form>
      <!-- 「再確認」が送るフォーム。ボタンは映像コーデックの下にあり、`form="probe-hw"` で指す -->
      <form
        id="probe-hw"
        method="POST"
        action="?/probeHw"
        {@attach fromAction(submitting, () => keepValues)}
        hidden
      ></form>
      <!-- 「再測定」が送るフォーム -->
      <form
        id="measure-encoders"
        method="POST"
        action="?/measure"
        {@attach fromAction(submitting, () => keepValues)}
        hidden
      ></form>
    </section>
  </div>
</div>

<!-- 保存先 (録画を置く場所)。選び方・移し方・外れたときは Storage.svelte -->
<div id="storage" data-part><Storage storage={data.storage} /></div>

<!--
  字幕の自動作成 (`server/generated-captions.ts`)。動かせない機械 (`denpa-asr` が無い・CPU の命令かメモリが足りない) では節ごと出さない
-->
{#if data.captions !== null}
  <div id="captions" data-part>
    <div class="sections readable">
      <section class="section">
        <div class="section-head">
          <h2>字幕</h2>
          <SaveNote status={captionsSave} />
        </div>
        <form
          method="POST"
          action="?/saveCaptions"
          {@attach fromAction(autosave, () => captionsSave)}
          class="fields setting-rows"
        >
          <CheckRow
            name="autoCaptions"
            testid="auto-captions"
            checked={recording.autoCaptions}
            title="字幕の無い録画に字幕を自動で作る"
            hint="音声から作るので、聞き間違いがあります。最初に 361 MB を取得し、作成中は CPU とメモリ (約 1 GB) を使います"
          />
          <p class="hint" data-testid="auto-captions-status">{captionsText}</p>
        </form>
      </section>
    </div>
  </div>
{/if}

<!--
  視聴 (世帯の設定)。ライブの「自動」が家の中とみる名前 (`#lib/host.ts` の `indoorHost`)。
  名前の欄は離れたときに保存する (打っている途中では送らない)
-->
<div id="viewing" data-part>
  <div class="sections readable">
    <section class="section">
      <div class="section-head">
        <h2>視聴</h2>
        <SaveNote status={viewingSave} />
      </div>
      <Lead>この世帯のすべての端末に効きます</Lead>
      <form
        method="POST"
        action="?/saveViewing"
        {@attach fromAction(autosave, () => viewingSave)}
        class="fields setting-rows"
      >
        <div class="field">
          <label class="field-label" for="indoor-hosts">家の中の名前</label>
          <textarea
            id="indoor-hosts"
            name="indoorHosts"
            rows="3"
            spellcheck="false"
            autocapitalize="off"
            placeholder="dp.l.example.com"
            value={recording.indoorHosts.join("\n")}
            data-testid="indoor-hosts"></textarea>
          <Lead>
            この名前で開くと、ライブの「自動」で MPEG-2 を先に選びます。1 行に 1
            つ
            {#snippet more()}
              <p>
                家の中では放送のまま (MPEG-2)
                で流すと、サーバがエンコードせずに済み、画質も放送のままです。外からは、サーバがその場でエンコードできて端末で再生できるものを、GPU
                でエンコードできるものから先に選びます。GPU
                でもソフトウェアでも、AV1・H.265・H.264 の順です。ソフトウェアの
                AV1 と H.265 は、間に合うと測ったときだけ選びます。サーバの CPU
                に空きが無ければ H.264 で流します。
              </p>
              <p>
                家の中かは、開いたアドレスの名前で決めます。192.168.x.x
                のような家の中の IP
                アドレス・localhost・.local・.lan・.home.arpa・.internal
                で開いたときは、書かなくても家の中です。VPN のアドレス
                (100.64.0.0/10) は家の中に入れません。
              </p>
            {/snippet}
          </Lead>
        </div>
      </form>
    </section>
  </div>
</div>

<style>
  /*
   * **チェックと、その横のエンコーダ (録画・ライブ)。** 広い幅ではエンコーダを列にして縦に揃え、
   * 上に列の見出し (「録画」「ライブ」) を置く (行ごとに字の長さが違うので、揃えないと欄が左右にずれる)。
   * 狭い幅では見出しを出さず、チェックの文の下に「録画」「ライブ」を添えた欄を、文の先頭に揃えて置く
   */
  .codecs {
    display: flex;
    flex-direction: column;
    gap: var(--dp-space-2);
  }
  .codec-row {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--dp-space-1);
  }
  .codec-row > :not(.check) {
    margin-inline-start: 1.75rem;
  }
  .encoder-head {
    display: none;
  }
  .encoder-field {
    display: flex;
    align-items: center;
    gap: var(--dp-space-2);
  }
  .encoder-caption,
  .encoder-head {
    font-size: var(--dp-text-sm);
    color: var(--dp-muted);
  }
  @container (min-width: 40rem) {
    .codecs {
      display: grid;
      grid-template-columns: max-content max-content max-content;
      align-items: center;
      gap: var(--dp-space-2) var(--dp-space-3);
    }
    .codec-row {
      display: contents;
    }
    /* チェックはいつも行の先頭から (GPU が無くて欄が無い行が横に並ばないように) */
    .codec-row > .check {
      grid-column: 1;
    }
    .codec-row > :not(.check) {
      margin-inline-start: 0;
    }
    .encoder-head {
      display: block;
    }
    .encoder-caption {
      display: none;
    }
  }
  /* 高さと字の大きさは設定の欄の段のまま (`app.css` の `.sections`。16px より小さいと iPhone が押したときに拡大する) */
  .encoder {
    width: auto;
    max-width: 100%;
  }
  .hw-line {
    margin-top: var(--dp-space-1);
  }
</style>
