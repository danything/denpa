<script lang="ts">
  import {
    type BeforeNavigate,
    beforeNavigate,
    goto,
    preloadData,
  } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { updated } from "$app/state";
  import { onMount, untrack } from "svelte";

  import { plainPress } from "#lib/came-back.js";
  import { captionWords } from "#lib/caption-words.js";
  import DriveNotice from "#lib/components/DriveNotice.svelte";
  import CloseLink from "#lib/components/player/CloseLink.svelte";
  import ControlBar from "#lib/components/player/ControlBar.svelte";
  import ControlButton from "#lib/components/player/ControlButton.svelte";
  import ControlRow from "#lib/components/player/ControlRow.svelte";
  import { playerControls } from "#lib/components/player/controls.svelte.js";
  import EdgeButton from "#lib/components/player/EdgeButton.svelte";
  import EewButtons from "#lib/components/player/EewButtons.svelte";
  import EewNote from "#lib/components/player/EewNote.svelte";
  import Extras from "#lib/components/player/Extras.svelte";
  import FactsAside from "#lib/components/player/FactsAside.svelte";
  import { stageFullscreen } from "#lib/components/player/fullscreen.svelte.js";
  import {
    AUDIO,
    CAMERA,
    CAPTION,
    CHECK,
    CODEC,
    JIKKYO,
    PAUSE,
    PLAY,
    SOUND_OFF,
    SPEED,
  } from "#lib/components/player/icons.js";
  import InfoBlock from "#lib/components/player/InfoBlock.svelte";
  import JikkyoLayer from "#lib/components/player/JikkyoLayer.svelte";
  import JikkyoList from "#lib/components/player/JikkyoList.svelte";
  import { playerKeys } from "#lib/components/player/keys.js";
  import MediaStack from "#lib/components/player/MediaStack.svelte";
  import NewYear from "#lib/components/player/NewYear.svelte";
  import PlayerLayout from "#lib/components/player/PlayerLayout.svelte";
  import PlayerStage from "#lib/components/player/PlayerStage.svelte";
  import PlayerVeil from "#lib/components/player/PlayerVeil.svelte";
  import SeekBar from "#lib/components/player/SeekBar.svelte";
  import {
    liveAudio,
    liveCodec,
    liveSubtitle,
    muteRow,
    speedRow,
  } from "#lib/components/player/settings.js";
  import { snapshotter } from "#lib/components/player/shot.svelte.js";
  import {
    copyFrame,
    grabbedFrame,
    videoFrame,
  } from "#lib/components/player/snapshot.js";
  import SoundButton from "#lib/components/player/SoundButton.svelte";
  import SpeedMenu, {
    SPEED_KEY,
    storedSpeed,
  } from "#lib/components/player/SpeedMenu.svelte";
  import { stageTap } from "#lib/components/player/stage-tap.js";
  import StageNote from "#lib/components/player/StageNote.svelte";
  import StageTail from "#lib/components/player/StageTail.svelte";
  import VolumeNote from "#lib/components/player/VolumeNote.svelte";
  import { playerWiring } from "#lib/components/player/wiring.svelte.js";
  import ProgramFacts from "#lib/components/ProgramFacts.svelte";
  import Toasts, { type Notice } from "#lib/components/Toasts.svelte";
  import { programDetail, recordingFacts } from "#lib/detail.svelte.js";
  import { driveGate } from "#lib/drive-gate.svelte.js";
  import { eewActive, eewScreen } from "#lib/eew-alert.svelte.js";
  import { clock as clockLabel } from "#lib/format.js";
  import { JikkyoFeed, KAKOLOG_REFRESH } from "#lib/jikkyo/feed.svelte.js";
  import { KAKOLOG_LAG } from "#lib/jikkyo/kakolog.js";
  import { jikkyoListSwitch, jikkyoSwitch } from "#lib/jikkyo/switch.svelte.js";
  import { placeMoved } from "#lib/keep-place.js";
  import { write as remind } from "#lib/keep.js";
  import { livePlayer } from "#lib/live-player.svelte.js";
  import { liveUpdates } from "#lib/live-updates.svelte.js";
  import { fixedMediaVolume, tapSilent } from "#lib/native-audio-choice.js";
  import { chaseNext, handOver, TAIL } from "#lib/player/handover.js";
  import { keepResume, keepResuming } from "#lib/resume.js";
  import { stepSpeed } from "#lib/ts/pacing.js";
  import { playbackAt } from "#lib/ts/watch.js";

  /**
   * 追っかけ再生 (録画中の録画を先頭から観る)。プレイヤーはライブと同じ (`player/core.svelte.ts` の chase モード)。
   * ライブとの違いは、先頭から観られる・シークできる・右端 (いま録れているところ) が壁時計で伸びる
   */
  let { data } = $props();

  /** 運転中の注意 (互換モード。`drive-gate.svelte.ts`)。押すまで再生を始めない */
  const drive = driveGate();
  // 開いた名前が家の中かと、その場でエンコードできるコーデック (サーバが決める)。「自動」とメニューをライブと同じ決め方で決める
  const player = livePlayer({
    confirm: drive.confirm,
    indoor: untrack(() => data.indoor),
    liveCodecs: untrack(() => data.liveCodecs),
    uhdCodecs: untrack(() => data.uhdCodecs),
  });
  /** 映像と重ねもの (MediaStack が組む)。bind で受けるので開くまでは null */
  let video = $state<HTMLVideoElement | null>(null);
  let still = $state<HTMLCanvasElement | null>(null);
  let overlay = $state<HTMLCanvasElement | null>(null);
  /** 全画面にする枠 (`PlayerStage` が bind する)。キーの `f` から使う */
  let stageEl = $state<HTMLElement | null>(null);
  /** 全画面の出入り (3 画面共通。[fullscreen.svelte.ts](../../../lib/components/player/fullscreen.svelte.ts)) */
  const fullscreen = stageFullscreen(() => stageEl, { keep: toWatch });

  /** 右端を伸ばすための時計。1 秒刻みで十分 (バーの目盛りより細かい) */
  let clock = $state(Date.now());

  /**
   * エンコードが終わったか。録画の通知が来るたびに読む。終わったら観る画面へ移る (CM 飛ばし・チャプター・データ放送が揃う。下の `move`)
   */
  let encoded = $state(false);
  liveUpdates([], {
    recordings: () => {
      if (encoded) return;
      void fetch(resolve(`api/recordings/${data.rec.id}`))
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { encoded?: boolean } | null) => {
          if (body?.encoded === true) encoded = true;
        })
        .catch(() => {});
    },
    eew: (payload) => eew.receive(payload),
  });

  /**
   * **緊急地震速報** (`eew-alert.svelte.ts`。docs/player.md の「緊急地震速報」)。切り替えるときはページを読み直さない `goto` で
   * ライブへ移る。観た位置は出ていくときに送る (`keepResuming`) ので、「元に戻す」でそこから観られる
   */
  const eew = eewScreen({
    watching: () => null,
    here: () => ({ path: `chase/${data.rec.id}` }),
    tune: (serviceId) => void goto(resolve(`live?service=${serviceId}`)),
  });

  /** 右に出す番組の中身 (観る画面と同じ)。追っかけは放送中なので、たいてい番組表から引ける */
  const detail = programDetail();
  const facts = $derived(recordingFacts(data.rec));

  onMount(() => {
    want = storedSpeed();
    if (still !== null && overlay !== null) player.attach(still, overlay);
    // 前に途中まで観ていたら、そこから
    if (video !== null)
      void player.openChase(
        video,
        data.rec.id,
        data.rec.resumeSec,
        false,
        data.broadcast,
      );
    // 出演者などは番組表の側にある。押させずに、開いた時点で引く (観る画面と同じ)
    void detail.open(data.rec.program_id, facts);
    const ticker = setInterval(() => (clock = Date.now()), 1000);
    const stopResuming = keepResuming(sendResume);
    return () => {
      clearInterval(ticker);
      stopResuming();
      player.stop();
    };
  });

  const line = $derived(player.chaseTimeline);
  /** いま録れている長さ (秒)。録画中は通知の値を壁時計で伸ばす */
  const recorded = $derived(
    line === null
      ? 0
      : line.finished
        ? line.recordedSec
        : line.recordedSec + Math.max(0, (clock - line.since) / 1000),
  );
  /** バーの全長 (秒)。予定と録れたぶんの長いほう */
  const total = $derived(
    line === null
      ? Math.max(1, (data.rec.end_at - data.rec.start_at) / 1000)
      : Math.max(line.totalSec, recorded),
  );
  const pos = $derived(player.chasePosition);
  /** 読み込んだ先 (秒。シークバー)。録れているところより先は無い */
  const loaded = $derived(
    player.chaseAhead === null
      ? null
      : Math.min(pos + player.chaseAhead, recorded),
  );

  /**
   * 実況のコメント (docs/watch.md の「実況のコメント」)。古いところ (10 分より前) は過去ログ (`/api/jikkyo/kakolog`) から
   * 開いたときに 1 回、その後は `KAKOLOG_REFRESH` ごとに取り足し、新しいところはライブと同じく denpa のサーバから受ける (`JikkyoFeed`)
   */
  const jikkyoOn = jikkyoSwitch();
  const jikkyo = new JikkyoFeed(true);
  $effect(() => jikkyo.setNg(data.jikkyoNg));
  const jikkyoActive = $derived(data.jikkyoAllowed && jikkyoOn.on);
  $effect(() => {
    const target = data.jikkyo;
    jikkyo.set(target?.channel ?? null, jikkyoActive);
    if (target !== null && jikkyoActive)
      untrack(() =>
        jikkyo.kakolog(
          target.head,
          () => Date.now() - KAKOLOG_LAG,
          KAKOLOG_REFRESH,
        ),
      );
  });
  onMount(() => () => jikkyo.close());

  /**
   * 右の列に出す「コメントの一覧」(`JikkyoList`)。流しているときと同じ条件で、映像の右端に縦に並ぶボタンで出す (端末ごとに覚える)。
   * 右の列の無い形 (横にしたスマホ・全画面) では出さず、ボタンも置かない (`jikkyoListSwitch`。3 画面で同じ)
   */
  const jikkyoList = jikkyoListSwitch(
    () => jikkyoActive && data.jikkyo !== null,
    () => fullscreen.active,
  );
  /** いま観ている場面の放送時刻 (元の TS の先頭にある放送時刻 + 追っかけの再生位置) */
  function airTime(): number | null {
    const target = data.jikkyo;
    return target === null ? null : target.head + player.chasePosition * 1000;
  }
  /** 録れているところの端の放送時刻。一覧の「この先」はここまで (まだ無いところは並べない) */
  function recordedAir(): number | null {
    const target = data.jikkyo;
    return target === null ? null : target.head + recorded * 1000;
  }
  /** 放送時刻 `at` が追っかけのどこか (`airTime` の逆)。録画の先頭より前は「開始前」で、飛べない */
  function placeAir(at: number): number | "before" | "cut" {
    const target = data.jikkyo;
    return target === null
      ? "before"
      : playbackAt((at - target.head) / 1000, null);
  }
  /**
   * シーク。**録れているところより先へは行かせない** (まだ無い)。
   * 録れている長さがまだ届いていない間 (`line` が null) は飛ばない。0 として扱うと、続きから開いた録画が先頭へ戻る
   */
  function seekTo(value: number): void {
    if (line === null) return;
    player.chaseSeek(Math.max(0, Math.min(value, Math.max(0, recorded - 5))));
  }

  /** いまの場所から送る・戻す。キーと端 2 回タップが使う */
  function seekBy(seconds: number): void {
    seekTo(pos + seconds);
  }

  /**
   * 選んでいる速さ。端末ごとに覚え (観る画面と同じ `SPEED_KEY`)、プレイヤーを作り直しても当て直す。
   * シークが読み直し (`openChase`) になると、押した覚えの無いまま等速へ戻る (`player/core.svelte.ts` の `clear`)
   */
  let want = $state(1);

  function setSpeed(value: number): void {
    // canvas に描く間 (互換モード・MPEG-2) は等速だけ。キーの `<` `>` で覚えた速さを書き換えない (観る画面と同じ)
    if (player.canvas) return;
    want = value;
    player.setSpeed(value);
    remind(SPEED_KEY, String(value));
  }

  /** プレイヤーを作り直したあとに当て直す。押されたときは `setSpeed` が先に入れている */
  $effect(() => {
    if (player.state === "playing" && player.speed !== want)
      player.setSpeed(want);
  });

  /**
   * 視聴位置をサーバへ (15 秒おき)。エンコードが終わったら、観る画面の続き再生がここから読む
   * (送り方は観る画面と共通。`#lib/resume.ts`)
   */
  function sendResume(leaving = false): void {
    if (line === null || pos <= 0) return;
    // 追っかけは元の TS を流す
    keepResume(data.rec.id, pos, total, "ts", leaving);
  }

  /** 操作バーの出し入れ。ライブ・観る画面と同じ */
  const controls = playerControls();
  /** 押したことの読み方は観る画面と同じ (`stage-tap.ts`) */
  const press = stageTap({
    toggle: () => player.toggle(),
    controls: () => controls.toggle(),
    seekBy,
  });

  /**
   * 画面を暗くさせない処理・バックグラウンド再生・アンビエントモード・小窓・音量 (3 画面で共通。`wiring.svelte.ts`)。
   * 裏から戻ったら止めた所から
   */
  const { background, ambient, pip, volume } = playerWiring({
    target: player,
    video: () => video,
    overlay: () => overlay,
    // 追っかけの `<video>` はいつも MSE (`player/core.svelte.ts`)。WebKit では通すと無音になるのでいつも通さない (観る画面のその場で流すものと同じ)
    silentTap: () =>
      typeof navigator !== "undefined" && tapSilent(navigator.userAgent, true),
    // iPhone・iPad は `<video>` の音量を変えられない。つまみを出さず、放送のままの大きさで鳴らす
    fixed: fixedMediaVolume,
  });

  /** 裏に回っているか */
  let hidden = $state(false);
  /** 観る画面のデータを読めなかったか。この画面ではもう試さない */
  let refused = $state(false);
  /** シークバーをつまんでいる間の位置 */
  let scrub = $state<number | null>(null);
  /** エンコードが終わったあとにすること (`player/handover.ts`) */
  const next = $derived(
    chaseNext({
      encoded,
      broken: player.state === "error",
      left: line === null ? null : recorded - pos,
      ended: player.chaseEnded,
      busy: pip.active || hidden || eewActive() || scrub !== null,
      blocked: refused || updated.current,
    }),
  );
  $effect(() => {
    if (next === "go") untrack(() => void move());
  });

  /** この録画の観る画面へ移るところか。リンク・自動・サーバの振り替え (録り終えたあとの読み直し) のどれでも */
  function toWatch({ to, willUnload }: BeforeNavigate): boolean {
    return (
      !willUnload &&
      to?.route.id === "/watch/[id]" &&
      to.params?.["id"] === String(data.rec.id)
    );
  }

  let moving = false;
  let gone = false;
  /** 移る前に写しておいたコマ (canvas のコマは worker から受け取るので、移る瞬間には取れない) */
  let shot: ImageBitmap | null = null;

  /** 観る画面へ自動で移る。データを読み終えてから移り、止まる時間を短くする */
  async function move(): Promise<void> {
    if (moving) return;
    moving = true;
    const url = resolve(`watch/${data.rec.id}`);
    const loaded = await preloadData(url).catch(() => null);
    if (loaded?.type !== "loaded" || loaded.status !== 200) refused = true;
    else await leave(true);
    moving = false;
  }
  let automatic = false;
  let leaving = false;

  /** 観る画面へ移る。iPhone で広げるときに積んだ履歴の段は先に外す (残すと、戻るが 1 回余分に要る) */
  async function leave(auto: boolean): Promise<void> {
    if (leaving) return;
    leaving = true;
    if (player.canvas) shot = await player.grab().catch(() => null);
    // 自動のときは、待っている間に小窓を出したなどで移れなくなっていないかを見直す
    if (!gone && (!auto || next === "go")) {
      await fullscreen.unstack();
      if (!gone) {
        automatic = auto;
        await goto(resolve(`watch/${data.rec.id}`), {
          replace: true,
          reset: false,
        }).catch(() => undefined);
        // 移れなかった (取り消された・失敗した)。リンクを出す
        if (!gone) refused = true;
      }
    }
    shot?.close();
    shot = null;
    automatic = false;
    leaving = false;
  }

  // 観る画面へ移るときは、どの経路でも観ている状態を渡す
  beforeNavigate((navigation) => {
    if (!toWatch(navigation)) return;
    const left = line === null ? null : recorded - pos;
    const tail = player.chaseEnded || (left !== null && left < TAIL);
    const broken = player.state === "error";
    if (navigation.from !== null && navigation.to !== null)
      placeMoved(navigation.from.url.pathname, navigation.to.url.pathname);
    handOver({
      id: data.rec.id,
      // 終わり近くでリンクを押したときは、観る画面の決まり (観終えたものは先頭から) に任せる
      at: broken || (line !== null && !tail) ? pos : null,
      paused: player.paused && !broken,
      muted: player.silenced,
      speed: player.canvas ? 1 : want,
      audio: {
        index: player.audios.findIndex((track) => track.id === player.audio),
        count: player.audios.length,
      },
      frame: shot ?? copyFrame(video),
      wide: fullscreen.pseudo,
      auto: automatic,
    });
  });

  onMount(() => {
    const look = () => (hidden = document.visibilityState === "hidden");
    look();
    document.addEventListener("visibilitychange", look);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", look);
    };
  });

  /** キーでも動かせるようにする。割り当てはライブ・観る画面と共通 (`components/player/keys.ts`) */
  const keys = playerKeys({
    togglePlay: () => player.toggle(),
    seekBy,
    toggleCaptions: () => player.toggleCaptions(),
    snapshot,
    toggleFull: fullscreen.toggle,
    stepSpeed: (by) => setSpeed(stepSpeed(want, by)),
    toggleMute: player.toggleMute,
    stepVolume: volume.step,
  });

  /** いまの 1 コマを字幕・コメントごと切り抜いてサーバに保存する (ライブ・観る画面と同じ。`shot.svelte.ts`) */
  const shooter = snapshotter(controls);
  const notices = $derived<Notice[]>([...shooter.notices, ...pip.notices]);
  function snapshot(): void {
    void shooter.take(
      () => (player.canvas ? grabbedFrame(player.grab()) : videoFrame(video)),
      player.captions && player.hasCaptions ? overlay : null,
      data.rec.name,
      () => ({
        place: "chase",
        recording: data.rec.id,
        at: pos,
        // 追っかけは元の TS を流す
        source: "ts",
      }),
      player.captions ? captionWords(player.shownCaption) : "",
    );
  }
</script>

<svelte:head>
  <title>{data.rec.name} (追っかけ) - denpa</title>
</svelte:head>

<svelte:window onkeydown={keys} />

<!-- ライブと同じレイアウト (PlayerLayout / PlayerStage / MediaStack。観る画面も PlayerLayout / PlayerStage は同じ)。映像が左、番組の中身が右 -->
<PlayerLayout>
  <PlayerStage
    {controls}
    {fullscreen}
    {ambient}
    pip={pip.active}
    testid="chase"
    bind:element={stageEl}
  >
    {#snippet children(stage)}
      <MediaStack
        holding={player.holding}
        captionsOn={player.captions && player.hasCaptions}
        onclick={press}
        prefix="chase"
        bind:video
        bind:still
        bind:overlay
      >
        {#snippet under()}
          <!-- 映像 → 実況 → 字幕。世帯の設定がオンのときだけ置く (ライブと同じ) -->
          {#if data.jikkyoAllowed}
            <JikkyoLayer
              feed={jikkyo}
              air={airTime}
              show={jikkyoActive && data.jikkyo !== null}
              paused={player.paused}
              rate={player.rate}
              ahead
            />
          {/if}
        {/snippet}
      </MediaStack>

      <!-- 年越しのカウントダウンと紙吹雪 (季節の演出)。いま観ている場面の放送の時刻 (元の TS の先頭の放送時刻 + 再生位置) で数える -->
      <NewYear
        at={() => data.head + player.chasePosition * 1000}
        force={jikkyoActive && data.jikkyo !== null
          ? () => {
              const w = airTime();
              return w === null ? 0 : jikkyo.force(w);
            }
          : null}
        testid="chase-new-year"
      />

      <!-- 右端の縦の列。**観る画面と同じ並び** (上から閉じる・切り抜き・コメントの一覧。観る画面はその下に削除) -->
      <ControlBar side shown={controls.shown || eewActive()}>
        <CloseLink />
        <!-- 緊急地震速報の「元に戻す」と「警報を閉じる」(文を出している間だけ) -->
        <EewButtons undo={eew.undo} prefix="chase" />
        <ControlButton
          icon={shooter.saved ? CHECK : CAMERA}
          label="この場面を切り抜く"
          testid="chase-shot"
          onclick={snapshot}
        />
        <!-- 右の列の先頭に「コメントの一覧」を出す・しまう (`jikkyoList`) -->
        {#if jikkyoList.can}
          <ControlButton
            icon={JIKKYO}
            label="コメントの一覧"
            on={jikkyoList.on}
            testid="chase-jikkyo-list"
            onclick={jikkyoList.toggle}
          />
        {/if}
      </ControlBar>

      <ControlBar shown={controls.shown} testid="chase-controls">
        <!-- シークバーは番組の全長。**録れていないところ (右側) へは飛べない** (`seekTo`) -->
        <SeekBar
          value={pos}
          max={total}
          step={1}
          onseek={seekTo}
          bind:scrub
          {loaded}
          paused={player.paused}
        />

        <!-- 並びはライブと同じ (`ControlRow`) -->
        <ControlRow testid="chase-buttons">
          <ControlButton
            icon={player.paused ? PLAY : PAUSE}
            label={player.paused ? "再生" : "一時停止"}
            testid="chase-play"
            onclick={() => player.toggle()}
          />
          <!-- 畳むときは音と速さを ⚙ の先頭に入れる (`Extras`・`StageTail` の `fold`。字幕は ⚙ の「字幕」) -->
          <Extras>
            <SoundButton
              silenced={player.silenced}
              testid="chase-sound"
              onclick={player.toggleMute}
              {volume}
            />
            {#if player.hasCaptions}
              <ControlButton
                icon={CAPTION}
                label={player.captions ? "字幕を消す" : "字幕を出す"}
                on={player.captions}
                testid="chase-caption"
                onclick={() => player.toggleCaptions()}
              />
            {/if}
          </Extras>

          <!--
            いま録れているところへ (ライブの「ライブ」の場所)。録り終わっていたら端は動かず、
            ただの「終わりへ飛ぶ」になるので出さない
          -->
          {#if line !== null && !line.finished}
            <EdgeButton
              active={recorded - pos < 20}
              label="最新"
              onclick={() => seekTo(recorded)}
              testid="chase-edge"
            />
          {/if}

          <!-- 情報の欄は 3 画面共通の二段 (InfoBlock)。上が番組、下が位置 -->
          <InfoBlock
            range={{ start: data.rec.start_at, end: data.rec.end_at }}
            service={data.rec.service_name}
            title={data.rec.name}
            titleTestid="chase-title"
          >
            {#snippet status()}
              <span class="clock num"
                >{clockLabel(pos)} / {clockLabel(recorded)}</span
              ><!-- 赤いのは点だけ (`.rec-dot`)。字まで赤くすると黒い操作バーの上で沈む。
                録画中は「・」で区切らない (区切りの「・」と赤い点が並んで詰まって見える)。点の前を空けて区切りにする -->{#if line !== null && !line.finished}<span
                  class="rec"><span class="rec-dot"></span>録画中</span
                >{:else if line !== null}・録画済み{/if}
            {/snippet}
          </InfoBlock>

          <!-- 速さはいつでも選べる (録れている範囲の中を進むだけ)。canvas に描くとき (互換モード・MPEG-2) は等速だけ -->
          {#if !player.canvas}
            <Extras>
              <SpeedMenu
                testid="chase-speed"
                label="再生の速さ"
                speed={want}
                onselect={setSpeed}
              />
            </Extras>
          {/if}

          <!-- コーデックは選び直すと再生していた位置から再エンコード (ライブと同じ) -->
          <StageTail
            prefix="chase"
            dataSaver={{ on: player.dataSaver, toggle: player.toggleDataSaver }}
            {volume}
            fold={[
              muteRow(SOUND_OFF, player.silenced, player.toggleMute),
              ...(player.canvas
                ? []
                : [
                    speedRow({
                      icon: SPEED,
                      label: "再生の速さ",
                      speed: want,
                      onselect: setSpeed,
                    }),
                  ]),
            ]}
            {background}
            {ambient}
            {pip}
            {fullscreen}
            {stage}
            codec={liveCodec(CODEC, player)}
            audio={liveAudio(AUDIO, player)}
            subtitle={liveSubtitle(CAPTION, player)}
            jikkyo={data.jikkyoAllowed
              ? {
                  on: jikkyoOn.on,
                  toggle: jikkyoOn.toggle,
                  missing: data.jikkyo === null,
                  down: jikkyo.down,
                }
              : undefined}
          />
        </ControlRow>
      </ControlBar>

      {#if player.state !== "playing"}
        <!-- 見た目の決まりはライブと共通 (`PlayerVeil`)。前のフレームを貼っている間は塗り潰さない -->
        <PlayerVeil
          holding={player.holding}
          busy={player.state === "connecting"}
          resuming={player.resuming}
          error={player.state === "error" ? player.message : ""}
          testid="chase-status"
        >
          {#snippet actions()}
            <button
              type="button"
              class="small"
              onclick={() =>
                video !== null &&
                void player.openChase(video, data.rec.id, pos)}
            >
              再試行
            </button>
          {/snippet}
        </PlayerVeil>
      {/if}
    {/snippet}

    <!-- 映像の上の通知は舞台の列に積む (`PlayerStage` の `notes`)。いくつ出ても重ならない -->
    {#snippet notes()}
      <!-- 緊急地震速報の文。列の先頭 -->
      <EewNote />
      {#if next === "link"}
        <!--
          エンコードが終わったのに自動で移らないとき (`chaseNext`)。この先はみな観る画面の話なのでこれだけを出す。
          StageNote は押せないので、ここだけ押せる形で置く (見た目は同じ)
        -->
        <span class="encoded" data-testid="chase-encoded">
          <a
            class="stage-note to-watch"
            href={resolve(`watch/${data.rec.id}`)}
            onclick={(event) => {
              if (!plainPress(event)) return;
              event.preventDefault();
              void leave(false);
            }}
            data-testid="chase-to-watch"
          >
            エンコードが終わりました。続きは観る画面で再生できます
          </a>
        </span>
      {:else}
        {#if player.chaseEnded}
          <!-- 録れているところまで観た。録画が終わっていれば、この先はもう来ない -->
          <StageNote>録画済みのところまで観ました</StageNote>
        {/if}
        {#if player.warning}
          <!-- 指定したとおりにできなかったときの断り書き (ライブと同じ。GPU でエンコードできずソフトウェアに切り替えた、など) -->
          <StageNote testid="chase-warning">{player.warning}</StageNote>
        {/if}
        <VolumeNote {volume} testid="chase-volume-note" />
      {/if}
    {/snippet}
  </PlayerStage>

  <!-- 右は番組の中身。枠は観る画面と同じ部品 (FactsAside)、中身も同じ (ProgramFacts) -->
  {#snippet aside()}
    <FactsAside testid="chase-facts">
      {#snippet top()}
        <!-- 実況のコメントの一覧は、出している間だけ列の先頭に (観る画面と同じ) -->
        {#if jikkyoList.shown}
          <JikkyoList
            feed={jikkyo}
            air={airTime}
            place={placeAir}
            seek={seekTo}
            edge={recordedAir}
          />
        {/if}
      {/snippet}
      <ProgramFacts program={detail.current ?? facts} />
    </FactsAside>
  {/snippet}
</PlayerLayout>

<Toasts
  {notices}
  ondismiss={(key) => {
    shooter.dismiss(key);
    pip.dismiss(key);
  }}
/>

<!-- 運転中の注意 (互換モードで初めて再生する前に 1 回)。押すまで再生を始めない -->
<DriveNotice open={drive.open} onaccept={drive.accept} />

<style>
  .rec {
    display: inline-flex;
    align-items: baseline;
    gap: 0.375rem;
    margin-inline-start: var(--dp-space-3);
  }
  /* 録画中の点 (`app.css` の `.rec-dot`。ゆっくり脈打つ) を字の真ん中に */
  .rec .rec-dot {
    align-self: center;
  }
  /* 通知の列は押せない (`PlayerStage`)。この通知だけ押せるように戻す */
  .encoded {
    display: flex;
    pointer-events: auto;
  }
  .to-watch {
    color: var(--dp-on-video);
    text-decoration: underline;
    text-decoration-color: var(--dp-on-video-muted);
    text-underline-offset: 2px;
  }
  .to-watch:hover {
    background: var(--dp-on-video-hover);
  }
</style>
