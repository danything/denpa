/**
 * 偽の放送。**実チューナー無しで「電波」を作る。**
 *
 * ここが持つのは組み立てだけで、誰に配るかは知らない。使う先が 2 つあるため。
 *
 * - `tests/fake/tune.ts` … 選局コマンドの代わり。**本物のエージェント**に渡す
 * - `tests/fake/agent.ts` … 偽エージェント。denpa の E2E で使う
 *
 * 番組も局名も JSON では配らない。EIT と SDT を組み立てて電波に乗せる
 * (`packages/arib/src/synth.ts`)。こうしておかないと、denpa 側の解析が通っているか
 * どうかをテストで確かめられない。
 */

import { concatBytes } from "@danything/arib/bytes";
import { CLOCK } from "@danything/arib/pes";
import {
  aitSection,
  aitSignallingDescriptor,
  cableDeliveryDescriptor,
  captionDescriptors,
  copyControlDescriptor,
  ddbSection,
  diiSection,
  eitSection,
  logoModule,
  nitSection,
  nptReferenceDescriptor,
  packetize,
  patSection,
  pmtSection,
  programMap,
  satelliteDeliveryDescriptor,
  sdtSection,
  streamDescriptorSection,
  type SynthEvent,
  withCrc,
} from "@danything/arib/synth";
import {
  AUDIO_TICKS,
  FRAME_TICKS,
  mpeg2Frame,
  packetizePes,
  pes,
  silentAac,
} from "@danything/arib/synth-av";
import {
  compressedIp,
  m2SectionMessage,
  mhEitSection,
  mhSdtSection,
  mptTable,
  paMessage,
  pltTable,
  signalingPackets,
  type SynthMhEvent,
  tlvNitSection,
  tlvSi,
} from "@danything/arib/synth-mmt";
import { MPU_MS, SynthMmtAv } from "@danything/arib/synth-mmt-av";

import { docsColor, docsLogo, docsProgram } from "./docs";
import { type FakeService, SERVICES } from "./services";

/** スクリーンショットを撮るための作り物の放送 (`tests/fake/docs.ts`)。番組とロゴもそちらに差し替える */
const DOCS = process.env["FAKE_PROFILE"] === "docs";

/**
 * 放送に乗るのと同じ形式のロゴ (実機の地上波から取得した 48x24)。
 *
 * 8bit のパレット PNG だが、**色の表 (PLTE/tRNS) が入っていない。** ARIB では
 * 色が決め打ちなので送らない決まりで、受け取った側が入れて初めて画像になる。
 * ここを普通の PNG にしてしまうと、その入れ直しが抜けていても気づけない
 */
const LOGO_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAADAAAAAYCAMAAACLI47uAAAAo0lEQVR42r2SSwrDMAxE49UcSbOwwPc/VUcJLYXa8WRTIYwNevqMfLSHdvwfCGQgMlsm0YktkEAXAIAERuyBTCi3zqK4ByoxO1oOXQPcz1Ael58vT6XgbzM3AAfK6AJSBzX7lJgAofC4BPYAFTj71/bCArSHtrYp0HV2TWFXKGCl07IlkmkCn6HdCl+yekCVGOfiXKCxguuTu8D784Un6709Bl72jh+i3qzvNQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

/**
 * 大きいほうのロゴ (logo_type 0x05 = 64x36)。こちらは作り物の市松模様。
 *
 * **寸法は本物どおりにする。** denpa は置いてある PNG の寸法からロゴの種類を見分ける
 * (`logoTypeOfPng`)。48x24 を 0x05 と名乗って流していた頃は、「まだ小さいものしか
 * 持っていない」と見られて地上波の定期チェックがいつまでも閉じなかった。
 * 色の表が入っていないのは上と同じ
 */
const LOGO_PNG_LARGE = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAMAAAAO0sygAAAANElEQVR42mNgpBAwDBMDOIAAJsABBcTyh4sB5GiEsUcNGD4GjOaFUQNG88KoAcOoeqcEAAAsSR5xqyZZeQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

/** 番組表を埋める長さ。1 日より少し長く (30 時間) とる。局ごとの尺に応じて増やす */
const DAY = 30 * 60 * 60 * 1000;

const TITLES = [
  "テスト番組A",
  "テスト番組B 「初回放送」",
  "テストアニメ #12 決戦",
  "ニュース",
  "テスト番組C",
];

/** テストから切り替えるつまみ。偽エージェント (`agent.ts`) が持ち、選局コマンド (`tune.ts`) は既定のまま流す */
export interface Knobs {
  /** カードが読めていない状態。掛かったままの TS を流す */
  scrambled: boolean;
  /**
   * **カードは読めているが、局の契約が無い状態** (未契約)。本物のエージェントはカードが鍵を返さなかった ES を
   * スクランブルされたまま流すので、掛かったままの TS を流す。`scrambled` と違ってカードの状態は読めているまま
   */
  unentitled: boolean;
  /** 放送の延長。EIT[p/f] の尺にこれを足す */
  extendedMs: number;
  /** EIT[p/f] を流さない。延長に追従できない局の見え方を確かめる */
  noPresentFollowing: boolean;
  /**
   * **番組表 (EIT) でコピー禁止と言う局** (service_id)。その局の全番組に、コピー禁止の
   * デジタルコピー制御記述子を載せる。予約の時点で「録画しない」になるのを確かめる。
   * 局を絞るのは、同じワーカーのほかの試験が使う局 (MX・BS) を巻き込まないため
   */
  eitCopyNever: number[];
  /**
   * **PMT でコピー禁止と言う。** 番組表は言わないまま、流れているものだけが禁止になる
   * (番組表が古い・無いときの備えを確かめる。録り始めてから保存を止める)
   */
  pmtCopyNever: boolean;
  /**
   * **選局した直後に表 (PAT・PMT) を流さない。** 次に流れてくる 1 秒後まで、どの PID が局のものか分からない。
   * 本物の電波は PAT・PMT を 100ms ごとに流すので、選局したては映像と音声が先に届く (`ServiceFilter` が取っておく)
   */
  tablesLate: boolean;
  /**
   * **PMT に字幕の ES を載せる。** denpa は ffmpeg を起こす前に PMT を読み、字幕が無ければ字幕の出力を
   * 指定しない (`server/captions.ts` の `peekPmt`)。
   *
   * **既定は載せない。** 部品タグの付いた ES があるとデータ放送の処理が PMT を画面へ配り
   * (`packages/arib/src/bml.ts`)、データ放送の E2E が手で流し込む PMT を上書きしてしまう
   */
  captions: boolean;
  /**
   * **データ放送の NPT 参照を流す。** 部品タグ 0x41 の DSM-CC の ES を PMT に載せ、ストリーム記述子で
   * 「映像の最初の PCR で NPT 0、そこから同じ速さ」の参照を表と一緒に繰り返し流す (`packages/arib/src/bml.ts` の `nptUpdated`)。
   * 既定は流さない。部品タグの付いた ES があると PMT が画面へ配られ、データ放送の E2E が手で流し込む PMT を上書きする (`captions` と同じ)
   */
  npt: boolean;
}

export const DEFAULT_KNOBS: Knobs = {
  scrambled: false,
  unentitled: false,
  extendedMs: 0,
  noPresentFollowing: false,
  eitCopyNever: [],
  pmtCopyNever: false,
  tablesLate: false,
  captions: false,
  npt: false,
};

/** その局の番組。つまみ (`eitCopyNever`) に入っている局なら、コピー禁止の印を付ける */
const programsWith = (service: FakeService, knobs: Knobs): SynthEvent[] =>
  knobs.eitCopyNever.includes(service.serviceId)
    ? programsFor(service).map((event) => ({ ...event, copyControl: 0b11 }))
    : programsFor(service);

/** 1 枠の本数。E2E では短くして「数秒後に始まる番組」を作る */
const SLOTS = Number(process.env["FAKE_SLOTS"] ?? 60);

/** 局のロゴ。スクリーンショットを撮るときは局ごとに作った作り物、テストは上の 2 枚 */
const logoOf = (service: FakeService, large: boolean): Uint8Array =>
  DOCS
    ? docsLogo(service, large ? 64 : 48, large ? 36 : 24)
    : large
      ? LOGO_PNG_LARGE
      : LOGO_PNG;

function programsFor(service: FakeService): SynthEvent[] {
  const slotMs = service.slotMs;
  /*
   * 番組表(4 時〜翌 4 時)が埋まるだけの本数を出す。短い尺の局は本数で稼ぐと多すぎるので上限を切る。
   *
   * 番組を出さない局もある (`noPrograms`)。**その局の番組表がまだ集まっていない状態**は
   * 本物でも普通に起きる。ロゴの中継まわりを見るためだけに置いてある局にまで
   * 番組を生やすと、他のテストが数えている本数がずれる
   */
  const count =
    service.noPrograms === true
      ? 0
      : DOCS
        ? Math.ceil((2 * DAY) / slotMs)
        : Math.max(SLOTS, Math.min(600, Math.ceil(DAY / slotMs)));
  // 作れる本数で覆える幅。尺が短い局は本数の上限で頭打ちになる
  const span = Math.min(DAY, count * slotMs);
  /*
   * 少し過去から始める。全部を過去にすると予約できる番組が 1 つも無くなる。
   * スクリーンショットを撮るときは前後 30 時間ずつ。いつ撮っても、その日の番組表 (4 時〜翌 4 時) が先頭から埋まる
   */
  const base =
    Math.floor((Date.now() - (DOCS ? DAY : span / 3)) / slotMs) * slotMs;
  const programs: SynthEvent[] = [];
  for (let i = 0; i < count; i++) {
    const startAt = base + i * slotMs;
    const slot = startAt / slotMs;
    programs.push({
      // 枠番号から決めるので取得のたびに ID が変わらない
      eventId: slot % 65536,
      startAt,
      duration: slotMs,
      isFree: true,
      name: `${TITLES[(slot + service.serviceId) % TITLES.length]}`,
      description: `${service.name} のテスト番組 (slot ${slot})`,
      // 詳細は見出し付き。番組名にも概要にも出てこない語を入れておく
      // (ルールの「当てる範囲」を切り替えたときの違いを見るため)
      extended: {
        出演者: "ゲスト太郎 山田花子",
        番組内容: `${service.name} の詳細`,
      },
      /*
       * **同じ分類を 2 つ入れておく。** 本物の放送がそうなっている。
       * 実機の NHK の高校野球中継が `[スポーツ, 拡張, 拡張]` で、0xE (拡張) は
       * 分類ではなく局が自分で決めた符号を載せる枠なので、同じものが並ぶ。
       *
       * 1 つずつしか入れていなかった頃は、**同じラベルが 2 つ並ぶと画面が落ちる**のに
       * 気付けなかった (詳細が開かなくなる。実機で 1 番組だけ開かなかった)
       */
      genres: [
        [7, 0],
        [14, 0],
        [14, 0],
      ],
      /*
       * **音声を 2 本にしておく。** 本物にもよくある構成で (解説放送・二重音声)、
       * どちらも `component_type=3` の日本語なので、**符号だけでは
       * 「ステレオ (日本語)」が 2 つ並ぶ**。見分けが付くのは放送が付けた
       * 名前だけ。実機の日テレ「金曜ロードショー[解]」がまさにこれで、
       * 番組表の詳細に同じラベルが 2 つ出ていた
       */
      audios: [
        { type: 3, text: "主音声ステレオ" },
        { type: 3, text: "解説ステレオ", main: false },
      ],
      video: [0x01, 0xb1],
      ...(DOCS ? docsProgram(service, slot) : {}),
    });
  }
  return programs;
}

/**
 * その物理チャンネルに入っている局。
 *
 * 衛星の中継器だけの名前 (`BS11`。NIT を読む入口) は、本物の復調器と同じくその中継器の先頭の TS
 * (TSID のいちばん小さいもの)
 */
export function on(type: string, channel: string): FakeService[] {
  const exact = SERVICES.filter(
    (s) => s.type === type && s.channel === channel,
  );
  if (exact.length > 0 || channel.includes(":")) return exact;
  const first = SERVICES.filter(
    (s) => s.type === type && s.channel.startsWith(`${channel}:`),
  ).sort((a, b) => tsidOf(a) - tsidOf(b))[0];
  return first === undefined ? [] : on(type, first.channel);
}

/**
 * ケーブルの搬送波に TSMF で束ねてある TS の数 (本物のエージェントの `X-Denpa-Tsmf-Streams`。docs/agent.md)。
 * 偽の放送では、2 つ目からの TS の局を `QC30:1` のように番号を付けたチャンネルに置く。TSMF でない搬送波とほかの種別は null
 */
export function tsmfStreams(type: string, channel: string): number | null {
  if (type !== "CATV" || channel.includes(":")) return null;
  const extra = new Set(
    SERVICES.filter(
      (s) => s.type === type && s.channel.startsWith(`${channel}:`),
    ).map((s) => s.channel),
  );
  return extra.size === 0 ? null : extra.size + 1;
}

/**
 * TS の TSID。決めてある局 (ケーブル) はその値。衛星は名前に入っている (`BS11:18000`)。地上波はネットワーク ID と同じ値
 * (ARIB TR-B14: 地上波の transport_stream_id は network_id と同じ)
 */
function tsidOf(service: FakeService): number {
  if (service.tsid !== undefined) return service.tsid;
  const at = service.channel.indexOf(":");
  return at < 0 ? service.networkId : Number(service.channel.slice(at + 1));
}

/**
 * 衛星 (BS・CS) か。衛星は同じネットワークの全部の TS を NIT に載せる。
 * スカパー！プレミアム (SKY) は地上波と同じく、自分の TS だけを載せる (実機の TS がまだ無いので、地上波に合わせた作り物)
 */
const isSatellite = (type: string) => type === "BS" || type === "CS";

/** 衛星の中継器の周波数 (kHz)。BS は奇数で 38.36 MHz、CS は偶数で 40 MHz 刻み */
function frequencyOf(type: string, channel: string): number {
  const transponder = Number(/^(?:BS|CS)(\d+)/.exec(channel)?.[1] ?? 0);
  return type === "BS"
    ? 11_727_480 + 19_180 * (transponder - 1)
    : 12_291_000 + 20_000 * (transponder - 2);
}

/**
 * ケーブルの自主放送のネットワークか (作り物の 0xFF00 から)。**自主放送の TS には、ケーブル局の搬送波の一覧の NIT を流す。**
 * 本物と同じく、TS ごとにケーブルの分配の記述子 (0x44) で周波数を載せる。再送信の TS (BS・地上波) は元のネットワークの NIT のまま
 */
const cableOwn = (service: FakeService) =>
  service.type === "CATV" && service.networkId >= 0xff00;

/** ケーブルのチャンネル (`QC30`・`QC30:1`) の中心周波数 (Hz)。エージェントの選局表の QC23〜QC63 と同じ */
function cableFrequencyOf(channel: string): number {
  const number = Number(/^QC(\d+)/.exec(channel)?.[1] ?? 23);
  return (225 + 6 * (number - 23)) * 1_000_000;
}

/** その種別・ネットワークの TS ごとの局 (NIT に並べる順。TSID の順) */
function transportsOf(type: string, networkId: number): FakeService[][] {
  const map = new Map<string, FakeService[]>();
  for (const service of SERVICES) {
    if (service.type !== type || service.networkId !== networkId) continue;
    map.set(service.channel, [...(map.get(service.channel) ?? []), service]);
  }
  return [...map.values()].sort((a, b) => tsidOf(a[0]!) - tsidOf(b[0]!));
}

const serviceOf = (service: FakeService) => ({
  serviceId: service.serviceId,
  serviceType: service.serviceType,
  name: service.name,
});

const channelOf = (service: FakeService) => ({
  type: service.type,
  channel: service.channel,
  networkId: service.networkId,
  transportStreamId: tsidOf(service),
  remoteControlKeyId: service.type === "GR" ? (service.remoteKey ?? 9) : null,
  services: [serviceOf(service)],
});

/**
 * 物理チャンネルの一覧。本物はスキャンの結果 (channels.json)。
 * **CATV (ケーブル) と SKY (スカパー！プレミアム) は入れない。** 受けられる機材は既定に無く、スキャンしたときだけ入る
 * (`64-sky.spec.ts`・`65-catv.spec.ts`)。放送には流れている (`on`) ので、スキャンすれば見つかる
 */
export function channels() {
  const map = new Map<string, ReturnType<typeof channelOf>>();
  for (const service of SERVICES) {
    if (service.type === "SKY" || service.type === "CATV") continue;
    const key = `${service.type}:${service.channel}`;
    const found = map.get(key);
    if (found === undefined) map.set(key, channelOf(service));
    else found.services.push(serviceOf(service));
  }
  return [...map.values()];
}

/**
 * 番組表をセクションに割る。
 *
 * 1 セクションは 4093 バイトまでなので、10 番組ずつに切る。
 * **セグメント (8 セクション) の切れ目まで面倒を見る。** denpa は
 * `segment_last_section_number` を見て「もう来ない番号」を判断するので、
 * ここが嘘だと永久に揃わない。`tableId` は自局が 0x50、ほかの TS の局 (EIT[schedule other]) が 0x60
 */
function scheduleSections(
  service: FakeService,
  events: SynthEvent[],
  tableId = 0x50,
): Uint8Array[] {
  const groups: SynthEvent[][] = [];
  for (let at = 0; at < events.length; at += 10)
    groups.push(events.slice(at, at + 10));
  if (groups.length === 0) groups.push([]);

  const last = groups.length - 1;
  return groups.map((chunk, index) =>
    eitSection({
      tableId,
      serviceId: service.serviceId,
      transportStreamId: tsidOf(service),
      originalNetworkId: service.networkId,
      sectionNumber: index,
      lastSectionNumber: last,
      // このセグメントで実際に使っている最後の番号
      segmentLastSectionNumber: Math.min((index & ~7) + 7, last),
      lastTableId: tableId,
      events: chunk,
    }),
  );
}

/** いま流れている番組。EIT[p/f] に載せる */
function present(events: SynthEvent[]): SynthEvent | undefined {
  const at = Date.now();
  return events.find(
    (event) => event.startAt <= at && at < event.startAt + event.duration,
  );
}

/**
 * 中身のパケットを並べる。
 *
 * 本物である必要はないが、ヘッダだけは本物らしくしておく。
 * 全部を 0x47 で埋めると 4 バイト目の上位 2 ビットが立ち、denpa の
 * スクランブル判定が「掛かっている」と誤って読む。
 */
function payload(pid: number, count: number, scrambled: boolean): Uint8Array {
  const buffer = new Uint8Array(188 * count);
  for (let i = 0; i < count; i++) {
    const at = i * 188;
    buffer[at] = 0x47;
    buffer[at + 1] = (pid >> 8) & 0x1f;
    buffer[at + 2] = pid & 0xff;
    // 上位 2 ビットが transport_scrambling_control、下位が adaptation/continuity
    buffer[at + 3] = scrambled ? 0x90 : 0x10;
    buffer.fill(0xff, at + 4, at + 188);
  }
  return buffer;
}

/** 局ごとの PID。実機と同じで、局ごとに別の値が振られている */
const pidsOf = (index: number) => ({
  pmt: 0x1000 + index * 0x10,
  video: 0x1001 + index * 0x10,
  audio: 0x1002 + index * 0x10,
  /** Hybridcast の在り処 (AIT)。載せている局だけ使う */
  ait: 0x1003 + index * 0x10,
  /** 字幕。ES を PMT に載せるだけで、中身は流さない (字幕の有無は PMT で決まる) */
  caption: 0x1004 + index * 0x10,
  /** データ放送の NPT 参照 (`Knobs.npt`)。ストリーム記述子だけを流す */
  npt: 0x1005 + index * 0x10,
});

/** NPT 参照の部品タグ (`Knobs.npt`) */
const NPT_TAG = 0x41;

/** 局ごとの最初の PCR (90 kHz。`avPackets`)。局ごとにずらす (実機もばらばら) */
const pcrBaseOf = (index: number) => 900_000 * (index + 1);

/**
 * ロゴのカルーセル (衛星)。**地上波とは伝送方式が違う。**
 *
 * CDT には載らず、データカルーセル (DSM-CC) で流れてくる。PAT →
 * エンジニアリングサービス (929) の PMT → component_tag 0x79 の ES →
 * DII → DDB と辿らないと取得できないので、そこまで作る。本物と同じ道筋にして
 * おかないと、テストだけ通って現物では永久に集まらない。
 *
 * **PAT と PMT は `tables()` のほうに載せる。** 中継にあるかどうかは PAT を
 * 見た時点で決まる (denpa は外れの中継をそこで見切る) ので、あとから別の PAT を
 * 流すと「無いと分かったのにあとから出てくる」ことになる
 */
const ENGINEERING = { service: 929, pmt: 0x1f0, es: 0x1f1 };

function carouselPackets(services: FakeService[]): Uint8Array {
  /*
   * **BS (ネットワーク 4) は `LOGO-05`、CS は `CS_LOGO-05` に分け、DII も別々に流す。** 本物の BS15:16625 も
   * 2 つのモジュールで流れてくる。1 つにまとめていると、片方だけ揃った時点で読み切ったと決める
   * 誤り (`DsmccLogoCollector.carouselRead`) がテストで見えない
   */
  // 載せる局が無くても両方流す (本物も CS の局を受けていない家に CS_LOGO-05 を流している)
  return Uint8Array.from([
    ...carouselModule(
      services.filter((s) => s.networkId === 4),
      "LOGO-05",
      0x1234,
    ),
    ...carouselModule(
      services.filter((s) => s.networkId !== 4),
      "CS_LOGO-05",
      0x1235,
    ),
  ]);
}

function carouselModule(
  services: FakeService[],
  name: string,
  downloadId: number,
): Uint8Array {
  /*
   * テストは 1 枚を全局で使い回す。スクリーンショットを撮るときは局ごとに別の画像 (番組表に並ぶので見分けが付くように)
   */
  const module = logoModule(
    0x05,
    DOCS
      ? services.map((s) => ({
          logoId: s.serviceId % 512,
          services: [[s.networkId, s.serviceId] as [number, number]],
          data: logoOf(s, true),
        }))
      : services.length === 0
        ? []
        : [
            {
              logoId: services[0]!.serviceId % 512,
              services: services.map(
                (s) => [s.networkId, s.serviceId] as [number, number],
              ),
              data: LOGO_PNG_LARGE,
            },
          ],
  );
  return Uint8Array.from([
    ...packetize(
      ENGINEERING.es,
      diiSection(downloadId, 4066, {
        moduleId: 1,
        moduleSize: module.length,
        moduleVersion: 1,
        name,
      }),
    ),
    ...packetize(ENGINEERING.es, ddbSection(downloadId, 1, 1, 0, module)),
  ]);
}

/** 局ロゴ (地上波)。CDT に実体、SDT にどの局のものかが分かれて流れてくる */
function logoPackets(service: FakeService): Uint8Array {
  const be = (value: number) => [(value >> 8) & 0xff, value & 0xff];
  const logoId = service.serviceId % 512;

  /*
   * **小さいもの (0x00) を先に、大きいもの (0x05) をあとに流す。** 本物の局も 6 種類を
   * 順に流していて、どれが先に来るかは運。最初に来た 1 つで閉じていた頃は、実機の
   * 地上波 26 局が小さいロゴのまま並んでいた
   */
  const cdt = (logoType: number, data: Uint8Array) =>
    withCrc([
      0xc8,
      0x00,
      0x00,
      ...be(service.networkId),
      0xc1,
      0x00,
      0x00,
      ...be(service.networkId),
      0x01,
      ...be(0xf000),
      logoType,
      ...be(logoId),
      ...be(1),
      ...be(data.length),
      ...data,
    ]);
  const sdt = withCrc([
    0x42,
    0x00,
    0x00,
    ...be(1),
    0xc1,
    0x00,
    0x00,
    ...be(service.networkId),
    0xff,
    ...be(service.serviceId),
    0xfc,
    ...be(0x8000 | 9),
    0xcf,
    0x07,
    0x01,
    ...be(logoId),
    ...be(1),
    ...be(service.networkId),
  ]);
  const small = packetize(0x0029, cdt(0x00, logoOf(service, false)));
  // 同じ PID の続きなので、連続性カウンタは前のぶんの続きから
  const large = packetize(
    0x0029,
    cdt(0x05, logoOf(service, true)),
    small.length / 188,
  );
  return Uint8Array.from([...small, ...packetize(0x0011, sdt, 5), ...large]);
}

/**
 * SKY の局の CA_system_id (0x000B)。**値は作り物。** スカパー！プレミアムの CA_system_id は
 * 実機の報告で分かるまで不明なので、B-CAS (0x0005) 以外の値を置いて、スキャンで分かったことが受信の設定に出るかを確かめる (`64-sky.spec.ts`)
 */
const SKY_CA_SYSTEM_ID = 0x000b;

/**
 * 局の PMT に置く CA 記述子 (ECM の PID 0x0901)。SKY の局と、CA_system_id を決めてある局 (`caSystemId`。ケーブル) だけに置く
 */
function caDescriptor(service: FakeService): number[] {
  const id = caSystemIdOf(service);
  return id === undefined ? [] : [0x09, 0x04, id >> 8, id & 0xff, 0xe9, 0x01];
}

/** 局の CA_system_id。SKY の局は作り物の値、ほかは決めてある局 (`caSystemId`) だけ */
const caSystemIdOf = (service: FakeService): number | undefined =>
  service.caSystemId ?? (service.type === "SKY" ? SKY_CA_SYSTEM_ID : undefined);

/**
 * 番組表 (EIT) もスクランブルして流す局か。**B-CAS 以外の方式でスクランブルした局** (SKY の局も)。
 * denpa はスキャンで EIT がスクランブルされていると数え、番組表を読めない局にする (`ca-observe.ts`)
 */
const eitScrambled = (service: FakeService): boolean => {
  const id = caSystemIdOf(service);
  return id !== undefined && id !== 0x0005;
};

/** TS パケットの並びに、スクランブルの印 (transport_scrambling_control) を付ける。中身は暗号にしない */
function scrambled(packets: Uint8Array): Uint8Array {
  for (let at = 0; at + 188 <= packets.length; at += 188)
    packets[at + 3] = (packets[at + 3]! & 0x3f) | 0x80;
  return packets;
}

/**
 * 物理チャンネル 1 つぶんの表 (PAT / PMT / SDT / NIT)。選局したら真っ先に流れてくる。
 *
 * **NIT も出す。** チャンネルスキャンは NIT と SDT が**両方**揃って初めて
 * 「受信できた」とみなす (`packages/arib/src/psi.ts` の `ServiceReader`)。偽エージェントは
 * スキャンの結果を作り物で返していたので要らなかったが、本物のエージェントに
 * 渡すならこれが無いとどのチャンネルも見つからない。
 */
function tables(services: FakeService[], knobs: Knobs): Uint8Array {
  /*
   * ロゴを積んでいる中継にはエンジニアリングサービス (929) がある。
   * **PAT に載せるかどうかがそのまま「当たり外れ」になる。** denpa は
   * ここを見て、外れの中継を 1 秒ほどで見切る
   */
  const carousel = services.some((service) => service.carousel === true);
  const programs: [number, number][] = services.map((s, i) => [
    s.serviceId,
    pidsOf(i).pmt,
  ]);
  if (carousel) programs.push([ENGINEERING.service, ENGINEERING.pmt]);

  const parts: number[] = [...packetize(0x0000, patSection(programs))];
  if (carousel) {
    parts.push(
      ...packetize(
        ENGINEERING.pmt,
        pmtSection(ENGINEERING.service, ENGINEERING.es, 0x79),
      ),
    );
  }
  for (const [index, service] of services.entries()) {
    const pids = pidsOf(index);
    const streams: ([number, number] | [number, number, number[]])[] = [
      [0x02, pids.video],
      [0x0f, pids.audio],
      ...(knobs.captions
        ? ([[0x06, pids.caption, captionDescriptors()]] as [
            number,
            number,
            number[],
          ][])
        : []),
      // **印が付いた ES があって初めて AIT を読みに行く** (`packages/arib/src/ait.ts`)
      ...(service.hybridcast === undefined
        ? []
        : ([[0x0d, pids.ait, aitSignallingDescriptor()]] as [
            number,
            number,
            number[],
          ][])),
      // NPT 参照を運ぶ ES。運用と同じく文書とは別の部品で、BML の符号化方式は付けない
      ...(knobs.npt
        ? ([[0x0d, pids.npt, [0x52, 0x01, NPT_TAG]]] as [
            number,
            number,
            number[],
          ][])
        : []),
    ];
    // コピー禁止は番組ぜんたいの記述子に載せる (本物もここ)
    const programInfo = [
      ...(knobs.pmtCopyNever ? copyControlDescriptor(0b11) : []),
      ...caDescriptor(service),
    ];
    const pmt = programMap(
      service.serviceId,
      pids.video,
      streams,
      undefined,
      programInfo,
    );
    parts.push(...packetize(pids.pmt, pmt));
    // 映像の最初の PCR で NPT 0。選局してからの秒が、そのまま NPT になる
    if (knobs.npt)
      parts.push(
        ...packetize(
          pids.npt,
          streamDescriptorSection([
            nptReferenceDescriptor(pcrBaseOf(index), 0),
          ]),
        ),
      );
    if (service.hybridcast !== undefined) {
      parts.push(
        ...packetize(
          pids.ait,
          aitSection([
            {
              organisationId: service.networkId,
              applicationId: 1,
              name: service.hybridcast.name,
              base: service.hybridcast.base,
              path: service.hybridcast.path,
            },
          ]),
        ),
      );
    }
  }

  const first = services[0]!;
  const sdtOf = (members: FakeService[], other = false) =>
    sdtSection(
      tsidOf(members[0]!),
      members[0]!.networkId,
      members.map(
        (s) => [s.serviceId, s.serviceType, s.name] as [number, number, string],
      ),
      { other },
    );
  parts.push(...packetize(0x0011, sdtOf(services)));
  /*
   * **衛星は、同じネットワークの全部の TS を NIT に載せ、ほかの TS の局名を SDT[other] で流す。**
   * 本物の BS と同じ。denpa は中継器を 1 つ開いて、これで一覧を作る (`satellite.ts`)
   */
  const network =
    isSatellite(first.type) || cableOwn(first)
      ? transportsOf(first.type, first.networkId)
      : [services];
  if (isSatellite(first.type)) {
    let counter = 1;
    for (const members of network) {
      if (members[0]!.channel === first.channel) continue;
      parts.push(...packetize(0x0011, sdtOf(members, true), counter++));
    }
  }
  parts.push(
    ...packetize(
      0x0010,
      nitSection(
        first.networkId,
        first.type === "GR" ? (first.remoteKey ?? 9) : null,
        network.map((members) => [
          tsidOf(members[0]!),
          members[0]!.networkId,
          members.map((s) => [s.serviceId, s.serviceType]),
          isSatellite(members[0]!.type)
            ? satelliteDeliveryDescriptor(
                frequencyOf(members[0]!.type, members[0]!.channel),
              )
            : cableOwn(members[0]!)
              ? cableDeliveryDescriptor(
                  cableFrequencyOf(members[0]!.channel),
                  // TSMF で束ねた搬送波 (`QC30:1`) は多重フレーム型式 0x1
                  members[0]!.channel.includes(":") ? { frameType: 0x1 } : {},
                )
              : [],
        ]),
      ),
    ),
  );
  return Uint8Array.from(parts);
}

/**
 * 番組表 (EIT[schedule])。開いたら 1 回で全部流す。
 *
 * **衛星は、同じネットワークのほかの TS の局のぶんも流す** (EIT[schedule other])。本物の BS・CS は
 * どの中継にもネットワーク全局ぶんの番組表 (基本) が流れていて、denpa の全局読み
 * (`epg-collect.firstSweeps` / `networkSweeps`) はどの中継を開いてもそれで埋まる前提でいる
 */
function schedule(services: FakeService[], knobs: Knobs): Uint8Array {
  const parts: number[] = [];
  const push = (service: FakeService, tableId: number) => {
    const events = programsWith(service, knobs);
    for (const section of scheduleSections(service, events, tableId)) {
      const packets = packetize(0x0012, section);
      parts.push(...(eitScrambled(service) ? scrambled(packets) : packets));
    }
  };
  for (const service of services) push(service, 0x50);
  const here = services.filter((s) => isSatellite(s.type));
  for (const service of SERVICES) {
    const sameNetwork = here.some(
      (s) => s.type === service.type && s.networkId === service.networkId,
    );
    if (sameNetwork && !services.includes(service)) push(service, 0x60);
  }
  return Uint8Array.from(parts);
}

/**
 * EIT[p/f]。いま流れている番組 (section 0) と次の番組 (section 1)。延長はここに乗る。
 *
 * **延びたら、次の番組はそのぶん繰り下げて短くする** (終わりは動かさない)。本物でも
 * ニュースが詰められる形はよくある。終わりを動かさないので、延長を戻せば番組表は
 * 元の並びに戻る (ライブが写した p/f が、その次の番組まで消してしまわない)
 */
function nowOnAir(services: FakeService[], knobs: Knobs): Uint8Array {
  if (knobs.noPresentFollowing) return new Uint8Array(0);
  const parts: number[] = [];
  for (const service of services) {
    const events = programsWith(service, knobs);
    const current = present(events);
    if (current === undefined) continue;
    const section = (sectionNumber: number, event: SynthEvent) => {
      const packets = packetize(
        0x0012,
        eitSection({
          tableId: 0x4e,
          serviceId: service.serviceId,
          transportStreamId: tsidOf(service),
          originalNetworkId: service.networkId,
          sectionNumber,
          lastSectionNumber: 1,
          events: [event],
        }),
      );
      return eitScrambled(service) ? scrambled(packets) : packets;
    };
    const extended = {
      ...current,
      duration: current.duration + knobs.extendedMs,
      runningStatus: 4,
    };
    parts.push(...section(0, extended));
    const next = events[events.indexOf(current) + 1];
    if (next !== undefined && next.duration > knobs.extendedMs) {
      const startAt = next.startAt + knobs.extendedMs;
      const duration = next.duration - knobs.extendedMs;
      parts.push(
        ...section(1, { ...next, startAt, duration, runningStatus: 1 }),
      );
    }
  }
  return Uint8Array.from(parts);
}

/** 送り出す間隔。本物の放送は途切れないので、細かく刻んで流し続ける */
const TICK = 100;

/**
 * **動くものを映す偽の放送** (`FAKE_MOTION=1`)。止まった地の上を、真ん中と上の端で四角が横切る
 * (マクロブロック 2x2。真ん中は右へ、上の端は左へ、1 秒で端から端まで)。アンビエントモードが、映像の中の
 * 動きでちらつかないかを見るためのもの
 */
const MOTION = process.env["FAKE_MOTION"] === "1";
function motionColor(
  col: number,
  row: number,
  n: number,
): [number, number, number] {
  const x = Math.floor(n / 2);
  if (row >= 4 && row < 6 && col >= x && col < x + 2) return [200, 90, 210];
  if (row === 0 && col >= 14 - x && col < 16 - x) return [170, 40, 120];
  return [70, 150, 110];
}

/**
 * 映像と音声。**本当にデコードできる MPEG-2 と AAC を流す** (`packages/arib/src/synth-av.ts`)。
 *
 * エンコードする経路の E2E では ffmpeg も偽物なので中身は何でもよかったが、ライブを変換せずに送る経路は
 * **ブラウザが自分でデコードして映像を出す** (docs/stream.md#放送そのままmpeg-2を送る)。そこを試すにはデコードできるものが要る。
 * コマは 30 枚を使い回す (1 秒で一巡りする縞)。
 *
 * **PTS は PCR より 0.4 秒先にする。** 本物の放送もそう作ってある (受信機は PTS まで
 * 待って映す。stream.md#バッファより小さく出ることはある)
 */
const FRAMES = Array.from({ length: 30 }, (_, n) =>
  MOTION
    ? mpeg2Frame(n, motionColor)
    : DOCS
      ? mpeg2Frame(n, docsColor)
      : mpeg2Frame(n),
);
const SILENCE = silentAac();
const PTS_AHEAD = 0.4 * CLOCK;

interface AvState {
  startedAt: number;
  /** 最初の PTS。局ごとにずらす (実機もばらばら) */
  base: number;
  frames: number;
  audio: number;
  videoCounter: number;
  audioCounter: number;
}

function avPackets(index: number, state: AvState): Uint8Array {
  const pids = pidsOf(index);
  const elapsed = ((performance.now() - state.startedAt) / 1000) * CLOCK;
  const parts: Uint8Array[] = [];
  while (state.frames * FRAME_TICKS <= elapsed) {
    const at = state.frames * FRAME_TICKS;
    const out = packetizePes(
      pids.video,
      pes(
        0xe0,
        state.base + at + PTS_AHEAD,
        FRAMES[state.frames % FRAMES.length]!,
      ),
      state.videoCounter,
      state.base + at,
    );
    state.videoCounter = out.counter;
    parts.push(out.packets);
    state.frames++;
  }
  while (state.audio * AUDIO_TICKS <= elapsed) {
    const at = state.audio * AUDIO_TICKS;
    const out = packetizePes(
      pids.audio,
      pes(0xc0, state.base + at + PTS_AHEAD, SILENCE),
      state.audioCounter,
    );
    state.audioCounter = out.counter;
    parts.push(out.packets);
    state.audio++;
  }
  const joined = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/**
 * 選局した状態を作る。**物理チャンネル丸ごと**しか無い。
 *
 * 局を選り分けるのも番組表を読むのも denpa の仕事なので、1 本の TS に
 * その中継の局を全部入れる。`knobs` は都度読む。別プロセスから
 * ファイル越しに変えられることがあるため。
 */
export function broadcast(
  services: FakeService[],
  knobs: () => Knobs,
  send: (data: Uint8Array) => void,
): () => void {
  const carousel = services.filter(
    (service) => service.type !== "GR" && service.carousel === true,
  );
  const logo = Uint8Array.from([
    ...services
      .filter((service) => service.type === "GR")
      .flatMap((s) => [...logoPackets(s)]),
    ...(carousel.length > 0 ? [...carouselPackets(carousel)] : []),
  ]);

  // 選局した直後に表と番組表を流す。本物も数百 ms で PAT が来る
  if (!knobs().tablesLate) send(tables(services, knobs()));
  send(schedule(services, knobs()));
  send(nowOnAir(services, knobs()));

  let ticks = 0;
  const av: AvState[] = services.map((_, index) => ({
    startedAt: performance.now(),
    base: pcrBaseOf(index),
    frames: 0,
    audio: 0,
    videoCounter: 0,
    audioCounter: 0,
  }));
  const timer = setInterval(() => {
    ticks++;
    const now = knobs();
    // 実際の放送波と同じで、ロゴは時々しか流れてこない
    if (ticks % 5 === 0) send(logo);
    // 表と p/f は繰り返し流れてくる。途中から読んでも辻褄が合うように
    if (ticks % 10 === 0) {
      send(tables(services, now));
      send(nowOnAir(services, now));
    }
    /*
     * 映像と音声。局ごとに別の PID で流す (選り分けを試すため)。**スクランブルが掛かって
     * いる状態は、復号できない中身のまま流す。** 掛かっていれば本物も復号できない。
     * 数は、表のパケットより十分多くする。半分を超えないと、denpa は掛かったままの録画と見ない (scramble.ts の `THRESHOLD`)
     */
    for (let index = 0; index < services.length; index++) {
      send(
        now.scrambled || now.unentitled
          ? payload(pidsOf(index).video, 100, true)
          : avPackets(index, av[index]!),
      );
    }
  }, TICK);

  return () => clearInterval(timer);
}

/** 偽の 4K の放送の信号の packet_id。PLT は 0x0000、MPT は局ごと、M2 セクション (MH-SDT・MH-EIT) は 0x8000 */
const TLV_PLT = 0x0000;
const TLV_MPT = 0x9000;
const TLV_M2 = 0x8000;

/** ヘッダー圧縮した IP (ヘッダー無しの 0x61) に MMTP のパケットを載せる */
const overIp = (packets: Uint8Array[]): Uint8Array[] =>
  packets.map((packet) => compressedIp(1, packet));

/** M2 セクションを 1 つずつ MMTP のパケットにする (分割しない) */
const m2Packets = (sections: Uint8Array[]): Uint8Array[] =>
  overIp(
    signalingPackets(
      TLV_M2,
      sections.map((section) => m2SectionMessage(section)),
    ),
  );

/** TS の番組 (`programsFor`) を MH-EIT の番組にする。映像は 2160p */
const mhEvent = (event: SynthEvent): SynthMhEvent => ({
  eventId: event.eventId,
  startAt: event.startAt,
  duration: event.duration,
  name: event.name,
  ...(event.description === undefined
    ? {}
    : { description: event.description }),
  ...(event.extended === undefined
    ? {}
    : { extended: Object.entries(event.extended) }),
  ...(event.genres === undefined ? {} : { genres: event.genres }),
  resolution: 6,
});

/**
 * 映像と音声を流す 4K の局か。**スクランブルしていない局だけ** (`caSystemId` が無い)。偽の放送は ACAS の暗号を作らないので、
 * スクランブルした局 (実機と同じ `0x0005`) は表と番組表だけを流す。流す局の MPT は映像と一緒に流す (`SynthMmtAv`)
 */
const tlvMedia = (service: FakeService): boolean =>
  caSystemIdOf(service) === undefined;

/**
 * TLV の表。TLV-NIT・PLT・局ごとの MPT (アクセス制御記述子に `caSystemId`)・MH-SDT[actual]。
 * 値の並びは実機のケーブルの BS4K (QC26) に合わせてある (docs/data.md)。映像を流す局の MPT は載せない
 * (映像と一緒に、時刻を並べた MPT を流す。`broadcastTlv`)
 */
function tlvTables(services: FakeService[]): Uint8Array {
  const first = services[0]!;
  const stream = tsidOf(first);
  return concatBytes([
    tlvSi(
      tlvNitSection(first.networkId, "高度ＢＳデジタル放送", [
        [
          stream,
          first.networkId,
          services.map((s) => [s.serviceId, s.serviceType]),
        ],
      ]),
    ),
    ...overIp(
      signalingPackets(TLV_PLT, [
        paMessage(pltTable(services.map((s, i) => [s.serviceId, TLV_MPT + i]))),
      ]),
    ),
    ...services.flatMap((service, i) => {
      if (tlvMedia(service)) return [];
      const id = caSystemIdOf(service);
      return overIp(
        signalingPackets(TLV_MPT + i, [
          paMessage(
            mptTable({
              packageId: service.serviceId,
              ...(id === undefined
                ? {}
                : { access: { caSystemId: id, ecmPacketId: 0xfff1 } }),
              assets: [{ type: "hev1", packetId: 0xf100 + i * 0x10 }],
            }),
          ),
        ]),
      );
    }),
    ...m2Packets([
      mhSdtSection(
        stream,
        first.networkId,
        services.map((s) => ({
          serviceId: s.serviceId,
          serviceType: s.serviceType,
          name: s.name,
        })),
      ),
    ]),
  ]);
}

/**
 * MH-EIT の予定 (基本 0x8C)。**スクランブルしない** (実機の BS4K も、カード無しで読めた)。
 * 予定はセクションに 10 番組ずつ。segment_last_section_number は last_section_number と同じ値になる (`synth-mmt.mhEitSection`) が、
 * 全部のセクションを流すので揃う
 */
function tlvEpg(services: FakeService[], knobs: Knobs): Uint8Array {
  const sections: Uint8Array[] = [];
  for (const service of services) {
    const events = programsWith(service, knobs).map(mhEvent);
    const base = {
      serviceId: service.serviceId,
      tlvStreamId: tsidOf(service),
      originalNetworkId: service.networkId,
    };
    const groups: SynthMhEvent[][] = [];
    for (let at = 0; at < events.length; at += 10)
      groups.push(events.slice(at, at + 10));
    if (groups.length === 0) groups.push([]);
    for (const [index, chunk] of groups.entries())
      sections.push(
        mhEitSection({
          ...base,
          tableId: 0x8c,
          sectionNumber: index,
          lastSectionNumber: groups.length - 1,
          events: chunk,
        }),
      );
  }
  return concatBytes(m2Packets(sections));
}

/**
 * MH-EIT[p/f] (0x8B)。いま流れている番組 (section 0) と次の番組 (section 1)。延長の決め方は TS の `nowOnAir` と同じで、
 * 延びたら次の番組をそのぶん繰り下げて短くする
 */
function tlvOnAir(services: FakeService[], knobs: Knobs): Uint8Array {
  if (knobs.noPresentFollowing) return new Uint8Array(0);
  const sections: Uint8Array[] = [];
  for (const service of services) {
    const events = programsWith(service, knobs);
    const current = present(events);
    if (current === undefined) continue;
    const section = (
      sectionNumber: number,
      event: SynthEvent,
      status: number,
    ) =>
      mhEitSection({
        serviceId: service.serviceId,
        tlvStreamId: tsidOf(service),
        originalNetworkId: service.networkId,
        tableId: 0x8b,
        sectionNumber,
        lastSectionNumber: 1,
        runningStatus: status,
        events: [mhEvent(event)],
      });
    sections.push(
      section(
        0,
        { ...current, duration: current.duration + knobs.extendedMs },
        4,
      ),
    );
    const next = events[events.indexOf(current) + 1];
    if (next !== undefined && next.duration > knobs.extendedMs)
      sections.push(
        section(
          1,
          {
            ...next,
            startAt: next.startAt + knobs.extendedMs,
            duration: next.duration - knobs.extendedMs,
          },
          1,
        ),
      );
  }
  return concatBytes(m2Packets(sections));
}

/**
 * **偽の 4K の放送** (ケーブルの分割 TLV を組み立てた TLV のバイト列。`FakeService.transport` が `tlv` の局)。
 * 本物のエージェントが `application/x-arib-tlv` で流すものと同じ並び。表と番組表を流し、スクランブルしていない局 (`tlvMedia`) は
 * 本物の HEVC と AAC と字幕を実時間で流す (`@danything/arib/synth-mmt-av`。映像の 1 MPU ごと。時刻はいまの時刻から)。
 * スクランブルした局は映像も音声も流さない (denpa は復号できない局として選局しない)
 */
export function broadcastTlv(
  services: FakeService[],
  knobs: () => Knobs,
  send: (data: Uint8Array) => void,
): () => void {
  send(tlvTables(services));
  send(tlvEpg(services, knobs()));
  send(tlvOnAir(services, knobs()));
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    /*
     * 表は繰り返し流れてくる。番組表は 30 秒おきに流し直す (途中から読んでも揃うように)。
     * p/f は 1 秒ごと (本物も 2 秒に 1 回以上来る。`pf-event.PF_WAIT`)
     */
    send(tlvTables(services));
    send(tlvOnAir(services, knobs()));
    if (ticks % 30 === 0) send(tlvEpg(services, knobs()));
  }, TICK * 10);
  const startMs = Date.now();
  const media = services.flatMap((service, i) =>
    tlvMedia(service)
      ? [
          new SynthMmtAv({
            serviceId: service.serviceId,
            mptPacketId: TLV_MPT + i,
            videoPacketId: 0xf100 + i * 0x10,
            audioPacketId: 0xf110 + i * 0x10,
            captionPacketId: 0xf130 + i * 0x10,
            startMs,
            caption: TLV_CAPTION,
          }),
        ]
      : [],
  );
  /*
   * 実時間で流す。遅れたぶんは次の刻みでまとめて流す (setInterval は間隔を守らない)。MPU は 1 つ約 0.13 秒
   */
  let sent = 0;
  const pace =
    media.length === 0
      ? null
      : setInterval(() => {
          const due = Math.floor((Date.now() - startMs) / MPU_MS) + 1;
          for (; sent < due; sent++) for (const av of media) send(av.next());
        }, MPU_MS);
  return () => {
    clearInterval(timer);
    if (pace !== null) clearInterval(pace);
  };
}

/** 偽の 4K の局の字幕 (`broadcastTlv`) */
const TLV_CAPTION = "４Ｋの字幕";
