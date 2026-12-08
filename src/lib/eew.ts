/**
 * **緊急地震速報の通知 (`api/events` の `eew`) を受けた画面が、何をするかを決める** (純粋な関数。docs/player.md の「緊急地震速報」)。
 *
 * 受けるのは映像を出している画面 (ライブ・追っかけ・観る画面) だけ。持つもの (`Alerts`) は `tag` ごとの文と状態で、
 * 画面の外のストア (`eew-alert.svelte.ts`) が `sessionStorage` に置く。ページを読み直しても、追っかけ・録画からライブへ移っても消えない。
 *
 * - 音を鳴らすのは、文を持っていない `tag` の、`replay` でない警報を受けたときだけ。続報・取消・`replay` では鳴らさない
 * - 切り替えるのは、サーバが `tune` を true にし、この画面でまだその `tag` で切り替えておらず、「警報を閉じる」も「元に戻す」も押しておらず、
 *   見えているタブで、いま観ている局が NHK総合 (`nhk`) でないときだけ
 * - 「警報を閉じる」を押した `tag` は、`replay` でない取消が来たときだけ出し直す
 */

/** 見出し。sonae の `title` は使わない (URL が漏れても見出しは書き換えられない) */
export const EEW_TITLE = "緊急地震速報 (警報) 強い揺れに警戒";
/** 取り消されたときの文 */
export const EEW_CANCELLED = "緊急地震速報は取り消されました";
/** 受けてから自動で消すまで (ms)。サーバが `tag` を持つ長さと同じ */
export const EEW_KEEP_MS = 10 * 60_000;

/** サーバから届く `eew` の中身 (docs/api.md の「変化の通知」) */
export interface EewNotice {
  tag: string;
  state: "warning" | "cancelled";
  body: string;
  serviceId: number | null;
  nhk: number[];
  tune: boolean;
  reason: string | null;
  replay: boolean;
  at: string;
}

/** 「元に戻す」で戻る先。ライブの局か、追っかけ・観る画面のパス (`watch/12`。`resolve` に渡す) */
export type Back =
  { service: number } | { path: `watch/${number}` | `chase/${number}` };

/** `tag` ごとに持つもの */
export interface Held {
  state: "warning" | "cancelled";
  body: string;
  /** 気象庁の発表の時刻 (sonae の `timestamp` のまま) */
  at: string;
  /** 切り替えなかった理由 (サーバの `reason`) */
  reason: string | null;
  /** 繋がったときに送り直された文 (`replay`) だけを持っている。発表の時刻を添えて出す */
  replayed: boolean;
  /** この画面がこの `tag` で切り替えた */
  tuned: boolean;
  /** 「警報を閉じる」を押した */
  closed: boolean;
  /** 「警報を閉じる」か「元に戻す」を押した。この `tag` ではもう切り替えない */
  settled: boolean;
  /** 「元に戻す」で戻る先。切り替えた画面だけが持つ */
  back: Back | null;
  /** 受けた時刻 (端末の時計の UNIX ms)。`EEW_KEEP_MS` たったら捨てる */
  received: number;
}

export type Alerts = Record<string, Held>;

/** 受けたときの画面の様子 */
export interface Scene {
  now: number;
  /** 見えていないタブか (`document.hidden`) */
  hidden: boolean;
  /** ライブでいま観ている局 (`services.id`)。追っかけ・観る画面では null */
  watching: number | null;
}

/** 受けた結果。`tune` は切り替える先の局 (切り替えないなら null) */
export interface Step {
  alerts: Alerts;
  sound: boolean;
  tune: number | null;
}

/** 届いた中身を読む。形式に合わなければ null (読み捨てる) */
export function readNotice(payload: unknown): EewNotice | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value = payload as Record<string, unknown>;
  const { tag, state, body, serviceId, nhk, tune, reason, replay, at } = value;
  if (typeof tag !== "string" || tag === "") return null;
  if (state !== "warning" && state !== "cancelled") return null;
  if (typeof body !== "string" || typeof at !== "string") return null;
  if (serviceId !== null && typeof serviceId !== "number") return null;
  if (!Array.isArray(nhk) || !nhk.every((id) => typeof id === "number"))
    return null;
  if (typeof tune !== "boolean" || typeof replay !== "boolean") return null;
  if (reason !== null && typeof reason !== "string") return null;
  return { tag, state, body, serviceId, nhk, tune, reason, replay, at };
}

/** 受けてから `EEW_KEEP_MS` たったものを捨てる */
export function prune(alerts: Alerts, now: number): Alerts {
  return Object.fromEntries(
    Object.entries(alerts).filter(
      ([, held]) => now - held.received < EEW_KEEP_MS,
    ),
  );
}

/**
 * **通知を受けて、持つものと、鳴らすか・切り替えるかを決める。** 切り替えるときは、その `tag` を切り替え済みにしておく
 * (戻る先 `back` は呼ぶ側が入れる。いま観ているものは画面から引く)
 */
export function step(alerts: Alerts, notice: EewNotice, scene: Scene): Step {
  const kept = prune(alerts, scene.now);
  const held = kept[notice.tag];
  const none = (next: Alerts = kept): Step => ({
    alerts: next,
    sound: false,
    tune: null,
  });
  const put = (next: Held): Alerts => ({ ...kept, [notice.tag]: next });
  const fresh: Held = {
    state: notice.state,
    body: notice.body,
    at: notice.at,
    reason: notice.reason,
    replayed: notice.replay,
    tuned: false,
    closed: false,
    settled: false,
    back: null,
    received: scene.now,
  };

  if (notice.replay) {
    // 閉じた `tag` は出さない。持っている文は、手元が警報で届いたのが取消のときだけ替える
    if (held?.closed) return none();
    if (held === undefined) {
      // 消す時刻は発表から数える (サーバも受けてから 10 分持つので、受けた時刻から数えると最長 20 分出る)
      const announced = Date.parse(notice.at);
      const received = Number.isFinite(announced)
        ? Math.min(announced, scene.now)
        : scene.now;
      return none(put({ ...fresh, reason: null, received }));
    }
    if (held.state === "warning" && notice.state === "cancelled")
      return none(put({ ...held, state: "cancelled", body: notice.body }));
    return none();
  }

  if (notice.state === "cancelled") {
    // 閉じたあとでも、取消は出し直す。局は戻さない
    if (held === undefined) return none(put(fresh));
    return none(
      put({
        ...held,
        state: "cancelled",
        body: notice.body,
        at: notice.at,
        closed: false,
        replayed: false,
      }),
    );
  }

  // 閉じた `tag` の続報は出し直さない。取り消された `tag` の警報 (再起動したサーバから) も出さない
  if (held?.closed || held?.state === "cancelled") return none();
  const tune =
    notice.tune &&
    notice.serviceId !== null &&
    !held?.tuned &&
    !held?.settled &&
    !scene.hidden &&
    !(scene.watching !== null && notice.nhk.includes(scene.watching))
      ? notice.serviceId
      : null;
  const next: Held = {
    ...(held ?? fresh),
    state: "warning",
    body: notice.body,
    at: notice.at,
    reason: notice.reason,
    replayed: false,
    tuned: held?.tuned === true || tune !== null,
  };
  return { alerts: put(next), sound: held === undefined, tune };
}

/** 文の下に添える、切り替えなかった理由。`repeat` と `unmatched` には何も添えない */
export function reasonLine(reason: string | null): string | null {
  if (reason === "no-service")
    return "NHK総合を受信できないため、局を切り替えませんでした";
  if (reason === "stale")
    return "発表から時間がたっているため、局を切り替えませんでした";
  return null;
}

/** 出している (閉じていない) ものを、受けた順に */
export function shownAlerts(alerts: Alerts, now: number): [string, Held][] {
  return Object.entries(prune(alerts, now))
    .filter(([, held]) => !held.closed)
    .sort(([, a], [, b]) => a.received - b.received);
}
