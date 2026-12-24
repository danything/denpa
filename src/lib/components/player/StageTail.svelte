<script lang="ts">
  import { onMount } from "svelte";
  import { MediaQuery } from "svelte/reactivity";

  import {
    canvasVideo,
    chooseCanvas,
    seeDriveNotice,
  } from "#lib/canvas-video.js";

  import DriveNotice from "../DriveNotice.svelte";
  import type { Ambient } from "./ambient.svelte.js";
  import type { Background } from "./background.svelte.js";
  import ControlButton from "./ControlButton.svelte";
  import { DATA_SAVER_NOTE } from "./data-saver";
  import Extras from "./Extras.svelte";
  import type { StageFullscreen } from "./fullscreen.svelte.js";
  import {
    AMBIENT,
    BACKGROUND,
    COMPAT,
    CUT,
    DATA,
    EXPAND,
    JIKKYO,
    PIP,
    SAVER,
    SHRINK,
  } from "./icons";
  import type { Pip } from "./pip.svelte.js";
  import type { SettingChoice, SettingRow, SettingToggle } from "./settings";
  import SettingsMenu from "./SettingsMenu.svelte";
  import { POINTER } from "./SoundButton.svelte";
  import type { Volume } from "./volume.svelte.js";

  /**
   * 操作バーの右端 (3 画面で同じ)。再生の設定 (⚙ `SettingsMenu`。並びと中身は docs/player.md)・小窓 (出せる端末だけ)・
   * 全画面。畳むとき (`stage.fold`。狭い枠か、一段に収まらないとき) は毎回は使わないものを ⚙ の先頭に入れる (`fold`。小窓もここで足す)。
   * 互換モードは切り替えたらページを読み直す。`<video>` か canvas かはプレイヤーを組むときに決まる
   */
  interface Props {
    /** testid の接頭辞 (`watch` / `chase` / `live`) */
    prefix: string;
    background: Background;
    /**
     * データセーバー (3 画面で同じ 1 つ。端末ごと。`data-saver.ts`)。持つのはプレイヤーの核 (`player/core.svelte.ts`・`core-recording.svelte.ts`)。
     * オンの間は行に「(360p まで)」と添える
     */
    dataSaver: { on: boolean; toggle: () => void };
    /** 音量 (`volume.svelte.ts`)。音のボタンがつまみを出せないときだけ、⚙ の上の並びにつまみを置く */
    volume: Volume;
    ambient: Ambient;
    pip: Pip;
    fullscreen: StageFullscreen;
    /** 舞台 (`PlayerStage`) が渡す畳み方 */
    stage: { fold: boolean };
    /**
     * 操作バーから畳むもの (`settings.ts` の `SettingRow`)。操作バーと同じ順に。畳まないときは使わない。
     * 小窓はここで足す
     */
    fold?: SettingRow[];
    /** コーデック (`settings.ts` の `liveCodecs` / `recordingCodecs`)。選べないときは省く */
    codec?: SettingChoice | undefined;
    /** 音声 (`settings.ts` の `audioTracks`)。選べるものが 2 つ以上あるときだけ */
    audio?: SettingChoice | undefined;
    /** CM スキップ (観る画面で、CM の入った録画だけ) */
    cm?: { on: boolean; toggle: () => void } | undefined;
    /**
     * データ放送 (観る画面で、取り出してある録画だけ)。**映像の上の列には置かない**。右端の列は
     * 全画面のタブレットで閉じる・切り抜き・コメントの一覧・削除に使う (`ControlBar`)
     */
    data?:
      | {
          on: boolean;
          toggle: () => void;
          /**
           * データ放送を自動で受信するか (ライブと観る画面で同じ 1 つ。端末ごと。`data-receive.ts`)。
           * 行の長押し・右クリック・Shift+D で切り替え (`toggleAuto`)、オンの間は行に「(自動で受信)」と添える
           */
          auto: boolean;
          toggleAuto: () => void;
        }
      | undefined;
    /** 字幕 (`settings.ts` の `subtitles`)。字幕を持っているときだけ */
    subtitle?: SettingChoice | undefined;
    /**
     * 実況のコメント (3 画面で同じ。端末ごと。`#lib/jikkyo/switch.svelte.ts`)。世帯の設定 (連携の「実況」) がオンのときだけ渡す。
     * 実況の無い局・録画は `missing` で押せなくし、読めないときは `down` で「(いまは読めません)」を、
     * コメントが 1 件も無い録画は `none` で「(この録画にはありません)」を添える (押せるまま)
     */
    jikkyo?:
      | {
          on: boolean;
          toggle: () => void;
          missing: boolean;
          down: boolean;
          none?: boolean;
        }
      | undefined;
  }
  let {
    prefix,
    background,
    dataSaver,
    volume,
    ambient,
    pip,
    fullscreen,
    stage,
    codec,
    audio,
    cm,
    data,
    subtitle,
    jikkyo,
    fold = [],
  }: Props = $props();

  /** 畳むときに ⚙ の先頭に入れるもの。小窓は出せる端末だけ */
  const head = $derived<SettingRow[]>(
    stage.fold
      ? [
          ...fold,
          ...(pip.available
            ? [
                {
                  kind: "toggle" as const,
                  id: "pip-mode",
                  label: "小窓",
                  icon: PIP,
                  on: pip.active,
                  toggle: () => pip.toggle(),
                },
              ]
            : []),
        ]
      : [],
  );

  /**
   * ⚙ に音量のつまみを置くか。**つまみは画面に 1 つだけ**。マウスの端末では音のボタンに乗せると浮かぶので
   * (`SoundButton`) ⚙ には置かない。置くのは指の端末 (浮かばない) と、畳んで音のボタンごと ⚙ に入ったときだけ。
   * 音量を変えられない端末 (iPhone・iPad。3 画面とも。`volume.svelte.ts` の `fixed`) では置かない
   */
  const pointer = new MediaQuery(POINTER);
  const showVolume = $derived(
    !volume.fixed && (stage.fold || !pointer.current),
  );

  /** 互換モードか。端末で決まるので、開いてから読む */
  let compat = $state(false);
  /** 入れようとしている (運転中の注意を出している) */
  let confirming = $state(false);
  onMount(() => {
    compat = canvasVideo();
  });

  /** 入れるときは運転中の注意を先に出す。切るのはその場で。どちらも読み直して組み直す */
  function setCompat(on: boolean): void {
    if (on) {
      confirming = true;
      return;
    }
    chooseCanvas(false);
    location.reload();
  }

  function acceptCompat(): void {
    seeDriveNotice();
    chooseCanvas(true);
    confirming = false;
    location.reload();
  }

  const toggles = $derived<SettingToggle[]>([
    ...(cm === undefined
      ? []
      : [
          {
            id: "skip-cm",
            label: "CM スキップ",
            icon: CUT,
            on: cm.on,
            toggle: cm.toggle,
          },
        ]),
    // 出すとリモコンが右の列に出るので、メニューは閉じる
    ...(data === undefined
      ? []
      : [
          {
            id: "data",
            label: "データ放送",
            icon: DATA,
            on: data.on,
            toggle: data.toggle,
            closes: true,
            note: data.auto ? "自動で受信" : undefined,
            hold: data.toggleAuto,
          },
        ]),
    ...(jikkyo === undefined
      ? []
      : [
          {
            id: "jikkyo",
            label: "実況",
            icon: JIKKYO,
            on: jikkyo.on && !jikkyo.missing,
            toggle: jikkyo.toggle,
            disabled: jikkyo.missing,
            note: jikkyo.missing
              ? "この局にはありません"
              : jikkyo.on && jikkyo.down
                ? "いまは読めません"
                : jikkyo.on && jikkyo.none === true
                  ? "この録画にはありません"
                  : undefined,
          },
        ]),
    {
      id: "ambient",
      label: "アンビエントモード",
      icon: AMBIENT,
      on: ambient.on,
      toggle: () => ambient.toggle(),
    },
    {
      id: "background",
      label: "バックグラウンド再生",
      icon: BACKGROUND,
      on: background.on,
      toggle: () => background.toggle(),
    },
    {
      id: "data-saver",
      label: "データセーバー",
      icon: SAVER,
      on: dataSaver.on,
      toggle: dataSaver.toggle,
      note: dataSaver.on ? DATA_SAVER_NOTE : undefined,
    },
    {
      id: "compat",
      label: "互換モード",
      icon: COMPAT,
      on: compat || confirming,
      toggle: () => setCompat(!compat),
      // 運転中の注意を出すので、メニューは閉じる
      closes: true,
    },
  ]);
  const choices = $derived(
    [subtitle, audio, codec].filter((item) => item !== undefined),
  );
</script>

<SettingsMenu
  {prefix}
  {head}
  {toggles}
  {choices}
  volume={showVolume ? volume : undefined}
/>
<!-- 出すときだけ置く。3 画面とも再生の前に出す注意を自分でも持っているので、いつも置くと 2 つになる -->
{#if confirming}
  <DriveNotice
    open
    onaccept={acceptCompat}
    oncancel={() => (confirming = false)}
  />
{/if}

{#if pip.available}
  <Extras>
    <ControlButton
      icon={PIP}
      label={pip.active ? "小窓をやめる" : "小窓で観る"}
      on={pip.active}
      testid="{prefix}-pip"
      onclick={() => pip.toggle()}
    />
  </Extras>
{/if}

<ControlButton
  icon={fullscreen.active ? SHRINK : EXPAND}
  label={fullscreen.active ? "全画面をやめる" : "全画面"}
  testid="{prefix}-full"
  onclick={fullscreen.toggle}
/>
