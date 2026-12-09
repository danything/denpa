/**
 * **ログから GitHub の Issue を開く** (設定の「その他」→「ログ」の「Issue にする」)。
 *
 * denpa のサーバからは GitHub に何も送らない。組み立てた URL をその人のブラウザで開くだけで、
 * 開く前に中身 (伏せたあとのもの) を見せて、直したり消したりできるようにする。
 *
 * 開くのは Issue のフォーム (`.github/ISSUE_TEMPLATE/bug_report.yml`) で、欄の `id` をそのまま
 * 問い合わせの名前にすると、その欄が埋まった状態で開く。埋めるのはタイトル・バージョン・環境・ログ。
 * 「何が起きたか」「再現手順」はその人が GitHub で書く。
 * 環境にはサーバの機材 (CPU・GPU) と開いている端末 (`deviceText`) を、ログの欄にはサーバとエージェントのログのほかに、
 * この端末の再生の記録 (`playback-log.ts`) とチューナーの状態・機材の異常を入れる。
 *
 * **URL は 8000 字まで** (`URL_LIMIT`)。長すぎる URL は GitHub やブラウザに断られる。
 * ログは警告とエラーを先に (そのうち再生とチューナーの記録 `LogSource.first` を先に)、それぞれ新しいほうから選び、出すときは古い順に並べ直す。
 * 入りきらなかったぶんは数を書き、全部はコピーかダウンロードしたものを貼ってもらう
 */

import { dateTime, pad, signalText } from "./format";
import type { WakeStatus } from "./server/power";
import type { TunerSignal } from "./server/tuner";

export type LogLevel = "info" | "warn" | "error";

export interface LogLine {
  /** epoch ミリ秒 */
  at: number;
  level: LogLevel;
  text: string;
}

export interface LogSource {
  /** 見出しに出す名前 (「サーバ」「エージェント「<名前>」」) */
  label: string;
  lines: LogLine[];
  /** `level` が本物か。エージェントのログは字から推し量ったものなので、行に `[warn]` を付けない */
  tagged: boolean;
  /** 取得できなかったときの一言。見出しのすぐ下に出す */
  note?: string;
  /**
   * URL に入りきらないとき、ほかの見出しより先に選ぶか (再生の記録とチューナーの状態)。
   * 原因を切り分けるのに要るのに、件数が少なく、サーバの警告に押し出されやすいもの
   */
  first?: boolean;
}

interface IssueFields {
  title: string;
  version: string;
  environment: string;
  logs: string;
}

export const ISSUE_NEW = "https://github.com/danything/denpa/issues/new";
const ISSUE_TEMPLATE = "bug_report.yml";
/** URL 全体の上限。GitHub は 8 KB を超える URL を断る */
export const URL_LIMIT = 8000;
/** 1 行の上限。長い 1 行 (例外の中身を詰めたものなど) が枠を全部使わないように */
const LINE_LIMIT = 400;
/** タイトルと環境の上限 (字数と、URL に入れたときの長さ)。ここを超えるのは貼り間違い */
const TITLE_LIMIT = 256;
const TITLE_ENCODED_LIMIT = 1500;
const ENVIRONMENT_LIMIT = 1500;
const ENVIRONMENT_ENCODED_LIMIT = 3000;

/**
 * URL に入れる形にする。**片割れのサロゲート (切り詰めた絵文字など) があると `encodeURIComponent` は投げる**ので、
 * 先に置き換え文字 (U+FFFD) に直す
 */
const enc = (text: string) => encodeURIComponent(text.toWellFormed());
/** ログの欄の中で 1 行が使う長さ (改行込み) */
const cost = (line: string) => enc(`${line}\n`).length;

/**
 * **エージェントの行の重さを字から推し量る。** エージェントのログ (`GET /denpa/logs`) には重さが無い。
 * 「警告とエラーだけ」と、Issue に入れる順を決めるためだけに使う
 */
export function guessLevel(text: string): LogLevel {
  if (
    /\b(?:fail(?:ed|ure)?|errors?|exception|fatal|crit(?:ical)?)\b|失敗|エラー|例外|誤り|できません|繋がりません|見つかりません|ありません/i.test(
      text,
    )
  )
    return "error";
  if (/\bwarn(?:ing)?\b|警告|注意/i.test(text)) return "warn";
  return "info";
}

/** 端末の時刻で `2026-10-25 12:34:56` */
export function stamp(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 報告に書く 1 行。重さが本物のときだけ `[warn]` `[error]` を付ける */
function formatLine(line: LogLine, tagged: boolean): string {
  const tag = tagged && line.level !== "info" ? ` [${line.level}]` : "";
  return `${stamp(line.at)}${tag} ${line.text}`;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${cut(text, limit - 1)}…`;
}

/** 先頭から `length` 字 (UTF-16) で切る。絵文字などのサロゲートの間に当たったら、その字の前で切る */
export function cut(text: string, length: number): string {
  const code = text.charCodeAt(length - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
}

/** 字数と、URL に入れたときの長さの両方で切る (日本語は 1 字が 9 字になる) */
function clipField(text: string, chars: number, encoded: number): string {
  let out = clip(text, chars);
  while (enc(out).length > encoded) out = clip(out, out.length - 1);
  return out;
}

const header = (label: string, shown: number, total: number) =>
  `--- ${label}のログ (${shown === total ? `${shown} 行` : `${shown} / ${total} 行`}) ---`;

const omittedNote = (count: number) =>
  `(長いので ${count} 行を省きました。全部はコピーかダウンロードしたものにあります)`;

/**
 * **枠 (`budget`。URL に入れたときの字数) に入るだけのログを選ぶ。**
 * 警告とエラーを先に、同じ重さなら先に選ぶ見出し (`first`) を先に、同じなら新しいほうから。出すときは見出しごとに古い順
 */
export function fitLogs(
  sources: readonly LogSource[],
  budget: number,
): { text: string; omitted: number } {
  const all = sources.flatMap((source, at) =>
    source.lines.map((line, index) => ({
      source: at,
      index,
      line,
      text: clip(formatLine(line, source.tagged), LINE_LIMIT),
    })),
  );
  // 見出しと「省きました」の分を先に取っておく (数の桁はいちばん多いときで数える)
  let used = cost(omittedNote(all.length));
  for (const source of sources) {
    used += cost(
      header(source.label, source.lines.length - 1, source.lines.length),
    );
    if (source.note !== undefined) used += cost(source.note);
  }

  /*
   * 選ぶ順: 先に選ぶ見出しの警告とエラー → ほかの警告とエラー → 先に選ぶ見出しのふつうの行 → ほかのふつうの行。
   * 空いているチューナーの行のようなふつうの行に、サーバの警告より先に枠を使わせない
   */
  const rank = (entry: (typeof all)[number]) =>
    (entry.line.level === "info" ? 2 : 0) +
    (sources[entry.source]!.first === true ? 0 : 1);
  const order = [...all].sort(
    (a, b) => rank(a) - rank(b) || b.line.at - a.line.at,
  );
  const chosen = new Set<(typeof all)[number]>();
  for (const entry of order) {
    const size = cost(entry.text);
    if (used + size > budget) continue;
    used += size;
    chosen.add(entry);
  }

  const out: string[] = [];
  sources.forEach((source, at) => {
    const picked = all
      .filter((entry) => entry.source === at && chosen.has(entry))
      .sort((a, b) => a.line.at - b.line.at || a.index - b.index);
    out.push(header(source.label, picked.length, source.lines.length));
    if (source.note !== undefined) out.push(source.note);
    for (const entry of picked) out.push(entry.text);
  });
  const omitted = all.length - chosen.size;
  if (omitted > 0) out.push(omittedNote(omitted));
  return { text: out.join("\n"), omitted };
}

/** 問い合わせの並び。欄の名前は `bug_report.yml` の `id` と同じ */
function query(fields: IssueFields): string {
  return [
    ["template", ISSUE_TEMPLATE],
    ["title", fields.title],
    ["version", fields.version],
    ["environment", fields.environment],
    ["logs", fields.logs],
  ]
    .map(([key, value]) => `${key}=${enc(value ?? "")}`)
    .join("&");
}

/** ログを除いた URL の長さ (`logs=` までの分)。ログの枠を数えるのに使う */
function baseLength(fields: Omit<IssueFields, "logs">): number {
  return `${ISSUE_NEW}?${query({ ...fields, logs: "" })}`.length;
}

/**
 * **最初にログの欄に入れるもの** (確かめる画面に出す)。タイトル・バージョン・環境を除いた残りの枠に入るだけ
 */
export function initialLogs(
  fields: Omit<IssueFields, "logs">,
  sources: readonly LogSource[],
  limit = URL_LIMIT,
): { text: string; omitted: number } {
  return fitLogs(sources, limit - baseLength(fields));
}

/**
 * **開く URL。** 確かめる画面で書き足して上限を超えたら、ログの先頭 (古いほう) から削り、削った数を先頭に書く。
 * タイトルと環境が長すぎるときは、それぞれの上限で切る
 */
export function issueUrl(
  input: IssueFields,
  limit = URL_LIMIT,
): { url: string; dropped: number } {
  const fields = {
    ...input,
    title: clipField(input.title, TITLE_LIMIT, TITLE_ENCODED_LIMIT),
    environment: clipField(
      input.environment,
      ENVIRONMENT_LIMIT,
      ENVIRONMENT_ENCODED_LIMIT,
    ),
  };
  const make = (logs: string) => `${ISSUE_NEW}?${query({ ...fields, logs })}`;
  const whole = make(fields.logs);
  if (whole.length <= limit) return { url: whole, dropped: 0 };

  const lines = fields.logs.split("\n");
  const room = limit - baseLength(fields);
  let size = lines.reduce((sum, line) => sum + cost(line), 0) - 3; // 最後の行に改行は無い
  let dropped = 0;
  const note = (count: number) => `(長いので先頭の ${count} 行を省きました)`;
  while (dropped < lines.length && size + cost(note(dropped + 1)) > room) {
    size -= cost(lines[dropped]!);
    dropped += 1;
  }
  const kept = lines.slice(dropped);
  const logs = [note(dropped), ...kept].join("\n");
  const url = make(logs);
  // 先頭の 1 行も入らない (タイトルが上限まで長いなど) ときは、ログを空にする
  return url.length <= limit
    ? { url, dropped }
    : { url: make(""), dropped: lines.length };
}

/** **コピーとダウンロードに使う全部入りの報告。** ログは全部 (1 行も削らない) */
export function fullReport(
  fields: Omit<IssueFields, "logs">,
  sources: readonly LogSource[],
): string {
  const out = [
    fields.title === "" ? "(タイトル未記入)" : fields.title,
    "",
    `denpa のバージョン: ${fields.version}`,
    `環境: ${fields.environment}`,
  ];
  for (const source of sources) {
    out.push(
      "",
      header(source.label, source.lines.length, source.lines.length),
    );
    if (source.note !== undefined) out.push(source.note);
    for (const line of source.lines) out.push(formatLine(line, source.tagged));
  }
  return `${out.join("\n")}\n`;
}

// ---- 環境 ----

/** エージェント自身のこと (`GET /denpa/about`。agent/Denpa.Agent/About.cs)。読めなかった項目は null */
export interface AgentAbout {
  version: string | null;
  /** `linux` `macos` `windows` */
  os: string | null;
  /** `x64` `arm64` */
  arch: string | null;
  /** OS の説明 (.NET の `RuntimeInformation.OSDescription`) */
  runtime: string | null;
  /** macOS の CCID ドライバ。macOS 以外は null */
  ccidDriver: "apple" | "ifd-ccid" | null;
}

export const CCID_DRIVER: Record<"apple" | "ifd-ccid", string> = {
  apple: "macOS の標準のもの",
  "ifd-ccid": "従来のもの (useIFDCCID)",
};

const OS_NAME: Record<string, string> = {
  android: "Android",
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
};

/**
 * denpa とエージェントのバージョンが同じか。**2 つは揃えて使うもの**。
 * 先頭の `v` は見ない (`v1.2.3` と `1.2.3` は同じ)。どちらも `dev` (main で組んだもの) なら同じとみる
 */
export function sameVersion(a: string, b: string): boolean {
  const bare = (version: string) => version.trim().replace(/^v/, "");
  return bare(a) === bare(b);
}

/** エージェントの動いている OS。サーバの行と同じく `<OS の説明> (<arch>)` */
export function agentSystem(about: AgentAbout): string {
  const os =
    about.runtime ??
    (about.os === null ? null : (OS_NAME[about.os] ?? about.os));
  return `${os ?? "—"}${about.arch === null ? "" : ` (${about.arch})`}`;
}

/** 1 台のエージェントのこと。`about` が届く前は undefined */
export interface AgentEnvironment {
  /** 画面に出す名前 (`agents.name`) */
  name: string;
  about: { about: AgentAbout | null; error: string | null } | undefined;
}

/** 1 台のエージェントの欄。CCID ドライバは macOS のエージェントだけ */
function agentParts(denpaVersion: string, agent: AgentEnvironment): string[] {
  const about = agent.about?.about ?? null;
  let text = "—";
  if (about !== null) {
    const version = about.version ?? "不明";
    const differs =
      about.version !== null && !sameVersion(denpaVersion, about.version);
    text = `${version}${differs ? " (denpa とバージョンが違います)" : ""}・${agentSystem(about)}`;
  } else if (agent.about?.error) {
    text = `— (${agent.about.error})`;
  }
  return [
    `エージェント「${agent.name}」: ${text}`,
    ...(about?.ccidDriver
      ? [`CCID ドライバ「${agent.name}」: ${CCID_DRIVER[about.ccidDriver]}`]
      : []),
  ];
}

/**
 * 「スリープからの復帰」の値。画面 (`Diagnostics.svelte`) と報告で同じ文言にする。
 * 起こせなければ理由を、起こす録画があれば時刻を出す
 */
export function wakeText(wake: WakeStatus): string {
  if (wake.problem !== null)
    return `⚠ 録画の前にスリープから起こせません: ${wake.problem}`;
  if (wake.at !== null) return `${dateTime(wake.at)} に起こします`;
  return "起こす予定はありません";
}

/**
 * 報告の「環境」の欄。画面の「環境」の節と同じ中身を 1 行に。エージェントは 1 台ずつ並べ、1 台も無ければ「—」。
 * スリープからの復帰は、サーバが Windows か Mac のとき (`wake` が null でないとき) だけ入れる。
 * 欄の上限 (`ENVIRONMENT_LIMIT`) を超えると後ろから切れるので、切り分けに効くもの (サーバの機材と端末) を先に、
 * 長い UA を最後に置く
 */
export function environmentText(parts: {
  denpaVersion: string;
  server: string;
  cpu: string;
  gpu: string;
  concurrency: string;
  wake: WakeStatus | null;
  device: string;
  agents: readonly AgentEnvironment[];
  tuners: string;
  card: string;
  browser: string;
}): string {
  return [
    `サーバ: ${parts.server}`,
    `CPU: ${parts.cpu}`,
    `GPU: ${parts.gpu}`,
    `同時に動かす本数: ${parts.concurrency}`,
    ...(parts.wake === null
      ? []
      : [`スリープからの復帰: ${wakeText(parts.wake)}`]),
    `端末: ${parts.device}`,
    ...(parts.agents.length === 0
      ? ["エージェント: —"]
      : parts.agents.flatMap((agent) => agentParts(parts.denpaVersion, agent))),
    `チューナー: ${parts.tuners}`,
    `カードリーダー: ${parts.card}`,
    `ブラウザ: ${parts.browser}`,
  ].join(" / ");
}

// ---- 端末 ----

/** UA から読んだブラウザと OS。読めなければそれぞれ null */
export function browserAndOs(ua: string): {
  browser: string | null;
  os: string | null;
} {
  const named = (name: string, pattern: RegExp) => {
    const version = pattern.exec(ua)?.[1];
    return version === undefined ? null : `${name} ${version}`;
  };
  // 順が大事。Edge・Opera・Samsung Internet は UA に Chrome も Safari も入れ、iOS の Chrome・Firefox は Safari も入れる
  const browser =
    named("Edge", /\bEdg(?:e|A|iOS)?\/(\d+)/) ??
    named("Opera", /\bOPR\/(\d+)/) ??
    named("Samsung Internet", /\bSamsungBrowser\/(\d+)/) ??
    named("Firefox", /\b(?:Firefox|FxiOS)\/(\d+)/) ??
    named("Chrome", /\b(?:Chrome|CriOS)\/(\d+)/) ??
    (/\bSafari\//.test(ua)
      ? named("Safari", /\bVersion\/(\d+(?:\.\d+)?)/)
      : null);

  let os: string | null = null;
  const ios = /\b(iPhone|iPad|iPod)\b.*? OS (\d+(?:_\d+)?)/.exec(ua);
  if (ios !== null) os = `iOS ${ios[2]!.replace("_", ".")} (${ios[1]})`;
  else if (/\bAndroid\b/.test(ua))
    os = named("Android", /\bAndroid (\d+(?:\.\d+)?)/) ?? "Android";
  else if (/\bCrOS\b/.test(ua)) os = "ChromeOS";
  else if (/\bWindows NT\b/.test(ua)) os = "Windows";
  else if (/\bMac OS X\b/.test(ua)) os = "macOS";
  else if (/\bLinux\b/.test(ua)) os = "Linux";
  // Tesla の車のブラウザは UA に Tesla を入れる
  if (/\bTesla\b/.test(ua)) os = os === null ? "Tesla" : `${os} (Tesla)`;
  return { browser, os };
}

/** 開いている端末のこと (報告の「端末」)。ブラウザ・OS・画面の大きさ・指で操作するか */
export function deviceText(device: {
  userAgent: string;
  screen: { width: number; height: number };
  viewport: { width: number; height: number };
  pixelRatio: number;
  /** `(pointer: coarse)` に当たるか */
  coarse: boolean;
}): string {
  const { browser, os } = browserAndOs(device.userAgent);
  return [
    browser ?? "ブラウザ不明",
    os ?? "OS 不明",
    `画面 ${device.screen.width}×${device.screen.height}`,
    `ウィンドウ ${device.viewport.width}×${device.viewport.height}`,
    `倍率 ${Math.round(device.pixelRatio * 100) / 100}`,
    device.coarse ? "指で操作" : "マウスで操作",
  ].join("・");
}

// ---- チューナー ----

/** チューナー 1 台の様子 (設定の「その他」の `tuners`。`diagnostics.server.ts`) */
export interface TunerState {
  name: string;
  /** エージェントの名前 (`agents.name`) */
  agentName: string;
  disabled: boolean;
  error: string | null;
  signal: TunerSignal | null;
  /** 使っている用途の先頭の語 (`rec`・`live`・`epg`・`scan`・`logo`) */
  uses: string[];
}

const USE_WORD: Record<string, string> = {
  rec: "録画",
  live: "ライブ視聴",
  epg: "番組表の取得",
  scan: "チャンネルスキャン",
  logo: "局ロゴの取得",
};

/** 1 台の行の中身 */
function tunerText(tuner: TunerState): string {
  const parts = [
    `「${tuner.agentName}」${tuner.name}`,
    tuner.disabled
      ? "無効"
      : tuner.uses.length === 0
        ? "空き"
        : `${tuner.uses.map((use) => USE_WORD[use] ?? use).join("・")}に使用中`,
  ];
  if (tuner.signal !== null) parts.push(signalText(tuner.signal));
  if (tuner.error !== null) parts.push(`エラー: ${tuner.error}`);
  return parts.join("・");
}

/**
 * **報告に入れるチューナーの記録。** いまの様子 (使っている用途・受信の状態・C/N・強度。時刻は `now`) と、
 * エージェントが知らせた機材の異常 (`agent_faults`。TS のバッファの溢れなど)。
 * エラーのあるチューナーはエラー、使っているのに同期していないチューナーと機材の異常は警告にする。
 * URL に入りきらないときは、ほかの見出しより先に選ぶ (`first`)
 */
export function tunerSource(
  tuners: { list: readonly TunerState[]; error: string | null } | undefined,
  faults: readonly { agentName: string; at: number; text: string }[],
  now: number,
): LogSource {
  const lines: LogLine[] = [
    ...faults.map((fault): LogLine => ({
      at: fault.at,
      level: "warn",
      text: `「${fault.agentName}」機材の異常: ${fault.text}`,
    })),
    ...(tuners?.list ?? []).map((tuner): LogLine => ({
      at: now,
      level:
        tuner.error !== null
          ? "error"
          : tuner.uses.length > 0 && tuner.signal?.locked === false
            ? "warn"
            : "info",
      text: tunerText(tuner),
    })),
  ];
  const source: LogSource = {
    label: "チューナー",
    tagged: true,
    lines,
    first: true,
  };
  if (tuners === undefined) source.note = "(チューナーを取得できませんでした)";
  else if (tuners.error !== null)
    source.note = `(チューナーを取得できません: ${tuners.error})`;
  return source;
}
