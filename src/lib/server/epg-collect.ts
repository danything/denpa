/**
 * 番組表を取得する。
 *
 * やり方は 3 つとも「denpa が番組表を全部持っている」ことから来ている。
 *
 * - **チューナーが空いているだけ並列に回す**
 * - **順番を決められる。** 番組表が薄い局から先に行く
 * - **録画と同居できる。** 録画で開いているチャンネルなら、エージェントが
 *   選局を共有させるのでチューナーは増えない。番組表はただで手に入る
 *
 * 取得の終わりは時間ではなく **EIT の中身**で決める
 * (`packages/arib/src/eit.ts` の ScheduleProgress)。揃えばすぐ離すので、次のチャンネルへ回せる。
 */

import { EpgReader } from "@danything/arib/eit";
import { MmtEpgReader } from "@danything/arib/mh-eit";
import { TlvServiceReader } from "@danything/arib/mmt-si";
import { ServiceReader } from "@danything/arib/psi";
import { max } from "drizzle-orm";

import { isSatellite } from "../types";
import type { Place } from "./agent-order";
import { config } from "./config";
import { DataServiceWatch } from "./data-services";
import { orm } from "./db";
import {
  currentServices,
  markGGuide,
  readChannels,
  savePrograms,
  settle,
  syncServicesOnly,
  widenServices,
} from "./epg";
import { emit } from "./events";
import { alertGround, forgetGround, GroundWatch } from "./ground-watch";
import { LineupWatch } from "./lineup-follow";
import { checkedAt, recordFailed } from "./reception";
import { resolveConflicts } from "./scheduler";
import { DIGITAL_DATA, importedService, programs, services } from "./schema";
import { chunks } from "./stream";
import { testTiming } from "./test-timing";
import { hasUnnamed, nameUnnamed } from "./tlv-names";
import {
  type AgentChannel,
  type AgentTuner,
  epgReadableChannel,
  getTuners,
  openWhenFree,
  serviceKey,
  TransportChangedError,
  TuneError,
  TunerBusyError,
  TunerUnusableError,
} from "./tuner";

const MIN = 60_000;
/** 同じチャンネルを取得し直すまでの間 (ms)。番組表は当日ぶんが直前まで書き換わる */
export const EPG_CHANNEL_INTERVAL = 6 * 60 * MIN;
/** 取得した直後は、どれだけ薄く見えても取得し直さない下限 (ms)。EIT が来ない局を毎周回選ばないため。使えなかった回は数えない (`collectChannel`) */
export const EPG_CHANNEL_RETRY = 2 * 60 * MIN;
/** 番組表がここまで埋まっていない局は周期を待たずに取得し直す (ms)。スキャンの直後や初回起動では全部が空なので、ここで先に埋まる */
const EPG_MIN_COVERAGE = 3 * 24 * 60 * MIN;
/** 1 チャンネルを開いておく上限 (ms)。普段は EIT が揃った時点で閉じる。5 分では先の日ぶんのセクションが一度も回ってこないことがある */
const EPG_CHANNEL_TIMEOUT = testTiming("EPG_CHANNEL_TIMEOUT", 10 * MIN);
/** 衛星の全局ぶんを 1 中継で読むとき (BS の初回と CS)、新しい局が出てこなくなってから閉じるまで (ms)。局ごとに流れてくる順がばらばらなため */
const EPG_SWEEP_SETTLE = testTiming("EPG_SWEEP_SETTLE", MIN);

/**
 * 取得した時刻 (`type:channel` ごと)。番組が 0 件だった回も「行った」と覚えるため。
 * 再起動をまたぐぶんは局の行から数える (`lastCollected`)
 */
const collected = new Map<string, number>();

/**
 * その物理チャンネルを最後に取得した時刻。**局の行の `epg_at` から数える。**
 *
 * **DB から起こす。** 覚えているだけだと Pod が入れ替わるたびに「1 度も行って
 * いない」に戻り、番組表が 7 日先まで埋まっているのに全チャンネルを回し直す。
 * `epg_at` は番組表 (EIT の schedule) を書いたときだけ進む (`epg.savePrograms`。録画とスキャンが読んだぶんも入る)。
 * 番組の行の `updated_at` で数えると、ライブが p/f を写しただけで「取得したばかり」になる。
 *
 * **数えるキーは局**で、チャンネルの名前では数えない。同じ TS を指す枠が 2 つあっても (実機の BS)、
 * 局で引けばどの枠から開いても同じ時刻が出る。
 */
function lastCollected(channels: AgentChannel[]): Map<string, number> {
  const perService = new Map<number, number>();
  for (const row of orm()
    .select({ id: services.id, at: services.epg_at })
    .from(services)
    .all()) {
    if (row.at !== null) perService.set(row.id, row.at);
  }

  const map = new Map<string, number>();
  for (const channel of channels) {
    const at = lastOf(perService, channel);
    if (at > 0) map.set(key(channel), at);
  }
  // 覚えているほうが新しければそちらを採る (取り込む番組が 0 件だった回)
  for (const [name, at] of collected) {
    if (at > (map.get(name) ?? 0)) map.set(name, at);
  }
  return map;
}

/**
 * そのチャンネルを最後に取得した時刻。**入っている局のうちいちばん新しいもの。**
 *
 * 1 本開けば入っている局が全部まとめて埋まるので、どれか 1 つでも新しければ
 * そのチャンネルは行ったばかり。一度も入っていなければ 0 (まっさら)。
 */
export function lastOf(
  perService: Map<number, number>,
  channel: AgentChannel,
): number {
  const times = perChannel(perService, channel);
  return times.length === 0 ? 0 : Math.max(...times);
}

/** チャンネルに入っている局それぞれの値。番組表に出てこない局は入れない */
function perChannel(
  perService: Map<number, number>,
  channel: AgentChannel,
): number[] {
  return channel.services
    .map((service) =>
      perService.get(
        serviceKey(channel.networkId, service.serviceId, channel.type),
      ),
    )
    .filter((value) => value !== undefined);
}

const key = (channel: AgentChannel) => `${channel.type}:${channel.channel}`;

interface CollectState {
  running: boolean;
  /** いま開いているチャンネル */
  active: string[];
  /** この周回で残っている数 */
  pending: number;
  /** この周回で回る数 (進み具合の分母) */
  total: number;
  /** 初回の、BS をネットワークごとに 1 中継で埋めている最中か (`firstSweeps`) */
  sweeping: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  /** 直近の周回で取り込んだ番組数 */
  programs: number;
  /** 人が押して、最優先で回している最中か */
  boosted: boolean;
}

let state: CollectState = {
  running: false,
  active: [],
  pending: 0,
  total: 0,
  sweeping: false,
  startedAt: null,
  finishedAt: null,
  programs: 0,
  boosted: false,
};

export function collectState(): CollectState {
  return state;
}

function update(patch: Partial<CollectState>): void {
  state = { ...state, ...patch };
  emit("tuners");
}

/**
 * 局ごとに番組表がどこまで先まで埋まっているか。
 *
 * **再起動しても分かる指標**なので、ここを見て「先に行くべきチャンネル」を決める。
 * 記憶だけで持っていると、Pod が入れ替わるたびに全チャンネルを回し直すことになる。
 */
function coverage(): Map<number, number> {
  const rows = orm()
    .select({
      service_id: programs.service_id,
      value: max(programs.end_at).mapWith(Number),
    })
    .from(programs)
    .groupBy(programs.service_id)
    .all();
  return new Map(rows.map((row) => [row.service_id, row.value]));
}

interface Work {
  channel: AgentChannel;
  /** この物理チャンネルに入っている局のうち、いちばん薄いものが埋まっている先の時刻 (`reachOf`) */
  reach: number;
  last: number;
}

/**
 * その物理チャンネルの番組表がどこまで先まで埋まっているか。
 *
 * 入っている局のうち**いちばん薄いもの**に合わせる。1 本開けば入っている局が
 * 全部まとめて埋まるので、1 局でも薄ければ行く値打ちがある。
 *
 * **番組表に出てこない局は数えない。** 数えると、その局を「0 まで
 * 埋まっている = いちばん薄い」と読んで、**毎周回そのチャンネルを選び直す**。
 * 番組表に出てこない局は次のもの。
 *
 * - **ワンセグ。** エージェントは TS にある全部の局を返すが、
 *   denpa は部分受信の局を取り込まない (`schema.importedService`)。地上波は
 *   ほぼ全局がこれを積んでいるので、数えると**地上波が丸ごと毎回対象になる**
 * - **放送を終えた枠と、受信できない局。** BS103 や、実機に残っている CS 24 局
 *
 * 番組表に出てこない局を外した結果、1 局も残らないチャンネルは 0 (まっさら) のままにする。
 * 入れたばかりのときはこれで正しく、あとは `EPG_CHANNEL_RETRY` が空回りを止める。
 */
export function reachOf(
  reach: Map<number, number>,
  channel: AgentChannel,
): number {
  const reaches = perChannel(reach, channel);
  return reaches.length === 0 ? 0 : Math.min(...reaches);
}

/**
 * この周回で回すチャンネルを選ぶ。
 *
 * 取得し直すのは「しばらく行っていない」か「番組表が薄い」チャンネル。
 * **薄いほうから先に**行く。スキャンの直後や初回起動では全部が空なので、
 * ここが効いて画面に番組が出るまでが早くなる。
 *
 * ただし**行った直後は行き直さない** (`EPG_CHANNEL_RETRY`)。開いても EIT が
 * 来ない局は永久に薄いままなので、これが無いと周回のたびに選ばれ続ける。
 */
export function pickChannels(
  channels: AgentChannel[],
  reachOf: (channel: AgentChannel) => number,
  lastOf: (channel: AgentChannel) => number,
  at: number,
): AgentChannel[] {
  const work: Work[] = channels.map((channel) => ({
    channel,
    reach: reachOf(channel),
    last: lastOf(channel),
  }));

  return work
    .filter((item) => at - item.last >= EPG_CHANNEL_RETRY)
    .filter(
      (item) =>
        item.reach - at < EPG_MIN_COVERAGE ||
        at - item.last >= EPG_CHANNEL_INTERVAL,
    )
    .sort((a, b) => a.reach - b.reach || a.last - b.last)
    .map((item) => item.channel);
}

/**
 * 1 回読んだ結果。`drain` が列へ戻すかを決める。
 *
 * - `read`: 開けて読んだ。揃った・上限で切った・受信できなかった (`failed`) のどれも入る
 * - `busy`: チューナーに空きが無かった (409)。チューナーは使っていない
 * - `cut`: 開けたが、こちらが閉じる前にストリームが切れた (取り合いで先になる要求に譲った・エージェントが切断した)。
 *   揃う前に例外無く終わった回も入る (`endedEarly`)
 * - `untuned`: エージェントが「選局できない」と返した (`TuneError`。同期しない・デバイスが無い)
 */
export type Outcome = "read" | "busy" | "cut" | "untuned";

/**
 * 1 チャンネル開いて、番組表が揃うまで読む。
 *
 * `whole` のときは**ほかの TS にある局の番組表も読む** (`firstSweeps`)。
 *
 * `last` が false の回は、選局できなくても受信できなかったと数えない。この周回で読み直すため (`drain`)
 */
async function collectChannel(
  /**
   * TS を受けられる所 (全部のエージェントのチャンネル)。どのエージェントで受けるかは振り分けに任せる (`tuner.openChannel`)。
   * 受信の記録は選局を送ったエージェントのものにする
   */
  places: readonly Place[],
  /** TS のチャンネル (並びのいちばん前のエージェントの控えのもの) */
  channel: AgentChannel,
  /** 全局読みのとき、来るはずの局 (service_id)。普段 (自分の中継だけ) は null */
  whole: number[] | null,
  last: boolean,
): Promise<{
  programs: number;
  complete: boolean;
  failed: boolean;
  outcome: Outcome;
}> {
  // TLV (4K の放送) の番組表は MH-EIT。読み方のほかは TS の EIT と同じ (`MmtEpgReader`)。TLV はケーブルだけなので全局読みは無い
  const tlv = (channel.transport ?? "ts") === "tlv";
  const reader = tlv
    ? new MmtEpgReader(Date.now)
    : new EpgReader(Date.now, {
        other: whole !== null,
        settle: EPG_SWEEP_SETTLE,
        expect: whole ?? [],
      });
  const controller = new AbortController();
  /** 上限まで読んだか。開けたのに上限まで何も来なかったら、受信できなかったと数える (`reception.ts`) */
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, EPG_CHANNEL_TIMEOUT);
  timer.unref?.();

  const label =
    whole !== null ? `${key(channel)} (${channel.type} 全局)` : key(channel);
  const startedAt = Date.now();
  update({ active: [...state.active, label] });
  /**
   * 開けたか。**使えなかった回は「行った」ことにしない。** 録画に譲って
   * 開けなかっただけの局まで `EPG_CHANNEL_RETRY` で休ませると、番組表が古くなる
   */
  let opened = false;
  /** TS が 1 バイトでも来たか。受信できたかの印 (`reception.ts`) */
  let received = false;
  /**
   * **衛星は放送の一覧 (NIT) も読み、変わっていればチャンネルを書き換える** (`lineup-follow.ts`)。
   * どの中継器にもネットワークの全部の TS が載っている。読むのは、最初の塊が届いてから `lineup-follow.ts` の `WATCH_FOR` の間だけ (SDT[other] がそろうまで)
   */
  const lineup = isSatellite(channel.type)
    ? new LineupWatch(channel.type)
    : null;
  /** 地上波なら、ついでに読む SDT (局の顔ぶれをスキャンの結果と比べる。`ground-watch.ts`) */
  const ground = channel.type === "GR" ? new GroundWatch(channel) : null;
  /** エージェントが「選局できない」と返したか (空き待ちやエージェントに繋がらないのは入れない) */
  let refused = false;
  /** そのうち、選んだチューナーが電源を入れ直すまで使えないと返されたか (503。`TunerUnusableError`) */
  let unusable = false;
  /** 空きが無かったか (409) */
  let busy = false;
  /** 開けたあと、こちらが閉じる前にストリームが切れたか */
  let cut = false;
  /** 選局の答えの形式が控えの形式と違ったか (`TransportChangedError`) */
  let changed = false;
  /** 選局を送った所。受信できなかった記録はここに付ける */
  let sentTo: Place | null = null;
  /** スキャンで局名を受信できず、仮の名前の局があるチャンネルか (`tlv-names.ts`) */
  const unnamed = hasUnnamed(channel);
  /** 仮の名前の局があるチャンネルで受信した局名の表。TLV は MH-SDT[actual]、TS は SDT[actual] (`tlv-names.ts`) */
  let heard: {
    networkId: number;
    streamId: number;
    services: readonly { serviceId: number; name: string }[];
  } | null = null;
  /** データ放送の局の PMT (Gガイドの局かを決める)。TS でデータ放送の局があるチャンネルを開けたときだけ */
  let pmts: DataServiceWatch | null = null;
  /*
   * **読みながら少しずつ保存する。** 揃うまで待ってからまとめて書くと、全局読みの
   * 数分のあいだ画面に何も出ない。今日・明日の番組は先に流れてくるので、開いて
   * 数十秒で番組表が埋まり始める。予約の組み直しは周回の終わりにまとめて (`settle`)
   */
  let saved = 0;
  let flushedAt = Date.now();
  const flush = () => {
    flushedAt = Date.now();
    const batch = reader.takeChanged();
    if (batch.length === 0) return;
    /*
     * 書けなくても読むのはやめない。読み取りの失敗 (下の catch) と混ざると
     * 「使えなかった」と出て、理由が追えなくなる。最後にまとめて書き直すので、
     * 書けなかったぶんは `reader` に戻しておく
     */
    try {
      saved += savePrograms(batch, { type: channel.type });
      emit("programs");
    } catch (error) {
      reader.requeue(batch);
      console.warn(`[epg] ${label} の番組表を書けませんでした: ${error}`);
    }
  };
  try {
    /*
     * **空きが無ければ少し待って掛け直す** (`openWhenFree`)。前のチャンネルを閉じたことがエージェントに
     * 届くのは非同期なので、閉じた直後に次を開くと、自分が使っていたチューナーがまだ塞がって見える。
     * **選局の答えの形式が控えと違えば読まない** (`expectTransport`)。TS の読み方で TLV を読んでも、その逆でも、何も取れない
     */
    const answer = await openWhenFree(
      channel.type,
      places,
      controller.signal,
      `epg ${channel.channel}`,
      // 押されている間は、開くたびに取り合いで先になる順で取る
      boosted ? config.priority.epgNow : config.priority.epg,
      () => controller.signal.aborted,
      channel.transport ?? "ts",
    );
    sentTo = answer.place;
    const stream = answer.stream;
    opened = true;
    /*
     * **局の名前の幅も放送から取り直す** (`epg.widenServices`)。SDT は 1 秒足らずで来るので、
     * 読めたら手放す (その先のパケットまで 2 度パースしない)。来ないまま `SDT_LIMIT` を過ぎても手放す
     */
    let sdt: ServiceReader | null = tlv ? null : new ServiceReader();
    let sdtBytes = 0;
    /*
     * **データ放送の局の PMT も読み、Gガイドの局かを決める** (`data-services.ts`・`epg.markGGuide`)。PMT は 1 秒足らずで
     * 全部来るので、読めたら読むのをやめる。来ないまま `SDT_LIMIT` を過ぎてもやめ、読めた局だけ決める。上限は SDT と同じにしている (どちらも数秒で来る表で、来ないときに読み続ける量の目安が同じため)
     */
    const dataServices = tlv
      ? []
      : channel.services
          .filter(
            (service) =>
              service.serviceType === DIGITAL_DATA && importedService(service),
          )
          .map((service) => service.serviceId);
    if (dataServices.length > 0)
      pmts = new DataServiceWatch(channel.transportStreamId, dataServices);
    /** 読んでいる間の `pmts`。読むのをやめたら null */
    let pmtReading: DataServiceWatch | null = pmts;
    let pmtBytes = 0;
    /*
     * **スキャンで局名を受信できなかった TLV の局は、MH-SDT[actual] も読む** (`tlv-names.ts`)。何秒おきに来るか分からないので、
     * 来るまで読み続ける (表を 2 度パースするのは、仮の名前の局があるチャンネルだけ)
     */
    let names: TlvServiceReader | null =
      tlv && unnamed ? new TlvServiceReader() : null;
    for await (const chunk of chunks(stream)) {
      received ||= chunk.length > 0;
      lineup?.feed(chunk);
      ground?.feed(chunk);
      if (pmtReading !== null) {
        pmtReading.feed(chunk);
        pmtBytes += chunk.length;
        if (pmtReading.done || pmtBytes > SDT_LIMIT) pmtReading = null;
      }
      if (names !== null) {
        names.feed(chunk);
        const table = names.transport;
        if (table !== null) {
          heard = {
            networkId: table.originalNetworkId,
            streamId: table.tlvStreamId,
            services: table.services,
          };
          names = null;
        }
      }
      if (sdt !== null) {
        sdt.feed(chunk);
        sdtBytes += chunk.length;
        if (sdt.transport === null && sdtBytes > SDT_LIMIT) {
          sdt = null;
        } else if (sdt.transport !== null) {
          // 仮の名前の局があるチャンネル (ロックしなかった TS を NIT から入れた) なら、あとで局名を書き換える (`tlv-names.ts`)
          if (unnamed)
            heard = {
              networkId: sdt.transport.originalNetworkId,
              streamId: sdt.transport.transportStreamId,
              services: sdt.transport.services,
            };
          try {
            widenServices(
              sdt.transport.originalNetworkId,
              sdt.transport.services,
              channel.type,
            );
          } catch (error) {
            console.warn(`[epg] ${label} の局名を書けませんでした: ${error}`);
          }
          sdt = null;
        }
      }
      // `feed` の返りは「番組が増えたか」。揃ったかは増えたときだけ見る
      if (reader.feed(chunk) && reader.complete) break;
      if (Date.now() - flushedAt >= FLUSH_EVERY) flush();
    }
    cut = endedEarly({
      opened,
      aborted: controller.signal.aborted,
      complete: reader.complete,
    });
    if (cut)
      console.warn(
        `[epg] ${label}: 揃う前にエージェントがストリームを閉じました`,
      );
  } catch (error) {
    // 使えなかった・途中で切れた。**読めたところまでは取り込む。**
    // 電波が弱い局で 1 件も入らないより、半分でも埋まっているほうがいい
    if (!controller.signal.aborted) {
      console.warn(`[epg] ${label} の番組表を取得できませんでした: ${error}`);
    }
    refused = error instanceof TuneError;
    unusable = error instanceof TunerUnusableError;
    if (error instanceof TuneError) sentTo ??= error.place;
    busy = error instanceof TunerBusyError;
    cut = opened && !controller.signal.aborted;
    changed = error instanceof TransportChangedError;
  } finally {
    clearTimeout(timer);
    controller.abort();
    update({ active: state.active.filter((name) => name !== label) });
  }

  /*
   * 自分の TS (TLV ストリーム) の表なら、仮の局名を放送の局名にする (`tlv-names.ts`)。
   * 仮の名前の局は、MH-SDT[actual] が来なかった 4K の局と、ロックしなかった TS を NIT から入れたチャンネルの局
   */
  if (
    heard !== null &&
    heard.networkId === channel.networkId &&
    heard.streamId === channel.transportStreamId
  ) {
    try {
      const renamed = await nameUnnamed(
        heard.networkId,
        heard.streamId,
        heard.services,
        tlv ? "tlv" : "ts",
      );
      if (renamed > 0)
        console.log(
          `[epg] ${label}: ${tlv ? "MH-SDT" : "SDT"} で ${renamed} 局の局名を受信したので、仮の名前から書き換えました`,
        );
    } catch (error) {
      console.warn(`[epg] ${label} の局名を書けませんでした: ${error}`);
    }
  }

  // 読めた PMT から、データ放送の局が Gガイドの局かを書く (`epg.markGGuide`)。PMT が来なかった局は決めない
  if (pmts !== null) {
    try {
      markGGuide(label, channel.networkId, channel.type, pmts.found());
    } catch (error) {
      console.warn(
        `[epg] ${label} のデータ放送の局が Gガイドの局かを書けませんでした: ${error}`,
      );
    }
  }

  /*
   * **受信できなかったことを残す** (`reception.ts`)。BS と CS は放送の一覧から作るので、受信できないチャンネルも入る。
   * 受信できたことは、選局できたときに `tuner.openChannel` が残す (ライブや録画の選局も同じ)。
   * 選局できなかった回も「行った」と覚える (受信できないチャンネルを周回のたびに選び直さない)。
   * 開けたのに何も来ないまま終わった回は、上限まで待ったときだけ数える (録画やライブに譲った・止めたときは数えない)。
   * 選局できなかった回も、この周回で読み直すとき (`last` が false) はまだ数えない
   */
  lineup?.follow();
  ground?.compare();
  const failed = receptionFailed({
    received,
    refused,
    unusable,
    opened,
    timedOut,
    last,
  });
  if (failed) {
    collected.set(key(channel), Date.now());
    if (
      sentTo !== null &&
      recordFailed(sentTo.agent, channel.type, sentTo.channel)
    ) {
      console.warn(
        `[epg] ${label} を受信できないチャンネルにしました (続けて選局できませんでした)`,
      );
    }
  }
  // 地上波は外さずに知らせる (続けて選局できない・局の顔ぶれがスキャンの結果と違う)
  if (channel.type === "GR") alertGround();
  /*
   * 形式が控えと違った回も「行った」と覚える。スキャンし直すまで答えは変わらないので、周回のたびに選び直さない
   * (電波は来ているので、受信できなかったとは数えない)
   */
  if (changed) collected.set(key(channel), Date.now());

  /*
   * **どれだけ使っていたかと、なぜ離したかを残す。**
   *
   * 揃えば早く離すのは denpa だけがやっていることなので (よそは時間で
   * 打ち切る)、そこが効いていないと**何も出力せずに 1 台 10 分ずつ占有し続ける**。
   * 上限まで使ったとき、揃わなかったのか電波が欠けていたのかを記録から追えるようにする。
   */
  if (opened) {
    /*
     * **1 件も取れなくても「行った」と覚える。** 番組の行から数え直すだけだと、
     * EIT が来ない局の `last` が永久に 0 のままで、周回のたびに選ばれ続ける
     */
    collected.set(key(channel), Date.now());
    const secs = Math.round((Date.now() - startedAt) / 1000);
    if (reader.complete) {
      console.log(`[epg] ${label}: 揃ったので ${secs} 秒で離しました`);
    } else {
      const why = reader.shortfall();
      console.warn(
        `[epg] ${label}: 揃わないまま ${secs} 秒で離しました` +
          `${why.length === 0 ? "" : ` (${why.slice(0, 4).join(" / ")})`}`,
      );
    }
  }

  flush();
  // 同じ番組を何度か書いているので、数えるのは読めた番組の数まで
  return {
    programs: Math.min(saved, reader.all().length),
    complete: opened && reader.complete,
    failed,
    outcome: busy ? "busy" : cut ? "cut" : refused ? "untuned" : "read",
  };
}

/**
 * 開けたストリームが、揃う前に例外を送出せずに終わったとき、途中で切れた (`cut`) と数えるか。
 * エージェントがストリームをきれいに閉じるのは、引き継ぎ (`after`) で正常に終わらせた利用者だけで
 * (docs/agent.md「選ぶ順の約束」の 4)、番組表の取得は `after` に入らない。取り上げられたときは接続を壊すので例外になる。
 * それでも例外無く終わったなら、間の経路が接続を閉じたなどで読み終えたのではないので、揃っていなければ
 * 途中で切れた回と同じく列へ戻して読み直す (`drain`)。こちらが閉じた (上限・止めた) 回は数えない
 */
export function endedEarly(read: {
  opened: boolean;
  aborted: boolean;
  complete: boolean;
}): boolean {
  return read.opened && !read.aborted && !read.complete;
}

/**
 * 1 回読んだ結果を「受信できなかった」に数えるか (`reception.ts`)。数えるのは、選局できなかった最後の回
 * (`last`) と、開けたのに上限まで待っても何も来なかった回だけ。空きが無かった回 (開いていない) と、
 * 途中で切れた回 (上限より前に終わる) は数えない。
 *
 * **チューナーが使えないと返された回 (`unusable`) も数えない。** エージェントが「選んだチューナーは電源を入れ直すまで使えない」
 * と返すのは (503。IT930x のブリッジのバッファが溢れたときと、受信機を初期化できなかったとき。`tuner.TunerUnusableError`)、機材の問題でチャンネルの問題ではない
 * (docs/data.md)
 */
export function receptionFailed(read: {
  received: boolean;
  refused: boolean;
  unusable: boolean;
  opened: boolean;
  timedOut: boolean;
  last: boolean;
}): boolean {
  return (
    !read.received &&
    ((read.refused && !read.unusable && read.last) ||
      (read.opened && read.timedOut))
  );
}

/** SDT を待つ上限 (`collectChannel`)。BS の数秒ぶん。SDT は 2 秒に 1 回は流れる */
const SDT_LIMIT = 32 * 1024 * 1024;

/** 読みながら保存する間隔 (`collectChannel`) */
const FLUSH_EVERY = 30_000;

/** 走っている周回。重なった呼び出しはこれに合流する */
let inflight: Promise<number> | null = null;

/** 人が押して待っている間だけ立つ。開くたびに読むので、走っている回にも効く */
let boosted = false;

export function collectOnce(): Promise<number> {
  /*
   * **走っている最中に呼ばれたら、その回に合流する。** 断って 0 を返していると、
   * 起動直後の 1 周と手で押したぶんが重なったときに「取り込めていない」ように見える
   */
  if (inflight !== null) return inflight;
  inflight = run().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** 走っている回のあとに 1 回だけ回すもの。重なった呼び出しはこれに合流する */
let following: Promise<number> | null = null;

/**
 * **局が替わったあとに取得する。** 走っている回は、始めに読んだ局の一覧で回り続ける。合流すると、
 * 増えた局は次の周期 (`runtime.ts` の `EPG_COLLECT_INTERVAL`) まで空のままになるので、終わるのを待ってもう 1 回回す
 * (2 回目が開くのは、番組表が薄いか、しばらく取得していないチャンネルだけ。`pickChannels`)
 */
export function collectChanged(): Promise<number> {
  if (inflight === null) return collectOnce();
  following ??= inflight
    .catch(() => 0)
    .then(() => {
      following = null;
      return collectOnce();
    });
  return following;
}

/**
 * **いますぐ、全チューナーで、最優先で取得する。**
 *
 * 入れたばかりのときのためのもの。普段の周回 (`collectOnce`) は録画・ライブ・
 * スキャン・衛星のロゴを積んだ中継 (`config.priority.carousel`) に譲るので、他が動いていると番組表がなかなか埋まらない。
 * 押されている間は**録画とライブ以外には全部譲らせて**取得する (`config.priority.epgNow`)。
 *
 * **既に回っている最中なら、その回を取り合いで先にする。** 開くのは 1 チャンネルずつなので、
 * 次に開くところから効く (待たせて仕切り直すより早い)。
 */
export function collectNow(): Promise<number> {
  boosted = true;
  update({ boosted: true });
  return collectOnce().finally(() => {
    boosted = false;
    update({ boosted: false });
  });
}

/**
 * **番組表に詳細を流していない種別。** 中継ごとに開いても取れるものが変わらないので、
 * いつもネットワークごとに 1 中継で全局ぶんを読む (`networkSweeps`)。
 *
 * CS は自分の中継のぶんにも詳細 (`0x58-0x5F`) が 1 つも来ない (実測。docs/data.md)。
 * 1 中継を約 3 分読めば、そのネットワークの全局の基本が 7 日先まで揃う
 */
const WHOLE_ONLY = new Set(["CS"]);

/**
 * **初回は、BS をネットワークごとに 1 つの中継で先に埋める。**
 *
 * BS はどの中継にもネットワーク全局ぶんの番組表 (基本) が流れている。
 * 1 つ読めば約 6 分で 45 局ぶんが 7 日先まで揃う (実測。docs/data.md)。中継を
 * 1 つずつ回ると衛星のチューナー 2 台で数十分かかり、その間は番組表が空のまま。
 *
 * **詳細 (番組内容・出演者) は自分の中継にしか流れていない** ので、そのあと
 * いつもどおり中継ごとに回って足す。初回はどの中継も「まっさら」なので、
 * 同じ周回の続きで必ず回る。CS は詳細が無いので、いつも全局読み (`WHOLE_ONLY`)。
 *
 * 「初回」は、そのネットワークの局に番組が 1 件も無いとき。受信できない局が
 * 残っていても、ほかの局が埋まっていれば動かない (毎周回 6 分ずつ塞がない)。
 *
 * **地上波と CATV は全局読みをしない。** CATV は自分の TS の番組表だけを読む (地上波と同じ)。
 * BS を再送信する CATV の TS はネットワーク ID が BS と同じ 4 だが、`isSatellite` で外れるので BS の束に混ざらない
 */
export function firstSweeps(
  channels: AgentChannel[],
  reach: Map<number, number>,
  lastOf: (channel: AgentChannel) => number = () => 0,
): AgentChannel[] {
  const byNetwork = new Map<string, AgentChannel[]>();
  for (const channel of channels) {
    if (!isSatellite(channel.type) || WHOLE_ONLY.has(channel.type)) continue;
    const network = `${channel.type}:${channel.networkId}`;
    byNetwork.set(network, [...(byNetwork.get(network) ?? []), channel]);
  }
  const sweeps: AgentChannel[] = [];
  for (const members of byNetwork.values()) {
    const filled = members.some((channel) =>
      channel.services.some((service) =>
        reach.has(
          serviceKey(channel.networkId, service.serviceId, channel.type),
        ),
      ),
    );
    // いちばん長く行っていない中継から。受信できない中継に当たり続けない
    if (!filled)
      sweeps.push([...members].sort((a, b) => lastOf(a) - lastOf(b))[0]!);
  }
  return sweeps;
}

/**
 * 詳細の無い種別 (`WHOLE_ONLY`) の、この周回で読むべきものを**ネットワークごとに 1 中継**へまとめる。
 * そのネットワークの中継が 1 つでも選ばれていれば、`sweepOrder` の先頭の中継で全局を読む
 */
export function networkSweeps(
  targets: AgentChannel[],
  channels: AgentChannel[],
  checkedOf: (channel: AgentChannel) => number,
): AgentChannel[] {
  const wanted = new Set(
    targets.filter((c) => WHOLE_ONLY.has(c.type)).map((c) => c.networkId),
  );
  return [...wanted].map(
    (network) => sweepOrder(channels, network, checkedOf)[0]!,
  );
}

/**
 * 全局読みで開く中継の順。**受信できるかをいちばん長く確かめていない中継から** (一度も確かめていないものが先)。
 *
 * 番組の行の時刻では選べない。1 中継の全局読みでネットワークの全局の番組が新しくなるので、
 * どの中継も同じ時刻になり、いつも先頭の中継 (CS02・CS04) ばかり開く。受信できたかは
 * 開いた中継にしか残らないので、ほかの中継がずっと「確認中」のままになる (`reception.ts`)
 */
export function sweepOrder(
  channels: AgentChannel[],
  network: number,
  checkedOf: (channel: AgentChannel) => number,
): AgentChannel[] {
  return channels
    .filter((c) => WHOLE_ONLY.has(c.type) && c.networkId === network)
    .sort((a, b) => checkedOf(a) - checkedOf(b));
}

/**
 * 詳細の無い種別の全局読みが受信できなかったときに、代わりに読む中継 (`order` の次の中継)。
 * ネットワークごとに 1 回まで (`replaced` に足す)。替えないときは undefined
 */
export function replacement(
  job: { channel: AgentChannel; whole: number[] | null },
  failed: boolean,
  replaced: Set<number>,
  order: (network: number) => AgentChannel[],
): { channel: AgentChannel; whole: number[] } | undefined {
  const { channel, whole } = job;
  if (whole === null || !failed || !WHOLE_ONLY.has(channel.type)) return;
  if (replaced.has(channel.networkId)) return;
  replaced.add(channel.networkId);
  const next = order(channel.networkId).find((c) => c !== channel);
  return next === undefined ? undefined : { channel: next, whole };
}

/**
 * 読み終えた 1 本が、初回の全局読み (`first`) の 1 つを終えたか。画面の「詳細はあとで足す」は、これが
 * `first` の数だけ来たら消す。**列へ戻した読み直し (`whole: null`) は数えない。** 同じ中継の全局読みを
 * 数え終えたあとなので、数えると二重に減り、ほかの全局読みが終わる前に 0 になる
 */
export function firstSweepDone(
  job: { channel: AgentChannel; whole: number[] | null },
  first: readonly AgentChannel[],
): boolean {
  return job.whole !== null && first.includes(job.channel);
}

/**
 * **並べる処理の数と、それぞれが引く種別。** 番組表の取得がいま使えるチューナー 1 台につき 1 つ。
 *
 * 使えるのは、無効でなく (`rank` がある)、**取り合いで自分と同じか先になる利用者がいない**チューナー
 * (エージェントの選び方と同じ。docs/agent.md「選ぶ順の約束」の 2)。ライブや録画が使っているチューナーまで
 * 数えると、溢れた処理がエージェントに 409 で断られ続ける
 */
export function laneTypes(
  tuners: readonly Pick<AgentTuner, "disabled" | "rank" | "types" | "users">[],
  priority: number,
): string[][] {
  return tuners
    .filter(
      (tuner) =>
        !tuner.disabled &&
        tuner.rank !== null &&
        tuner.users.every((user) => user.priority < priority),
    )
    .map((tuner) => [...tuner.types]);
}

/** 空きが無かった処理が、ほかに読んでいる処理が無いときに待つ長さ (ms。`drain`) */
const BUSY_BACKOFF = 30_000;

/**
 * ほかに読んでいる処理が無いのに空きが無かった回を、続けて何回まで待つか (`drain`)。
 * 録画とライブで全部のチューナーが塞がっているとき、周回を `BUSY_BACKOFF` × この回数 (5 分) で終える
 */
const IDLE_LIMIT = 10;

/** 途中で切れた 1 件を、この周回で何回まで読み直すか (`drain`) */
const CUT_LIMIT = 3;

/**
 * この回で終わったら列へ戻さないか (`drain`)。`tune` は選局できなかったとき、`cut` は途中で切れたとき。
 * `tune` が true の回だけ、選局できなかったことを受信できなかったと数える
 */
export interface Last {
  tune: boolean;
  cut: boolean;
}

/**
 * **列を、並べた処理 (`lanes`。1 つが引く種別) で引き切る。** 空きが無かった・途中で切れた 1 件は落とさずに列へ戻す。
 *
 * - **空きが無かったら (`busy`)** 列の先頭へ戻す。ほかに読んでいる処理があれば、どれかが 1 件を終えるまで待つ
 *   (チューナーが 1 台空く)。無ければ `backoff` だけ待って掛け直し、それが続けて `idleLimit` 回を超えたら
 *   この周回は残りを読まずに終える (次の周回で選び直す)
 * - **途中で切れたら (`cut`)** 列の先頭へ戻す。1 件につき `CUT_LIMIT` 回まで
 * - **選局できなかったら (`untuned`)** 1 回だけ列の後ろへ戻す。どのチューナーを使うかはエージェントが決めるので
 *   (docs/agent.md「選ぶ順の約束」)、読み直しが別のチューナーに入るのは、先のチューナーが塞がっているときだけ。
 *
 * `attempt` には、この回で終わったら列へ戻さないか (`Last`) を渡す。戻さない回は、読み終えたあとの処理
 * (全局読みの読み直し・中継の替え) をする
 *
 * 空きが無かった・選局できなかった回は「受信できない」に数えない (`collectChannel`)
 */
export async function drain<J extends { channel: { type: string } }>(
  queue: J[],
  lanes: readonly (readonly string[])[],
  attempt: (job: J, last: Last) => Promise<Outcome>,
  options: {
    backoff?: number;
    idleLimit?: number;
    /** 待つ。`freed` はどれかの処理が 1 件を終えたら解決する */
    wait?: (ms: number, freed: Promise<void>) => Promise<void>;
    /** 1 件を列へ戻したとき (進み具合の残りを足す) */
    requeued?: (job: J) => void;
    /** 空きを待ちきれず、列に残っていたものを読まずに落としたとき */
    dropped?: (jobs: J[]) => void;
  } = {},
): Promise<void> {
  const backoff = options.backoff ?? BUSY_BACKOFF;
  const idleLimit = options.idleLimit ?? IDLE_LIMIT;
  const wait =
    options.wait ??
    ((ms: number, freed: Promise<void>) =>
      Promise.race([freed, Bun.sleep(ms)]));
  const cuts = new Map<J, number>();
  const retuned = new Set<J>();
  /** いま読んでいる (チューナーを使っているかもしれない) 処理の数 */
  let reading = 0;
  /** ほかに読んでいる処理が無いのに空きが無かった回 (続けて) */
  let idle = 0;
  let gaveUp = false;
  let release = () => {};
  let freed = new Promise<void>((resolve) => (release = resolve));
  const free = () => {
    release();
    freed = new Promise<void>((resolve) => (release = resolve));
  };
  const back = (job: J, front: boolean) => {
    if (front) queue.unshift(job);
    else queue.push(job);
    options.requeued?.(job);
  };
  const take = (types: readonly string[]) => {
    if (gaveUp) return undefined;
    const at = queue.findIndex((job) => types.includes(job.channel.type));
    return at === -1 ? undefined : queue.splice(at, 1)[0];
  };

  const lane = async (types: readonly string[]) => {
    try {
      for (;;) {
        const job = take(types);
        if (job === undefined) return;
        reading++;
        let outcome: Outcome;
        try {
          outcome = await attempt(job, {
            tune: retuned.has(job),
            cut: (cuts.get(job) ?? 0) >= CUT_LIMIT,
          });
        } finally {
          reading--;
        }
        if (outcome === "busy") {
          back(job, true);
          if (reading > 0) {
            await freed;
            continue;
          }
          if (++idle > idleLimit) {
            gaveUp = true;
            options.dropped?.(queue.splice(0));
            return;
          }
          await wait(backoff, freed);
          continue;
        }
        idle = 0;
        if (outcome === "cut") {
          const times = (cuts.get(job) ?? 0) + 1;
          cuts.set(job, times);
          // 超えたら戻さない (切れた理由は `collectChannel` が回ごとに出力している)
          if (times <= CUT_LIMIT) back(job, true);
        } else if (outcome === "untuned" && !retuned.has(job)) {
          retuned.add(job);
          back(job, false);
        }
        free();
      }
    } finally {
      // 抜けたことも知らせる。待っている処理が、読んでいる処理のいないまま待ち続けない
      free();
    }
  };
  /*
   * **列にある種別は、どれも少なくとも 1 つの処理が引く。** チューナーが塞がっている種別は `laneTypes` に入らないので、
   * その種別を 1 つの処理にまとめて引かせる。塞がっていれば上の決まりどおり待ち、待ちきれなければ記録して落とす
   * (`dropped`)。その種別が記録も無く抜けないようにする
   */
  const covered = new Set(lanes.flat());
  const orphans = [...new Set(queue.map((job) => job.channel.type))].filter(
    (type) => !covered.has(type),
  );
  // 1 つが例外で抜けても、残りが読み終えるまで待つ (先に返すと、次の周回と同時に読む)
  const ended = await Promise.allSettled(
    (orphans.length > 0 ? [...lanes, orphans] : lanes).map(lane),
  );
  for (const result of ended)
    if (result.status === "rejected") throw result.reason;
}

/**
 * **全部のエージェントの控えを、回るチャンネルの一覧にまとめる。** 番組表は TS ごとに 1 回取得し、どのエージェントで受けるかは
 * 振り分け (`tuner.openChannel`) に任せる。
 *
 * - `channels`: 回るチャンネル。その TS を最初に控えに持っていたエージェント (並びの前のもの) の控えのチャンネルで、
 *   ほかのエージェントの同じ TS のチャンネルは入れない。名前は進み具合とログに出る
 * - `placesOf`: そのチャンネルの TS を受けられる所 (そのチャンネル、続けてほかのエージェントのチャンネル)
 * - `homeOf`: そのチャンネルを控えに持つエージェント (受信の記録を引く)
 *
 * エージェントが 1 台なら、その控えのまま (同じ TS を指すチャンネルが 2 つあれば、今までどおり両方回る)
 */
export function byTransportStream(
  read: readonly { agent: number; channels: readonly AgentChannel[] }[],
): {
  channels: AgentChannel[];
  placesOf: (channel: AgentChannel) => Place[];
  homeOf: (channel: AgentChannel) => number;
} {
  const tsKey = (c: AgentChannel) =>
    [c.type, c.networkId, c.transportStreamId].join(":");
  /** TS → 最初に控えに持っていたエージェント */
  const owner = new Map<string, number>();
  /** TS → ほかのエージェントで受ける所 (エージェントごとに控えの前のほう 1 つ) */
  const others = new Map<string, Place[]>();
  const home = new Map<AgentChannel, number>();
  const channels: AgentChannel[] = [];
  for (const { agent, channels: list } of read) {
    for (const channel of list) {
      const ts = tsKey(channel);
      const first = owner.get(ts);
      if (first === undefined) owner.set(ts, agent);
      else if (first !== agent) {
        const more = others.get(ts) ?? [];
        if (!more.some((place) => place.agent === agent))
          more.push({ agent, channel: channel.channel });
        others.set(ts, more);
        continue;
      }
      // 同じエージェントの中で同じ TS を指すチャンネルは、今までどおりそれぞれ回る
      channels.push(channel);
      home.set(channel, agent);
    }
  }
  return {
    channels,
    placesOf: (channel) => [
      { agent: home.get(channel)!, channel: channel.channel },
      ...(others.get(tsKey(channel)) ?? []),
    ],
    homeOf: (channel) => home.get(channel)!,
  };
}

async function run(): Promise<number> {
  // 全部のエージェントの控えを読む。読めなかったエージェントは飛ばす (`readChannels`)
  const read = await readChannels().catch(() => []);
  if (read.length === 0) return 0;
  // 局の一覧はここでも取り込んでおく。スキャンの直後に呼ばれることがある
  syncServicesOnly(read);
  const { channels: all, placesOf, homeOf } = byTransportStream(read);
  if (all.length === 0) return 0;
  forgetGround(all);
  // 番組表を読める局が 1 つも無いチャンネル (EIT がスクランブルされた SKY など) は番組表を取得しない (`epgReadableChannel`。番組表に出さないので要らない)
  const channels = all.filter(epgReadableChannel);
  if (channels.length === 0) return 0;

  const reach = coverage();
  const at = Date.now();
  const thinnest = (channel: AgentChannel) => reachOf(reach, channel);

  const last = lastCollected(channels);
  const lastOf = (channel: AgentChannel) => last.get(key(channel)) ?? 0;
  /*
   * 全局読みの種別は**ネットワークで 1 つの時刻**にする。全局読みで開くのは 1 中継だけなので、
   * 中継ごとの時刻だと残りが「行っていない」に見え、受信できない局のある中継が
   * 周回のたびにネットワークごと読み直させる
   */
  const networkLast = (channel: AgentChannel) =>
    WHOLE_ONLY.has(channel.type)
      ? Math.max(
          0,
          ...channels
            .filter(
              (c) =>
                c.type === channel.type && c.networkId === channel.networkId,
            )
            .map(lastOf),
        )
      : lastOf(channel);

  /*
   * 押されたときは**選り好みしない。**
   *
   * 普段は「薄い」か「しばらく行っていない」チャンネルだけ回るので、
   * 取得し終えた直後に押すと 1 つも回らず、何も起きていないように見える。
   * 押した人は「いま取得し直したい」なので、全部回って薄いほうから行く
   */
  const targets = boosted
    ? [...channels].sort((a, b) => thinnest(a) - thinnest(b))
    : pickChannels(channels, thinnest, networkLast, at);

  // 行ったばかりなら休ませる (局が来なかったネットワークで毎周回 6 分ずつ塞がない)
  const first = firstSweeps(channels, reach, lastOf).filter(
    (channel) => at - lastOf(channel) >= EPG_CHANNEL_RETRY,
  );
  const checked = new Map(read.map((r) => [r.agent, checkedAt(r.agent)]));
  const checkedOf = (channel: AgentChannel) =>
    checked.get(homeOf(channel))?.get(key(channel)) ?? 0;
  const sweeps = [...first, ...networkSweeps(targets, channels, checkedOf)];
  // 全局ぶんを読んだ中継は、自分の中継の詳細もそこで取れている。続きでは回らない
  const rest = targets.filter(
    (channel) => !sweeps.includes(channel) && !WHOLE_ONLY.has(channel.type),
  );
  const total = sweeps.length + rest.length;
  if (total === 0) return 0;

  /*
   * 全局読みで来るはずの局。**DB にある局だけ** (ワンセグなどの取り込まない局は入っていない)。
   * 全部見えて揃えばすぐ閉じる
   */
  const known = new Set(
    orm()
      .select({ id: services.id })
      .from(services)
      .where(currentServices())
      .all()
      .map((row) => row.id),
  );
  const expect = (sweep: AgentChannel) =>
    channels
      .filter((c) => c.type === sweep.type && c.networkId === sweep.networkId)
      .flatMap((c) => c.services.map((service) => service.serviceId))
      .filter((serviceId) =>
        known.has(serviceKey(sweep.networkId, serviceId, sweep.type)),
      );

  // 押されている間は取り合いで先になる順で開く (`collectChannel`)。並べる数も、その順で使えるチューナーで数える
  const lanes = laneTypes(
    await getTuners().catch(() => []),
    boosted ? config.priority.epgNow : config.priority.epg,
  );

  update({
    running: true,
    startedAt: at,
    finishedAt: null,
    pending: total,
    total,
    // 画面の「詳細はあとで足す」は BS の初回だけ。CS はいつもの全局読み
    sweeping: first.length > 0,
    programs: 0,
  });
  let programs = 0;
  /** 番組を書いた回があるか。列へ戻した回が書いたぶんも、周回の終わりに予約へ反映する (`settle`) */
  let saved = false;
  try {
    /*
     * **1 台に 1 つの処理。** 種別ごとに「その種別のチューナー台数」だけ並べると、
     * BS と CS を同時に取得するとき衛星の台数を二重に数える (同じ 2 台が
     * BS でも CS でも 1 台ぶんに見える)。1 つの列を全チューナーで引けば数は合う。
     * 数えるのは番組表の取得がいま使えるチューナーだけ (`laneTypes`)。それでも断られたら列へ戻す (`drain`)
     */
    let sweepsLeft = first.length;
    /** 全局読みが受信できず、この周回でほかの中継に替えたネットワーク */
    const replaced = new Set<number>();
    // 全局ぶんを読む中継を列の先頭に置く。衛星のチューナーが最初に取る
    const queue: { channel: AgentChannel; whole: number[] | null }[] = [
      ...sweeps.map((channel) => ({ channel, whole: expect(channel) })),
      ...rest.map((channel) => ({ channel, whole: null })),
    ];
    const attempt = async (
      job: (typeof queue)[number],
      last: Last,
    ): Promise<Outcome> => {
      update({ pending: state.pending - 1 });
      const result = await collectChannel(
        placesOf(job.channel),
        job.channel,
        job.whole,
        last.tune,
      );
      if (result.programs > 0) saved = true;
      /*
       * 列へ戻る回 (空きが無かった・途中で切れた・選局をやり直す) は、読み終えたあとの処理をしない。
       * 取り込んだ番組も数えない (読み直した回に同じ番組をもう一度数える)
       */
      if (
        result.outcome === "busy" ||
        (result.outcome === "cut" && !last.cut) ||
        (result.outcome === "untuned" && !last.tune)
      )
        return result.outcome;
      programs += result.programs;
      /*
       * 全局読みが揃わないまま上限で切れたら、その中継の詳細も欠けている。
       * 列の後ろへ戻して、いつもどおり自分の中継ぶんを読み直す
       * (詳細の無い種別は、読み直しても取れるものが無い)
       */
      if (
        job.whole !== null &&
        !result.complete &&
        !WHOLE_ONLY.has(job.channel.type)
      ) {
        queue.push({ channel: job.channel, whole: null });
        update({ pending: state.pending + 1, total: state.total + 1 });
      }
      /*
       * 詳細の無い種別の全局読みが受信できなかったら、**この周回のうちに次の中継で読み直す。**
       * 受信できない中継の番が来ても、そのネットワークの番組表を止めない
       * (失敗した中継も「行った」と覚えるので、そのままだと次に取得し直すときまで延びる)。
       * 替えるのはネットワークごとに 1 回まで。どれも受信できないとき (アンテナの不調) に、
       * 中継を全部開いて回らない
       */
      const next = replacement(job, result.failed, replaced, (network) =>
        sweepOrder(channels, network, checkedOf),
      );
      if (next !== undefined) {
        queue.push(next);
        update({ pending: state.pending + 1, total: state.total + 1 });
      }
      if (firstSweepDone(job, first) && --sweepsLeft === 0)
        update({ sweeping: false });
      return result.outcome;
    };

    /*
     * エージェントに聞けなかったとき・使えるチューナーが無い種別は、`drain` が 1 つの処理にまとめて引く
     * (聞けないだけで、チューナーはある。塞がっていれば `drain` が待つ)
     */
    await drain(queue, lanes, attempt, {
      requeued: () => update({ pending: state.pending + 1 }),
      dropped: (jobs) => {
        update({ pending: state.pending - jobs.length });
        console.warn(
          `[epg] チューナーが空かないため、${jobs.map((job) => key(job.channel)).join("・")} はこの周回では読みませんでした`,
        );
      },
    });
  } finally {
    update({
      running: false,
      finishedAt: Date.now(),
      active: [],
      pending: 0,
      sweeping: false,
      programs,
    });
  }

  if (saved) {
    settle();
    await resolveConflicts();
  }
  if (programs > 0) {
    console.log(
      `[epg] ${state.total} チャンネルから ${programs} 件の番組を取り込みました`,
    );
  }
  return programs;
}
