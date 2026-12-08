/**
 * **緊急地震速報の文と状態を、画面の外に持つ** (決め方は `eew.ts`)。映像を出している 3 画面 (ライブ・追っかけ・観る画面) が
 * `api/events` の `eew` をここへ渡し (`eewScreen`)、映像の上の文 (`EewNote`) と右端の列のボタン (`EewButtons`) がここを読む。
 *
 * **`sessionStorage` にも置く。** 追っかけ・録画からライブへ移る (`goto`) と、ライブの画面でページを読み直して局を開くとき
 * (`location.assign`) に、文・切り替え済み・「警報を閉じる」を押した `tag` が消えないように。タブごとに持つ
 */
import { goto } from "$app/navigation";
import { resolve } from "$app/paths";

import {
  type Alerts,
  type Back,
  type Held,
  readNotice,
  shownAlerts,
  step,
} from "./eew";
import { playAlert } from "./sound";

const KEY = "denpa-eew";

function load(): Alerts {
  if (typeof sessionStorage === "undefined") return {};
  try {
    const raw = sessionStorage.getItem(KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (typeof value !== "object" || value === null) return {};
    // 形の違う項目 (前のバージョンが置いたものなど) は捨てる
    return Object.fromEntries(
      Object.entries(value).filter(
        ([, held]: [string, unknown]) =>
          typeof held === "object" &&
          held !== null &&
          typeof (held as Held).received === "number" &&
          ((held as Held).state === "warning" ||
            (held as Held).state === "cancelled"),
      ),
    ) as Alerts;
  } catch {
    return {};
  }
}

function save(next: Alerts): void {
  alerts = next;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 置けなくても、このページの間は持っている
  }
}

let alerts = $state<Alerts>(load());
/** 自動で消す時刻を跨ぐための時計 (出している間だけ進める。`shown`) */
let clock = $state(Date.now());
/** 音を鳴らし終えるのを待って、まだ切り替えていない `tag`。その間は「元に戻す」を出さない */
let waiting = $state<string[]>([]);

/** 出している文 (閉じていない・10 分たっていない)。受けた順 */
export function eewShown() {
  return shownAlerts(alerts, clock);
}

/** 出している文があるか。右端の列を、触らなくても出し続ける */
export function eewActive(): boolean {
  return eewShown().length > 0;
}

/** 「元に戻す」を出す `tag` (この画面で切り替え、まだ戻していないもののうち新しいもの) */
export function eewUndoable(): string | null {
  const found = eewShown().findLast(
    ([tag, held]) =>
      held.tuned &&
      !held.settled &&
      held.back !== null &&
      !waiting.includes(tag),
  );
  return found?.[0] ?? null;
}

/** 「警報を閉じる」。出している文を全部しまう。閉じた `tag` ではもう切り替えない */
export function closeEew(): void {
  const next = { ...alerts };
  for (const [tag] of eewShown())
    next[tag] = { ...next[tag]!, closed: true, settled: true };
  save(next);
}

/** 「元に戻す」を押した。戻す先を返し、この `tag` ではもう切り替えない (文は出したまま) */
function settle(tag: string): Back | null {
  const held = alerts[tag];
  if (held === undefined || held.back === null) return null;
  save({ ...alerts, [tag]: { ...held, settled: true } });
  return held.back;
}

/** 画面ごとの動き */
export interface EewScreen {
  /** ライブでいま観ている局 (`services.id`)。追っかけ・観る画面では null */
  watching: () => number | null;
  /** 切り替える前に観ていたもの (「元に戻す」で戻る先) */
  here: () => Back | null;
  /** 局を切り替える。ライブの画面は選局し、追っかけ・観る画面はライブへ移る */
  tune: (serviceId: number) => void;
  /** ライブの局へ戻す。ライブの画面は選局で戻す (同じページへの `goto` では局が替わらない)。無ければ `live?service=` へ移る */
  backTo?: (serviceId: number) => void;
}

/**
 * 3 画面が `liveUpdates` の `eew` に渡すもの。届いたら文を出し、要れば音を鳴らし終えてから切り替える。
 * 鳴らすのはプレイヤーの AudioContext (`playAlert`)。変換しない MPEG-2 の経路は選局で、`goto` はページごと AudioContext を
 * 閉じるので、音を途中で切らないよう待つ (長くても 1.5 秒)
 */
export function eewScreen(screen: EewScreen) {
  /** 画面を離れたら、待っている切り替えをしない */
  let alive = true;
  $effect(() => {
    // ほかの画面にいる間に 10 分たったものを出さないよう、開いたときに時計を合わせる
    const now = Date.now();
    clock = now;
    // 出している間だけ時計を進め、10 分たったものを消す
    if (shownAlerts(alerts, now).length === 0) return;
    const timer = setInterval(() => {
      clock = Date.now();
      if (shownAlerts(alerts, clock).length === 0) clearInterval(timer);
    }, 15_000);
    return () => clearInterval(timer);
  });
  $effect(() => () => {
    alive = false;
  });

  function receive(payload: unknown): void {
    const notice = readNotice(payload);
    if (notice === null) return;
    const now = Date.now();
    clock = now;
    const result = step(alerts, notice, {
      now,
      hidden: document.hidden,
      watching: screen.watching(),
    });
    save(result.alerts);
    const sounding = result.sound
      ? playAlert(document.hidden)
      : Promise.resolve(false);
    const target = result.tune;
    if (target === null) return;
    const tag = notice.tag;
    const nhk = notice.nhk;
    waiting = [...waiting, tag];
    void sounding.then(() => {
      waiting = waiting.filter((t) => t !== tag);
      const held = alerts[tag];
      if (held === undefined || held.settled) return;
      // 鳴っている間に取消を受けたか、画面を離れたか、タブを裏へ回したか、手で NHK総合を選んでいれば切り替えない。
      // 切り替えなかったので「元に戻す」も出さない
      const watching = screen.watching();
      if (
        !alive ||
        held.state !== "warning" ||
        document.hidden ||
        (watching !== null && nhk.includes(watching))
      ) {
        save({ ...alerts, [tag]: { ...held, tuned: false, back: null } });
        return;
      }
      // 戻る先は切り替える直前に取る (鳴っている間に手で局を替えたら、替えた先へ戻す)
      save({ ...alerts, [tag]: { ...held, back: screen.here() } });
      screen.tune(target);
    });
  }

  /** 「元に戻す」。前の局・前の録画の位置へ戻る */
  function undo(): void {
    const tag = eewUndoable();
    if (tag === null) return;
    const back = settle(tag);
    if (back === null) return;
    if ("path" in back) {
      void goto(resolve(back.path));
      return;
    }
    if (screen.backTo !== undefined) {
      screen.backTo(back.service);
      return;
    }
    void goto(resolve(`live?service=${back.service}`));
  }

  return { receive, undo };
}
