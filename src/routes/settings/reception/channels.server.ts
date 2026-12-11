import { type Actions, fail } from "@sveltejs/kit";
import { asc, count, eq, or, sql } from "drizzle-orm";

import { parseId } from "#lib/id.js";
import {
  servicePlaces,
  strictPlaces,
  unreceivableService,
} from "#lib/server/agent-channels.js";
import {
  caName,
  caSystemIds,
  epgText,
  logoText,
} from "#lib/server/ca-observe.js";
import { orm } from "#lib/server/db.js";
import { collectNow, collectState } from "#lib/server/epg-collect.js";
import { currentServices, setHidden, typeRank } from "#lib/server/epg.js";
import { lineupNotice, seenLineupChanges } from "#lib/server/lineup-follow.js";
import { type Reception, receptionOf } from "#lib/server/reception.js";
import {
  observedOf,
  removeType,
  SCAN_KINDS,
  type ScanKind,
  scanState,
  start,
  stop,
} from "#lib/server/scan.js";
import {
  agentChannels,
  agents,
  hiddenService,
  programs,
  services,
} from "#lib/server/schema.js";
import { measureSignal } from "#lib/server/signal-quality.js";
import { mainOf } from "#lib/subchannels.js";
import {
  ALL_CHANNEL_TYPES,
  type ChannelType,
  type Origin,
  origin,
  type Transport,
} from "#lib/types.js";

/** 物理チャンネル 1 本と、そこに入っている局 */
interface Coverage {
  type: ChannelType;
  channel: string;
  /**
   * このチャンネルで選局するエージェント (`agent-channels.servicePlaces` の先頭)。受信の様子と測定はこのエージェントのもの。
   * 受信できるエージェントが 1 台でもあればそのうちの先頭で、全部で受信できないと決めたときだけ受信できないエージェントになる
   */
  agent: number;
  /** このチャンネルの TS を受けられるエージェントの名前 (並びの順)。画面は 2 台以上のときだけ出す */
  agents: string[];
  /** 受信できるか。受信できないチャンネルも、印を付けて出す (`reception.ts`) */
  reception: Reception;
  /**
   * CATV のチャンネルが再送信している元の放送 (`types.origin`。original_network_id で決める)。
   * ケーブルの自主放送と、ほかの種別は null
   */
  origin: Exclude<Origin, "CATV"> | null;
  /** 伝送の形式 (`services.transport`)。チャンネルごとに 1 つで、同じチャンネルに TS と TLV の局は混ざらない (形式は選んだ TS で決まる)。`tlv` はケーブルで受けた 4K の局 */
  transport: Transport;
  /**
   * `decodable` はライブと録画に使える局か (`services.decodable`)。復号できない局も表には並べる。
   * `hidden` は世帯で隠した局か (`schema.hiddenService`)。隠した局も表に並べ、ここで戻す。
   * `sub` はサブチャンネルか (`subchannels.mainOf` で本チャンネルが別の局)。隠す・戻すは本チャンネルと一緒なので (`epg.setHidden`)、サブの行にはボタンを置かない
   */
  services: {
    id: number;
    name: string;
    programs: number;
    until: number;
    decodable: boolean;
    hidden: boolean;
    sub: boolean;
  }[];
  /**
   * SKY と CATV のチャンネルで、最後のスキャンで分かったこと (`ca-observe.ts`)。CA_system_id と番組表・ロゴが来ているか。
   * スキャンしていない (denpa を再起動した) ものと、ほかの種別は null
   */
  observed: { caSystemIds: string[]; epg: string; logo: string } | null;
}

/** TS (`種別:network_id:transport_stream_id`) ごとの、受けられるエージェントの名前 (並びの順) */
function receiversByTs(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of orm()
    .selectDistinct({
      type: agentChannels.type,
      network: agentChannels.network_id,
      ts: agentChannels.transport_stream_id,
      name: agents.name,
      position: agents.position,
      id: agents.id,
    })
    .from(agentChannels)
    .innerJoin(agents, eq(agents.id, agentChannels.agent_id))
    .orderBy(asc(agents.position), asc(agents.id))
    .all()) {
    const key = `${row.type}:${row.network}:${row.ts}`;
    const names = out.get(key) ?? [];
    if (!names.includes(row.name)) names.push(row.name);
    out.set(key, names);
  }
  return out;
}

/**
 * 取れているチャンネルと、局ごとの番組表の集まり具合。**denpa 自身の DB から。**
 *
 * エージェントにも同じ顔ぶれの控えがある (スキャンの結果を預けてあるので) が、
 * **問い合わせない。** 向こうが持っているのは選局に要る周波数と TSID のためで、
 * 局名も番組表も denpa のもの。スキャンが終わったその場で取り込む (scan.ts) ので、
 * 取り込みを待つ局は無い。
 *
 * 出すのは**いま選局できる局だけ**。スキャンをやり直すと局は入れ替わり、
 * 前の回の行は残る (録画や過去の予約が辿れなくなるので消せない)。
 * **受信できないチャンネルの局は出す** (番組表やライブからは外れている。外れた理由をここで言う)
 */
function coverage(): Coverage[] {
  const rows = orm()
    .select({
      id: services.id,
      name: services.name,
      type: services.type,
      places: servicePlaces(),
      network_id: services.network_id,
      transport_stream_id: services.transport_stream_id,
      decodable: services.decodable,
      hidden: hiddenService(),
      service_id: services.service_id,
      service_type: services.service_type,
      transport: services.transport,
      programs: count(programs.id),
      until: sql`COALESCE(MAX(${programs.end_at}), 0)`.mapWith(Number),
    })
    .from(services)
    .leftJoin(programs, eq(programs.service_id, services.id))
    // 取り残しの局は出さない。全部のエージェントで受信できないと決めた局は、一覧から外れていても出す
    .where(or(currentServices(), unreceivableService()))
    .groupBy(services.id)
    .orderBy(services.service_id)
    .all();

  const receivers = receiversByTs();
  // 隠す・戻すと同じ束ね方 (`epg.setHidden`)
  const main = mainOf(rows);
  const channels = new Map<string, Coverage>();
  for (const row of rows) {
    const { id, name, type, programs, until, decodable, hidden } = row;
    /*
     * 選局するエージェントのチャンネルで出す。並びの先頭のエージェントで受信できなくても、ほかのエージェントで
     * 受信できるなら、そちらのチャンネルの受信の様子を出す
     */
    const place = row.places === null ? undefined : strictPlaces(row.places)[0];
    // チャンネルの分からない局 (エージェントの控えの写しがまだ無い) は出さない
    if (place === undefined) continue;
    const { agent, channel } = place;
    const key = `${type}:${channel}`;
    const from = type === "CATV" ? origin(row.network_id) : null;
    const entry = channels.get(key) ?? {
      type,
      channel,
      agent,
      agents:
        receivers.get(`${type}:${row.network_id}:${row.transport_stream_id}`) ??
        [],
      reception: "ok" as Reception,
      origin: from === "CATV" ? null : from,
      transport: row.transport,
      services: [],
      observed: observation(type, channel),
    };
    entry.services.push({
      id,
      name,
      programs,
      until,
      decodable,
      hidden,
      sub: (main.get(id) ?? id) !== id,
    });
    channels.set(key, entry);
  }
  const list = [...channels.values()];
  const reception = receptionOf(list);
  for (const entry of list)
    entry.reception = reception.get(`${entry.type}:${entry.channel}`) ?? "ok";
  return list.sort(
    (a, b) =>
      typeRank(a.type) - typeRank(b.type) ||
      a.channel.localeCompare(b.channel, "en", { numeric: true }),
  );
}

/** 最後のスキャンで分かったことを、画面に出す文字にする。数えるのは SKY と CATV だけ (`scan.ts`) */
function observation(type: ChannelType, channel: string): Coverage["observed"] {
  const observed = observedOf(type, channel);
  if (observed === undefined) return null;
  return {
    caSystemIds: caSystemIds(observed).map(caName),
    epg: epgText(observed),
    logo: logoText(observed),
  };
}

export function load() {
  return {
    // スキャンの進み具合。回しているのは denpa 自身 (scan.ts)
    scan: scanState(),
    channels: coverage(),
    /** 番組表を集めている最中の様子。1 チャンネルに数分かかる */
    collect: collectState(),
    /** チャンネルを書き換えた通知が出ているか。出ていれば、画面を開いたところで消す (`seenLineup`) */
    lineupChanged: lineupNotice() !== null,
  };
}

export const actions = {
  /**
   * 番組表をいますぐ集める。**全チューナーで、録画とライブ視聴以外には譲らせて。**
   *
   * 入れたばかりのときのためのもの。普段の周回はスキャンにも譲るので、
   * 何か動いていると番組表がなかなか埋まらない。
   *
   * **待たない。** 全チャンネル回ると数分〜十数分かかる。押した人には
   * 始めたことだけ返して、進み具合は画面に流す (`collect`)
   */
  collectNow: async () => {
    void collectNow().catch(() => undefined);
    return {
      success: true,
      scan: "番組表を集めています。録画とライブ視聴に使っていないチューナーを全部使います",
    };
  },

  scan: async ({ request }) => {
    const form = await request.formData();
    const types = form
      .getAll("types")
      // 画面の選ぶ欄は 1 つ。「すべて」は `GR,BS,CS` (CATV・SKY を選んだチューナーがあれば `GR,BS,CS,CATV,SKY` のように足す)、パススルーも回す地上波は `PASSTHROUGH` で来る
      .flatMap((value) => String(value).split(","))
      .filter((t): t is ScanKind => SCAN_KINDS.includes(t as ScanKind));
    if (types.length === 0)
      return fail(400, { message: "スキャンする種別を選んでください" });

    const agents = chosenAgents(form);
    if (agents !== undefined && agents.length === 0)
      return fail(400, { message: "スキャンするエージェントを選んでください" });
    const result = start({ types, agents });
    if (!result.started) return fail(409, { message: result.message });
    return { success: true, scan: result.message };
  },

  /**
   * チャンネルを書き換えた通知を消す。**開いた画面が呼ぶ** (`Channels.svelte`)。load で消すと、
   * リンクに指を乗せただけの先読みでも消える
   */
  seenLineup: () => {
    seenLineupChanges();
    return { success: true };
  },

  /**
   * 局を隠す・戻す (`epg.setHidden`)。同じ放送局のサブチャンネルも一緒に。戻せるので 2 回押しにしない。
   * `hidden` が `1` なら隠し、`0` なら戻す
   */
  hideService: async ({ request }) => {
    const form = await request.formData();
    const id = parseId(form.get("id"));
    const hidden = form.get("hidden") === "1";
    if (id === null) return fail(400, { message: "局を選んでください" });
    const name = orm()
      .select({ name: services.name })
      .from(services)
      .where(eq(services.id, id))
      .get()?.name;
    const ids = name === undefined ? [] : await setHidden(id, hidden);
    if (ids.length === 0)
      return fail(404, { message: "その局は受信できるチャンネルにありません" });
    const target =
      ids.length > 1 ? `「${name}」とサブチャンネル` : `「${name}」`;
    return {
      success: true,
      done: hidden
        ? `${target}を非表示にしました。番組表・ライブ・検索・テレビのアプリに出しません`
        : `${target}を再表示しました`,
    };
  },

  /**
   * 1 つの種別のチャンネルと局を消す。種別はどれでもよく、チューナーの有無も問わない (`scan.ts` の `removeType`)。
   * 画面は押し間違いを防ぐ 2 回目 (「削除を確定」) で送ってくる
   */
  removeType: async ({ request }) => {
    const form = await request.formData();
    const type = String(form.get("type") ?? "");
    const agents = chosenAgents(form);
    if (agents !== undefined && agents.length === 0)
      return fail(400, { message: "局を削除するエージェントを選んでください" });
    if (!ALL_CHANNEL_TYPES.includes(type as ChannelType))
      return fail(400, { message: "削除する種別の指定が不正です" });
    try {
      const result = await removeType(type as ChannelType, agents);
      if (!result.removed) return fail(409, { message: result.message });
      return { success: true, scan: result.message };
    } catch (error) {
      return fail(502, {
        message: `局を削除できませんでした: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  },

  /** 走っているスキャンを中断する。設定は書き換えないまま止まる */
  scanStop: () => {
    const result = stop();
    if (!result.stopped) return fail(409, { message: result.message });
    return { success: true, scan: result.message };
  },

  /**
   * 1 つのチャンネルの受信品質を測る (`signal-quality.ts`)。**測り終えるまで待つ** (5 秒ほど)。
   * 結果はそのチャンネルの行の下に出す。選局できなければ、その理由を通知に出す。
   * 測れるのは一覧に並んでいるチャンネルだけ (チャンネル名はエージェントへのリクエストと名乗りにそのまま入る)
   */
  measureSignal: async ({ request }) => {
    const form = await request.formData();
    const found = coverage().find(
      (entry) =>
        entry.type === form.get("type") &&
        entry.channel === form.get("channel"),
    );
    if (found === undefined)
      return fail(400, { message: "チャンネルを選んでください" });
    const { type, channel, agent } = found;
    try {
      const quality = await measureSignal(
        type,
        { agent, channel },
        request.signal,
      );
      return { success: true, measured: { type, channel, ...quality } };
    } catch (error) {
      return fail(502, {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
} satisfies Actions;

/**
 * スキャンと局の削除で選んだエージェント (`agents`。行の ID をカンマで並べたもの。チップは 2 台以上のときだけ出す)。
 * 送られてこなければ全部 (undefined)。チップを出していて何も選んでいなければ空
 */
function chosenAgents(form: FormData): number[] | undefined {
  const raw = form.get("agents");
  if (raw === null) return undefined;
  return String(raw)
    .split(",")
    .filter((value) => value !== "")
    .map((value) => parseId(value))
    .filter((id): id is number => id !== null);
}
