import type { CaptionLanguage } from "@danything/arib/caption-text";

import { autoValue, type Step } from "#lib/adapt.js";
import {
  type BroadcastCodec,
  formatLabel,
  type LiveChoice,
  type LiveFormat,
} from "#lib/live-choice.js";
import { LIVE_CODECS, type LiveCodec } from "#lib/live.js";
import { SPEEDS } from "#lib/ts/pacing.js";

import type { IconShape } from "./icons";

/**
 * 再生の設定 (⚙ `SettingsMenu`) に並べるもの。**3 画面 (ライブ・追っかけ・観る画面) で同じ形。**
 *
 * - 選ぶもの (`SettingChoice`) … 行にいまの値を出し、押すと選択肢の並びに入る (字幕・音声・コーデック)
 * - 切り替え (`SettingToggle`) … 行を押すとその場でオン/オフ (CM スキップ・データ放送・実況・
 *   アンビエントモード・バックグラウンド再生・データセーバー・互換モード。並べるのは `StageTail`)
 *
 * 何を覚えるか (端末ごと) は各画面と `ambient.svelte.ts`・`background.svelte.ts` が持つ。ここは並べ方だけ
 */
interface SettingOption {
  key: string | number;
  label: string;
  /** いま選ばれているか (`aria-checked`) */
  active: boolean;
  /** 並べるが押せない (互換モードでこの端末が描けない形式) */
  disabled?: boolean;
}

export interface SettingChoice {
  /** testid の後ろ (`{prefix}-{id}`、選択肢は `{prefix}-{id}-option`) と、選択肢の `data-{id}` */
  id: string;
  label: string;
  icon: IconShape;
  /** 行に出すいまの値。注記 (再生できません) は付けない */
  value: string;
  options: SettingOption[];
  pick: (key: string | number) => void;
}

export interface SettingToggle {
  id: string;
  label: string;
  icon: IconShape;
  on: boolean;
  toggle: () => void;
  /**
   * 押したらメニューを閉じる (既定は閉じない)。押したあとにダイアログを出すもの (互換モードの運転中の注意)。開いたままだと、
   * ダイアログのボタンを押した 1 回目がメニューの外を押したことになって、閉じるだけで終わる
   */
  closes?: boolean;
  /** 名前の後ろに添える注記 (「この局にはありません」など。括弧は付けて出す) */
  note?: string | undefined;
  /** 並べるが押せない */
  disabled?: boolean;
  /**
   * 長押し (タッチ)・右クリック・Shift+D でする別の操作 (`hold.ts`)。観る画面の「データ放送」の行の、自動で受信するかの切り替え
   */
  hold?: (() => void) | undefined;
}

/** 押せない形式に添える注記 (docs/writing.md「同じ操作・状態の文言」) */
function unplayable(label: string, disabled: boolean): string {
  return disabled ? `${label} (再生できません)` : label;
}

const MPEG2 = "mpeg2";
const AUTO = "auto";

/**
 * ライブと追っかけのコーデック。並びは **自動 → エンコードするもの 1 つ → MPEG-2** (観る画面の `ts/playback.ts` の `MENU_ORDER` と同じ順)。押すと再エンコードに
 * なるので映像が一瞬止まるが、前の映像を貼ったまま差し替わる。自動の行の値には、いま決まっている形式を添える (「自動 (MPEG-2)」)。
 * 回線に合わせて段を下げていれば高さも添える (「自動 (H.264 540p)」「自動 (音声だけ)」)。
 *
 * 末尾に **MPEG-2** が並ぶ (ライブも追っかけも)。エンコードせずに放送そのままを
 * この端末でデコードする経路 (docs/stream.md#放送そのままmpeg-2を送る)。4K の局 (`broadcast` が `hevc`) では同じ場所が **H.265** で、
 * 放送の HEVC をエンコードせずに詰め替えたもの (docs/stream.md「4K の局のライブ」)。
 * **エンコードするものは `shown` の 1 つだけ並べる** (サーバがその場でエンコードできて、端末で再生できる先頭。`#lib/live-choice.ts` の `shownCodec`)。
 * ほかは自動が選んだときに値に出す。`unavailable` に挙げた形式は、並べるが押せない (`player/core.svelte.ts` の `unavailable`)
 */
export function liveCodecs(opts: {
  icon: IconShape;
  /** メニューで選んでいるもの */
  choice: LiveChoice;
  /** 並べる、エンコードするもの (`player/core.svelte.ts` の `menuCodec`)。null なら並べない */
  shown: LiveCodec | null;
  /** いま決まっている形式 (自動の行の値に添える) */
  format: LiveFormat;
  /** 回線に合わせて下げた段 (`player/core.svelte.ts` の `step`)。自動の行の値に高さを添える (「自動 (H.264 540p)」)。省くと 0 */
  step?: Step;
  /** いまの局の放送のコーデック。省くと MPEG-2 */
  broadcast?: BroadcastCodec;
  unavailable: LiveCodec[];
  onselect: (choice: LiveChoice) => void;
}): SettingChoice {
  const broadcast = opts.broadcast ?? "mpeg2";
  const codecs = LIVE_CODECS.filter((c) => c.id === opts.shown);
  return {
    id: "codec",
    label: "コーデック",
    icon: opts.icon,
    value:
      opts.choice === "auto"
        ? autoValue(opts.step ?? 0, formatLabel(opts.format))
        : formatLabel(opts.choice, broadcast),
    options: [
      { key: AUTO, label: "自動", active: opts.choice === "auto" },
      ...codecs.map((c) => {
        const off = opts.unavailable.includes(c.id);
        return {
          key: c.id as string,
          label: unplayable(c.label, off),
          active: c.id === opts.choice,
          disabled: off,
        };
      }),
      {
        key: MPEG2,
        label: formatLabel("raw", broadcast),
        active: opts.choice === "raw",
      },
    ],
    pick: (key) => {
      if (key === MPEG2) opts.onselect("raw");
      else if (key === AUTO) opts.onselect("auto");
      else opts.onselect(key as LiveChoice);
    },
  };
}

/**
 * 観る画面のコーデック。録画ごとに観られるものが違い、「自動」も並ぶので、並びは渡されたまま
 * (`ts/playback.ts` の `codecChoices`)。`disabled` は互換モードでこの端末が描けない形式 (`canvasChoices`)。
 * 「自動」を選んでいる間の行の値は `auto` (段を下げていれば「自動 (H.264 540p)」。選択肢の名前は「自動」のまま)
 */
export function recordingCodecs(opts: {
  icon: IconShape;
  choices: { key: string; label: string; disabled?: boolean }[];
  selected: string;
  auto: string;
  onpick: (key: string) => void;
}): SettingChoice {
  return {
    id: "codec",
    label: "コーデック",
    icon: opts.icon,
    value:
      opts.selected === "auto"
        ? opts.auto
        : ((
            opts.choices.find((c) => c.key === opts.selected) ?? opts.choices[0]
          )?.label ?? ""),
    options: opts.choices.map((c) => ({
      key: c.key,
      label: unplayable(c.label, c.disabled === true),
      active: c.key === opts.selected,
      disabled: c.disabled === true,
    })),
    pick: (key) => opts.onpick(String(key)),
  };
}

/**
 * 音声 (主音声・副音声・解説など)。二カ国語も多重音声も、見ている人には「音声を選ぶ」1 つの操作。
 * 選べるものが 2 つ以上あるときだけ渡す。何が「選べるもの」かは画面ごとに違う
 * (ライブは再エンコードで切り替え、録画はコンテナの中から選ぶ)
 */
export function audioTracks<T extends string | number>(opts: {
  icon: IconShape;
  items: { key: T; label: string; active: boolean }[];
  onselect: (key: T) => void;
}): SettingChoice {
  return {
    id: "audio",
    label: "音声",
    icon: opts.icon,
    value: opts.items.find((item) => item.active)?.label ?? "",
    options: opts.items,
    pick: (key) => opts.onselect(key as T),
  };
}

/**
 * 字幕 (`subtitle`)。**オフと、選べる字幕を 1 つの並びに。** 字幕のストリームが複数ある放送 (`tracks`。たまにある) は
 * ストリームごとに、1 本の中に言語が複数ある放送 (`languages`) は言語ごとに並べる。言語が分かるのは
 * いまデコードしているストリームだけ (ほかのストリームは切り替えるまで分からない) なので、そこだけ言語に開く。
 *
 * 選んだら字幕を出す (`onoff(true)`)。ストリームを替えるのは再エンコード (`ontrack`)、言語を替えるのは
 * 出すものを替えるだけ (`onlanguage`)
 */
export function subtitles(opts: {
  icon: IconShape;
  on: boolean;
  /** 字幕のストリーム (ライブ・追っかけ)。観る画面は 1 本なので省く */
  tracks?: { index: number; label: string }[];
  track?: number;
  languages: CaptionLanguage[];
  language: number;
  onoff: (on: boolean) => void;
  ontrack?: (index: number) => void;
  onlanguage: (index: number) => void;
}): SettingChoice {
  const tracks = opts.tracks ?? [];
  const current = opts.track ?? 0;
  const languages = opts.languages.length > 1 ? opts.languages : [];
  const options: SettingOption[] = [
    { key: "off", label: "オフ", active: !opts.on },
  ];
  const one = (key: string, label: string, active: boolean) =>
    options.push({ key, label, active: opts.on && active });
  if (tracks.length > 1) {
    for (const t of tracks) {
      if (t.index === current && languages.length > 0) {
        for (const l of languages)
          one(
            `${t.index}:${l.index}`,
            `${t.label} ${l.label}`,
            opts.language === l.index,
          );
      } else {
        one(`${t.index}:0`, t.label, t.index === current);
      }
    }
  } else if (languages.length > 0) {
    for (const l of languages)
      one(`${current}:${l.index}`, l.label, opts.language === l.index);
  } else {
    // 選ぶものが無い (言語が 1 つだけ・まだ分からない)。出すか消すかだけ
    const only = opts.languages[0];
    one(
      `${current}:0`,
      only !== undefined && only.code !== "" ? only.label : "オン",
      true,
    );
  }
  const chosen = options.find((o) => o.active && o.key !== "off");
  return {
    id: "subtitle",
    label: "字幕",
    icon: opts.icon,
    value: opts.on ? (chosen?.label ?? "オン") : "オフ",
    options,
    pick: (key) => {
      if (key === "off") return opts.onoff(false);
      const [track = current, language = 0] = String(key)
        .split(":")
        .map(Number);
      opts.onoff(true);
      if (track !== current) opts.ontrack?.(track);
      else if (language > 0) opts.onlanguage(language);
    },
  };
}

/** 押すだけの行 (Hybridcast を別のタブで開く、など)。押したらメニューは閉じる */
export interface SettingAction {
  id: string;
  label: string;
  icon: IconShape;
  run: () => void;
}

/**
 * **操作バーから畳んだもの** (`StageTail` の `fold`。狭い枠か、一段に収まらないとき)。⚙ の上の並びの先頭に、ボタン・切り替え・選ぶものを
 * 操作バーと同じ順に並べる (`kind` で見分ける)。畳まないときは操作バーに出ているので並べない
 */
export type SettingRow =
  | ({ kind: "action" } & SettingAction)
  | ({ kind: "toggle" } & SettingToggle)
  | ({ kind: "choice" } & SettingChoice);

/**
 * 速さ (`pace`)。操作バーの速さ (`SpeedMenu`) を畳んだときの行。選択肢も同じ (×1〜×2)。
 * `label` は画面の言葉 (ライブは「追っかけの速さ」、他は「再生の速さ」)
 */
function speeds(opts: {
  icon: IconShape;
  label: string;
  speed: number;
  onselect: (speed: number) => void;
}): SettingChoice {
  return {
    id: "pace",
    label: opts.label,
    icon: opts.icon,
    value: `×${opts.speed}`,
    options: SPEEDS.map((value) => ({
      key: value,
      label: `×${value}`,
      active: value === opts.speed,
    })),
    pick: (key) => opts.onselect(Number(key)),
  };
}

/** 畳んだときの消音の行 (3 画面同じ。操作バーの音のボタン) */
export function muteRow(
  icon: IconShape,
  on: boolean,
  toggle: () => void,
): SettingRow {
  return { kind: "toggle", id: "mute", label: "消音", icon, on, toggle };
}

/** 畳んだときの速さの行 (`speeds`) */
export function speedRow(opts: Parameters<typeof speeds>[0]): SettingRow {
  return { kind: "choice", ...speeds(opts) };
}

/** ライブと追っかけ (`player/core.svelte.ts`) の音声と字幕。持っている・選べるときだけ */
interface LiveTracks {
  audios: { id: string; label: string }[];
  audio: string;
  setAudio: (id: string) => void;
  hasCaptions: boolean;
  captions: boolean;
  captionTracks: { index: number; label: string }[];
  captionTrack: number;
  captionLanguages: CaptionLanguage[];
  captionLanguage: number;
  setCaptions: (on: boolean) => void;
  setCaptionTrack: (index: number) => void;
  setCaptionLanguage: (index: number) => void;
}

export function liveAudio(
  icon: IconShape,
  player: LiveTracks,
): SettingChoice | undefined {
  if (player.audios.length < 2) return undefined;
  return audioTracks({
    icon,
    items: player.audios.map((a) => ({
      key: a.id,
      label: a.label,
      active: a.id === player.audio,
    })),
    onselect: (key) => player.setAudio(key),
  });
}

/** ライブと追っかけのコーデック。値は `player/core.svelte.ts` のプレイヤーから読む */
export function liveCodec(
  icon: IconShape,
  player: {
    choice: LiveChoice;
    shown: LiveCodec | null;
    format: LiveFormat;
    step: Step;
    broadcast: BroadcastCodec;
    unavailable: LiveCodec[];
    setChoice: (choice: LiveChoice) => void;
  },
): SettingChoice {
  return liveCodecs({
    icon,
    choice: player.choice,
    shown: player.shown,
    format: player.format,
    step: player.step,
    broadcast: player.broadcast,
    unavailable: player.unavailable,
    onselect: (next) => player.setChoice(next),
  });
}

export function liveSubtitle(
  icon: IconShape,
  player: LiveTracks,
): SettingChoice | undefined {
  if (!player.hasCaptions) return undefined;
  return subtitles({
    icon,
    on: player.captions,
    tracks: player.captionTracks,
    track: player.captionTrack,
    languages: player.captionLanguages,
    language: player.captionLanguage,
    onoff: (on) => player.setCaptions(on),
    ontrack: (index) => player.setCaptionTrack(index),
    onlanguage: (index) => player.setCaptionLanguage(index),
  });
}
