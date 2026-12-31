import { isAbsolute, join, relative, sep } from "node:path";

import type { Genre } from "@danything/arib/eit";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  customType,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import type { Audio } from "../arib";
import { HW_CODECS } from "../hw";
import {
  type ChannelType,
  DIGITAL_TV,
  hasVideo,
  type ReservationState,
  type Transport,
  type VideoLoss,
} from "../types";
import type { Range } from "./cm";
import type { SpeechLine } from "#lib/speech-lines.js";

import { config } from "./config";
import type { ContractState } from "./contract-status";
import type { Episode } from "./episode";

/**
 * **テーブルの定義はここにしか無い** (drizzle)。
 *
 * - 行の型はここから導く (`types.ts` の `Recording` など)
 * - DB を作る SQL もここから出す。変えたら `bun run db:generate` で `drizzle/` に
 *   マイグレーションが出るので、一緒にコミットする。当てるのは起動時 (`db.ts`)
 *
 * 真偽を 0/1 で持つ列 (`enabled` / `manual` / `encode` / `has_logo` / `is_free` など)
 * は `{ mode: 'boolean' }` で読み書きする。DB の中は今までどおり 0/1 で、既定値も
 * `sql\`1\`` のまま書く。`default(true)` にすると drizzle-kit が `DEFAULT true` を
 * 出して、中身の変わらないマイグレーション (テーブルの作り直し) が出てしまう。
 * snapshot (drizzle/meta/0000) の既定値もこの書き方 ("1") に手で揃えてある。
 * 数の 1 と `sql\`1\`` は同じ DDL になるのに、snapshot の上では別物と見なされるため
 */

/** 真偽の列。DB の中は 0/1 */
const flag = (name: string) => integer(name, { mode: "boolean" });

/**
 * JSON を文字列で持つ列。読むときにデコードし、書くときにエンコードする。**読み取り関数は列ごとに書く。**
 *
 * 放送や取り込みから来た値の列には、drizzle の `{ mode: 'json' }` を使わない。あれは読めない行で例外を出すが、
 * ここに入っているのは放送から取得したものや、取り込みの時期によって形式が違うもの
 * (古い行は `''`、EPGStation から来たジャンルは数の並び) で、1 行が読めないせいで
 * 一覧ごと出なくなるのは困る。読めない行はその列を「持っていない」ことにして、
 * 残りは見えるようにする。NULL の行は drizzle が読み取り関数を呼ばない (NULL のまま)
 */
function json<T>(name: string, read: (value: unknown) => T) {
  return customType<{ data: T; driverData: string }>({
    dataType: () => "text",
    toDriver: (value) => JSON.stringify(value),
    fromDriver: (raw) => {
      let value: unknown = null;
      try {
        value = JSON.parse(raw);
      } catch {
        // 壊れた行。read が「持っていない」ときの値にする
      }
      return read(value);
    },
  })(name);
}

/**
 * 録画ファイルの場所を持つ列。**DB には置き場からの相対で持ち、読み書きするコードには絶対パスで見せる。**
 *
 * 相対なら、置き場のマウント先をどこへ移しても DB は触らずに済む。読み替えはここだけで済ませ、使う側は今までどおり
 * 絶対パスで扱う (`eq()` や `set()` に渡した値もここを通る)。
 *
 * 置き場の外のものは絶対のまま持ち、そのまま返す。
 * 置き場は呼ばれるたびに config から引く (テストが差し替える)
 */
function mediaPath(name: string, root: () => string) {
  return customType<{ data: string; driverData: string }>({
    dataType: () => "text",
    toDriver: (value) => {
      const rel = relative(root(), value);
      return isAbsolute(value) &&
        rel !== "" &&
        rel !== ".." &&
        !rel.startsWith(`..${sep}`) &&
        !isAbsolute(rel)
        ? rel.split(sep).join("/")
        : value;
    },
    fromDriver: (raw) => (isAbsolute(raw) ? raw : join(root(), raw)),
  })(name);
}

/** 並び。並びでなければ空 */
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : [];
const numbers = (value: unknown): number[] =>
  Array.isArray(value) ? value.map(Number) : [];
const objects =
  <T extends object>() =>
  (value: unknown): T[] =>
    Array.isArray(value) ? (value as T[]) : [];
/** 映像が欠けた長さを測った値。形式が違ったり、数でなかったり負だったりすれば無し */
const videoLoss = (value: unknown): VideoLoss | null => {
  if (typeof value !== "object" || value === null) return null;
  const { span, lost, tail } = value as Record<string, unknown>;
  const fine = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n >= 0;
  return fine(span) && fine(lost) ? { span, lost, tail: tail === true } : null;
};
/** ドロップのか所 (unix ms)。数の配列でなければ「数えていない」にする (壊れた行を「ドロップなし」と読まない) */
const dropPlaces = (value: unknown): number[] | null =>
  Array.isArray(value) && value.every((at) => Number.isFinite(at))
    ? (value as number[])
    : null;
/** {見出し: 本文}。それ以外の形式なら無し */
const record = (value: unknown): Record<string, string> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, string>)
    : null;

/**
 * 録画の状態。**列としては持たず、事実から毎回決める** (recordings.state の生成列)
 */
const RECORDING_STATE = `
        CASE
            WHEN deleted_at IS NOT NULL THEN 'deleted'
            WHEN error IS NOT NULL THEN 'failed'
            WHEN finished_at IS NULL THEN 'recording'
            WHEN library_path IS NOT NULL THEN 'available'
            ELSE 'recorded'
        END`;

/**
 * 画面に出す予約の状態。**録り始めてからは録画の行が決める。**
 *
 * DB に入っているのは `scheduled | conflict | skipped | canceled | missed` だけ。
 * 予約 `r` と、その予約で録れた最新の録画 `rec` を LEFT JOIN した上で使う
 * (一覧と番組表の両方が要るので、式はここにしか置かない)。
 * どちらも `alias()` したものを渡してよい。列は名指しなので別名がそのまま効く
 */
export function reservationState(
  r: { started_at: AnySQLiteColumn; state: AnySQLiteColumn },
  rec: { state: AnySQLiteColumn },
) {
  /*
   * 録画の行が無ければ予約の状態のまま。録り始めてから同じ回をもう録ってあると分かってやめたもの
   * (`skipped`。`recorder.skipDuplicate` が録画の行を消す) と、それを取り消したもの
   */
  return sql<ReservationState>`CASE
            WHEN ${r.started_at} IS NULL OR ${rec.state} IS NULL THEN ${r.state}
            WHEN ${rec.state} = 'recording' THEN 'recording'
            WHEN ${rec.state} = 'failed' THEN 'failed'
            ELSE 'done'
        END`;
}

/**
 * 録画の直近のエンコード失敗の理由。**いちばん新しいジョブが失敗していたときだけ**
 * (再エンコードして成功したら前の失敗は出さない)
 */
export function lastEncodeError(recordingId: AnySQLiteColumn) {
  return sql<string | null>`(
        SELECT CASE WHEN j2.state = 'failed' THEN j2.error END FROM encode_jobs j2
        WHERE j2.recording_id = ${recordingId}
        ORDER BY j2.id DESC LIMIT 1)`;
}

/** 録画の、動いている (待ち・実行中) エンコード。録画 1 本につき高々 1 つ (`encoder.enqueue` が重複を弾く) */
export function activeEncodeJobId(recordingId: AnySQLiteColumn) {
  return sql<
    number | null
  >`(SELECT id FROM encode_jobs WHERE recording_id = ${recordingId}
        AND state IN ('queued','running') ORDER BY id DESC LIMIT 1)`;
}

/** 番組のいちばん新しい録画 (消したものは除く)。番組表が観るボタンに使う (状態は `latestReservationRecordingId` から決める) */
export function latestRecordingId(programId: AnySQLiteColumn) {
  return sql<number>`(SELECT id FROM recordings WHERE program_id = ${programId} AND deleted_at IS NULL ORDER BY id DESC LIMIT 1)`;
}

/**
 * 予約で録れたいちばん新しい録画。予約の一覧・番組表・検索が `reservationState` に渡すのに使う。
 * **消したものも含める。** 外すと、録り終えてから消した予約が「完了」でなく予約の状態のまま出る
 */
export function latestReservationRecordingId(reservationId: AnySQLiteColumn) {
  return sql<number>`(SELECT id FROM recordings WHERE reservation_id = ${reservationId} ORDER BY id DESC LIMIT 1)`;
}

/**
 * 画面から変えられる設定 (settings.ts)。初期値は settings.ts が持ち (コーデックだけ config.ts)、ここに行があればそちらが勝つ。
 * 画面の設定でない控え (`settings.stored` / `store`) も同じ表に置く
 */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updated_at: integer("updated_at").notNull(),
});

/** 録画の節目を外部に飛ばす先。Discord や Slack の Incoming Webhook を想定している */
export const webhooks = sqliteTable("webhooks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  url: text("url").notNull(),
  /** JSON 配列。空配列は「全部」 */
  events: json("events", strings).notNull(),
  enabled: flag("enabled")
    .notNull()
    .default(sql`1`),
  /** 直近の送信結果。設定画面で出す */
  last_status: text("last_status"),
  last_sent_at: integer("last_sent_at"),
  created_at: integer("created_at").notNull(),
});

// テレビの局の種別と映像のある局の決まりは、画面 (サブチャンネルの束ね方) も使うので `types.ts` に置く
export { DIGITAL_TV, hasVideo };

/** ラジオの局のサービス種別 (ARIB STD-B10 のデジタル音声)。映像が無く、音声 (と、あればデータ放送) を流す */
const DIGITAL_AUDIO = 2;

/**
 * データ放送の局のサービス種別 (ARIB STD-B10 のデータ/ワンセグ)。データ放送だけの局 (NHKデータ1) と、
 * 部分受信の局 (ワンセグ。tvkワンセグ1) のどちらもこの種別。映像が無く、音声も無いことがある
 */
export const DIGITAL_DATA = 0xc0;

/** **取り込むサービス種別** (`importedService`)。テレビ・ラジオ・データ放送。エンジニアリング (0xA4) などは取り込まない */
export const IMPORTED_SERVICE_TYPES: ReadonlySet<number> = new Set([
  DIGITAL_TV,
  DIGITAL_AUDIO,
  DIGITAL_DATA,
]);

/**
 * **控えの局を取り込むか** (`epg.syncServices`)。取り込む種別 (`IMPORTED_SERVICE_TYPES`) のうち、部分受信の局 (ワンセグ) を除いたもの。
 *
 * ワンセグは本放送と同じ番組を流すので、取り込むと地上波の番組表に同じ番組の列が増える。部分受信かはスキャンが
 * NIT の部分受信記述子 (0xFB) から控えに書く (`AgentChannel` の `partialReception`)。記述子の無いネットワークでは
 * どの局も部分受信でないと書く (ケーブルの NIT に記述子が残るかは確かめていない)。
 * **書く前の控え (`partialReception` が無い) のデータ放送の局は、ワンセグかもしれないので落とす。** スキャンし直すと入る
 */
export function importedService(service: {
  serviceType: number;
  partialReception?: boolean | undefined;
}): boolean {
  if (!IMPORTED_SERVICE_TYPES.has(service.serviceType)) return false;
  if (service.partialReception === true) return false;
  return (
    service.serviceType !== DIGITAL_DATA || service.partialReception === false
  );
}

export const services = sqliteTable("services", {
  /** 局の内部 ID (tuner.ts の serviceKey) */
  id: integer("id").primaryKey(),
  service_id: integer("service_id").notNull(),
  network_id: integer("network_id").notNull(),
  name: text("name").notNull(),
  type: text("type").$type<ChannelType>().notNull(),
  /**
   * ARIB のサービス種別 (STD-B10)。1 = デジタル TV、2 = デジタル音声、
   * 192 = データ/ワンセグ、164 = エンジニアリング。取り込むのは 1・2・192 で、192 のうちワンセグは落とす (`importedService`)
   */
  service_type: integer("service_type").notNull().default(DIGITAL_TV),
  /**
   * 局の入っている TS の transport_stream_id (TLV なら tlv_stream_id)。取り込みのたびに入れ直す (`epg.syncServices`)。
   * **局からチャンネルを引く鍵。** 種別・`network_id` と組で `agent_channels` を引く (`agent-channels.serviceChannel`)。
   * 上げてから一度も取り込みで見かけていない局は null
   */
  transport_stream_id: integer("transport_stream_id"),
  remote_control_key: integer("remote_control_key"),
  has_logo: flag("has_logo")
    .notNull()
    .default(sql`0`),
  /**
   * スクランブルを復号できる局か (`types.decodableService`)。取り込みのたびに決め直す (`epg.syncServices`)。
   * 復号できない局 (SKY と、B-CAS 以外の方式でスクランブルされた CATV の局と、CATV の 4K の局) は、ライブ・録画・ロゴに使わない
   */
  decodable: flag("decodable")
    .notNull()
    .default(sql`1`),
  /**
   * 番組表を読める局か (`types.epgReadableService`)。取り込みのたびに決め直す (`epg.syncServices`)。**番組表に出すのはこの局。**
   * 復号できる局はいつも読める。復号できない局は、番組表の表がスクランブルされずに来ているとスキャンが控えに書いた局だけ
   * (TLV は MH-EIT が信号のメッセージで来るのでいつも、SKY と CATV の TS は EIT の観測 `ca-observe.ts` で決める)
   */
  epg_readable: flag("epg_readable")
    .notNull()
    .default(sql`1`),
  /**
   * チャンネルの伝送の形式 (`types.Transport`)。`tlv` はケーブルで受けた 4K の局 (MMT/TLV)。
   * スキャンがチャンネルの控えに書き、取り込みのたびに入れ直す (`epg.syncServices`)。選局の前に読み方と復号できるかを決めるのに使う
   */
  transport: text("transport").$type<Transport>().notNull().default("ts"),
  /**
   * いまエージェントの一覧にある局か (`epg.currentServices`)。**画面とルールに出すのはこの局。** 行は消さない
   * (その局の録画と過去の予約を辿るため)。取り込みで局が 1 つでも取れた回に、見かけた局を 1、見かけなかった局を 0 にする
   * (`epg.syncServices`)。設定から種別を消したときは、その種別の局をその場で 0 にする (`epg.unlistType`)
   */
  listed: flag("listed")
    .notNull()
    .default(sql`1`),
  /**
   * 人が隠した (true)・出した (false) 局か (設定の「チャンネル」の「非表示」と「再表示」。`epg.setHidden`)。まだ選んでいなければ null。
   * **画面に出すかはこの列だけでは決めない** (`hiddenService`。選んでいない局は Gガイドの局だけを隠す)。
   * 取り込み (`epg.syncServices`) は書かないので、スキャンし直しても選んだまま
   */
  hidden: flag("hidden"),
  /**
   * Gガイドの局か。データ放送の局 (`service_type` 192) の PMT に Gガイドの data_component_id (0x000A) があれば true
   * (`epg.markGGuide`。番組表を取得するときに PMT を読む)。まだ PMT を読んでいなければ null。
   * **一度 true になったら false で上書きしない** (Gガイドの ES が一時的に PMT から外れても、隠した局を出し直さない)
   */
  gguide: flag("gguide"),
  /** 最後に取り込みで見かけた時刻。一覧から外した局は外した時刻で、時間が経つと番組表と予約を片付ける (`epg.forgetMissing`) */
  updated_at: integer("updated_at").notNull(),
  /**
   * 番組表の取得 (`epg-collect.ts`) がこの局の番組を最後に書いた時刻。まだなら null。
   * 次に集めに行くかをこれで決める。ライブや録画が p/f (現在と次の番組) だけを書いても変えない
   * (`programs.updated_at` で数えると、p/f を書いただけで集めたことになっていた)
   */
  epg_at: integer("epg_at"),
});

/**
 * **局を隠しているか** (SQL の式。0/1)。番組表・ライブ・検索・テレビのアプリの局の一覧に出さない (`epg.shownServices`)。
 * 局を名指ししていないルールも当てない (`rules.missOf` の `hidden`)。録画・予約・局を名指ししたルールはそのまま。
 *
 * 人が選んだ局 (`services.hidden` が null でない) はそのとおりにする。選んでいない局は、Gガイドの局 (`services.gguide`) だけを隠す。
 * Gガイドの局が流すのは独自の形式の番組表で、denpa は読まない ([data.md](../../../docs/data.md))。
 * 画面に出すかを決める式はここにしか置かない。`alias()` した表を渡してよい
 */
export function hiddenService(
  s: {
    hidden: AnySQLiteColumn;
    service_type: AnySQLiteColumn;
    gguide: AnySQLiteColumn;
  } = services,
) {
  return sql<boolean>`coalesce(${s.hidden}, ${s.service_type} = ${DIGITAL_DATA} AND ${s.gguide} = 1, 0)`.mapWith(
    (value) => value === 1 || value === true,
  );
}

/**
 * チャンネルを受信できたか。**番組表の取得のついでに確かめる** (`reception.ts`)。
 *
 * BS と CS は放送の一覧 (NIT) から作るので、その家で受信できないチャンネルも入る
 * (CATV で一部の中継器しか通らない、など)。受信できないと分かったチャンネルの局は、
 * 番組表・ライブ・ルールの対象から外す
 */
export const channelReception = sqliteTable(
  "channel_reception",
  {
    /** 選局したエージェント (`agents.id`)。アンテナとチューナーはエージェントごとなので、エージェントごとに数える */
    agent_id: integer("agent_id").notNull(),
    type: text("type").$type<ChannelType>().notNull(),
    /** チャンネルの名前 (`T27`・`BS15:16625`)。`agent_channels.channel` と同じもの */
    channel: text("channel").notNull(),
    /** 最後に受信できた時刻。一度も確かめていなければ null */
    ok_at: integer("ok_at"),
    /** 最後に受信できなかった時刻 */
    failed_at: integer("failed_at"),
    /** 続けて受信できなくなった最初の時刻。受信できたら null */
    failing_since: integer("failing_since"),
    /** 続けて受信できなかった回数 (同じ周回の失敗は 1 回と数える) */
    failures: integer("failures").notNull().default(0),
    /** 受信できないと決めたか */
    unreceivable: flag("unreceivable")
      .notNull()
      .default(sql`0`),
  },
  (t) => [primaryKey({ columns: [t.agent_id, t.type, t.channel] })],
);

/**
 * **どの TS を、どのエージェントのどのチャンネルで受けられるか** (`agent-channels.ts`)。
 *
 * 控え (`channels.json`) はエージェントが持ち、ここはその写し。取り込み (`epg.syncServices`) のたびに、
 * 一覧を返したエージェントのぶんだけ入れ直す。返さなかった (落ちている) エージェントの行は前のまま残し、
 * その台にしか無い局を片付けない。
 *
 * 局 (`services`) は局の ID で 1 行のまま。同じ TS を複数のエージェントが受けられれば、ここに台数ぶんの行がある。
 * 中継局の違いで、同じ TS を別の物理チャンネルで受けることもある。
 * エージェントの行を消したら、ここの行もコードで消す (`agent-channels.forgetMissingAgents`。外部キーは効かせていない)
 */
export const agentChannels = sqliteTable(
  "agent_channels",
  {
    /** `agents.id` */
    agent_id: integer("agent_id").notNull(),
    type: text("type").$type<ChannelType>().notNull(),
    /** そのエージェントでの物理チャンネルの名前 (`T27`・`BS15:16625`)。選局にそのまま渡す */
    channel: text("channel").notNull(),
    network_id: integer("network_id").notNull(),
    /** transport_stream_id (TLV なら tlv_stream_id) */
    transport_stream_id: integer("transport_stream_id").notNull(),
    /** 伝送の形式 (`types.Transport`)。控えに無ければ `ts` */
    transport: text("transport").$type<Transport>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.agent_id, t.type, t.channel] }),
    index("agent_channels_ts").on(t.type, t.network_id, t.transport_stream_id),
  ],
);

/**
 * 放送の一覧が変わり、受信できるチャンネルを書き換えた記録 (`lineup-follow.ts`)。
 * ヘッダーの印 (`ChannelAlert.svelte`) に出し、設定の「受信」を開いたら消す
 */
export const channelChanges = sqliteTable("channel_changes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  type: text("type").$type<ChannelType>().notNull(),
  /** 人が読む 1 行。お知らせと通知にそのまま出す */
  text: text("text").notNull(),
  at: integer("at").notNull(),
  /** 設定の「受信」を開いた時刻 */
  seen_at: integer("seen_at"),
});

/**
 * B-CAS カードごとの有料放送契約・復号状態の控え。
 * 設定の「受信」の「有料契約を確認」に出し、自動予約で有料放送を録る局を決めるのに使う (`contracts.paidAllowed`)。
 */
export const cardContracts = sqliteTable(
  "card_contracts",
  {
    /** カード番号 (16 桁の文字列) */
    card_id: text("card_id").notNull(),
    /** 局の内部 ID (services.id) */
    service_id: integer("service_id").notNull(),
    /** 契約状態: subscribed (契約中) / unsubscribed (未契約) / expired (期限切れ) */
    state: text("state").$type<ContractState>().notNull(),
    /** B-CAS 契約確認コマンド (0x90 0x3C) の返り値コード (0x0800 等) */
    code: integer("code"),
    /** 契約の有効期限 (epoch ms)。判定できた場合 */
    valid_until: integer("valid_until"),
    /** 実ストリームでの復号可否 (true: 成功, false: スクランブル残存, null: 未確認) */
    decode_ok: flag("decode_ok"),
    /**
     * 復号できたと確かめた時刻 (epoch ms)。**番組表に契約の情報が無い局は、これが新しいときだけ契約中とみる**
     * (`contracts.paidAllowed`。`DECODE_VALID_MS` より古ければ確かめ直すまで録らない)
     */
    decoded_at: integer("decoded_at"),
    /** 最後に確認した時刻 (epoch ms) */
    checked_at: integer("checked_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.card_id, t.service_id] })],
);

export const programs = sqliteTable(
  "programs",
  {
    /** 番組 ID (tuner.ts の programKey) */
    id: integer("id").primaryKey(),
    service_id: integer("service_id").notNull(),
    network_id: integer("network_id").notNull(),
    event_id: integer("event_id").notNull(),
    start_at: integer("start_at").notNull(),
    end_at: integer("end_at").notNull(),
    name: text("name").notNull().default(""),
    description: text("description").notNull().default(""),
    /** JSON {見出し:本文} */
    extended: json("extended", record),
    /** JSON: lv1 の配列。ルールの判定に使う */
    genres: json("genres", numbers),
    /** JSON: [{lv1, lv2}]。表示用 */
    genre_detail: json("genre_detail", objects<Genre>()),
    is_free: flag("is_free")
      .notNull()
      .default(sql`1`),
    /** ARIB の componentType。2 がデュアルモノ */
    audio_type: integer("audio_type"),
    /** JSON: [{componentType, langs, text?, main?}]。表示用 */
    audios: json("audios", objects<Audio>()),
    /** mpeg2 / h.264 など */
    video_type: text("video_type"),
    /** 1080i / 480i など */
    video_resolution: text("video_resolution"),
    /**
     * **コピー禁止の番組か** (EIT のデジタルコピー制御記述子)。禁止の番組は録らず、
     * 予約は「録画しない」になる (`scheduler.resolveConflicts`)。docs/data.md「コピー禁止の番組」
     */
    copy_never: flag("copy_never")
      .notNull()
      .default(sql`0`),
    /** CA 契約情報記述子 (0xCB) の verificationData (Base64)。有料放送の契約確認・復号判定に使う */
    contract_verification: text("contract_verification"),
    /*
     * **シリーズ** (EIT のシリーズ記述子)。載せる局のぶんだけ入り、載っていない番組は全部 NULL。
     * docs/data.md「シリーズ」
     */
    /** シリーズの番号。**局の中でだけ決まる。** 比べるときは局 (`service_id`) と組にする */
    series_id: integer("series_id"),
    /**
     * 再放送の印 (repeat_label)。0 はオリジナル、それ以外はオリジナルと期間の重なる再放送。
     * **0 でも初回とは言えない** (重ならない再放送は 0 で来ることがある)
     */
    series_repeat: integer("series_repeat"),
    /** 何話目か。放送が言っていなければ NULL */
    series_episode: integer("series_episode"),
    /** 全何話か。分からなければ NULL。`series_episode` と同じなら最終回 */
    series_last_episode: integer("series_last_episode"),
    /** シリーズ名。空なら空文字 */
    series_name: text("series_name"),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [
    index("programs_time").on(t.start_at, t.end_at),
    index("programs_service_time").on(t.service_id, t.start_at),
  ],
);

export const rules = sqliteTable("rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  keyword: text("keyword").notNull().default(""),
  ignore_keyword: text("ignore_keyword").notNull().default(""),
  /**
   * キーワードを当てる範囲。SearchField のカンマ区切り。
   * この列が無かった頃のルールは「番組名+概要」で当てていたので、そのぶんは
   * `name,description` が入っている。新しく作るルールの初期値は番組名だけ (画面側)
   */
  search_fields: text("search_fields").notNull().default("name"),
  /** JSON 配列。NULL は全局 */
  service_ids: json("service_ids", numbers),
  /** JSON 配列 (`ChannelType`)。個別の局 (`service_ids`) との OR で効く */
  service_types: json("service_types", strings),
  /** JSON 配列。`"7"` (大分類) か `"7-0"` (中分類まで)。NULL は全ジャンル */
  genres: json("genres", strings),
  /**
   * **番組の始まる時刻**の時間帯。日本時間の 0:00 からの分 (0〜1439)。`time_from` 以上 `time_to` 未満で、
   * `time_from > time_to` は日をまたぐ (23:00〜02:00)。両方 NULL はいつでも (`rule-time.ts`)
   */
  time_from: integer("time_from"),
  time_to: integer("time_to"),
  /** JSON 配列。始まる時刻の曜日 (0 が日曜〜6 が土曜)。日をまたぐ時間帯も始まる日の暦で見る。NULL は毎日 */
  weekdays: json("weekdays", numbers),
  enabled: flag("enabled")
    .notNull()
    .default(sql`1`),
  /**
   * チューナーが足りないとき、どの予約を残すか。大きいほうが残る (conflict.ts)。
   * **エージェントに渡すチューナーの取り合いの順 (`config.priority`) とは別物** (docs/agent.md)。
   * ルールは 1、手動予約は 2。比べる相手は予約どうしだけなので小さいところから数える
   */
  priority: integer("priority").notNull().default(1),
  /**
   * **同じ回は最初の放送だけ録る** (`episode.firstAirings`)。局を替えた再放送・
   * 同時放送のうち、いちばん早いもの (同時なら字幕付き → 衛星) だけを予約する。
   * 画面で新しく作るルールは入れた状態で始まる。列を足す前のルールは 0 のまま
   * (今までどおり全部録る。黙って振る舞いを変えない)
   */
  dedupe: flag("dedupe")
    .notNull()
    .default(sql`0`),
  /**
   * **前の回は録らない** (`episode.earlierAirings`)。同じシリーズで、先の回を録った・予約したあとに
   * 流れる前の話数 (1〜3 話の一挙放送など) は予約しない。番組名が同じまま 1 話から数え直すシリーズを
   * 飛ばしてしまうので、新しく作るルールも切った状態で始まる。列を足す前のルールも 0
   */
  skip_earlier: flag("skip_earlier")
    .notNull()
    .default(sql`0`),
  created_at: integer("created_at").notNull(),
  /**
   * **人がこのルールを最後に保存した時刻** (作る・直す。`rule-actions.ts`)。人の取り消し・手動予約 (`reservations.decided_at`)
   * と比べて、新しいほうを採る (`rules.applyRules`)。止める・有効に戻す・局の付け替え・引き継ぎでは変えない。
   * 列を足す前のルールは 0 で、どの取り消しより古い (上げただけでは動きを変えない。保存し直すと効く)
   */
  decided_at: integer("decided_at").notNull().default(0),
  /** 引き継ぎ元での識別子 (例: epgstation:12・edcb:12)。自分で作ったものは NULL */
  source: text("source"),
});

/**
 * **よそで録った番組の控え** (EPGStation に残っている録画のうちルールで録ったものと、EDCB の録画済みの一覧から引き継いだもの。
 * `migrate.ts`・`migrate-edcb.ts`)。
 *
 * 録画の行にはしない。ファイルが無いので、録画の一覧や番組表に出ても開けない。読むのは
 * 「録ったことのある回」(`rules.historyEpisodes`) だけで、ルールの「同じ回は最初の放送だけ」と
 * 「前の回は録らない」がそれを見る。denpa が自分で録ったものは `recordings` の行が同じ役をする。
 *
 * 入れるのはどちらも番組名・局・終わりの時刻だけ (EDCB の終わりは録画の開始 + 長さ)。
 * 概要が無いので、回はタイトルだけから読む (`episode.episodeOf`)
 */
export const recordedHistory = sqliteTable("recorded_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  service_name: text("service_name").notNull().default(""),
  end_at: integer("end_at").notNull(),
  /** 引き継ぎ元での識別子 (例: epgstation:recorded:12・edcb:recinfo:…)。取り込み直しても重ねない */
  source: text("source").notNull().unique(),
});

/**
 * DB に入る予約の状態。**録り始めてからの状態は持たない。** 録画の行から
 * 決まるので、画面に出す `recording | done | failed` は録画から引く
 * (`types.ts` の ReservationState、上の `reservationState()`)
 */
const RESERVATION_STATES = [
  "scheduled",
  "conflict",
  "skipped",
  "canceled",
  "missed",
] as const;

type StoredReservationState = (typeof RESERVATION_STATES)[number];

/** 録る予定の予約の状態 (チューナーが足りないものも含む)。録り始めたかは `started_at` で別に見る */
export const TO_RECORD_STATES: StoredReservationState[] = [
  "scheduled",
  "conflict",
];
/**
 * 予約として残っている状態。録る予定のものに、録らないと決めたもの (`skipped`) を足したもの。
 * 取り消したもの・録り逃したものは入らない
 */
export const HELD_STATES: StoredReservationState[] = [
  ...TO_RECORD_STATES,
  "skipped",
];

/** 手動予約の優先度。ルール由来 (既定 1) より上。**予約どうしだけの物差し** (`conflict.ts`) */
export const MANUAL_PRIORITY = 2;

export const reservations = sqliteTable(
  "reservations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 1 番組 1 予約。複数ルールが同じ番組にマッチしても二重録画にならないようにする */
    program_id: integer("program_id").notNull().unique(),
    rule_id: integer("rule_id"),
    service_id: integer("service_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    start_at: integer("start_at").notNull(),
    end_at: integer("end_at").notNull(),
    priority: integer("priority").notNull().default(2),
    manual: flag("manual")
      .notNull()
      .default(sql`0`),
    /**
     * 「エンコードするか否か」は予約した時点の設定を写す (recorder が読む)。録り終えたときの設定が「エンコードしない」なら、
     * 1 でもエンコードしない。エンコード方法の細目
     * (元の TS を残すか・コーデック) は持たず、エンコードするときに settings を見る
     */
    encode: flag("encode")
      .notNull()
      .default(sql`1`),
    /**
     * missed = 始まらないまま放送が終わったもの (アプリが止まっていた等)。
     * skipped = **録らないと決めたもの** (コピー禁止の番組。`scheduler.resolveConflicts`)。
     * 録り始めてから同じ回をもう録ってあると分かったもの (`recorder.skipDuplicate`) もここ。こちらは
     * 録り始めた時刻 (`started_at`) が入ったままで、録画の行は無い。
     * 理由は `conflict_reason` に入る。放送が終わっても skipped のまま (録り逃しにしない。意図して録らなかったもの)
     */
    state: text("state", { enum: RESERVATION_STATES })
      .notNull()
      .default("scheduled"),
    /**
     * 録り始めた時刻。NULL なら**まだ始めていない**。二重に録り始めないための鍵でもある (scheduler.tick)。
     * 録っている間に放送時刻が後ろへ動き、録画をやめて予約を移したときも NULL に戻す (`recorder.moveReservation`)
     */
    started_at: integer("started_at"),
    /**
     * **録っている間に放送時刻が後ろへ動き、録画をやめて予約を移した時刻** (`recorder.moveReservation`)。
     * 移すのは 1 予約に 1 回だけで、入っていれば次は終わりだけ延ばす (`retime.retimeAction`)
     */
    retimed_at: integer("retimed_at"),
    /**
     * **誰が取り消したか。** 人が押した取り消し (`user`) は、それより前に保存した
     * ルールがその放送に予約を立てない印になる (`rules.ts` の `canceledBroadcasts`。後勝ち)。局が選局
     * できなくなってシステムが片付けたもの (`system`。`epg.clearBelongings`) は
     * 局が戻れば録り直してよいので、印にしない。NULL は列を足す前の行で、
     * 人が押したものとして扱う (余分に録るより、取り消したものを録るほうが困る)
     */
    canceled_by: text("canceled_by", { enum: ["user", "system"] }),
    /**
     * **人がこの予約を最後に決めた時刻** (手動で予約した・取り消した・戻した。`reservations.ts`)。
     * ルールを保存した時刻 (`rules.decided_at`) と比べて、新しいほうを採る (`rules.applyRules`)。
     * ルールが立てた行と、システムの取り消し・戻しでは変えない。列を足す前の行は 0 (どのルールとも同じ時刻で、人が勝つ)
     */
    decided_at: integer("decided_at").notNull().default(0),
    /**
     * **ルールが人の決定から引き取った予約の、引き取る前の形** (`canceled` = 人の取り消し、`manual` = 手動予約)。
     * 受け持つルールが無くなったら、行を消さずにこの形に戻す (`rules.applyRules`)。消すと人の決定の記録が無くなるため
     */
    claimed_from: text("claimed_from", { enum: ["canceled", "manual"] }),
    /** 録れない・録らない理由 (チューナー不足の `conflict`、コピー禁止か同じ回を録画済みの `skipped`)。画面にそのまま出す */
    conflict_reason: text("conflict_reason"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    /**
     * **チューナーを使ってよい区間** (前後マージン込み。NULL = 番組どおり丸ごと)。
     * 取り合いが番組の一部でしか起きていないとき、そこだけ譲って残りを録る
     * (`conflict.ts` の「入るところまで録る」)。番組の時刻は動かさない
     */
    record_from: integer("record_from"),
    record_to: integer("record_to"),
  },
  (t) => [index("reservations_state_time").on(t.state, t.start_at)],
);

/**
 * 録画の状態。**列ではなく生成列**で、他の列から毎回決まる (RECORDING_STATE)。
 * `encoding` はここに無い。動いているエンコードは encode_jobs にしか無く、
 * 一覧はそれを見て「エンコード中」を出す (format.encodeLabel)
 */
const RECORDING_STATES = [
  "recording",
  "recorded",
  "available",
  "failed",
  "deleted",
] as const;

export const recordings = sqliteTable(
  "recordings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    reservation_id: integer("reservation_id"),
    program_id: integer("program_id"),
    service_id: integer("service_id").notNull(),
    /**
     * 最後に録ったエージェント (`agents.id`)。取り直しで別のエージェントに入れば書き換える。
     * 有料の番組を復号できて録れたとき、そのエージェントのカードを契約中にする (`contracts.noteDecoded`)。列を足す前の行と、まだ選局していない行は null
     */
    agent_id: integer("agent_id"),
    service_name: text("service_name").notNull().default(""),
    name: text("name").notNull(),
    /** 保存先でシリーズとしてまとめる単位 */
    series: text("series").notNull().default(""),
    subtitle: text("subtitle").notNull().default(""),
    description: text("description").notNull().default(""),
    /** 詳細 (拡張形式)。JSON {見出し:本文}。番組詳細の画面に概要と続けて出す */
    extended: json("extended", record),
    start_at: integer("start_at").notNull(),
    end_at: integer("end_at").notNull(),
    audio_type: integer("audio_type"),
    /** 元の TS。元の TS の置き場 (`config.rawDir`) からの相対で持つ (`mediaPath`) */
    ts_path: mediaPath("ts_path", () => config.rawDir),
    /**
     * **ほかのソフトで録って取り込んだ元の TS の絶対パス** (`ts-import.ts`)。入っている行の `ts_path` はユーザーのファイルで、
     * **denpa は消さない・動かさない・書き換えない** (削除・エンコードのあと・作業ファイル。`source.ownsTs`)。
     * 置き場の外にあるので、`ts_path` と同じく絶対のまま持つ。削除しても残し、同じファイルを 2 回取り込まないための鍵にする
     */
    imported_ts: text("imported_ts"),
    ts_size: integer("ts_size").notNull().default(0),
    /**
     * **エンコードしない録画と映像の無い録画を、保存先に置くのを待っている** (`recorder.placeRecorded`)。録り終えたとき、
     * 非同期のコピーを始める前に立て、置き終えたら下ろす。保存先に繋がらない間は元の TS を `RAW_DIR` に残したまま待ち、
     * 5 分ごとの確認 (`recorder.placePending`) が置き直す。コピーの途中で落ちたときも同じ
     */
    place_pending: flag("place_pending")
      .notNull()
      .default(sql`0`),
    /**
     * エンコードしたもの (再生で主に使う)。いくつものコーデックでエンコードしたときは、
     * **AV1 → H.265 → H.264 の先頭** (小さいので既定の再生に向く。`#lib/hw.ts` の `HW_CODECS`)
     */
    library_path: mediaPath("library_path", () => config.encodedDir),
    /**
     * H.265 でエンコードしたもの。**主でないときだけ入る** (AV1 も選んだとき)。AV1 を選ばずに H.265 を選んだら
     * H.265 が主 (`library_path`) で、ここは空。AV1 をデコードできず H.265 ならデコードできる相手はこちらを開く
     */
    hevc_path: mediaPath("hevc_path", () => config.encodedDir),
    /**
     * H.264 でエンコードしたもの。**主でないときだけ入る** (AV1 か H.265 も選んだとき)。
     * 古いテレビのように AV1 も H.265 もデコードできない相手はこちらを開く
     */
    alt_path: mediaPath("alt_path", () => config.encodedDir),
    /** 録り終えた時刻。NULL なら**まだチューナーを使っている**。「録画中かどうか」を文字列で持たないための、ただ一つの事実 */
    finished_at: integer("finished_at"),
    /**
     * 録画そのものが失敗した理由。**消しても書き換えない** (削除の理由は `deleted_reason`)。
     * 入っていない録画が「録れた」録画 ({@link recordedRecording})。
     * **エンコードの失敗はここに書かない** (encode_jobs.error が持っている)
     */
    error: text("error"),
    /** 検出した CM 区間の JSON。UI での確認用 */
    cm_ranges: json("cm_ranges", objects<Range>()),
    /** 番組表から写したジャンル (JSON: [{lv1, lv2}])。番組詳細のジャンルのラベルに使う */
    genre_detail: json("genre_detail", objects<Genre>()),
    /**
     * 番組表から写した音声の構成 (JSON: `audio_component_descriptor` の配列)。
     * エンコードしたものの音声トラックに**番組表と同じ名前**を入れるのに使う (`arib.audioTitles`)
     */
    audios: json("audios", objects<Audio>()),
    /**
     * 番組表から写したシリーズの話数と再放送の印 (`programs` の同じ名前の列)。番組詳細の
     * 「第 N 話 (全 M 話)」「最終回」「再放送」と、同じ回の見分け (`episode.episodeOf`) に使う
     */
    series_episode: integer("series_episode"),
    series_last_episode: integer("series_last_episode"),
    series_repeat: integer("series_repeat"),
    /** 実際に録れた長さ。番組表の尺 (end_at - start_at) は予定でしかない。取れていなければ NULL (古い行) */
    duration_ms: integer("duration_ms"),
    /** エンコードしたもののコマ数 (30/60。本編の映像から測ったもの)。未エンコード・fps 記録前の古い行は NULL */
    fps: integer("fps"),
    /** 消した時刻 (denpa から、または外から)。行は 14 日残し、消すときに録れた録画は控え (`deleted_recordings`) に写す */
    deleted_at: integer("deleted_at"),
    /** 消したときの理由 (「手動削除」「端末から削除」「保存先から消えていました」)。`deleted_at` と一緒に立て、一緒に下ろす */
    deleted_reason: text("deleted_reason"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    /**
     * 状態は**持たない**。上の列から決まるものを毎回引き直す生成列。
     * SQLite が書き込みを拒むので、上の列と食い違いようがない。
     *
     * CASE は必ずどれかに落ちるので NOT NULL (DB の定義には書かない。生成列の
     * NOT NULL は schema.test.ts も見ない)
     */
    state: text("state", { enum: RECORDING_STATES })
      .notNull()
      .generatedAlwaysAs(sql.raw(RECORDING_STATE), { mode: "virtual" }),
    /**
     * CM 検出が何をしたか。一覧には出さず、録画の詳細で見せる。
     * **ロゴを使えたかどうかもここから読む** (`format.logoUnusable`)
     */
    cm_note: text("cm_note"),
    /**
     * **番組のうち、元の TS に映像が無かった長さ** (`types.VideoLoss`)。CM 検出でコマの時刻を読んだときに測る (`video-loss.ts`)。
     * NULL は測っていない (映像の無い録画・CM 検出の前の録画・映像を読めなかった録画)。一覧で「録画が途中で切れています」と出すかは
     * 画面が決める (`format.videoLossNote`)。測った値をそのまま持つので、出す条件を変えても録ってある分に効く
     */
    video_loss: json("video_loss", videoLoss),
    /**
     * **録っている間に数えたドロップの、か所ごとの始まりの時刻** (unix ms。`recording-drops.ts`)。空の配列は、数えて抜けが無かった。
     * NULL は数えていない (この列を足す前の録画・取り込んだ録画・4K の局・映像も音声も無い録画)。
     * 番組の外のか所を除くかどうかなど、何を出すかは画面が決める (`format.dropSummary`)
     */
    drop_places: json("drop_places", dropPlaces),
    /**
     * v2.37 までに CM を切ってエンコードした録画の**残した区間** (入れ物の先頭からの秒)。NULL は切っていない。
     * いまは CM を切らないので新しくは書かない (切らずに再エンコードしたら NULL に戻す)。
     * 切ったものからは CM を戻せないので、CM 検出のやり直しはこれを見て断る (再エンコードを促す)
     */
    cm_kept: json("cm_kept", objects<Range>()),
    /**
     * エンコードするときに先頭から捨てた長さ (秒。`encoder.inputSkip`)。エンコードしたものの時刻 = 入れ物の先頭からの秒 − これ。
     * 元の TS から CM を検出し直してエンコードしたものにチャプターを書くときに引く。NULL はエンコードしていない (取り込んだ録画など)
     */
    encode_skip: real("encode_skip"),
    /**
     * **実際に使えた区間** (前後マージン込み。NULL = 番組どおり丸ごと)。予約から写す。
     * 一覧で「先頭が欠けている」と言うのに要る。**番組の時刻 (`start_at`) は
     * 動かさない**ので、そちらとの差が欠けた幅になる
     */
    record_from: integer("record_from"),
    record_to: integer("record_to"),
    /**
     * **元の TS の先頭 (再生位置 0。入れ物の始まり) の放送時刻** (unix ms)。最初の TDT から、そこまでに PCR が進んだぶんを引き、入れ物の始まりまでの差を足して測る
     * (`ts/ts-head.ts`)。録っている間 (`recorder.ts`)、TS を取り込むとき (`ts-import.ts`)、エンコードのとき (`recorded-bml.ts`。空なら) に書く。
     * 実況のコメントを再生位置に合わせるのに使う。測れていない録画 (TDT を読めない・引き継いだ録画) は NULL で、
     * そのときは予定の時刻 (`record_from ?? start_at − START_MARGIN`) で代わりに合わせる (`server/jikkyo.ts`)
     */
    ts_head: integer("ts_head"),
    /**
     * どこまで観たか (ms)。**続きから観るためだけの目印。** まだ観ていない・観終えたものは NULL。
     * 端末に持たせず DB に置くのは、居間のタブレットで観たものを机の PC で
     * 続けられるようにするため (`api/recordings/<id>/resume`)。**元の TS の物差し** (入れ物の先頭から) で覚え、
     * エンコードしたもので観るときに直す (`ts/watch.ts` の `Ruler`。CM を切ったものと追っかけで同じ場面を指すため)
     */
    resume_ms: integer("resume_ms"),
    /**
     * 末尾まで観た時刻。NULL なら**まだ観終えていない** (一覧の「未視聴」の印)。
     * `resume_ms` は観終えると消えるので、未視聴と観終えたものを見分けられない。
     * 書くのは末尾まで来たとき (`api/recordings/<id>/resume`)・詳細の「視聴済みにする」・EPGStation からの取り込み
     * (観たかどうかを持たないので視聴済みで入れる。`migrate.importOne`)。
     * 消すのは「未視聴に戻す」だけ (観直して途中で止めても観終えたまま)
     */
    watched_at: integer("watched_at"),
  },
  (t) => [
    index("recordings_state").on(t.state),
    index("recordings_start").on(sql`${t.start_at} DESC`),
    // 番組表は 1 マスごとに「この番組で録れたものはあるか」を引く。
    // 無いと 24 時間ぶんのマスの数だけ録画一覧を全部読むことになる
    index("recordings_program").on(t.program_id),
    // ルールの「前の回は録らない」は、当たった放送のシリーズ名で期間を切らずに引く (`rules.seriesEpisodes`)
    index("recordings_series").on(t.series),
  ],
);

/**
 * **録れた録画** (録画中も入る)。ルールの「録ってある回」、ルールの一覧の数と「denpa の 1 年」の数が使う。
 * 消したかどうかは見ない (観て消した回をまた録らない)。失敗した録画は、消したあとも入らない。
 * `rule-list.ts` は SQL を文字列で書く所で、同じ条件を `v.error IS NULL` と書いている
 */
export function recordedRecording() {
  return sql`${recordings.error} IS NULL`;
}

/**
 * 録画の録れた長さ (ms)。測った長さ (`duration_ms`) が無い古い行は番組の尺。0 未満にしない。
 * 「denpa の 1 年」の長さと、消した録画の控え (`deletedRecordings.length_ms`) が使う
 */
export function recordedLength() {
  return sql<number>`max(coalesce(${recordings.duration_ms}, ${recordings.end_at} - ${recordings.start_at}), 0)`;
}

/**
 * **消した録画の控え**。消した録画の行は 14 日で消す (`files.pruneHistory`) が、ルールの「録ってある回」(30 日) と
 * 「denpa の 1 年」の数はそれより長く要るので、行を消すときに録れた録画だけをここに写す。
 * 持つのは回を読む列 (`episode.episodeOf`) と年の数に要る列だけ。
 * 写すのは行を消すときだけなので、同じ録画が `recordings` と両方に出ることはない。
 * 放送か観終えた時刻のどちらか新しいほうから 400 日で消す (`files.TOMBSTONE_RETENTION`)
 */
export const deletedRecordings = sqliteTable(
  "deleted_recordings",
  {
    /** 元の録画の id (`recordings` は AUTOINCREMENT なので使い回されない) */
    id: integer("id").primaryKey(),
    service_name: text("service_name").notNull().default(""),
    name: text("name").notNull(),
    series: text("series").notNull().default(""),
    description: text("description").notNull().default(""),
    extended: json("extended", record),
    series_episode: integer("series_episode"),
    start_at: integer("start_at").notNull(),
    /** 録れた長さ (ms。{@link recordedLength}) */
    length_ms: integer("length_ms").notNull(),
    watched_at: integer("watched_at"),
  },
  (t) => [
    index("deleted_recordings_start").on(t.start_at),
    index("deleted_recordings_series").on(t.series),
  ],
);

/** **CM 検出の材料の控え** (録画 1 本に 1 行)。中身と使いみちは `cm-material.ts` */
export const cmMaterials = sqliteTable("cm_materials", {
  recording_id: integer("recording_id")
    .primaryKey()
    .references(() => recordings.id, { onDelete: "cascade" }),
  /** 中身の形式のバージョン (`cm-material.MATERIAL_VERSION`) */
  version: integer("version").notNull(),
  /** zstd で縮めたもの */
  data: blob("data", { mode: "buffer" }).notNull(),
  created_at: integer("created_at").notNull(),
});

/** 過去ログの進み具合 (`jikkyo-save.ts`) */
const JIKKYO_SAVE_KAKOLOG = ["pending", "complete", "partial"] as const;

/**
 * **録画の実況のコメントの保存** (録画 1 本に 1 行。`jikkyo-save.ts`)。録り終えたときに積み、過去ログを取って書く。
 * 公式のニコニコ実況のコメントは保存しない。
 * 区間は放送時刻 (unix ms) で持つ。録画を消したらすぐ消す (`files.markDeleted`)。消し漏れは録画の行を片付けるときに消す (`files.pruneHistory`)
 */
export const jikkyoSaves = sqliteTable(
  "jikkyo_saves",
  {
    recording_id: integer("recording_id")
      .primaryKey()
      .references(() => recordings.id, { onDelete: "cascade" }),
    /** 実況のチャンネル (`jk1` など) */
    channel: text("channel").notNull(),
    /** 保存する区間 `[from_at, to_at)` */
    from_at: integer("from_at").notNull(),
    to_at: integer("to_at").notNull(),
    kakolog: text("kakolog", { enum: JIKKYO_SAVE_KAKOLOG }).notNull(),
    /** 試した回数 */
    attempts: integer("attempts").notNull().default(0),
    /** 次に進める時刻。終えたら NULL */
    next_at: integer("next_at"),
    /** 中身の形式のバージョン (`jikkyo-save.JIKKYO_SAVE_VERSION`) */
    version: integer("version").notNull(),
    /** コメントの JSON を zstd で縮めたもの。まだ何も保存していなければ NULL */
    data: blob("data", { mode: "buffer" }),
    count: integer("count").notNull().default(0),
    saved_at: integer("saved_at"),
    /**
     * 同じ回を流した別の局のコメント (`jikkyo-airings.ts`)。形式は `data` と同じで局名が付き、時刻は録画した局の放送時刻に直してある。
     * まだ取っていなければ NULL、無ければ空の配列
     */
    others: blob("others", { mode: "buffer" }),
  },
  (t) => [
    index("jikkyo_saves_next").on(t.next_at),
    index("jikkyo_saves_channel").on(t.channel, t.to_at),
  ],
);

/**
 * **番組表から消した番組の放送時刻と回** (`jikkyo-airings.ts`)。同じ回を先に流した別の局の実況を、録画に足すときに引く。
 * 実況のある局の、回の読める番組だけ。15 日で消す
 */
export const pastAirings = sqliteTable(
  "past_airings",
  {
    /** 実況のチャンネル (`jk9` など) */
    channel: text("channel").notNull(),
    start_at: integer("start_at").notNull(),
    end_at: integer("end_at").notNull(),
    /** 局名 */
    station: text("station").notNull(),
    episode: text("episode", { mode: "json" }).$type<Episode>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.channel, t.start_at] })],
);

/**
 * **録画の字幕の 1 枚** (字幕で探すため。`caption-index.ts`)。字幕のインデックス (`CAPTION_FTS`) の行と、ID で 1 対 1 に対応する。
 *
 * ID は `録画の ID * 2^24 + その録画の中の通し番号` (`caption-index.captionLineId`)。新しい録画の行ほど大きいので、
 * インデックスを ID の大きい順に読めば、新しい録画から順に当たった行が出てくる (よく出る語でも先頭のぶんだけ読んで止められる)。
 * 録画を消したら一緒に消す (`caption-index.dropCaptionIndex`)
 */
export const captionLines = sqliteTable(
  "caption_lines",
  {
    id: integer("id").primaryKey(),
    recording_id: integer("recording_id").notNull(),
    /** 出た時刻 (ms)。**元の TS の物差し** (`resume_ms` と同じ) */
    at_ms: integer("at_ms").notNull(),
    /** 字幕の第何言語か (字幕管理データの言語の番号。1〜8) */
    language: integer("language").notNull().default(1),
    /** 見せる文字 (`caption-words.captionWords`。行の間に空白) */
    text: text("text").notNull(),
  },
  (t) => [index("caption_lines_recording").on(t.recording_id, t.at_ms)],
);

/** 録画ごとの、字幕を読んだ結果。`done` は読めた、`missing` は本編に字幕が無い、`failed` は読めなかった、`waiting` はファイルが置き場に無かった */
const CAPTION_INDEX_STATES = ["done", "missing", "failed", "waiting"] as const;

/**
 * **録画ごとに、字幕のインデックスをどこまで作ったか** (`caption-index.ts`)。後から埋める仕事の進み具合はこの表だけで、メモリには持たない。
 *
 * 読んだときの録画の行のファイルの列 (`library_path`・`ts_path`) と `encode_skip` を写して持ち、録画の行と違えば作り直す
 * (エンコードし終えた・主のエンコード済みが繰り上がった・行が戻った)。同じ名前に再エンコードしたときは、エンコードの最後に行ごと消す
 */
export const captionIndex = sqliteTable("caption_index", {
  recording_id: integer("recording_id").primaryKey(),
  /** 作り方のバージョン (`caption-index.CAPTION_INDEX_VERSION`)。違えば全部作り直す */
  version: integer("version").notNull(),
  state: text("state", { enum: CAPTION_INDEX_STATES }).notNull(),
  library_path: mediaPath("library_path", () => config.encodedDir),
  ts_path: mediaPath("ts_path", () => config.rawDir),
  encode_skip: real("encode_skip"),
  /** 入れた行の数 */
  lines: integer("lines").notNull().default(0),
  /** 読めなかった理由 (`failed`・`waiting`) */
  error: text("error"),
  /** 続けて読めなかった回数 (`failed`)。読めたら 0 */
  attempts: integer("attempts").notNull().default(0),
  /** 次に読み直す時刻 (`failed`・`waiting`)。NULL なら読み直さない (ファイルの列かバージョンが変わるまで) */
  retry_at: integer("retry_at"),
  updated_at: integer("updated_at").notNull(),
});

/**
 * **音声から作った字幕** (`generated-captions.ts`)。放送の字幕が無い録画だけが持つ。`done` は作った、`empty` は言葉が無かった、`failed` は作れなかった。
 * 録画を消したら一緒に消し (`files.markDeleted`)、放送の字幕が見つかったときも消す (`caption-index.writeCaptionIndex`)
 */
export const generatedCaptions = sqliteTable("generated_captions", {
  recording_id: integer("recording_id").primaryKey(),
  state: text("state", { enum: ["done", "empty", "failed"] }).notNull(),
  /** 1 枚ずつの [出す時刻 (ms), 消す時刻 (ms), 文字]。**元の TS の物差し** */
  lines: text("lines", { mode: "json" }).$type<SpeechLine[]>().notNull(),
  /** 作れなかった理由 (`failed`) */
  error: text("error"),
  /** 続けて作れなかった回数 (`failed`) */
  attempts: integer("attempts").notNull().default(0),
  /** 次に作り直す時刻 (`failed`)。NULL なら作り直さない */
  retry_at: integer("retry_at"),
  updated_at: integer("updated_at").notNull(),
});

/**
 * **字幕のインデックス** (FTS5 の仮想表の名前)。drizzle の表ではなく、手で書いたマイグレーション
 * (`drizzle/0047_caption-fts.sql`) が作る。中身は持たず (`content=''`)、`captionLines` の行の ID を rowid にして、
 * 揃えた字幕を 2 字ずつ区切ったもの (`caption-key.captionGrams`) を入れる
 */
export const CAPTION_FTS = "caption_fts";

const ENCODE_STATES = [
  "queued",
  "running",
  "done",
  "failed",
  "canceled",
] as const;
/**
 * エンコードの段階。`encode` 以外は ffmpeg が回る前の下ごしらえで、長いものだと
 * 数十分かかる。進み具合が出せない代わりにこれを状態として出す
 */
export const ENCODE_PHASES = ["descramble", "remux", "cm", "encode"] as const;

/**
 * ジョブの種類。`encode` はエンコードする (CM 検出も一緒にする)、`cm` は**CM 検出だけやり直す**
 * (エンコードしたものにはチャプターを書き直すだけ。`encoder.runCmJob`)。同じ待ち行列に並べ、同時に走る本数も一緒に数える
 */
export const ENCODE_KINDS = ["encode", "cm"] as const;

export const encodeJobs = sqliteTable(
  "encode_jobs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    recording_id: integer("recording_id").notNull(),
    kind: text("kind", { enum: ENCODE_KINDS }).notNull().default("encode"),
    state: text("state", { enum: ENCODE_STATES }).notNull().default("queued"),
    phase: text("phase", { enum: ENCODE_PHASES }).notNull().default("encode"),
    percent: real("percent").notNull().default(0),
    /** 残り時間の見込み (ms)。ffmpeg の speed から出す。分からない間は NULL */
    eta_ms: integer("eta_ms"),
    log: text("log").notNull().default(""),
    /** ジョブを取り出した回数 (`encoder.pump`)。1 回の実行の中で ffmpeg を起動し直したぶんは数えない (encoder.ts の `ENCODE_MAX_ATTEMPTS`) */
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    created_at: integer("created_at").notNull(),
    started_at: integer("started_at"),
    finished_at: integer("finished_at"),
  },
  (t) => [
    index("encode_jobs_state").on(t.state, t.id),
    // 録画一覧は 1 行ごとに「この録画の最新のジョブ」を 2 回引く (状態と失敗の理由)
    index("encode_jobs_recording").on(t.recording_id, t.id),
  ],
);

/**
 * 測ったものの用途。`record` は録画の引数、`live` はライブの引数で 1 本ずつ測ったもの (x264 と GPU は段 0、ソフトウェアの AV1・H.265 は段 0〜3)、
 * `parallel` はライブの段 0 の引数で並べられる本数を測ったもの (`encode-measure.ts`)
 */
const MEASURE_PURPOSES = ["record", "live", "parallel"] as const;

/**
 * **エンコーダを測った結果** (`encode-measure.ts`)。設定ではなく機械の状態なので、設定の表とは分ける。
 * 1 行は「機材の組み合わせ × 用途 × エンコーダ × コーデック × 段 × 素材の位置」の 1 回ぶん。
 * 機材の組み合わせが変わったら新しい行を作り、前の組み合わせの行は測り終えるまで残す (`measure-read.rigKey`)
 */
export const encodeMeasurements = sqliteTable(
  "encode_measurements",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 機材の組み合わせ (CPU・GPU とドライバ・ffmpeg のバージョン・エンコードの引数) の SHA-256 の先頭 (`measure-read.rigKey`) */
    rig: text("rig").notNull(),
    purpose: text("purpose", { enum: MEASURE_PURPOSES }).notNull(),
    /** `software` か、GPU のデバイスの path (`hwenc.HwDevice.path`) */
    encoder: text("encoder").notNull(),
    /** `software` か、GPU でエンコードする方式 (`#lib/hw.ts` の `HwKind`) */
    kind: text("kind").notNull(),
    /**
     * デバイスの作り手とドライバの名前 (`measure-read.deviceIdentity`)。ソフトウェアは空。ただしライブのソフトウェアの AV1・H.265 は
     * CPU の型番と使えるコアの数 (`measure-store.cpuIdentity`)。前の組み合わせの行を、CPU が同じときだけ引き継ぐ (`measuredRows`)
     */
    identity: text("identity").notNull().default(""),
    codec: text("codec", { enum: HW_CODECS }).notNull(),
    /** 素材の位置 (録画の先頭からの秒。300・600)。並べられる本数の行は 300 の素材で測る */
    point: integer("point").notNull(),
    /** ライブの段 (`#lib/rungs.ts`。0 は今の段 0)。ライブのソフトウェアの AV1・H.265 だけが段 1〜3 の行を持つ */
    rung: integer("rung").notNull().default(0),
    /** 素材の長さ ÷ かかった時間 (`-benchmark` の rtime)。1 以上なら実時間に間に合う。並べた行は、いちばん遅い 1 本。録画の行は終わったジョブの値を混ぜる (`measure-store.noteJobSpeed`) */
    speed: real("speed"),
    /** (utime + stime) ÷ rtime。1 本が使うコアの数 */
    cores: real("cores"),
    /**
     * 1 秒の素材に使う CPU 秒 ((utime + stime) ÷ 素材の長さ)。測ったときに置き、終わった録画のエンコードの値を混ぜる
     * (`measure-store.noteJobSpeed`)。`cores` は本数の上限に使うので混ぜず、こちらに分けて持つ。速さ (`speed`) も同じく混ぜる
     */
    cpu_seconds: real("cpu_seconds"),
    /** `-benchmark` の maxrss (バイト)。並べた行は 1 本目のもの */
    maxrss: integer("maxrss"),
    /** 映像だけのバイト数 (`-an`)。並べた行は持たない */
    bytes: integer("bytes"),
    /** 元の映像と比べた XPSNR (輝度だけ。dB) */
    xpsnr: real("xpsnr"),
    /** ffmpeg を起こしてから最初の出力が来るまで (ms)。ライブの行だけ */
    latency_ms: integer("latency_ms"),
    /** 並べられる本数 (並べた行だけ。0 は 1 本も実時間に間に合わない) */
    parallel: integer("parallel"),
    /** ほかのエンコード・変換と並んで測った (速さと CPU が混んでいたときの値) */
    busy: integer("busy", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    /** 測るのに失敗した理由。失敗した行は 1 日あけて測り直す */
    error: text("error"),
    /**
     * 間に合わないと分かった行 (ライブのソフトウェアの AV1・H.265)。時間で止めた行 (値は持たない) と、最後まで終わったが
     * 速さが 1.25 未満の行 (値も持つ)、ffmpeg にエンコーダが無い行。失敗ではないので測り直さない (`measure-read.dueTasks`)
     */
    unfit: integer("unfit", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    measured_at: integer("measured_at").notNull(),
  },
  (t) => [
    uniqueIndex("encode_measurements_key").on(
      t.rig,
      t.purpose,
      t.encoder,
      t.kind,
      t.codec,
      t.rung,
      t.point,
    ),
  ],
);

/** 切り抜きをどこで撮ったか。ライブ・追っかけ・観る画面 */
const CLIP_PLACES = ["live", "chase", "watch"] as const;

/**
 * **切り抜き** (観ている 1 コマを字幕・コメントごと写した静止画。`clips.ts`)。画像は置き場 (`clips.clipsDir`) に AVIF で置き (字幕・コメントを分けて受けたものは元の画像も)、
 * ここには探すための情報を持つ。世帯で共有し、誰が撮ったかは持たない。
 *
 * 番組の情報は**撮ったときの値を写して持つ** (番組表は流れて消え、録画も消える。切り抜きは残す)
 */
export const clips = sqliteTable(
  "clips",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 撮った時刻 (サーバが受け取った時刻。ms)。並びと日付の絞り込みに使う */
    taken_at: integer("taken_at").notNull(),
    place: text("place", { enum: CLIP_PLACES }).notNull(),
    /** 撮った録画。ライブは同じ番組を録っていればそれ。**録画を消したら NULL** (`files.deleteRecordingFiles`) */
    recording_id: integer("recording_id"),
    /** 局の内部 ID (`tuner.serviceKey`) */
    service_id: integer("service_id").notNull(),
    /** 番組。引けなかった (番組表に無い時刻) なら NULL */
    event_id: integer("event_id"),
    program_start_at: integer("program_start_at"),
    program_name: text("program_name").notNull().default(""),
    service_name: text("service_name").notNull().default(""),
    /** 番組の始めからの位置 (ms)。「この場面から観る」の行き先。番組が引けなければ NULL */
    offset_ms: integer("offset_ms"),
    /** 出していた字幕の文字。出していなければ空 */
    captions: text("captions").notNull().default(""),
    /**
     * 探すための文字 (番組名・局名・字幕を `title.searchable` で揃えてつないだもの)。
     * 撮ったときに作るので、探すときは SQL だけで当たる (キーセットのページがそのまま使える)
     */
    search_text: text("search_text").notNull().default(""),
    /** 画像。置き場からの相対 (`2026-10/12.avif`)。一覧用の小さいものは `-small` を足した名前 */
    file: text("file").notNull().default(""),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    /** 置き場で使っている大きさ (画像・一覧用・元の画像の合計) */
    bytes: integer("bytes").notNull(),
    /**
     * 字幕・実況のコメントを分けて受けたか (元の画像を `<ID>.src/` に持っている)。撮ったときに出していたものだけ。
     * 分けて受けていないもの (字幕を重ねて 1 枚にした古い切り抜き) は両方 0 で、出し入れできない
     */
    has_captions: flag("has_captions")
      .notNull()
      .default(sql`0`),
    has_comments: flag("has_comments")
      .notNull()
      .default(sql`0`),
    /** いま画像に重ねているか (`has_*` のものだけ意味を持つ)。撮ったときは出していたものが入っている */
    show_captions: flag("show_captions")
      .notNull()
      .default(sql`0`),
    show_comments: flag("show_comments")
      .notNull()
      .default(sql`0`),
  },
  (t) => [
    index("clips_taken").on(t.taken_at),
    index("clips_recording").on(t.recording_id),
    index("clips_service").on(t.service_id),
  ],
);

/** OIDC でログインした控え。Cookie に入るのは id だけで、中身はここにしかない */
export const sessions = sqliteTable(
  "sessions",
  {
    /** 推測できない文字列 (32 バイト) */
    id: text("id").primaryKey(),
    /** ID トークンの sub。誰であるかはこれだけが決める */
    subject: text("subject").notNull(),
    /**
     * 誰の控えか見て分かるように。**画面には出さないし、通すかどうかも決めない**
     * (名前で決めると改名で入れなくなる。決めるのは sub とグループ)
     */
    name: text("name").notNull().default(""),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
  },
  // 切れたものを片付けるときに引く
  (t) => [index("sessions_expires").on(t.expires_at)],
);

/**
 * **アプリに渡したアクセストークン** (device-auth.ts)。テレビのアプリ (danything/denpa-tv) などが
 * `Authorization: Bearer <アクセストークン>` で入るためのもの。
 *
 * **アクセストークンそのものは持たない。** 持つのは SHA-256 だけで、トークンは渡すときに 1 度だけ返す。
 * DB が漏れても、ここから入れるトークンは作れない。消さずに `revoked_at` で止める
 * (いつ・誰が許したかを行に残す。設定画面に並ぶのは取り消していないものだけ)
 */
export const apiTokens = sqliteTable("api_tokens", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** 端末が名乗った名前 (「居間のテレビ」など)。画面で見分けるためだけ */
  name: text("name").notNull(),
  token_hash: text("token_hash").notNull().unique(),
  created_at: integer("created_at").notNull(),
  /** 最後に使われた時刻。1 分に 1 度しか書かない (毎回書くと映像の Range ごとに書く) */
  last_used_at: integer("last_used_at"),
  revoked_at: integer("revoked_at"),
  /** 許した人。OIDC なら sub、信頼するネットワークから許したなら 'trusted-network' */
  created_by: text("created_by"),
});

/**
 * **アプリの WebView に入れる Cookie** (device-auth.ts の `issueAppCookie`)。テレビのアプリがデータ放送のページ (`/embed/data`) を
 * WebView で開くとき、WebView は `Authorization` を付けられないので、アクセストークンと引き換えにこの Cookie を渡す。
 *
 * **アクセストークンに結ぶ** (`token_id`)。アクセストークンを取り消せば、この Cookie も効かない (読むときに `api_tokens` を引く)。
 * 持つのは値の SHA-256 だけ。期限は使われるたびに延ばす (`expires_at`。1 分に 1 度だけ書く)
 */
export const appCookies = sqliteTable(
  "app_cookies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    value_hash: text("value_hash").notNull().unique(),
    token_id: integer("token_id")
      .notNull()
      .references(() => apiTokens.id, { onDelete: "cascade" }),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
  },
  (t) => [
    // アクセストークンごとに古いものを捨てるときと、切れたものを片付けるときに引く
    index("app_cookies_token").on(t.token_id),
    index("app_cookies_expires").on(t.expires_at),
  ],
);

/**
 * **ペアリングの途中** (device-auth.ts。OAuth のデバイス認可 (RFC 8628) と同じ方式)。
 *
 * 端末が持つ `device_code` は推測できない秘密で、持つのは SHA-256 だけ。QR に載る
 * `user_code` (ABCD-EFGH) は短いので、10 分で切れる。開いた人が入れる人で、コードを見比べて
 * 「ペアリング」を押したら許し、端末が次に聞きに来たときにアクセストークンを作って 1 度だけ渡し、
 * `consumed_at` を付ける。
 * 断る手順は持たない (家で使う前提。コードは 10 分で切れ、1 度しか使えない)
 */
export const deviceCodes = sqliteTable(
  "device_codes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    device_code_hash: text("device_code_hash").notNull().unique(),
    user_code: text("user_code").notNull().unique(),
    name: text("name").notNull(),
    /** コードを求めた接続元 (IPv6 は /64 にまとめる)。接続元ごとの上限に使う (`device-auth.ts`) */
    source: text("source").notNull().default(""),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    last_polled_at: integer("last_polled_at"),
    /** 許された時刻と、許した人。**アクセストークンはまだ作らない** (渡すときに作る。平文のトークンを DB に置かないため) */
    approved_at: integer("approved_at"),
    approved_by: text("approved_by"),
    consumed_at: integer("consumed_at"),
  },
  // 切れたものを片付けるときに引く
  (t) => [index("device_codes_expires").on(t.expires_at)],
);

/**
 * **実況のコメントの中継 (denpa-hub) のトークン** (`jikkyo-hub.ts`。行は多くて 1 つ、`id` はいつも 1)。
 * 世帯の設定 (連携の「実況」) で初めてコメントを取るときに hub から受け取る。hub がトークンを受け付けなかったら (401) 取り直して置き換える。
 * 書いた人の ID (`author`) もこのトークンから作るので、替えると hub と NX-Jikkyo での書いた人の ID も替わる
 */
export const jikkyoLink = sqliteTable("jikkyo_link", {
  id: integer("id").primaryKey(),
  token: text("token").notNull(),
  issued_at: integer("issued_at").notNull(),
});

/**
 * **ニコニコのアカウントとの連携** (niconico.ts。世帯で 1 つなので行は多くて 1 つ、`id` はいつも 1)。
 *
 * - トークンは denpa のサーバだけが持ち、端末には渡さない。**暗号化して置く** (鍵は DB の隣の `niconico.key`)。
 *   更新に使うトークンは期限が無く、ニコニコに失効のエンドポイントも無いので、DB だけが出回っても使えないようにする
 * - denpa を別の機械へ移すときの写しからは消す (`transfer.ts`。移したら連携し直す)
 * - 更新できなくなったら (`invalid_grant`) 行は残してトークンを消し、`lost_at` を付ける (設定の画面で「連携が切れました」と出す)
 */
export const niconicoLink = sqliteTable("niconico_link", {
  id: integer("id").primaryKey(),
  /** ニコニコのユーザー ID (ID トークンの sub)。設定の画面に出す */
  user_id: text("user_id").notNull(),
  /** 暗号化したアクセストークン。切れたら null */
  access_token: blob("access_token", { mode: "buffer" }),
  /** 暗号化した更新に使うトークン。切れたら null */
  refresh_token: blob("refresh_token", { mode: "buffer" }),
  /** アクセストークンの期限 (unix ms) */
  access_expires_at: integer("access_expires_at").notNull(),
  linked_at: integer("linked_at").notNull(),
  /** 連携した人。OIDC なら sub、信頼するネットワークからなら 'trusted-network' */
  linked_by: text("linked_by").notNull(),
  /** 更新できなくなった時刻 */
  lost_at: integer("lost_at"),
});

/**
 * **番組ランキングへの参加** (`ranking.ts`。世帯で 1 つなので行は多くて 1 つ、`id` はいつも 1)。行があれば参加している。
 *
 * - トークンは denpa-hub が出したもの。denpa のサーバだけが持ち、端末と記録には出さない
 * - 送る時刻は 6 時間の中の `slot` を家ごとに乱数で決め、毎回そこから ±15 分ずらす (`next_at`)
 * - オフにしたら行ごと消す (送った票を hub で取り消してから)
 */
export const rankingLink = sqliteTable("ranking_link", {
  id: integer("id").primaryKey(),
  token: text("token").notNull(),
  /** 6 時間の中で送る位置 (ms。0 以上 6 時間未満)。参加したときに乱数で決める */
  slot: integer("slot").notNull(),
  /** 次に送る時刻 (unix ms) */
  next_at: integer("next_at").notNull(),
  /** 最後に送れた時刻。まだなら null */
  sent_at: integer("sent_at"),
  /** 最後に送れなかった時刻。そのあと送れたら null に戻す */
  failed_at: integer("failed_at"),
  /** 送れなかったわけ。`unreachable` = 届かない・断られた、`disabled` = hub がランキングを受け付けていない (404) */
  failure: text("failure", { enum: ["unreachable", "disabled"] }),
  joined_at: integer("joined_at").notNull(),
});

/**
 * **番組ランキングに送った放送の控え** (`ranking.ts`)。次に送るときに、いまの中身と比べて差分 (add・remove) を作る。
 * 送った中身 (時刻・番組名・局名・ジャンル・種類の組) は `digest` にまとめて持ち、変わったら送り直す。
 * 終わった放送の行は、送る条件から外れたら hub に送らずに消す (終わった放送の数は、終わったあとの操作で減らさない)
 */
export const rankingSent = sqliteTable(
  "ranking_sent",
  {
    network_id: integer("network_id").notNull(),
    service_id: integer("service_id").notNull(),
    event_id: integer("event_id").notNull(),
    /** 番組の始まり (unix ms) */
    start_at: integer("start_at").notNull(),
    /**
     * 番組の終わり (unix ms)。過ぎたら、送る条件から外れても `remove` を送らない。列を足す前の行は 0 で、
     * 始まりを終わりの代わりにする (前のバージョンは始まった番組を控えから消していた)。送った中身の形も変わったので、次の送信で送り直して書く
     */
    end_at: integer("end_at").notNull().default(0),
    /** 送った中身の SHA-256 (`ranking.ts` の `digest`) */
    digest: text("digest").notNull(),
  },
  (t) => [primaryKey({ columns: [t.network_id, t.service_id, t.event_id] })],
);

/**
 * **番組ランキングに送る、放送ごとの録った・観たの控え** (`ranking-watch.ts`)。参加している間だけ書き、放送が終わってから送る。
 *
 * - ライブで観た長さ (`live_ms`) とタイムシフトで再生した長さ (`timeshift_ms`) を足していき、決まり (それぞれ合計 5 分。短い番組は長さの半分) を
 *   超えたかだけを hub に送る。長さそのものと観た時刻は送らない
 * - 終わった放送の予約 (`reserved`) と録画 (`recorded`) も、番組表に番組が残っている間に写す。番組表は終わって 1 日で消えるが、
 *   そのあとも送った組を保つため。番組名などもここに写して持つ
 * - 放送が終わって 8 日 (hub が受ける間) を過ぎたら消す。オフにしたら全部消す
 */
export const rankingWatched = sqliteTable(
  "ranking_watched",
  {
    network_id: integer("network_id").notNull(),
    service_id: integer("service_id").notNull(),
    event_id: integer("event_id").notNull(),
    /** 番組の始まりと終わり (unix ms) */
    start_at: integer("start_at").notNull(),
    end_at: integer("end_at").notNull(),
    name: text("name").notNull(),
    service_name: text("service_name").notNull(),
    /** ジャンルの大分類 (ARIB の lv1) */
    genres: json("genres", numbers).notNull(),
    /** タイムシフトの再生を、番組表から番組が消えたあとも放送に戻すための録画 (`recordings.id`) */
    recording_id: integer("recording_id"),
    reserved: flag("reserved")
      .notNull()
      .default(sql`0`),
    recorded: flag("recorded")
      .notNull()
      .default(sql`0`),
    live_ms: integer("live_ms").notNull().default(0),
    timeshift_ms: integer("timeshift_ms").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.network_id, t.service_id, t.event_id] }),
    index("ranking_watched_recording").on(t.recording_id),
  ],
);

/**
 * **番組表で見たシリーズの控え** (番組表で見た番組名を、局と名前の組にまとめた記録。`series-heads.ts`)。番組のシリーズ名を学ぶ元 (`series.learnHeads`)。
 * 番組表の行は終わって 1 日で消え、週 1 回の番組は 9 日分に 1〜2 回しか無いので、ここに貯めてから学ぶ。
 *
 * - 1 行は局と名前 (`series.strictSeries`) の組。回 (番組名) ごとには持たず、回の種類は 2 で頭打ち (`titles`)。
 *   学ぶのに要るのは「2 種類以上あるか」だけなので、毎回の番組名は残さない
 * - `SERIES_KEEP_DAYS` 日見なかった行は消す (`series-heads.relearn`)。録画になった番組は録画の行から学ぶので、消えても残る
 * - denpa を別の機械へ移すときの写しにも残す (局は同じ家のアンテナのもの)
 */
export const seriesTitles = sqliteTable(
  "series_titles",
  {
    /** 局のキー (`series.stationKey`。局名を半角に寄せて空白を除いたもの) */
    station: text("station").notNull(),
    /** 名前 (`series.strictSeries`)。番組名の字のまま */
    series: text("series").notNull(),
    /** 最初に見た回のキー (`series.titleKey`)。違う回が来たら `titles` を 2 にする */
    title: text("title").notNull(),
    /** 見た回の種類。1 か 2 */
    titles: integer("titles").notNull(),
    /** 見た番組がどれもジャンルが映画だけだったか (一度でもほかのジャンルで流れたら外す) */
    movie_only: flag("movie_only")
      .notNull()
      .default(sql`0`),
    /** 最後に見た時刻 (unix ms) */
    last_seen: integer("last_seen").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.station, t.series] }),
    index("series_titles_last_seen").on(t.last_seen),
  ],
);

/**
 * **学んだシリーズの先頭** (`series.learnHeads` の結果)。番組名をこれで切ってシリーズ名にする (`series.splitSeries`)。
 * 表に持つのは、起動してすぐ録り始めた録画も前と同じフォルダに入れるため (起動のたびに学び直すと、学び終えるまで違う名前になる)。
 * 学び直して採らなくなった先頭も `SERIES_HOLD_DAYS` 日は残す (番組表の出入りで、まとまりが日によって揺れないように)。
 * 枠と分かった先頭はすぐ消す
 */
export const seriesHeads = sqliteTable("series_heads", {
  /** 先頭のキー (`series.keyOf` で寄せた切れ端をつないだもの) */
  key: text("key").primaryKey(),
  /** 最後に採った時刻 (unix ms) */
  last_adopted: integer("last_adopted").notNull(),
});

/**
 * **ロゴを取得した記録** (`logo-record.ts`)。設定の「その他」の「ロゴを集めた結果を記録する」(`recordLogo`) がオンの間だけ、
 * 当たりの中継で待つたびに 1 行足す。衛星のロゴはダウンロードの期間にしか流れず、期間がいつ来るかは分からないので、
 * その来方 (間隔・長さ) を実測で知るためのもの (docs/logo.md「ロゴの取得を記録する」)。
 * 新しい順で `LOGO_RECORD_KEEP` 行・`LOGO_RECORD_DAYS` 日ぶんまで残し、古いものから消す
 */
export const logoRecords = sqliteTable(
  "logo_records",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 開き始めた時刻 (unix ms) */
    started_at: integer("started_at").notNull(),
    /** 開いた中継 (`BS15:16625` など) */
    channel: text("channel").notNull(),
    /** 取得した経緯。`wait` = 空いたときに自分で開いた、`now` = 「ロゴをいますぐ集める」 */
    origin: text("origin").$type<"wait" | "now">().notNull(),
    /** 開いていた長さ (ms) */
    opened_ms: integer("opened_ms").notNull(),
    /** どう終わったか (`logo.ts` の `Outcome`) */
    outcome: text("outcome").notNull(),
    /** この回にカルーセルから 1 つでも受け取ったか */
    received: flag("received").notNull(),
    /** この回に取れた局の数 */
    found: integer("found").notNull(),
    /** 読んだ数 (`CarouselCounts`)。開けなかった回は 0 */
    packets: integer("packets").notNull(),
    errors: integer("errors").notNull(),
    pmt: flag("pmt").notNull(),
    es_pids: integer("es_pids").notNull(),
    es_packets: integer("es_packets").notNull(),
    dii: integer("dii").notNull(),
    ddb: integer("ddb").notNull(),
    sdtt: integer("sdtt").notNull(),
  },
  (t) => [index("logo_records_started").on(t.started_at)],
);

/**
 * **エージェントが知らせた機材の異常** (`agent-faults.ts`。IT930x のブリッジの TS のバッファの溢れなど)。
 * エージェントの記録はメモリと標準出力だけで、エージェントを入れ替えると消える。溢れた瞬間に何を選局していたかを
 * あとから読むために、エージェントが送ってきた行 (`/denpa/events` の `fault`) を、その前の記録と一緒に残す (docs/tuner-it930x.md「TS のバッファの溢れ」)。
 * 新しい順で `AGENT_FAULT_KEEP` 行・`AGENT_FAULT_DAYS` 日ぶんまで残し、古いものから消す
 */
export const agentFaults = sqliteTable(
  "agent_faults",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 知らせたエージェント (`agents.id`) */
    agent_id: integer("agent_id").notNull(),
    /** エージェントがその行を記録に出した時刻 (unix ms) */
    at: integer("at").notNull(),
    /** 記録の行 (「[PLEX PX-MLT8PE 3-1] 受信機 4 を選局したあとに TS のバッファが溢れていました …」) */
    text: text("text").notNull(),
    /** その前の記録 (`[{"at":ミリ秒,"text":"…"}]` の JSON。古い順) */
    context: text("context").notNull().default("[]"),
  },
  (t) => [
    // エージェントは、denpa が繋ぎ直すたびに直近のものを送り直すので、同じ行を重ねない
    uniqueIndex("agent_faults_line").on(t.agent_id, t.at, t.text),
    index("agent_faults_at").on(t.at),
  ],
);

/**
 * **つないだチューナーエージェント** (`agents.ts`。1 台 1 行)。
 *
 * - どのエージェントかは、組んだときに保存した証明書 (`cert`) で見分ける。URL と名前は変わってよい
 * - `TUNER_AGENT_URL` に書いたもの (`from_env`) は、起動のたびに環境変数と突き合わせる。
 *   環境変数から消したものは行も消す (環境変数が持ち主)
 * - **組むときの合言葉は持たない。** 環境変数のものは環境変数から読む。DB は別の機械へ移すときの写しにも載るため
 * - 別の機械へ移すときの写しからは消す (`transfer.ts`。組んだ相手は `tls/denpa.key` に結び付いていて、移した先では組み直す)
 */
export const agents = sqliteTable("agents", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** 画面に出す名前。エージェントが名乗る名前 (`agent-name.ts`)、名乗らない古いエージェントは URL のホスト名。設定で変えられる */
  name: text("name").notNull(),
  /** `https://ホスト:ポート` (`#` から後ろは持たない) */
  origin: text("origin").notNull(),
  /** 組んだときに保存したエージェントの証明書 (PEM)。組む前は null */
  cert: text("cert"),
  /** `cert` の指紋 (DER の SHA-256。小文字の 16 進)。組む前は null */
  fingerprint: text("fingerprint").unique(),
  /** `TUNER_AGENT_URL` に書いたものか */
  from_env: flag("from_env").notNull(),
  /** 並び。環境変数に書いた順が先 */
  position: integer("position").notNull(),
  /** 行を足した時刻 (unix ms) */
  added_at: integer("added_at").notNull(),
});
