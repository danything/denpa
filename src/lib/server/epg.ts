import type { EitEvent } from "@danything/arib/eit";
import { G_GUIDE_COMPONENT_ID } from "@danything/arib/psi";
import {
  and,
  type AnyColumn,
  count,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import { toHalfWidth } from "../fold";
import { type Airing, mainOf, splitOf, type Station } from "../subchannels";
import {
  ALL_CHANNEL_TYPES,
  type ChannelType,
  undecodableReason,
} from "../types";
import {
  type AgentChannels,
  retainedServices,
  serviceChannel,
  storeAgentChannels,
  unreceivableService,
} from "./agent-channels";
import { type Agent, listAgents, NO_AGENT } from "./agents";
import { config } from "./config";
import { affected, now, orm } from "./db";
import { emit } from "./events";
import { keepAirings } from "./jikkyo-airings";
import { pruneReception, unreceivableChannels } from "./reception";
import { applyRules } from "./rules";
import { resolveConflicts } from "./scheduler";
import {
  DIGITAL_DATA,
  HELD_STATES,
  hiddenService,
  importedService,
  programs,
  recordings,
  reservations,
  services,
} from "./schema";
import { scheduleRelearn } from "./series-heads";
import { getChannels, programKey, serviceAbilities, serviceKey } from "./tuner";

/**
 * 「いまエージェントの一覧にある局」だけに絞る条件。
 *
 * 局の行は消さない。消すと、その局で録った録画や過去の予約が辿れなくなるため
 * ([data.md](../../../docs/data.md))。代わりに、**直近の取り込みで見かけなかった
 * 局と、設定から消した種別の局は画面に出さない** (`services.listed`)。
 * 出すと、スキャンをやり直したあとも消えた局が残り、番組表に空の列が並ぶ。
 */
export function currentServices() {
  return eq(services.listed, true);
}

/**
 * **番組表・ライブ・検索・テレビのアプリに出す局。** いまの一覧にある局 (`currentServices`) のうち、隠していないもの (`schema.hiddenService`)。
 *
 * 番組表とロゴの取得、受信の設定の表、ルールの判定は `currentServices` のまま (隠した局も取得する)。
 * 局を名指ししたルールは隠した局でも予約を立て、戻したときにはすぐ番組表がある
 */
export function shownServices() {
  return and(currentServices(), not(hiddenService()));
}

/**
 * **局を隠す・戻す** (設定の「チャンネル」の「非表示」と「再表示」)。
 *
 * **同じ放送局のサブチャンネル (`subchannels.mainOf` で同じ本チャンネル) も一緒に書き換える。** 本チャンネルだけ隠すと、
 * 残ったサブのうちサービス ID のいちばん若い局が本チャンネルになり、分割放送でない時間もずっと並ぶ。
 * 束ねる局を見るのは、受信の設定の表に並ぶ局 (いまの一覧にある局と、全部のエージェントで受信できない局)。
 * 予約と録画には触らない。ルールは当て直す (局を名指ししていないルールは隠した局に当てない。`rules.missOf` の `hidden`)。
 * **戻したことも false として残す。** Gガイドの局 (`services.gguide`) を戻したあと、番組表を取得し直しても隠し直さない (`schema.hiddenService`)
 *
 * @returns 書き換えた局の id。表に無い局なら空
 */
export async function setHidden(
  id: number,
  hidden: boolean,
): Promise<number[]> {
  const rows = orm()
    .select({
      id: services.id,
      service_id: services.service_id,
      network_id: services.network_id,
      transport_stream_id: services.transport_stream_id,
      type: services.type,
      service_type: services.service_type,
    })
    .from(services)
    .where(or(currentServices(), unreceivableService()))
    .all();
  const group = mainOf(rows);
  const main = group.get(id);
  if (main === undefined) return [];
  const ids = rows
    .filter((row) => group.get(row.id) === main)
    .map((row) => row.id);
  orm().update(services).set({ hidden }).where(inArray(services.id, ids)).run();
  emit("services");
  emit("programs");
  // 当て直しは全ルール × 全番組。ルールを直したとき (`rule-actions.reapply`) と同じ重さで、押した人には済んでから返す
  applyRules();
  await resolveConflicts();
  return ids;
}

/**
 * **設定から消した種別の局を、その場で一覧から外す** (`scan.removeType`)。番組表と、まだ始めていない予約も片付ける。
 *
 * 取り込みに任せないのは、最後の 1 種別を消すとエージェントの一覧が空になり、取り込みが何もしないため
 * (空の一覧は不調でも返るので、`syncServices` は 1 局も取れなかった回を読まない)。局の行と録画は残る
 *
 * @returns 取り消した予約の数
 */
export function unlistType(type: ChannelType): number {
  const at = now();
  let canceled = 0;
  orm().transaction((tx) => {
    const ids = tx
      .select({ id: services.id })
      .from(services)
      .where(and(eq(services.type, type), eq(services.listed, true)))
      .all()
      .map((row) => row.id);
    for (const id of ids) canceled += clearBelongings(at, id).reservations;
    tx.update(services)
      .set({ listed: false })
      .where(eq(services.type, type))
      .run();
  });
  if (canceled > 0) emit("reservations");
  emit("programs");
  return canceled;
}

/**
 * 番組表に出す局の数を種別ごとに。番組表のタブ (`#lib/types.ts` の `guideTabs`) と、局が無いときの案内に使う (`#lib/channel-notice.ts`)。
 * 局が 1 つも無い種別は入らない。番組表を読めない局 (EIT がスクランブルされた SKY の局など) は番組表に出ないので数えない (`services.epg_readable`)
 *
 * @param hidden 隠した局 (`schema.hiddenService`) も数えるか。タブは数えない (全部隠した種別のタブは出さない)。
 *   局が無いときの案内は数える (隠しただけで「スキャンしてください」と言わない)
 */
export function serviceCounts(hidden = false): Record<string, number> {
  const rows = orm()
    .select({ type: services.type, n: count() })
    .from(services)
    .where(
      and(
        hidden ? currentServices() : shownServices(),
        eq(services.epg_readable, true),
      ),
    )
    .groupBy(services.type)
    .all();
  return Object.fromEntries(rows.map((row) => [row.type, row.n]));
}

/**
 * いま選局できる局の数。**復号できない局も数える** (受信の設定の「受信できるチャンネル」に並ぶ局)。
 * 局が無いときの案内で、スキャンへ案内するか、復号できる局が無いことを言うかを分けるのに使う (`#lib/channel-notice.ts`)
 */
export function listedServices(): number {
  return (
    orm().select({ n: count() }).from(services).where(currentServices()).get()
      ?.n ?? 0
  );
}

/**
 * **番組表に出すが観られない局** (番組表を読めるが復号できない局。`types.epgReadableService`) と、観られないわけ (`types.undecodableReason`)。
 * 番組表の列の「観られません」と、番組の詳細で予約とライブのボタンの代わりに出す文に使う (番組表・検索)
 */
export function unwatchableServices(): Record<number, string> {
  const rows = orm()
    .select({
      id: services.id,
      type: services.type,
      transport: services.transport,
    })
    .from(services)
    .where(
      and(
        currentServices(),
        eq(services.epg_readable, true),
        eq(services.decodable, false),
      ),
    )
    .all();
  return Object.fromEntries(
    rows.map((row) => [row.id, undecodableReason(row.type, row.transport)]),
  );
}

/**
 * 局の並び。**テレビと同じ順にする。**
 *
 * リモコン番号を持つのは地上波だけ。**BS と CS はサービス ID がそのまま
 * テレビの 3 桁番号**にあたる (BS朝日1=151、BS-TBS=161、WOWOWプライム=191、
 * 時代劇専門ch=292…)。物理チャンネル順ではテレビと食い違う。
 *
 * 地上波で同じリモコン番号の局が複数あるとき (NHK総合1 と 2) も、
 * サービス ID 順で 1 → 2 になる。
 */
export const SERVICE_ORDER =
  "remote_control_key IS NULL, remote_control_key, service_id";
/** 種別ごとの順 (SQL)。地上波 → BS → CS → CATV → SKY (`ALL_CHANNEL_TYPES` の順。`typeRank` と同じ)。テレビの切り替えもこの順 */
export const SERVICE_TYPE_ORDER = `CASE type ${ALL_CHANNEL_TYPES.map((type, rank) => `WHEN '${type}' THEN ${rank}`).join(" ")} ELSE ${ALL_CHANNEL_TYPES.length} END`;
/** 地上波 → BS → CS → CATV → SKY を JS で並べるときのキー。`ALL_CHANNEL_TYPES` に無い種別は後ろ */
export function typeRank(type: string): number {
  const at = (ALL_CHANNEL_TYPES as readonly string[]).indexOf(type);
  return at === -1 ? ALL_CHANNEL_TYPES.length : at;
}

/**
 * 番組表とライブに出す局。
 *
 * - **本チャンネルは、番組が無くても出す。** スキャンしたばかりのケーブルの局のように、番組表がまだ無い局も
 *   選べるようにする。入れたばかりで番組表がまだ空のときも、ここから先へ進める
 * - **終わったチャンネルは出さない。** 局名が空か「-」だけの局。BS103 (旧 NHK BSプレミアム) は
 *   2024 年 3 月で放送を終えたが、SDT には枠が残っていて、局名は「-」に消されている
 * - **サブチャンネルは、分割放送の間だけ出す** (`splitOf`。番組表と同じ決め方)。NHK総合2 や Eテレ2/3 は、
 *   マルチ編成をしていないときは本チャンネルと同じ映像を流していて、EIT には名前の無い番組か、
 *   重なる時間の本チャンネルの番組と同じ名前の番組が並ぶ。番組が 1 つも無いサブも、同じ番組を流しているものとして外す
 *
 * 番組表はこれを放送局 (同じ TS) ごとに当てる (サブチャンネルの列は分割放送のある日だけ立てる。
 * `#lib/subchannels.ts`)。
 *
 * **局の行も、スキャンの結果も消さない。** マルチ編成が始まればその日の番組表に
 * 名前が付いて出てくるし、放送が再開されれば局名が戻って出てくる
 */
export function airing<
  S extends Station & { name: string },
  P extends Omit<Airing, "id">,
>(services: S[], programs: P[]): S[] {
  const main = mainOf(services);
  const split = splitOf(programs, main);
  return services.filter((service) =>
    main.get(service.id) === service.id
      ? !ENDED_NAME.test(service.name)
      : split.has(service.id),
  );
}

/** 放送を終えた枠の局名。空か「-」だけ (BS103。全角の「－」で来ても同じに見る) */
const ENDED_NAME = /^[\s\-－]*$/u;

/**
 * **いまライブで選べる局。** 番組の詳細に「視聴」を出すかどうかに使う
 * (番組表・検索)。
 *
 * **ライブ画面と同じ決め方にする** (`airing`)。一覧のマスは**名前の無い枠でも
 * 出る**が、ライブの一覧には出ないので、そこに「視聴」を出すと**押した先で
 * 別の局が映る**。実機の NHKEテレ2/3 で起きた (本チャンネルと同じ番組を流しているサブチャンネルは、
 * 分割放送をしていない間は名前の無い枠が並ぶ)。
 *
 * 局は種別で絞らない (ライブ画面も全種別をまとめて扱っている)。
 * 外すのは、ライブ画面も外している隠した局 (`schema.hiddenService`)・復号できない局 (`services.decodable`)・チャンネルの分からない局
 * (どのエージェントの控えにも無い。エージェントを消した直後など) だけ
 *
 * **出す画面ごとに書かない。** 番組表と検索で別々に書いていると、片方だけ
 * 直したときに同じ番組の詳細でも「視聴」が出たり出なかったりする
 */
export function watchableServices(at: number): number[] {
  return airing(
    orm()
      .select({
        id: services.id,
        name: services.name,
        service_id: services.service_id,
        network_id: services.network_id,
        transport_stream_id: services.transport_stream_id,
        type: services.type,
        service_type: services.service_type,
      })
      .from(services)
      // 隠した局・復号できない局・チャンネルの分からない局はライブに出さない
      .where(
        and(
          shownServices(),
          eq(services.decodable, true),
          sql`${serviceChannel()} IS NOT NULL`,
        ),
      )
      .all(),
    orm()
      .select({
        service_id: programs.service_id,
        name: programs.name,
        start_at: programs.start_at,
        end_at: programs.end_at,
      })
      .from(programs)
      .where(and(lte(programs.start_at, at), gt(programs.end_at, at)))
      .all(),
  ).map((service) => service.id);
}

/** 中身が違うと警告を出した局。同じ警告を取り込みのたびに出さない */
const warnedShapes = new Set<number>();

/**
 * 局の一覧を、エージェントが返した控えから取り込む (`read` はエージェントの並びの順)。
 *
 * - **控えはエージェントごとに `agent_channels` へ写す** (`agent-channels.ts`)。局 (`services`) は局の ID で 1 行
 * - **一覧を返さなかったエージェント (`read` に無い・空を返した) の写しは前のまま残し、その TS の局も見かけたことにする。**
 *   1 台が落ちている間に、その台にしか無い局を片付けないため。空の一覧は不調でも返る
 * - 同じ局を複数のエージェントが返し、中身 (局名・リモコン番号・形式) が違えば、並びの先のエージェントのものを使い、警告を出す
 */
export function syncServices(read: readonly AgentChannels[]): number {
  const at = now();
  let count = 0;
  const dropped: number[] = [];
  /*
   * この回で見かけた局。**時刻では数えない** (2 回の取り込みが同じミリ秒に入ることがある)
   */
  const seen = new Set<number>();
  /** この回で局の行を書いたエージェント (局 → エージェント)。先に書いたエージェントのものを残す */
  const writtenBy = new Map<number, { agent: number; shape: string }>();
  const answered = read.filter((r) => r.channels.length > 0);
  let canceled = 0;
  /*
   * **受信できないチャンネルの局は見かけなかったことにする** (`reception.ts`。エージェントごと)。ほかのエージェントで受信できれば見かけたことになる。
   * どこでも受信できなければ番組表とライブに出なくなり、しばらくすると番組と予約も片付く (`forgetMissing`)。受信できれば次の取り込みで戻る
   */
  for (const r of answered) pruneReception(r.agent, r.channels);
  const blocked = new Map(
    answered.map((r) => [r.agent, unreceivableChannels(r.agent)]),
  );
  orm().transaction((tx) => {
    for (const r of answered) storeAgentChannels(r);
    const known = new Map(
      tx
        .select({ id: services.id, name: services.name })
        .from(services)
        .all()
        .map((row) => [row.id, row.name]),
    );
    for (const { agent, channels } of answered) {
      for (const channel of channels) {
        if (blocked.get(agent)?.has(`${channel.type}:${channel.channel}`))
          continue;
        for (const service of channel.services) {
          const id = serviceKey(
            channel.networkId,
            service.serviceId,
            channel.type,
          );
          // 取り込むのはテレビ・ラジオ・データ放送。ワンセグは落とす (`importedService`)
          if (!importedService(service)) {
            dropped.push(id);
            continue;
          }
          seen.add(id);
          const abilities = serviceAbilities(channel, service);
          const shape = `${service.name}|${channel.remoteControlKeyId}|${channel.transport ?? "ts"}`;
          const first = writtenBy.get(id);
          if (first !== undefined && first.agent !== agent) {
            if (first.shape !== shape && !warnedShapes.has(id)) {
              warnedShapes.add(id);
              console.warn(
                `[epg] 局 ${id} の中身 (局名・リモコン番号・形式) がエージェントによって違います。並びの先のエージェントのものを使います`,
              );
            }
            continue;
          }
          writtenBy.set(id, { agent, shape });
          tx.insert(services)
            .values({
              id,
              service_id: service.serviceId,
              network_id: channel.networkId,
              name: widthKept(known.get(id), service.name),
              type: channel.type,
              service_type: service.serviceType,
              transport_stream_id: channel.transportStreamId,
              remote_control_key: channel.remoteControlKeyId,
              decodable: abilities.decodable,
              epg_readable: abilities.epgReadable,
              transport: channel.transport ?? "ts",
              listed: true,
              // ロゴは放送波から取得したときに立てる (logo.ts)
              has_logo: false,
              updated_at: at,
            })
            .onConflictDoUpdate({
              target: services.id,
              set: {
                service_id: sql`excluded.service_id`,
                network_id: sql`excluded.network_id`,
                name: sql`excluded.name`,
                type: sql`excluded.type`,
                service_type: sql`excluded.service_type`,
                transport_stream_id: sql`excluded.transport_stream_id`,
                remote_control_key: sql`excluded.remote_control_key`,
                decodable: sql`excluded.decodable`,
                epg_readable: sql`excluded.epg_readable`,
                transport: sql`excluded.transport`,
                listed: true,
                updated_at: sql`excluded.updated_at`,
              },
            })
            .run();
          count++;
        }
      }
    }
    // 一覧を返さなかったエージェントの局は、前の写しのとおりに見かけたことにする (その台で受信できないと決めたチャンネルは除く)
    for (const id of retainedServices(answered.map((r) => r.agent)))
      seen.add(id);
    /*
     * 以前の取り込みで入ってしまったワンセグなどを片付ける。
     * 残っていると番組表に並び続け、ワンセグは本放送と同じ番組の列になる。
     *
     * **ここだけは局の行ごと消す。** 選局できなくなった局 (`forgetMissing`)
     * とは違って、取り込まない局には**録画も予約も 1 つも紐付いていない**ので、
     * 辿れなくなるものが無い。
     * **ほかのエージェントの控えで取り込んだ局は消さない** (`seen`)。部分受信の印を書く前の控え (`importedService`) を
     * 持つエージェントが、スキャンし直したエージェントの入れたデータ放送の局を、予約ごと消してしまわないため
     */
    for (const id of dropped) {
      if (seen.has(id)) continue;
      clearBelongings(at, id);
      tx.delete(services).where(eq(services.id, id)).run();
    }
    // この回で見かけなかった局を一覧から外し、長く見かけない局の持ち物を片付ける
    if (count > 0) {
      // 1 局も取れなかった回は外さない (不調で空の一覧が返ることがある)。外した時刻から `forgetMissing` が数える
      tx.update(services)
        .set({ listed: false, updated_at: at })
        .where(and(currentServices(), notInArray(services.id, [...seen])))
        .run();
      canceled = forgetMissing(at, seen);
    }
  });
  // 取り消した予約は一覧に出ている。同じものを見ている端末が食い違わないように
  if (canceled > 0) emit("reservations");
  return count;
}

/**
 * 局の名前。**幅だけ違うなら今の名前を残す。**
 *
 * エージェントが預かっている名前はスキャンしたときのもので、英数を半角で読んでいた頃の
 * スキャンなら「TOKYO MX1」のまま。放送のとおりの幅 (「ＴＯＫＹＯ　ＭＸ１」) は番組表を
 * 取得するときに SDT から入れる (`widenServices`)。ここで毎分エージェントの名前に戻すと
 * それが消えるので、半角に寄せて同じなら触らない。名前そのものが変わったときだけ入れ替える
 */
function widthKept(current: string | undefined, incoming: string): string {
  return current !== undefined && toHalfWidth(current) === toHalfWidth(incoming)
    ? current
    : incoming;
}

/**
 * **局の名前の幅を放送のとおりにする。** 番組表を取得するときに読んだ SDT から (`epg-collect.ts`)。
 *
 * 入れるのは半角に寄せて今の名前と同じものだけ。名前そのものはスキャン (エージェントの控え) が
 * 決める。ここで変えると、毎分の取り込み (`syncServices`) と取り合いになる。
 *
 * **その局で録った録画の局名も同じに直す** (録画は録ったときの局名を写して持つ)。直すのは今の名前と
 * ぴったり同じものだけで、局名が変わる前に録ったものは、その頃の名前のまま残す
 *
 * @returns 書き換えた局の数
 */
export function widenServices(
  networkId: number,
  found: { serviceId: number; name: string }[],
  /** 読んだチャンネルの種別。CATV の局はアンテナの局と ID が違う (`tuner.serviceKey`) */
  type: ChannelType,
): number {
  let changed = 0;
  orm().transaction((tx) => {
    for (const service of found) {
      const id = serviceKey(networkId, service.serviceId, type);
      const row = tx
        .select({ name: services.name })
        .from(services)
        .where(eq(services.id, id))
        .get();
      if (row === undefined || row.name === service.name) continue;
      if (toHalfWidth(row.name) !== toHalfWidth(service.name)) continue;
      tx.update(services)
        .set({ name: service.name })
        .where(eq(services.id, id))
        .run();
      tx.update(recordings)
        .set({ service_name: service.name })
        .where(
          and(
            eq(recordings.service_id, id),
            eq(recordings.service_name, row.name),
          ),
        )
        .run();
      changed++;
    }
  });
  if (changed > 0) {
    emit("services");
    emit("recordings");
  }
  return changed;
}

/**
 * **データ放送の局が Gガイドの局かを書く** (`services.gguide`)。番組表を取得するときに読んだ PMT から (`epg-collect.ts`・`data-services.ts`)。
 *
 * Gガイドの局は、PMT のデータの ES に Gガイドの data_component_id (0x000A) を持つ。BML の ES も持つので、BML の有無では見分けられない
 * (docs/data.md に本番で確かめた表がある)。局名やサービス ID では決めない。
 * 書くのはデータ放送の局 (`service_type` 192) だけで、**一度 true にした局は false で上書きしない**。
 * 決まった結果が初めて・変わったときだけ 1 行出力する (チャンネル名・service_id・data_component_id の値だけ。放送の中身は出さない)
 *
 * @param found PMT を読めた局 (service_id → data_component_id の並び)。PMT が来なかった局は入れない (決めない)
 * @returns 書き換えた局の数
 */
export function markGGuide(
  label: string,
  networkId: number,
  /** 読んだチャンネルの種別。CATV の局はアンテナの局と ID が違う (`tuner.serviceKey`) */
  type: ChannelType,
  found: ReadonlyMap<number, readonly number[]>,
): number {
  let changed = 0;
  const hex = (value: number) =>
    `0x${value.toString(16).toUpperCase().padStart(4, "0")}`;
  orm().transaction((tx) => {
    for (const [serviceId, ids] of found) {
      const id = serviceKey(networkId, serviceId, type);
      const row = tx
        .select({
          service_type: services.service_type,
          gguide: services.gguide,
          hidden: services.hidden,
        })
        .from(services)
        .where(eq(services.id, id))
        .get();
      if (row === undefined || row.service_type !== DIGITAL_DATA) continue;
      const gguide = ids.includes(G_GUIDE_COMPONENT_ID);
      if (row.gguide === true || row.gguide === gguide) continue;
      tx.update(services).set({ gguide }).where(eq(services.id, id)).run();
      changed++;
      if (!gguide)
        console.log(
          `[epg] ${label}: データ放送の局 ${serviceId} は Gガイドではありません (data_component_id ${ids.length === 0 ? "なし" : ids.map(hex).join("・")})`,
        );
      else if (row.hidden === null)
        console.log(
          `[epg] ${label}: データ放送の局 ${serviceId} は Gガイド (data_component_id ${hex(G_GUIDE_COMPONENT_ID)}) なので、はじめから非表示にします`,
        );
      else
        console.log(
          `[epg] ${label}: データ放送の局 ${serviceId} は Gガイド (data_component_id ${hex(G_GUIDE_COMPONENT_ID)}) です。人が選んだ表示はそのままにします`,
        );
    }
  });
  if (changed > 0) {
    emit("services");
    emit("programs");
  }
  return changed;
}

/**
 * その局の持ち物 (番組表と、**まだ始めていない**予約) を片付ける。
 *
 * 片付ける場面が 2 つある (もう選局できない局と、取り込まない局を落としたとき) ので 1 か所にまとめてある。
 *
 * **局の行そのものには触らない。** 消すかどうかは呼ぶ側が決める
 * (消すと、その局で録った録画や過去の予約が辿れなくなる)。
 */
function clearBelongings(
  at: number,
  serviceId: number,
): { programs: number; reservations: number } {
  const canceled = affected(
    orm()
      .update(reservations)
      // システムの取り消し。人が押したものと違い、局が戻れば予約に戻す (`restoreReturned`)
      .set({ state: "canceled", canceled_by: "system", updated_at: at })
      .where(
        and(
          eq(reservations.service_id, serviceId),
          inArray(reservations.state, HELD_STATES),
          // 録り始めたものは触らない。取り消しても録画は戻らない
          isNull(reservations.started_at),
        ),
      ),
  );
  const removed = affected(
    orm().delete(programs).where(eq(programs.service_id, serviceId)),
  );
  return { programs: removed, reservations: canceled };
}

/** 局を一覧から外してから番組表と予約を片付けるまで (ms)。1 回の欠けでは片付けない */
export const SERVICE_FORGET_AFTER = 30 * 60_000;

/**
 * 選局できなくなった局の持ち物を片付ける。
 *
 * **局の行そのものは残す。** 消すと、その局で録った録画や過去の予約が辿れなくなる
 * ([data.md](../../../docs/data.md))。片付けるのは番組表と、まだ始めていない予約。
 *
 * スキャンをやり直すと局は普通に入れ替わる。番組表を置いたままにすると、
 * もう選局できない局の番組が検索にも引っかかり続ける。予約のほうは
 * 録りに行っても使えないので、始まるのを待って失敗するより先に取り消しておく
 * (取り消した予約は一覧から戻せる)。
 *
 * **1 局も取れなかった回では何もしない** (`count > 0` のときだけ呼ぶ)。エージェントが
 * 起動直後や不調で空を返すことはあり、それを「全部消えた」と読むと番組表ごと消える。
 *
 * **1 回見かけなかっただけでも片付けない。** 空ではなく*欠けた*一覧が返ることも
 * あり、そちらは `count > 0` の条件に掛からない。すぐ片付けると、一覧が欠けた取り込みが
 * 1 回あっただけで、まだ現役の局の予約が**まとめて取り消される** (実機で 44 件)。
 *
 * **一覧から外した時刻 (`updated_at`) から `SERVICE_FORGET_AFTER` を過ぎた局だけ片付ける。** 最後に見かけた時刻から数えると、
 * エージェントや denpa が 30 分以上止まったあと、最初の一覧に入っていない局をその回で片付けてしまう。
 */
function forgetMissing(at: number, seen: Set<number>): number {
  const stale = orm()
    .select({
      id: services.id,
      name: services.name,
      updated_at: services.updated_at,
    })
    .from(services)
    .all()
    .filter(
      (service) =>
        !seen.has(service.id) &&
        at - service.updated_at >= SERVICE_FORGET_AFTER,
    );
  if (stale.length === 0) return 0;

  let programs = 0;
  let reservations = 0;
  const names: string[] = [];
  for (const service of stale) {
    const cleared = clearBelongings(at, service.id);
    programs += cleared.programs;
    reservations += cleared.reservations;
    if (cleared.programs > 0 || cleared.reservations > 0)
      names.push(service.name);
  }
  if (programs === 0 && reservations === 0) return 0;
  console.log(
    `[epg] 選局できなくなった局を片付けました: ${names.join(", ")} ` +
      `(番組 ${programs} 件を削除、予約 ${reservations} 件を取消)`,
  );
  return reservations;
}

/**
 * 局の一覧をエージェントから取り込む。番組表は待たない。
 *
 * **どの局があるかはスキャンで決まる。** 番組表を取得するのはそのあとで、
 * 局によっては数分かかる。局だけ先に出しておかないと、スキャンの直後に
 * 番組表が空のまま何も出ない時間が続く。
 */
export function syncServicesOnly(read: readonly AgentChannels[]): number {
  const before = listedServices();
  const synced = syncServices(read);
  /*
   * 数が変わったときだけ知らせる。毎回知らせると、番組表を開いている端末が
   * 何も変わっていないのに 1 分おきに読み直すことになる
   */
  if (listedServices() !== before) emit("services");
  return synced;
}

/**
 * 番組の serviceId を services.id に読み替える表を作る。
 *
 * EIT が持っているのは **ARIB のサービス ID** (例: 23608) で、`Service.id` の
 * 内部 ID (例: 3239123608) とは別物。そのまま入れると番組表の JOIN が 1 件も当たらず、
 * 番組が丸ごと出なくなる。networkId と合わせて引き直す。
 *
 * **全部のエージェントで受信できないチャンネルの局は入れない** (`reception.ts`)。衛星はほかの中継器からもその局の番組表が届くので、
 * 入れるとルールが録れない予約を立てる。**番組表を読めない局も入れない** (`services.epg_readable`。番組表に出さない)。
 * 読めるが復号できない局の番組は入れる (番組表に「観られません」で出す)。ルールはその番組に当てない (`rules.applyRules`)。
 *
 * **CATV の局とアンテナの局は分ける** (`indexKey`)。CATV が再送信する BS の EIT には、アンテナの BS と同じ
 * original_network_id と service_id が入っている。分けないと、CATV で読んだ番組表がアンテナの局に入る
 */
function serviceIdIndex(): Map<string, number> {
  const rows = orm()
    .select({
      id: services.id,
      network_id: services.network_id,
      service_id: services.service_id,
      type: services.type,
    })
    .from(services)
    .where(and(eq(services.epg_readable, true), not(unreceivableService())))
    .all();
  return new Map(
    rows.map((s) => [indexKey(s.type, s.network_id, s.service_id), s.id]),
  );
}

/** `serviceIdIndex` のキー。CATV かどうか・original_network_id・service_id */
function indexKey(type: string, networkId: number, serviceId: number): string {
  return `${type === "CATV"}:${networkId}:${serviceId}`;
}

/**
 * 読み取った番組を DB に書く。取り込めた件数を返す。
 *
 * 書いた局には番組表を取得した時刻 (`services.epg_at`) を付ける。番組表の取得が次に行くかをこれで決める
 * (`epg-collect.lastCollected`)。ライブが写す p/f (`followOnAir`) は `onAir` を渡して付けない。
 * p/f は現在と次の番組だけで、その先の番組表は埋まっていないため。
 *
 * `type` は番組表を読んだチャンネルの種別。CATV で読んだ番組は CATV の局にだけ書く (`serviceIdIndex`)
 */
export function savePrograms(
  events: EitEvent[],
  { type, onAir = false }: { type: string; onAir?: boolean },
): number {
  const index = serviceIdIndex();
  /** その表にシリーズが入っていれば (`series_said`) 新しい値、入っていなければ前のまま */
  const kept = (column: AnyColumn) =>
    sql`CASE WHEN ${sql.placeholder("series_said")} = 1 THEN excluded.${sql.identifier(column.name)} ELSE ${column} END`;
  /**
   * 同じ番組が来たら上書きする中身。
   *
   * service_id も上書きする。ここを更新しないと、一度おかしな値で入った行が
   * 取り込み直しても直らない (番組表が空のままになる)。
   *
   * **タイトルと概要は空で塗り潰さない。** 番組表は「基本」(タイトル) と「詳細」(番組内容) の
   * 2 つの表に分かれて流れてきて、片方しか読めなかった回がある
   * (packages/arib/src/eit.ts の EpgReader.merge)。読めたところだけ書く
   */
  const refresh = {
    service_id: sql`excluded.service_id`,
    network_id: sql`excluded.network_id`,
    start_at: sql`excluded.start_at`,
    end_at: sql`excluded.end_at`,
    name: sql`CASE WHEN excluded.name = '' THEN ${programs.name} ELSE excluded.name END`,
    description: sql`CASE WHEN excluded.description = '' THEN ${programs.description} ELSE excluded.description END`,
    extended: sql`COALESCE(excluded.extended, ${programs.extended})`,
    genres: sql`excluded.genres`,
    genre_detail: sql`excluded.genre_detail`,
    is_free: sql`excluded.is_free`,
    audio_type: sql`excluded.audio_type`,
    audios: sql`excluded.audios`,
    video_type: sql`excluded.video_type`,
    video_resolution: sql`excluded.video_resolution`,
    // コピー禁止か。**表に入っていない回 (NULL) は前のまま** (`EitEvent.copyNever`)
    copy_never: sql`COALESCE(${sql.placeholder("copy_never")}, ${programs.copy_never})`,
    contract_verification: sql`COALESCE(${sql.placeholder("contract_verification")}, ${programs.contract_verification})`,
    // シリーズも同じ。**詳細の表 (載せない表) から来た回は前のまま** (`EitEvent.series`)
    series_id: kept(programs.series_id),
    series_repeat: kept(programs.series_repeat),
    series_episode: kept(programs.series_episode),
    series_last_episode: kept(programs.series_last_episode),
    series_name: kept(programs.series_name),
    updated_at: sql`excluded.updated_at`,
  };
  /*
   * **同じ局で時間が重なった行は、あとから来たほうが勝つ。**
   *
   * 野球が延びると、いま流れている番組の終わりが EIT で後ろへ動く (延長)。
   * このとき**潰された側の番組はすぐには書き換わらない**。局は後から新しい
   * 時刻で送り直してくるが、それまでの間、古い行が延長された行の下に
   * 重なったまま残り、番組表の 1 マスに 2 つ 3 つの番組が重なって出る。
   * 受信機の流儀に合わせて、重なった古い行はここで消す (送り直しが来れば
   * event_id ごと戻ってくる)
   */
  const at = now();
  let count = 0;
  const written = new Set<number>();
  orm().transaction((tx) => {
    /*
     * **文は 1 回だけ組んで使い回す** (番組ごとに組むと 1 番組 190µs かかり、全局ぶんで数秒止まる)
     */
    const overlap = tx
      .delete(programs)
      .where(
        and(
          eq(programs.service_id, sql.placeholder("service_id")),
          ne(programs.id, sql.placeholder("id")),
          lt(programs.start_at, sql.placeholder("end_at")),
          gt(programs.end_at, sql.placeholder("start_at")),
        ),
      )
      .prepare();
    const upsert = tx
      .insert(programs)
      .values({
        id: sql.placeholder("id"),
        service_id: sql.placeholder("service_id"),
        network_id: sql.placeholder("network_id"),
        event_id: sql.placeholder("event_id"),
        start_at: sql.placeholder("start_at"),
        end_at: sql.placeholder("end_at"),
        name: sql.placeholder("name"),
        description: sql.placeholder("description"),
        // JSON の列は**こちらで文字列にして渡す** (`encoded`)。drizzle に任せると null まで "null" になる
        extended: sql`${sql.placeholder("extended")}`,
        genres: sql`${sql.placeholder("genres")}`,
        genre_detail: sql`${sql.placeholder("genre_detail")}`,
        is_free: sql.placeholder("is_free"),
        audio_type: sql.placeholder("audio_type"),
        audios: sql`${sql.placeholder("audios")}`,
        video_type: sql.placeholder("video_type"),
        video_resolution: sql.placeholder("video_resolution"),
        copy_never: sql`COALESCE(${sql.placeholder("copy_never")}, 0)`,
        contract_verification: sql.placeholder("contract_verification"),
        series_id: sql.placeholder("series_id"),
        series_repeat: sql.placeholder("series_repeat"),
        series_episode: sql.placeholder("series_episode"),
        series_last_episode: sql.placeholder("series_last_episode"),
        series_name: sql.placeholder("series_name"),
        updated_at: sql.placeholder("updated_at"),
      })
      .onConflictDoUpdate({ target: programs.id, set: refresh })
      .prepare();

    for (const event of events) {
      if (!timed(event)) continue;
      // チャンネル設定に無いサービスの番組は録れないので捨てる
      const serviceId = index.get(
        indexKey(type, event.originalNetworkId, event.serviceId),
      );
      if (serviceId === undefined) continue;
      const extended =
        Object.keys(event.extended).length === 0 ? null : event.extended;
      const key = programKey(
        event.originalNetworkId,
        event.serviceId,
        event.eventId,
        type,
      );
      const endAt = event.startAt + event.duration;
      overlap.run({
        service_id: serviceId,
        id: key,
        end_at: endAt,
        start_at: event.startAt,
      });
      upsert.run({
        id: key,
        service_id: serviceId,
        network_id: event.originalNetworkId,
        event_id: event.eventId,
        start_at: event.startAt,
        end_at: endAt,
        name: event.name,
        description: event.description,
        extended: encoded(programs.extended, extended),
        genres: encoded(
          programs.genres,
          event.genres.length === 0 ? null : event.genres.map((g) => g.lv1),
        ),
        genre_detail: encoded(
          programs.genre_detail,
          event.genres.length === 0 ? null : event.genres,
        ),
        is_free: event.isFree,
        audio_type: event.audios[0]?.componentType ?? null,
        audios: encoded(
          programs.audios,
          event.audios.length === 0
            ? null
            : /*
               * **放送が付けた名前も残す。** 解説放送や二重音声は、
               * 種別も言語も同じ音声が 2 本並ぶので、符号だけでは
               * 「ステレオ (日本語)」が 2 つになって見分けが付かない。
               * 部品タグは、ライブで PMT の音声の ES と突き合わせる (`arib.audioTracks`)
               */
              event.audios.map((a) => ({
                componentType: a.componentType,
                ...(a.componentTag === undefined
                  ? {}
                  : { componentTag: a.componentTag }),
                langs: a.langs,
                ...(a.text === undefined ? {} : { text: a.text }),
                ...(a.main === undefined ? {} : { main: a.main }),
              })),
        ),
        video_type: event.video?.type ?? null,
        video_resolution: event.video?.resolution ?? null,
        copy_never: event.copyNever,
        contract_verification: event.contractVerification
          ? Buffer.from(event.contractVerification).toString("base64")
          : null,
        series_said: event.series === undefined ? 0 : 1,
        series_id: event.series?.seriesId ?? null,
        series_repeat: event.series?.repeatLabel ?? null,
        series_episode: event.series?.episode ?? null,
        series_last_episode: event.series?.lastEpisode ?? null,
        series_name: event.series?.name ?? null,
        updated_at: at,
      });
      count++;
      written.add(serviceId);
    }
    if (!onAir && written.size > 0) {
      tx.update(services)
        .set({ epg_at: at })
        .where(inArray(services.id, [...written]))
        .run();
    }
  });
  return count;
}

/**
 * **放送の「いま」と「次」(EIT[p/f]) を番組表に写す。** ライブで開いている局のぶん
 * (`server/live.ts`)。
 *
 * 番組表は取得した時点の予定なので、**延長・繰り下げがあると、画面がいまの番組を取り違える**
 * (予定の終わりで次の番組に変わってしまう・延びたぶんが出ない)。ライブで開いている TS には
 * p/f が流れているので、写せば放送どおりになる。録画が延長に追従するのと同じ元 (`recorder.ts`)。
 * 延びて重なった後ろの番組は `savePrograms` が消す (局の送り直しで戻ってくる)。
 *
 * **番組表と違うときだけ書いて知らせる** (`programs`)。p/f は数秒おきに来るが、番組表と
 * 食い違うのは延長・繰り下げ・差し替えのときだけ。通知を受けた画面 (ライブの一覧・
 * テレビのアプリ) が読み直す
 *
 * `type` は開いているチャンネルの種別 (`savePrograms`)
 *
 * @returns 書いたか
 */
export function followOnAir(
  events: readonly EitEvent[],
  type: string,
): boolean {
  const differs = events.some((event) => {
    // 時刻や尺が未定の番組は写せない (`savePrograms` も捨てる)
    if (!timed(event)) return false;
    const row = orm()
      .select({
        start_at: programs.start_at,
        end_at: programs.end_at,
        name: programs.name,
      })
      .from(programs)
      .where(
        eq(
          programs.id,
          programKey(
            event.originalNetworkId,
            event.serviceId,
            event.eventId,
            type,
          ),
        ),
      )
      .get();
    return (
      row === undefined ||
      row.start_at !== event.startAt ||
      row.end_at !== event.startAt + event.duration ||
      // タイトルの無い回は、入っているタイトルを消さない (`savePrograms`)。違うとも見なさない
      (event.name !== "" && row.name !== event.name)
    );
  });
  // 局の表に無い局 (チャンネル設定に無い) のぶんは書かれない。書けなければ知らせない
  if (!differs || savePrograms([...events], { type, onAir: true }) === 0)
    return false;
  emit("programs");
  return true;
}

/** 開始と尺が決まっているか。決まっていないものは録画の時刻が決まらない */
function timed(
  event: EitEvent,
): event is EitEvent & { startAt: number; duration: number } {
  return (
    event.startAt !== null && event.duration !== null && event.duration !== 0
  );
}

/** 列の変換 (`mapToDriverValue`) で DB に渡す形式にする。null は null のまま (drizzle がふだん通す形式と同じ) */
function encoded<T>(
  column: { mapToDriverValue(value: T): unknown },
  value: T | null,
): unknown {
  return value === null ? null : column.mapToDriverValue(value);
}

/**
 * 予約の追従。番組表が書き換わったぶんを、まだ始めていない予約に反映する。
 *
 * **時刻だけでなく名前と概要も見る。** 番組表は放送直前まで書き換わり
 * (「[新]」が付く、サブタイトルが入る、誤字が直る)、時刻が動かないまま名前だけ
 * 変わることがある (古い名前のまま録画の名前になる)。
 */
function syncReservationTimes(): number {
  return affected(
    orm()
      .update(reservations)
      .set({
        start_at: programs.start_at,
        end_at: programs.end_at,
        name: programs.name,
        description: programs.description,
        updated_at: now(),
      })
      .from(programs)
      .where(
        and(
          eq(programs.id, reservations.program_id),
          inArray(reservations.state, HELD_STATES),
          // 録り始めた予約は動かさない。延長への追従は録画の行のほうでやる
          isNull(reservations.started_at),
          /*
           * **録っている間に放送時刻が動いて移した予約 (`retimed_at`) は、もう終わった時刻へは戻さない。**
           * ほかの TS から読んだ古い番組表が元の時刻のまま届くことがあり、戻すとスケジューラが録り逃しにする
           */
          or(isNull(reservations.retimed_at), gt(programs.end_at, now())),
          or(
            ne(reservations.start_at, programs.start_at),
            ne(reservations.end_at, programs.end_at),
            ne(reservations.name, programs.name),
            ne(reservations.description, programs.description),
          ),
        ),
      ),
  );
}

/** 終わった番組を消す。番組表は未来しか見ないので、直近の分だけ残せば足りる */
function pruneOldPrograms(): number {
  const cutoff = now() - config.programRetention;
  try {
    keepAirings(cutoff);
  } catch (error) {
    // 写せなくても、番組表の片付けは進める
    console.warn(`[jikkyo-airings] 放送時刻を残せませんでした: ${error}`);
  }
  return affected(orm().delete(programs).where(lt(programs.end_at, cutoff)));
}

/**
 * **局が戻ったら、システムが取り消した予約を戻す。**
 *
 * 局が選局できなくなる・取り込みで見かけなくなると、まだ始めていない予約はシステムが取り消す
 * (`clearBelongings`、`canceled_by = 'system'`)。局が戻ると、番組表も同じ番組 (同じ `program_id`) で戻る。
 * 取り消しの行が残ったままだと、ルールはその番組に予約を立てられず (`INSERT OR IGNORE` で止まる)、
 * 番組表に出ているのに録らない。
 *
 * 戻すのは、局がまた一覧に出ていて (`services.listed`)、番組がまた番組表に載っていて、放送が終わっていないもの。
 * 手動の予約も戻す (予約したのは人で、取り消したのはシステム)。ルールの予約は、このあとの当て直し
 * (`rules.applyRules`) がルールと優先度を合わせ、もう条件に当たらなければ引っ込める。
 * 名前と時刻は `syncReservationTimes` が番組表に合わせる。
 *
 * **人の取り消し (`user` と、列を足す前の NULL) は戻さない。** 録り始めたものも触らない
 *
 * @returns 戻した予約の数
 */
function restoreReturned(at: number): number {
  return affected(
    orm()
      .update(reservations)
      .set({ state: "scheduled", canceled_by: null, updated_at: at })
      .where(
        and(
          eq(reservations.state, "canceled"),
          eq(reservations.canceled_by, "system"),
          isNull(reservations.started_at),
          gt(reservations.end_at, at),
          // 局の表にも service_id の列があるので、外の行は表の名前を付けて指す
          sql`EXISTS (SELECT 1 FROM programs p WHERE p.id = reservations.program_id)`,
          sql`EXISTS (SELECT 1 FROM services s WHERE s.id = reservations.service_id AND s.listed = 1)`,
        ),
      ),
  );
}

interface SettleResult {
  /** 局が戻ったので、システムの取り消しから戻した予約 */
  restored: number;
  retimed: number;
  pruned: number;
  reserved: number;
  /** 条件から外れて引っ込めた予約 */
  dropped: number;
}

/**
 * 番組表が変わったあとの片付け。
 *
 * 局が戻った予約を戻し (`restoreReturned`)、ルールを当て直し、予約の時刻を合わせ、古い番組を捨てる。チューナーの取り合いの
 * 計算し直し (`resolveConflicts`) は呼ぶ側でする。**番組を読むところとは分けてある。** 1 チャンネル取得するたびに全部やり直すと、
 * 52 チャンネルぶん同じことを 52 回することになる。
 *
 * **ルールを当て直すのはここ。** 決まった時刻の定期チェックではなく、
 * **番組表が動いたとき**にそろえる。書き換わって条件に入ったものは立ち、
 * 外れたものは引っ込む (`rules.applyRules`)。
 */
export function settle(): SettleResult {
  // 当て直しより先に戻す。戻した予約の持ち主と優先度は当て直しが合わせる
  const restored = restoreReturned(now());
  if (restored > 0) emit("reservations");
  const rules = applyRules();
  const result: SettleResult = {
    restored,
    retimed: syncReservationTimes(),
    pruned: pruneOldPrograms(),
    reserved: rules.created,
    dropped: rules.dropped,
  };
  emit("programs");
  // 番組表が動いたので、シリーズの先頭を学び直す (ここでは待たない。`series-heads.relearn`)
  scheduleRelearn();
  return result;
}

/**
 * **局と番組表の取り込み (`sync`) で、控えを読めなかったエージェント** (`agents.id`)。読めたら消す。
 * denpa とエージェントを同時に入れ替えると、起動直後はエージェントがまだ立っていないことがある。
 * そのエージェントの通知に繋がったときに取り込み直す (`runtime.ts`)。
 * 定期の局の取り込み (`syncServicesOnly`) では消さない。あちらは予約を組み直さないため
 */
const unsynced = new Set<number>();

/** このエージェントの控えを、局と番組表の取り込み (`sync`) でまだ読めていないか */
export function syncPending(agent: number): boolean {
  return unsynced.has(agent);
}

/**
 * 局と番組表を取り込み直す。E2E と docs の画像を撮るスクリプトが呼ぶとき (`/api/sync`)・起動直後・スキャンのあと・
 * エージェントの `channels` の通知と、読めていなかったエージェントの通知に繋がったとき (`runtime.ts`)・種別を消したとき (`scan.removeType`)。
 *
 * 番組そのものを取得するのは `epg-collect.ts` で、こちらは**溜まっているものを
 * 使って予約を組み直すだけ**。
 */
export async function sync(
  /** 渡せば、このエージェントの控えだけを読み直す (ほかのエージェントは前の写しのまま。`channels` の通知) */
  only?: Agent,
): Promise<SettleResult & { services: number }> {
  const targets = only === undefined ? listAgents() : [only];
  let read: AgentChannels[];
  try {
    read = await readChannels(only);
  } catch (error) {
    for (const agent of targets) unsynced.add(agent.id);
    throw error;
  }
  for (const agent of targets) {
    if (read.some((entry) => entry.agent === agent.id))
      unsynced.delete(agent.id);
    else unsynced.add(agent.id);
  }
  /*
   * 局の数が変わったら画面に知らせる (`syncServicesOnly`)。通知に繋がったときの取り込み直しは
   * 画面を開いたあとに来ることがあり、そのあとの定期の取り込みでは数が変わらないので知らせない
   */
  const services = syncServicesOnly(read);
  const result = { services, ...settle() };
  await resolveConflicts();
  return result;
}

/**
 * エージェントの控えを読む (並びの順)。`only` を渡せばその 1 台だけ。
 * **読めなかったエージェントは飛ばす** (`syncServices` が前の写しのまま残す)。1 台も読めなければ、最初の理由で reject する
 */
export async function readChannels(only?: Agent): Promise<AgentChannels[]> {
  const targets = only === undefined ? listAgents() : [only];
  if (targets.length === 0) throw new Error(NO_AGENT);
  const results = await Promise.allSettled(
    targets.map((agent) => getChannels(agent)),
  );
  const read: AgentChannels[] = [];
  let failure: unknown = null;
  results.forEach((result, i) => {
    const agent = targets[i]!;
    if (result.status === "fulfilled") {
      read.push({ agent: agent.id, channels: result.value });
      return;
    }
    failure ??= result.reason;
    if (targets.length > 1) {
      console.warn(
        `[epg] ${agent.name} のチャンネルを読めませんでした (前の写しのまま使います): ${result.reason}`,
      );
    }
  });
  if (read.length === 0) throw failure;
  return read;
}
