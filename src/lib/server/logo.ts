import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";

import { beforeJapanese, typeNames } from "../format";
import {
  LogoCollector,
  logoTypeOfPng,
  PREFERRED_LOGO_TYPE,
  replacesLogo,
} from "../ts/logo";
import { type CarouselCounts, CarouselProgress } from "../ts/logo-dsmcc";
import { withPalette } from "../ts/logo-palette";
import { type ChannelType, origin } from "../types";
import { serviceChannel, servicePlaces, strictPlaces } from "./agent-channels";
import { type Place, placesKey } from "./agent-order";
import { config } from "./config";
import { orm } from "./db";
import { currentServices } from "./epg";
import { emit } from "./events";
import {
  type CarouselWatch,
  nextCarouselAttempt,
  OFF_PERIOD_RETRY,
} from "./logo-period";
import { recordLogoAttempt } from "./logo-record";
import { services } from "./schema";
import { chunks } from "./stream";
import {
  type AgentTuner,
  getTuners,
  openChannelStream,
  type StreamUse,
} from "./tuner";

/**
 * 局ロゴを取得する。
 *
 * 放送波の CDT (地上波) とデータカルーセル (衛星) に流れてくるものを取得する。
 * 取得のしかたは Mirakurun と同じで、開いているストリームを共有する。
 *
 * ロゴは滅多に変わらないうえ、放送波に流れてくるのは地上波で数分に一度、衛星はダウンロードの期間中だけ十数分に一度なので、
 * 番組表の取得や録画の選局を共有して取得する (`ride`)。自分でチューナーを開くのは
 * 画面から求められたとき (`sweepNow`) と、衛星のロゴが足りない間にチューナーが空いているとき
 * (`awaitCarousel`。当たりの中継で待ち、分からなければ外れを 1 秒ほどで見切りながら探す) だけ。
 */

/**
 * 地上波を 1 チャンネル開いておく上限。
 *
 * **ロゴは滅多に流れてこない。** 実機で測ると、地上波 (CDT) を 100 秒読んで
 * 0〜2 セクション。3 分でも足りなかった。
 */
const SWEEP_TIMEOUT = 6 * 60_000;

/**
 * 選局を共有するときの上限。向こうの都合でいつ閉じてもおかしくないので短くする
 * (衛星の当たりの中継だけは `config.logoCarouselWait` まで延ばす。`collect`)。
 * こちらはチューナーを増やさない (同じチャンネルなら**エージェントが選局を共有させる**)。
 * **実際に取得しているのはほぼこちら** (`sweep`)
 */
const RIDE_TIMEOUT = 3 * 60_000;
/**
 * ロゴを取得するときの取り合いの順。**いちばん後に回る** (並びは `config.priority`)。
 * ロゴが出なくても番組表は読めるが、番組情報が来なければ何も予約できない。
 * 衛星の当たりの中継を、ダウンロードの期間中に自分で開いて待つときと「いますぐ」だけは `config.priority.carousel` (`carouselPriority`)
 */
const SWEEP_PRIORITY = config.priority.logo;
/**
 * 画面から取得するときに同時に開く数。
 *
 * 地上波は中継ごとに入っている局が違うので、1 チャンネルずつ数分かけていると
 * 数十チャンネルぶんが何時間もかかる。全部は使わない (録画に残しておく)。
 */
const SWEEP_TUNERS = 2;

/**
 * ロゴのカルーセルが載っていない中継を、次に確かめ直すまでの間隔。
 *
 * **衛星のロゴは中継 1 つにしか載っていない。** 実機の BS はネットワーク 4 の
 * 26 中継のうち `BS15:16625` だけで、そこにエンジニアリングサービス (929) がいる。
 * **CS の 12 中継には 1 つもいない。** CS のロゴもこの BS の中継から流れてくる
 * (`CS_LOGO-05`)。CS の物理チャンネルは開いても取得できない。
 *
 * 覚えておかないと、定期チェックのたびに CS の 12 中継を開き直すことになる。
 * 放送側の都合はいつか変わるので、間隔を空けて確かめ直す。
 */
const RELAY_RETRY = 7 * 24 * 60 * 60_000;

/**
 * ケーブルの TS を 6 分 (`SWEEP_TIMEOUT`) 開いて CDT が 1 つも来なかったとき、次に確かめ直すまでの間隔。
 *
 * ケーブルの自主放送が CDT を流すかは分かっていない。再送信の地上波の TS が CDT を残しているかも、実機では確かめていない
 * (docs/logo.md「ケーブルの局」)。来ない TS を控えないと、「ロゴをいますぐ集める」を押すたびに 6 分ずつ空振りする。
 * 間隔は、持っているロゴを取り直す間隔 (`LOGO_MAX_AGE`) と、カルーセルの無い中継を確かめ直す間隔 (`RELAY_RETRY`) と同じ 1 週間。
 * 流し始めた局のロゴは、局のマークが変わったときと同じくらいの遅れで入る
 */
const NO_CDT_RETRY = 7 * 24 * 60 * 60_000;

function logoDir(): string {
  return join(config.dataDir, "logos");
}

/** サービス ID ごとのファイル。局の内部 ID をそのまま名前にする */
function logoPath(serviceId: number): string {
  return join(logoDir(), `${serviceId}.png`);
}

/**
 * 中継と局の控え (`RelayNotes`)。
 *
 * ロゴの置き場に置く。DB に列を足さないのは、ロゴまわりは**ファイルを正**と
 * 決めてあるため (`reconcile`)。置き場ごと消えたら、また調べ直せばいい。
 */
function relayPath(): string {
  return join(logoDir(), "satellite-relays.json");
}

/** 書きかけを読ませない。番組表は同時に見に来るので、別名に書いてから置き換える */
function writeWhole(path: string, data: string | Uint8Array): void {
  const working = `${path}.writing`;
  writeFileSync(working, data);
  renameSync(working, path);
}

/**
 * 中継の控えのキー。**チャンネルの名前ではなく TS** (`network_id:transport_stream_id`。`tsKey`)。
 * アンテナの `BS15:16625` とケーブルでそれを再送信するチャンネルは同じ TS で、片方で当たれば
 * もう片方も当たり。読みかけ (`carousels`) も TS で引き継ぐ
 */
interface RelayNotes {
  /** ロゴを積んでいなかった TS と、そう分かった時刻 */
  noCarousel: Record<string, number>;
  /**
   * ロゴのカルーセルを積んでいた TS と、そう分かった時刻。チューナーが空いているときに自分から開くのは、
   * ここに控えがあればここだけ (`awaitCarousel`)。控えが無いときだけ、まだ確かめていない TS を探す
   */
  carriers: Record<string, number>;
  /**
   * ケーブルの TS で、6 分開いても CDT が 1 つも来なかったもの (TS → 時刻)。`NO_CDT_RETRY` の間は
   * その TS の局を取得しない (`logoSource`)
   */
  noCdt: Record<string, number>;
  /** カルーセルを読み切っても来なかった局 (局 ID → そう分かった時刻) */
  absent: Record<string, number>;
  /**
   * 地上波で、開けるだけ開けても**大きいロゴ (64×36) が来なかった**局 (局 ID → 時刻)。
   * 控えておかないと、小さいロゴしか流さない局のために定期チェックのたびに 6 分開き直す
   */
  gaveUp: Record<string, number>;
}

/**
 * 読んだ控えを持っておく。
 *
 * `missing()` は局の数だけ引くので (実機で 124 局)、そのたびにファイルを
 * 読みに行くと、番組表を 1 回出すだけで何百回も開くことになる。
 * 書くのはこの 1 プロセスだけなので、書いたときに入れ替えれば足りる。
 * 置き場が変わったら読み直す (`db.ts` の接続と同じ。テストはファイルごとに置き場を変える)
 */
let relays: RelayNotes | null = null;
let relaysFrom = "";

function notes(): RelayNotes {
  const path = relayPath();
  if (relays !== null && relaysFrom === path) return relays;
  relaysFrom = path;
  try {
    const parsed = JSON.parse(
      readFileSync(path, "utf8"),
    ) as Partial<RelayNotes>;
    relays = {
      noCarousel: parsed.noCarousel ?? {},
      carriers: parsed.carriers ?? {},
      noCdt: parsed.noCdt ?? {},
      absent: parsed.absent ?? {},
      gaveUp: parsed.gaveUp ?? {},
    };
  } catch {
    relays = {
      noCarousel: {},
      carriers: {},
      noCdt: {},
      absent: {},
      gaveUp: {},
    };
  }
  return relays;
}

function save(next: RelayNotes): void {
  relays = next;
  relaysFrom = relayPath();
  try {
    mkdirSync(logoDir(), { recursive: true });
    writeWhole(relayPath(), JSON.stringify(next));
  } catch {
    // 控えられなくても取得はできる。次の機会に
  }
}

/** その TS は今回は飛ばしてよいか。確かめてから RELAY_RETRY の間だけ */
function skipRelay(ts: string): boolean {
  return fresh(notes().noCarousel[ts], RELAY_RETRY);
}

/** 「この TS にロゴは載っていない」/「載っていた」を書き留める */
function markRelay(ts: string, hasLogo: boolean): void {
  const known = notes();
  // 何も変わらないなら書きに行かない。外れの控えが古くなっていたら、時刻を書き直す (書き直さないと毎回開き直す)
  if (
    hasLogo === !fresh(known.noCarousel[ts], RELAY_RETRY) &&
    hasLogo === (known.carriers[ts] !== undefined)
  )
    return;
  const noCarousel = { ...known.noCarousel };
  const carriers = { ...known.carriers };
  if (hasLogo) {
    delete noCarousel[ts];
    carriers[ts] = Date.now();
  } else {
    noCarousel[ts] = Date.now();
    delete carriers[ts];
  }
  save({ ...known, noCarousel, carriers });
}

/** そのケーブルの TS は CDT を流していないと控えてあるか。控えてから `NO_CDT_RETRY` の間だけ */
function noCdtOn(ts: string): boolean {
  return fresh(notes().noCdt[ts], NO_CDT_RETRY);
}

/**
 * 1 回開いた結果から、その TS で CDT を見たか (true)・来なかったと言えるか (false) を決める。どちらとも言えなければ null。
 * 来なかったと言えるのは、6 分 (`SWEEP_TIMEOUT`) の上限まで開けていて、実際に `NO_CDT_WINDOW` 以上読んで 1 セクションも来なかったときだけ。
 * 上限のタイマーは選局を待つ間も進むので、開けないまま 6 分過ぎた回 (`openedMs` が 0) や、選局待ちが長くて少ししか読めなかった回は証拠にしない。
 * 共有 (`RIDE_TIMEOUT`) や、取り上げられて途中で切れた回も短いので証拠にしない
 */
export function cdtVerdict(
  cdtSections: number,
  ranOut: boolean,
  timeout: number,
  openedMs: number,
): boolean | null {
  if (cdtSections > 0) return true;
  return readWholeWindow(ranOut, timeout, openedMs) ? false : null;
}

/**
 * 来なかったことの証拠にできる回か。6 分 (`SWEEP_TIMEOUT`) の上限まで開けていて、実際に `NO_CDT_WINDOW` 以上読んだとき
 * (`cdtVerdict`・`markGaveUp`)
 */
function readWholeWindow(
  ranOut: boolean,
  timeout: number,
  openedMs: number,
): boolean {
  return ranOut && timeout >= SWEEP_TIMEOUT && openedMs >= NO_CDT_WINDOW;
}

/**
 * ケーブルの TS で「CDT が来ない」と控えるのに要る、実際に読んだ長さ。地上波の CDT は 3 分では実機でほとんど当たらず
 * (`SWEEP_TIMEOUT`)、それより十分長い 5 分とする。6 分の上限から選局待ちの 1 分ぶんを残す
 */
const NO_CDT_WINDOW = 5 * 60_000;

/** ケーブルの TS で CDT が来なかった (`seen` が false)・来た を書き留める */
function markNoCdt(ts: string, seen: boolean): void {
  const known = notes();
  // 何も変わらないなら書きに行かない。控えが古くなっていたら時刻を書き直す
  if (
    seen ? known.noCdt[ts] === undefined : fresh(known.noCdt[ts], NO_CDT_RETRY)
  )
    return;
  const noCdt = { ...known.noCdt };
  if (seen) delete noCdt[ts];
  else noCdt[ts] = Date.now();
  save({ ...known, noCdt });
}

/**
 * カルーセルを 1 回ぶん読み切った。**まだ埋まらない局を控える。**
 *
 * カルーセルには BS も CS もまとめて載っているので、読み切ってなお来ない局は
 * そもそも載っていない。中継ごとの当たり外れ (`noCarousel`) とは別の話で、
 * 混ぜると**「CS の中継にロゴが無い」=「CS のロゴは取れない」**という誤りになる
 * (CS のロゴは BS の中継から流れてくる)。
 *
 * **局ごとに控える。** 消えたロゴは「控えに無い = まだ取れるはず」になって自然に取得し直す。
 */
function markAbsent(): void {
  const known = notes();
  const absent = { ...known.absent };
  for (const service of tunableServices()) {
    if (service.source === "carousel" && needsLogo(service))
      absent[service.id] = Date.now();
  }
  save({ ...known, absent });
}

/** その局はカルーセルに載っていないと分かっているか */
function absentFromCarousel(serviceId: number): boolean {
  return fresh(notes().absent[serviceId], LOGO_MAX_AGE);
}

/** 控えた時刻 `at` から `ms` が過ぎていないか (控えが無ければ false) */
function fresh(at: number | undefined, ms: number): boolean {
  return at !== undefined && Date.now() - at < ms;
}

export function readLogo(serviceId: number): Uint8Array | null {
  const path = logoPath(serviceId);
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/**
 * 取得できたロゴを保存して、番組表に出せるようにする。
 *
 * 放送波の service_id は ARIB のもので、denpa が持っている services.id とは
 * 別物。network_id と合わせて引き直す。
 */
function store(
  networkId: number,
  serviceIds: number[],
  logoType: number,
  data: Uint8Array,
): number {
  mkdirSync(logoDir(), { recursive: true });

  let saved = 0;
  for (const serviceId of serviceIds) {
    const matched = orm()
      .select({ id: services.id })
      .from(services)
      .where(
        and(
          eq(services.network_id, networkId),
          eq(services.service_id, serviceId),
        ),
      )
      .all();
    for (const { id } of matched) {
      // **小さいものへは戻さない。** 局は 6 種類の大きさを順に流していて、どれが先に来るかは開くたびに違う
      if (!replacesLogo(storedLogoType(id), logoType)) continue;
      writeWhole(logoPath(id), data);
      /*
       * **`updated_at` は触らない。** 一覧から外した局の番組表と予約を片付けるまでの時間を、ここから数える
       * (`epg.forgetMissing`)。進めると、選局できなくなった局が片付かない
       */
      orm()
        .update(services)
        .set({ has_logo: true })
        .where(eq(services.id, id))
        .run();
      saved++;
    }
  }
  return saved;
}

/**
 * 衛星の中継 1 つぶんの読みかけ。**閉じても捨てない** (`CarouselProgress`)。
 *
 * `written` も一緒に残す。読みかけには揃ったロゴも入っているので、開き直すたびに同じものを
 * 全局ぶん書き直すことになる (書き込み時刻が進むと、「この取得で取れた局」の数も狂う)
 */
interface Carousel {
  progress: CarouselProgress;
  written: Set<string>;
}

/**
 * TS ごとの読みかけ。**残すのは当たりの TS だけ** (ロゴを積んでいるのはふつう 1 つなので、溜まっても 1 つ)。
 * キーが TS なので、アンテナで読みかけた続きを、同じ TS を再送信するケーブルのチャンネルで読める。
 * 読み切ったら・外れと分かったら捨てる (`collect`)。揃ったまま残すと、1 週間後の取り直しで
 * 古い読みかけから書いたことにして、新しいものを取得しなくなる
 */
const carousels = new Map<string, Carousel>();

/** 前の読みかけ。無ければ新しく (当たりと分かるまでは `carousels` に入れない) */
function carouselOf(ts: string): Carousel {
  return (
    carousels.get(ts) ?? {
      progress: new CarouselProgress(),
      written: new Set(),
    }
  );
}

/**
 * 流れてくる TS からロゴを取得する。
 *
 * 失敗したら取り込みをやめるだけにする。ロゴが無くても番組表は出るし、録画には何の関係も無い。
 *
 * `carousel` を渡すと、衛星のカルーセルを前に開いたときの続きから読む
 */
function watch(networkId: number, carousel?: Carousel): Feed {
  const collector = new LogoCollector(networkId, carousel?.progress);
  let broken = false;
  /** 同じものを何度も書きに行かない。ロゴは滅多に変わらない */
  const written = carousel?.written ?? new Set<string>();
  let stored = 0;

  const feed = (chunk: Uint8Array) => {
    if (broken) return;
    try {
      collector.feed(chunk);
      const found = collector.collected();
      if (found.length === 0) return;

      // **開いている間は取得し続ける。** 1 つの TS にはその物理チャンネルの局が全部流れていて、ロゴは局ごとに別々に来る
      let saved = 0;
      for (const { networkId: network, serviceIds, logo } of found) {
        // 衛星は他ネットワークの局も混ざる。どのネットワークのぶんかは
        // ロゴ自身に入っているので、そちらで引く
        const key = `${network}:${logo.logoId}:${logo.logoType}:${logo.logoVersion}`;
        if (written.has(key)) continue;
        written.add(key);
        saved += store(network, serviceIds, logo.logoType, logo.data);
      }
      stored += saved;
      if (saved > 0) emit("services");
    } catch (error) {
      console.error(`[logo] 取り込みに失敗しました: ${error}`);
      broken = true;
    }
  };
  /** 外れの中継を早く見切るためと、読み切ったかを確かめるために読む。地上波では使わない */
  Object.defineProperties(feed, {
    hasSatelliteLogo: { get: () => collector.hasSatelliteLogo },
    carouselRead: { get: () => collector.satelliteCarouselRead },
    counts: { get: () => collector.satelliteCounts },
    cdtSections: { get: () => collector.cdtSections },
    stored: { get: () => stored },
  });
  return feed as Feed;
}

/** データを渡す入口。ついでに「この中継にロゴがあるか」も読める */
interface Feed {
  (chunk: Uint8Array): void;
  readonly hasSatelliteLogo: boolean | null;
  /** 衛星のロゴのカルーセルを 1 回ぶん読み切ったか */
  readonly carouselRead: boolean;
  /** この回に読んだパケットとセクションの数 (記録の 1 行に足す。`waitedMessage`) */
  readonly counts: Readonly<CarouselCounts>;
  /** この回に受け取った CDT のセクションの数 (`markNoCdt`) */
  readonly cdtSections: number;
  /** この回に書いたロゴの数。増えたときだけ揃ったかを数え直す (`collect`) */
  readonly stored: number;
}

/**
 * `has_logo` を実際のファイルに合わせ直す。
 *
 * この列は「番組表にロゴを出すかどうか」の判断にそのまま使われるので、
 * ファイルが無いのに立っていると番組表に壊れた画像が並ぶ。しかも
 * `missing()` が「もう持っている」とみなして取得しなくなるため、
 * 放っておくと永久に埋まらない。
 *
 * 置き場ごと消えることは実際に起きる (PVC の作り直しなど)。
 * DB とファイルのどちらが正しいかを迷わないよう、**ファイルを正とする**。
 *
 * 起動したときは (`repaintOld`)、色の表の入っていない古いファイルも直す。放送から取得したままの
 * PNG はパレットが抜けていて、ブラウザは何も描かない (logo-palette.ts)。
 * 取得し直すと局によっては何時間もかかるので、置いてあるものを直す。取得のたびには直さない
 * (今のコードが書くものには色の表が入っているので、全局の PNG を読み直すだけになる)
 */
export function reconcile(repaintOld = false): number {
  const rows = orm()
    .select({ id: services.id, has_logo: services.has_logo })
    .from(services)
    .all();
  let changed = 0;
  orm().transaction((tx) => {
    for (const row of rows) {
      const actual = existsSync(logoPath(row.id));
      if (actual && repaintOld) repaint(row.id);
      if (actual === row.has_logo) continue;
      tx.update(services)
        .set({ has_logo: actual })
        .where(eq(services.id, row.id))
        .run();
      changed++;
    }
  });
  if (changed > 0) emit("services");
  return changed;
}

/** 置いてある PNG に色の表が入っていなければ入れ直す */
function repaint(serviceId: number): void {
  try {
    const path = logoPath(serviceId);
    const stored = readFileSync(path);
    const fixed = withPalette(stored);
    if (fixed.length === stored.length) return;
    writeWhole(path, fixed);
    console.log(`[logo] ${serviceId} の色の表を入れ直しました`);
  } catch {
    // 直せなくても番組表は出る。次の機会に
  }
}

/**
 * ロゴの出どころ。
 *
 * - `cdt` … その TS の CDT と SDT (地上波。ケーブルの地上波の再送信と自主放送も)。物理チャンネルごとに、そこの局が足りないときに開く
 * - `carousel` … BS の 1 つの TS に載る全受信機共通データのカルーセル (BS・CS。ケーブルの BS・CS の再送信も)。
 *   どの TS に載っているかは開いて PAT を見るまで分からない
 */
type LogoSource = "cdt" | "carousel";

/**
 * その局のロゴをどこから取得するか。取得しない局は null。
 *
 * ケーブル (`CATV`) の局は、元の放送 (`types.origin`。original_network_id) で分ける。再送信の局は ONID・SID・TSID が元の放送と同じ。
 * 地上波の再送信は TS が丸ごと残っている (J:COM の回線で、PAT に地上波のエンジニアリングサービス 0xFFF0 まで載っていた) ので `cdt`、
 * BS・CS の再送信は `carousel`、自主放送は `cdt`。CDT とカルーセルがケーブルで届くかは、実機ではまだ確かめていない (docs/logo.md「ケーブルの局」)。
 * ケーブルの TS で 6 分開いても CDT が来なかったものは、`NO_CDT_RETRY` の間は取得しない (`markNoCdt`)。
 *
 * 取得しないのは、復号できない局 (`services.decodable`。ライブと録画に使わない)・スカパー！プレミアムの局・4K の局
 * (TLV。PAT も CDT も来ず、開いても何も読めない)
 */
export function logoSource(service: {
  type: string;
  network_id: number;
  transport_stream_id: number | null;
  transport: string;
  decodable: boolean;
}): LogoSource | null {
  if (!service.decodable || service.transport !== "ts") return null;
  switch (service.type) {
    case "GR":
      return "cdt";
    case "BS":
    case "CS":
      return "carousel";
    case "CATV": {
      const from = origin(service.network_id);
      if (from === "BS" || from === "CS") return "carousel";
      if (from !== "GR" && from !== "CATV") return null;
      if (service.transport_stream_id === null) return "cdt";
      return noCdtOn(tsKey(service.network_id, service.transport_stream_id))
        ? null
        : "cdt";
    }
    default:
      return null;
  }
}

/** TS のキー (`network_id:transport_stream_id`)。中継の控え (`RelayNotes`) と読みかけ (`carousels`) を引く */
function tsKey(networkId: number, transportStreamId: number): string {
  return `${networkId}:${transportStreamId}`;
}

/**
 * ロゴを取得する単位。1 つの物理チャンネルと、そこに入っている局。
 * `channel` は並びの先頭のエージェントでのチャンネルの名前 (`serviceChannel`)、
 * `places` は局を受けられる所 (`servicePlaces`。開くときはここから振り分ける)、
 * `ts` はその TS (`tsKey`。当たり外れと読みかけはこちらで控える)
 */
interface Target {
  type: string;
  channel: string;
  places: string;
  network_id: number;
  source: LogoSource;
  ts: string;
}

/** 局の行を、入っている物理チャンネルにまとめる。並びは各チャンネルの最初の局の順 */
function channelsOf(rows: readonly Target[]): Target[] {
  const targets = new Map<string, Target>();
  for (const row of rows) {
    const key = `${row.type}:${row.channel}`;
    if (targets.has(key)) continue;
    const { type, channel, places, network_id, source, ts } = row;
    targets.set(key, { type, channel, places, network_id, source, ts });
  }
  return [...targets.values()];
}

/**
 * ロゴを取り直すまでの間隔。局のマークは滅多に変わらないが、変わったときに永久に
 * 古いままなのは困る。取り直すたびに 1 チャンネルを数分開くので、長めにしておく。
 *
 * **消してから取得するのではない。** 来たものを上書きするだけなので、
 * 取れなければ今のものがそのまま残る。番組表からロゴが消えることはない。
 */
const LOGO_MAX_AGE = 7 * 24 * 60 * 60_000;

/** 置いてあるロゴの logo_type。無い・読めない・規格に無い寸法なら null */
function storedLogoType(serviceId: number): number | null {
  const stored = readLogo(serviceId);
  return stored === null ? null : logoTypeOfPng(stored);
}

/**
 * その局のロゴを取得する必要があるか。無い、古い、**または小さい。**
 *
 * 最初に来た種類 (48×24 など) で閉じると局ごとに大きさが揃わないので、64×36 が来るまでは
 * 足りていないとみなす。
 *
 * 開けるだけ開けて来なかった局 (`gaveUp`) は、次の取り直しの時期まで今のもので足りる。
 *
 * **大きさを見るのは CDT の局だけ。** 衛星のカルーセル (`LOGO-05`) には 0x05 しか載って
 * いないので小さいものは入りようがなく、来なかったときに控える仕組み (`gaveUp`) も
 * CDT にしか無い。カルーセルまで見ると、万一のときに毎回 20 分待つことになる
 */
function needsLogo(service: { id: number; source: LogoSource }): boolean {
  const serviceId = service.id;
  const written = writtenAt(serviceId);
  if (written === 0) return true;
  if (fresh(notes().gaveUp[serviceId], LOGO_MAX_AGE)) return false;
  if (Date.now() - written > LOGO_MAX_AGE) return true;
  return (
    service.source === "cdt" &&
    storedLogoType(serviceId) !== PREFERRED_LOGO_TYPE
  );
}

/**
 * CDT のチャンネルを上限いっぱいまで開け、`NO_CDT_WINDOW` 以上読んでも足りない局を控える。
 * **ロゴを 1 つも持っていない局は控えない。** そちらは今までどおり毎回取得する
 */
function markGaveUp(channel: string): void {
  const known = notes();
  const gaveUp = { ...known.gaveUp };
  let changed = false;
  for (const service of tunableServices()) {
    if (
      service.channel !== channel ||
      !existsSync(logoPath(service.id)) ||
      !needsLogo(service)
    )
      continue;
    gaveUp[service.id] = Date.now();
    changed = true;
  }
  if (changed) save({ ...known, gaveUp });
}

/**
 * いま選局できて、ロゴを取得する局 (`logoSource` が null でない局)。取り残しは見に行かない。
 * 並びは種別の順 (`BS`・`CATV`・`CS`・`GR`)。カルーセルの TS を当たる順は `relayRank` で決め直す
 */
function tunableServices(): (Target & { id: number })[] {
  return orm()
    .select({
      id: services.id,
      type: services.type,
      channel: serviceChannel(),
      places: servicePlaces(),
      network_id: services.network_id,
      transport_stream_id: services.transport_stream_id,
      transport: services.transport,
      decodable: services.decodable,
    })
    .from(services)
    .where(and(currentServices(), eq(services.decodable, true)))
    .orderBy(services.type, serviceChannel())
    .all()
    .flatMap((service) => {
      // チャンネルの分からない局 (エージェントの控えの写しがまだ無い) は選局できない
      if (
        service.channel === null ||
        service.places === null ||
        service.transport_stream_id === null
      )
        return [];
      const source = logoSource(service);
      if (source === null) return [];
      return [
        {
          id: service.id,
          type: service.type,
          channel: service.channel,
          places: service.places,
          network_id: service.network_id,
          source,
          ts: tsKey(service.network_id, service.transport_stream_id),
        },
      ];
    });
}

/**
 * カルーセルの TS を当たる順。アンテナの BS → ケーブルの BS の再送信 → アンテナの CS → ケーブルの CS の再送信。
 * 実機ではロゴを積んでいたのは BS の 1 つの TS だけ (`RELAY_RETRY`)。同じ TS ならアンテナを先に開く
 * (ケーブルで BS の TS がカルーセルまで残っているかは、実機で確かめていない)
 */
function relayRank(target: Pick<Target, "type" | "network_id">): number {
  const cable = target.type === "CATV" ? 1 : 0;
  return (origin(target.network_id) === "BS" ? 0 : 2) + cable;
}

/**
 * ロゴを取得する物理チャンネル。
 *
 * いま選局できる局だけを対象にする。取り残しの局まで見に行くと、
 * もう選局できないチャンネルを 1 局ずつ開いては諦めることになり、
 * 本当に要る局まで順番が回ってこない。
 */
function missing(): Target[] {
  const services = tunableServices();
  // CDT は中継ごとに入っている局が違う。その中継の局が足りないときだけ開く
  const cdt = services.filter(
    (service) => service.source === "cdt" && needsLogo(service),
  );

  /*
   * **カルーセルは「その中継の局が足りているか」では選べない。**
   *
   * ロゴを積んだ中継 1 つに BS も CS も全部載っているので、中継ごとに見ると
   * BS が揃った時点でその中継が候補から外れ、**そこにしか無い CS が永久に
   * 埋まらない**。
   *
   * カルーセルの局が 1 つでも足りなければ、**まだ外れと分かっていない TS**を当たる。
   * どれが当たりかは開いてみないと分からないが (実機の BS はネットワーク 4 の
   * 26 中継のうち `BS15:16625` だけ)、外れは PAT を見た時点で 1 秒ほどで切り上げ、
   * 書き留めて二度目からは飛ばす (`collect` / `markRelay`)。
   *
   * ただし**カルーセルに載っていないと分かっている局は数に入れない**。
   * 読み切ってなお来なかった局は行っても来ないので、そこだけを理由に
   * 中継を開き直すと同じことの繰り返しになる
   */
  const relays =
    missingCarousel() > 0
      ? services
          .filter(
            (service) =>
              service.source === "carousel" && !skipRelay(service.ts),
          )
          .sort((a, b) => relayRank(a) - relayRank(b))
      : [];
  return channelsOf([...cdt, ...relays]);
}

/** その物理チャンネルに入っている局のうち、ロゴを取り直したい数 */
function missingOn(channel: string): number {
  return tunableServices().filter((s) => s.channel === channel && needsLogo(s))
    .length;
}

/**
 * カルーセルでまだ取れていない局の数 (ケーブルの BS・CS の再送信の局も入る)。
 *
 * **衛星のカルーセルは開いた中継の局だけを運ぶのではない。** `BS15:16625` の
 * エンジニアリングサービスには `LOGO-05` と `CS_LOGO-05` が並んで流れていて、
 * **BS と CS の全局ぶん**が入っている。開いた中継の局だけで数えると、先に来る BS で閉じて CS を取りこぼす。
 */
function missingCarousel(): number {
  return tunableServices().filter(
    (s) => s.source === "carousel" && needsLogo(s) && !absentFromCarousel(s.id),
  ).length;
}

/**
 * いま開いて読んでいる物理チャンネル。
 *
 * **共有 (`ride`) が自分の開けたものを使わないように持つ。** こちらが開くと
 * エージェントが `tuners` を送り、それを合図に共有が走って同じものを二重に読んでしまう。
 */
const collecting = new Set<string>();

/**
 * 1 回開いてどう終わったか。画面に出すメッセージと、次にいつ開くかを決める。
 *
 * - `done` … 揃った、またはカルーセルを 1 回ぶん読み切った
 * - `miss` … ロゴを積んでいない中継だった (衛星)
 * - `ranOut` … 上限まで開けていた
 * - `yielded` … 開けたあとで切れた。取り合いで先になる要求に譲った (エージェントが取り上げた) のがほとんど
 * - `busy` … 開けなかった。空いているチューナーが無い
 * - `stopped` … こちらから止めた (「いますぐ」の押し直しなど)
 */
export type Outcome =
  "done" | "miss" | "ranOut" | "yielded" | "busy" | "stopped";

/**
 * 衛星のカルーセルをいつ見たか・いつ待って来なかったか (`logo-period.ts` の `CarouselWatch`)。
 * ここから、ダウンロードの期間中か、次にいつ自分で開くかを決める (`awaitCarousel`)。
 *
 * - `seenAt` は読み進んだ回か、共通データの SDTT を見た回。共有でも控える。同じ DII が繰り返し来るだけでは
 *   控えない (無音の間も DII だけ流し続ける中継があると、ずっと期間中に見えてしまう)
 * - `ranOutAt` は上限まで開けて何も来なかった回だけ。譲って切れた回は数えない (読みかけは残っていて、次は続きから読む)。
 *   **途中まで届いた回も数えない。** 数えると、来ているのに読み切れなかった回まで次の機会を捨てる (#1939)
 *
 * プロセスの中だけに持つ。起動し直したら期間の外とみなし、取り合いでいちばん後に回る順で一度開くところから始める
 */
const carouselWatch: CarouselWatch = {};

/**
 * 自分で開いて待ち始めた時刻を控える (`CarouselWatch.triedAt`。定期チェックと「いますぐ」)。
 * 開けた回だけ数える。開けなかった回・外れの中継 (1 秒ほどで閉じて次へ行く) は数えない
 */
function markTried(outcome: Outcome, startedAt: number): void {
  if (outcome !== "busy" && outcome !== "miss")
    carouselWatch.triedAt = startedAt;
}

/** 1 回開いた結果 (`collect`) */
interface Collected {
  /** この回に取れた局の数 */
  found: number;
  outcome: Outcome;
  /** ロゴを積んだ中継だったか */
  carrier: boolean;
  /** カルーセルから 1 つでも受け取ったか (`CarouselProgress.received`) */
  received: boolean;
  /** 開いていた長さ。開けなかったら 0 */
  openedMs: number;
  /** この回に読んだ数。開けなかったら null */
  counts: Readonly<CarouselCounts> | null;
}

/**
 * 1 つの物理チャンネルを開いて、そこに入っている局のロゴを取得する。
 *
 * **物理チャンネルを丸ごと開く。** 局を選り分けてしまうと、ロゴを載せている
 * CDT (PID 0x0029) はどの局の PMT にも載っていない都合でまるごと落ちる。
 * 実機で確かめると、局単位で 3 分・427MB 読んでも CDT は 1 つも来なかった。
 *
 * **1 局取れた時点でも閉じない。** 1 つの TS にはその物理チャンネルの局が全部
 * 流れていて、ロゴは局ごとに別々のタイミングで来る。せっかく開いたのだから、
 * 揃うか時間切れになるまで読む。
 *
 * **衛星のカルーセルは読みかけを残す** (`carousels`)。番組表の取得やライブに譲って切れても、
 * 次に開いたときに続きから読む。**当たりの中継と分かったら、共有でも `config.logoCarouselWait` まで開く。**
 * 十数分に一度しか来ないものを 3 分で切り上げていると、来る時刻に開いている見込みが薄い。
 */
async function collect(
  target: Target,
  timeout: number,
  signal?: AbortSignal,
  after: readonly StreamUse[] = [],
  priority: number = SWEEP_PRIORITY,
  /** 開く所。渡さなければ局を受けられる所から振り分ける。共有 (`ride`) は開いている所だけを渡す */
  places: readonly Place[] = strictPlaces(target.places),
): Promise<Collected> {
  const satellite = target.source === "carousel";
  // 衛星は「開いた中継の局」では見ない。開いた中継以外の局も一緒に取得できる (`missingCarousel`)
  const remaining = () =>
    satellite ? missingCarousel() : missingOn(target.channel);
  const before = remaining();
  /** 当たり外れを書き留めたか。毎回書きに行かないための印 */
  let marked = false;
  const controller = new AbortController();
  /** 上限まで開けきったか。横から止められた・取り上げられたのとは区別する */
  let ranOut = false;
  const startedAt = Date.now();
  const expire = (ms: number) =>
    setTimeout(() => {
      ranOut = true;
      controller.abort();
    }, ms);
  let stop = expire(timeout);
  collecting.add(target.ts);
  // 外から止められるようにする。衛星に 20 分かけている最中でも譲れるように
  const give = () => controller.abort();
  signal?.addEventListener("abort", give, { once: true });
  let opened = false;
  /** こちらで見切って閉じた理由。無ければ向こうの都合で切れた */
  let ended: Outcome | null = null;
  const carousel = satellite ? carouselOf(target.ts) : undefined;
  const receivedBefore = carousel?.progress.received ?? 0;
  /** ロゴを積んだ中継だったか */
  let carrier = false;
  let openedAt: number | null = null;
  let feed: Feed | null = null;
  try {
    const stream = await openChannelStream(
      target.type,
      places,
      controller.signal,
      // 何を使っているのかが設定の「チューナー」に出る
      logoUse(target),
      priority,
      after,
    );
    opened = true;
    openedAt = Date.now();
    feed = watch(target.network_id, carousel);
    /** 揃ったかを最後に数えたときの、書いたロゴの数。最初の塊では必ず数える (開く前に揃っていることもある) */
    let counted = -1;
    for await (const chunk of chunks(stream)) {
      feed(chunk);
      /*
       * **衛星のロゴは 1 つの中継にしかない** (`RELAY_RETRY`)。外れの中継は PAT を
       * 見た時点で分かるので、待たずに次へ行く。当たり外れは書き留めておく。
       * そうしないと、二度と来ないものを定期チェックのたびに開き直すことになる。
       * 揃ったかを見るより先に書き留める (1 回目の読み込みで揃ったときも、当たりの中継として扱う)
       */
      if (satellite && !marked && feed.hasSatelliteLogo !== null) {
        marked = true;
        markRelay(target.ts, feed.hasSatelliteLogo);
        if (!feed.hasSatelliteLogo) {
          ended = "miss";
          break;
        }
        // 当たり。読みかけを残す。共有 (RIDE_TIMEOUT) でも、カルーセルが 1 回りするまで開いておく
        if (carousel !== undefined) carousels.set(target.ts, carousel);
        carrier = true;
        if (timeout < config.logoCarouselWait) {
          clearTimeout(stop);
          stop = expire(config.logoCarouselWait - (Date.now() - startedAt));
        }
      }
      /*
       * 全部揃ったら、これ以上開けておく理由がない。**数え直すのはロゴを書いたときだけ。** `remaining` は局の一覧を DB から引き、
       * 局ごとにロゴのファイルを読むので、塊ごとに数えると、N100 の Windows ではライブのエンコードが追いつかなくなるほど
       * CPU を使っていた (#3364。プロファイルの 3 割近く)
       */
      if (feed.stored !== counted) {
        counted = feed.stored;
        if (remaining() === 0) {
          ended = "done";
          break;
        }
      }
      /*
       * 衛星は揃いきらないことがある (カルーセルに載っていない局がある)。
       * **DII が知らせたロゴのモジュールが全部揃ったら、カルーセルは 1 回ぶん読み切った**
       * (`carouselRead`)。残っている局は載っていない局なので、そう書き留めて次からは行かない。
       * これが無いと、載っていない局が 1 つでもあるだけで毎回 20 分丸ごと待つことになる
       */
      if (satellite && feed.carouselRead) {
        markAbsent();
        ended = "done";
        break;
      }
    }
  } catch {
    // 取れなければ次の機会に。チューナーが空いていないだけのことも多い
  } finally {
    clearTimeout(stop);
    collecting.delete(target.ts);
    signal?.removeEventListener("abort", give);
    controller.abort();
  }
  const outcome: Outcome =
    ended ??
    (ranOut
      ? "ranOut"
      : signal?.aborted === true
        ? "stopped"
        : opened
          ? "yielded"
          : "busy");
  // 読み切った・外れだった読みかけは捨てる。持っていても次に役立たない
  if (outcome === "done" || outcome === "miss") carousels.delete(target.ts);
  const received = (carousel?.progress.received ?? 0) > receivedBefore;
  /*
   * 途中まででも届いていれば・共通データの SDTT が来ていれば、カルーセルは流れている (ダウンロードの期間中)。
   * 次に空いたときに続きを読む。共有で見たときも控える (前に「来なかった」と控えていても、こちらが新しくなる)。
   * ただし**上限まで開けて読み進まなかった回は、SDTT が来ていても「来なかった」と控える。** SDTT だけ来てブロックが
   * 増えない中継があると、期間中のまま空くたびに取り合いで番組表の取得より先になる順で 20 分ずつ塞ぎ続けてしまう
   */
  const sdtt = (feed?.counts.sdtt ?? 0) > 0;
  if (carrier && outcome === "ranOut" && !received)
    carouselWatch.ranOutAt = Date.now();
  else if (carrier && (received || sdtt)) carouselWatch.seenAt = Date.now();
  /*
   * 共有 (RIDE_TIMEOUT) は短いので、来なかったことの証拠にしない。上限のタイマーは選局を待つ間も進むので、
   * 実際に `NO_CDT_WINDOW` 以上読めた回だけを証拠にする (ケーブルの `cdtVerdict` と同じ)
   */
  const readMs = openedAt === null ? 0 : Date.now() - openedAt;
  if (!satellite && readWholeWindow(ranOut, timeout, readMs))
    markGaveUp(target.channel);
  /*
   * ケーブルの TS は CDT を流しているかが分かっていない (`NO_CDT_RETRY`)。6 分開いて 1 つも来なければ控え、
   * その間は取得しない。共有でも 1 つ来れば控えを消す
   */
  if (!satellite && target.type === "CATV") {
    const seen = cdtVerdict(feed?.cdtSections ?? 0, ranOut, timeout, readMs);
    if (seen !== null) markNoCdt(target.ts, seen);
  }
  return {
    found: before - remaining(),
    outcome,
    carrier,
    received,
    openedMs: readMs,
    counts: feed?.counts ?? null,
  };
}

/**
 * その中継を開くときの取り合いの順。**当たりと分かっている衛星の中継で、カルーセルを待つときだけ**番組表の取得より先
 * (`config.priority.carousel`)。外れを探すとき・地上波はいちばん後のまま。
 *
 * 番組表の取得は衛星のチューナー 2 台で次のチャンネルへ移るとき、取り合いでいちばん後に回る選局を取り上げる。
 * いちばん後のままだと、十数分に一度のカルーセルが来る前に取り上げられ続けた (#1939)。
 * 録画・ライブ・スキャン・「番組表をいますぐ集める」には今までどおり譲る。持っているのは読み切るまで、
 * 長くても `config.logoCarouselWait`。
 *
 * 定期チェック (`awaitCarousel`) では、ダウンロードの期間の外ならこれを使わず、取り合いでいちばん後に回る順で開く (`logo-period.ts`)
 */
function carouselPriority(target: Target): number {
  return target.source === "carousel" &&
    notes().carriers[target.ts] !== undefined &&
    !skipRelay(target.ts)
    ? config.priority.carousel
    : SWEEP_PRIORITY;
}

/** 設定の「チューナー」に出る用途の名前。引き継ぎ (`after`) でも同じものを渡す */
function logoUse(target: Target): StreamUse {
  return `logo ${target.type}/${target.channel}`;
}

/**
 * **その種別を受けられる**空きチューナーの数 (衛星用の空きは地上波の役に立たない)。
 *
 * `leaving` は**こちらが閉じたばかりの選局**。閉じたことがエージェントに届くのは
 * 非同期なので、閉じた直後に訊くとまだ使用中に見える。それを数え損ねると、衛星の
 * 外れの中継 (1 秒ほどで閉じる) の次に「CS の空きチューナーが無くなった」と諦めて
 * いた。もう 1 台は当たりの中継を読んでいる最中なので、空きが 0 に見える。
 * そこにしかいないなら空きとして数え、開くときに `after` で引き継ぐ。
 *
 * **利用者のいない選局 (余韻) も空きとして数える。** エージェントは誰も読まなくなった選局を 5 秒閉じずに残し
 * (`TunerPool.Linger`)、その間に来た要求に使い回す。一覧ではチャンネルが付いたまま利用者が空になる。
 * これを使用中と数えると、外れの中継を閉じた直後や番組表の取得が終わった直後に空きが 0 に見え、
 * BS と CS のチューナーが共通の 2 台の環境で、当たりの中継まで行き着かずに「CS の空きチューナーが無くなったため、
 * 残りは取りやめました」と止まる (#1939)
 */
export function countFree(
  tuners: readonly Pick<
    AgentTuner,
    "agent" | "disabled" | "types" | "channel" | "users"
  >[],
  type: string,
  leaving: readonly string[] = [],
  /** 中継を受けられるエージェント (`agents.id`)。渡せば、そのエージェントのチューナーだけを数える */
  agents?: readonly number[],
): number {
  return tuners.filter(
    (tuner) =>
      !tuner.disabled &&
      (agents === undefined || agents.includes(tuner.agent)) &&
      tuner.types.includes(type as ChannelType) &&
      tuner.users.every((user) => leaving.includes(user.use)),
  ).length;
}

/**
 * 空きチューナーの数 (`countFree`)。無ければ自分では開かない。`target` を渡せば、その中継を受けられるエージェントのチューナーだけを数える。
 * 譲る相手は取り合いの順の数だけで決まるので、番組表の取得に譲る特別扱いは要らない (エージェントが断る・取り上げる)。
 */
async function freeTuners(
  type: string,
  leaving: readonly string[] = [],
  target?: Target,
): Promise<number> {
  const agents =
    target === undefined
      ? []
      : strictPlaces(target.places).map((place) => place.agent);
  try {
    return countFree(
      await getTuners(),
      type,
      leaving,
      agents.length === 0 ? undefined : agents,
    );
  } catch {
    // エージェントに聞けないなら開きに行かない
    return 0;
  }
}

/**
 * 共有できる物理チャンネル。**ロゴ以外の利用者がいる選局だけ** (`ride`)。
 *
 * ロゴの利用者しかいない選局は自分のもので、読んでいる最中か、閉じたのがエージェントに
 * まだ届いていないだけ。それを共有しに行くと、閉じた後に**自分で開き直して**衛星のチューナーを
 * 1 台塞ぐ。外れと分かったばかりの中継まで開き直し、その間に「いますぐ」が CS の空きを
 * 0 と見て残りを諦める
 */
export function shareable(
  tuners: readonly Pick<AgentTuner, "agent" | "channel" | "users">[],
): Set<string> {
  const open = new Set<string>();
  for (const tuner of tuners) {
    if (
      tuner.channel !== null &&
      tuner.users.some((user) => !user.use.startsWith("logo "))
    )
      open.add(
        placesKey([{ agent: tuner.agent, channel: tuner.channel.channel }]),
      );
  }
  return open;
}

/**
 * 共有する選局を選んでいる最中か。合図 (エージェントの `tuners`) は続けて届くので、
 * 選んでいる間に来たぶんは、選び終えてからもう一度見る (`replan`)。
 * **読むほうは並べる。** 衛星の当たりの中継は 20 分読むので、1 つずつ待っていると、その間に
 * 番組表の取得が開いた地上波を共有し損ねる
 */
let planning = false;
let replan = false;

/**
 * 取得している最中の様子。画面はこれを見る (1 チャンネルに数分かける仕事なので、進み具合を出す)。
 */
interface SweepState {
  running: boolean;
  /** いま開いている物理チャンネル。地上波は 2 つ並ぶ */
  channels: string[];
  /** 見終えた物理チャンネル数と、その総数 */
  done: number;
  total: number;
  /** この取得を始めてからロゴが書き込まれた局の数 (`writtenSince`) */
  found: number;
  /** いまの様子、または終わった理由。そのまま画面に出す */
  message: string;
  startedAt: number | null;
  finishedAt: number | null;
}

const IDLE: SweepState = {
  running: false,
  channels: [],
  done: 0,
  total: 0,
  found: 0,
  message: "",
  startedAt: null,
  finishedAt: null,
};

/**
 * 走っているのは高々 1 つ。定期実行と画面からの「ロゴをいますぐ集める」が重なると
 * チューナーを取り合う。共有 (ride) だけはチューナーを増やさないので別勘定にしてある
 */
let state: SweepState = IDLE;

export function sweepState(): SweepState {
  return state;
}

function update(patch: Partial<SweepState>): void {
  state = { ...state, ...patch };
  emit("logos");
}

/**
 * 順番に開いて取得する。**同時に 2 つまで。**
 *
 * 地上波は中継ごとに入っている局が違うので、1 つずつ回っていると数が捌けない。
 * 衛星は当たりの中継 1 つで全局ぶんが揃う代わりに 1 回が長い。
 *
 * 1 つ取りかかるたびに空きを見る。録画が始まったのに開きに行くと、使えないまま
 * 待つことを人数ぶん繰り返すことになる。
 *
 * **空きが無いのが同じ取得のもう一方のワーカーのせいなら、その種別を取りやめない。** その種別の残りはもう一方のワーカーが取り、
 * このワーカーはほかの種別へ進む (無ければ終える)。地上波の空きが 1 台だけの環境で、もう一方が開いている地上波を
 * 「空きが無い」と取り違えると、地上波を 1 チャンネルで止めてしまう
 */
async function drain(
  queue: Target[],
  parallel: number,
  signal: AbortSignal,
  stamps: Map<number, number>,
  leaving: readonly StreamUse[] = [],
): Promise<void> {
  /** 空きが無くなった種別。**その種別だけ**諦める (衛星の満杯で地上波を止めない) */
  const full = new Set<string>();
  /** いま開いている種別ごとの数 (この取得の中だけ) */
  const open = new Map<string, number>();
  /** この取得で読み切った・外れと分かったカルーセルの TS */
  const settledTs = new Set<string>();
  /** いまどちらかのワーカーが開いている TS。同じ TS をアンテナとケーブルの 2 台で同時には読まない */
  const reading = new Set<string>();
  const worker = async (index: number) => {
    /** このワーカーが閉じたばかりの選局。次を開くときに引き継ぐ (`freeTuners`) */
    let left: readonly StreamUse[] = index === 0 ? leaving : [];
    /** もう一方のワーカーが取る種別。このワーカーは取らない (もう一方が開いていなければ戻す) */
    const handedOver = new Set<string>();
    for (;;) {
      // もう一方のワーカーが開いていない種別は戻す (先に終えたなら、残りはこのワーカーが取る)
      for (const type of handedOver)
        if ((open.get(type) ?? 0) === 0) handedOver.delete(type);
      const at = queue.findIndex(
        (target) => !handedOver.has(target.type) && !reading.has(target.ts),
      );
      if (at < 0 || signal.aborted) return;
      const target = queue.splice(at, 1)[0]!;
      /*
       * 衛星は当たりの中継 1 つで BS と CS の全局ぶんが揃う。揃ったあと (読み切ったあと) は、残りの中継を開いて
       * 当たり外れを確かめても取得できる局は無い。
       * 同じ TS をアンテナとケーブルの両方で受けられるときは、片方で読み切るか外れと分かったら、もう片方は開かない。
       * CDT のチャンネルも、同じ TS をほかで読んで局が揃っていれば開かない。
       * 開かなかったぶんも見終えたものとして数える (数えないと進み具合が総数に届かない)
       */
      if (
        full.has(target.type) ||
        settledTs.has(target.ts) ||
        (target.source === "carousel" && missingCarousel() === 0) ||
        (target.source === "cdt" && missingOn(target.channel) === 0)
      ) {
        update({ done: state.done + 1 });
        continue;
      }
      reading.add(target.ts);
      if ((await freeTuners(target.type, left, target)) === 0) {
        reading.delete(target.ts);
        if ((open.get(target.type) ?? 0) > 0) {
          queue.unshift(target);
          handedOver.add(target.type);
          continue;
        }
        full.add(target.type);
        update({
          done: state.done + 1,
          message: `${beforeJapanese(typeNames([target.type]))}の空きチューナーが無くなったため、残りは取りやめました`,
        });
        continue;
      }
      open.set(target.type, (open.get(target.type) ?? 0) + 1);
      update({ channels: [...state.channels, target.channel] });
      // 衛星のカルーセルは十数分に一度しか来ない。当たりの中継はそれまで待つ
      const limit =
        target.source === "cdt" ? SWEEP_TIMEOUT : config.logoCarouselWait;
      const startedAt = Date.now();
      const result = await collect(
        target,
        limit,
        signal,
        left,
        carouselPriority(target),
      );
      const { outcome } = result;
      reading.delete(target.ts);
      open.set(target.type, (open.get(target.type) ?? 1) - 1);
      if (
        target.source === "carousel" &&
        (outcome === "done" || outcome === "miss")
      )
        settledTs.add(target.ts);
      /*
       * もう一方のワーカーと同じ空きを取り合って開けなかった。その中継は読んでいないので列へ戻し、この種別はもう一方のワーカーが取る
       */
      if (outcome === "busy" && (open.get(target.type) ?? 0) > 0) {
        queue.unshift(target);
        handedOver.add(target.type);
        update({
          channels: state.channels.filter(
            (channel) => channel !== target.channel,
          ),
        });
        continue;
      }
      // 「いますぐ」で開けた回も、定期チェックで待ったとき (`awaitCarousel`) と同じく控えて記録に残す
      if (result.carrier) noteCarrier(target.channel, "now", startedAt, result);
      const note = result.carrier
        ? carouselMessage(target.channel, outcome, result.received)
        : "";
      left = [logoUse(target)];
      update({
        channels: state.channels.filter(
          (channel) => channel !== target.channel,
        ),
        done: state.done + 1,
        found: writtenSince(stamps),
        /*
         * 当たりの中継を取り上げられたら、そのメッセージを出す。出さずに次へ進むと、最後に「0 局のロゴを集めました」
         * とだけ出て、読み切って何も無かったのか途中で切れたのか見分けが付かない
         */
        ...(note !== "" ? { message: note } : {}),
      });
    }
  };
  await Promise.all(Array.from({ length: parallel }, (_, i) => worker(i)));
}

/** 当たりの中継が読み切れないまま閉じたときのメッセージ。それ以外は空 (`run` の締めのメッセージを使う) */
function carouselMessage(
  channel: string,
  outcome: Outcome,
  received: boolean,
): string {
  const minutes = config.logoCarouselWait / 60_000;
  switch (outcome) {
    case "yielded":
      return `${channel} はほかの選局にチューナーを譲りました。読んだところまでは覚えているので、次に開いたときに続きから読みます`;
    case "ranOut":
      return received
        ? `${channel} を ${minutes} 分開いて途中まで読みました。次に開いたときに続きから読みます`
        : `${channel} を ${minutes} 分開きましたが、ロゴは流れてきませんでした`;
    default:
      return "";
  }
}

/**
 * 当たりの中継を開いた回の後始末。定期チェックの間合いを控え (`markTried`。記録の「7 時間あけて開き直します」と合わせる)、
 * どう終わったかの 1 行をログに出し (`waitedMessage`)、記録に残す (`recordLogoAttempt`)。
 * `origin` は、空いたときに自分で開いた (`wait`) か「ロゴをいますぐ集める」(`now`) か
 */
function noteCarrier(
  channel: string,
  origin: "wait" | "now",
  startedAt: number,
  result: Collected,
): void {
  const { found, outcome, received, openedMs, counts } = result;
  markTried(outcome, startedAt);
  const line = waitedMessage(channel, outcome, received, openedMs, counts);
  if (line !== null) console.log(`[logo] ${line}`);
  recordLogoAttempt({
    startedAt,
    channel,
    origin,
    openedMs,
    outcome,
    received,
    found,
    counts,
  });
}

/**
 * 当たりの中継を開いたあと (`awaitCarousel` と「いますぐ」) の記録の 1 行。どう終わったかを残し、
 * 2 台の環境で一晩揃わなかったときに、取り上げられ続けたのか来なかったのかを記録から分けられるようにする (#1939)。
 * 外れの中継 (`miss`) と、開けなかった回 (`busy`) は出さない。
 *
 * `counts` を渡すと、この回に読んだ数を後ろに足す (`countsNote`)。20 分開いても何も来なかったときに、
 * カルーセルが来なかったのか、ロゴの ES を見つけられなかったのか、誤りで壊れたのかを記録から分けるため (#1939)
 */
export function waitedMessage(
  channel: string,
  outcome: Outcome,
  received: boolean,
  openedMs: number,
  counts: Readonly<CarouselCounts> | null = null,
): string | null {
  const opened = `${channel} を ${Math.round(openedMs / 60_000)} 分開いて`;
  const line = (() => {
    switch (outcome) {
      case "done":
        return `${opened}、カルーセルを読み切りました`;
      case "yielded":
        return `${opened}、ほかの選局にチューナーを譲りました。読んだところまでは覚えています`;
      case "stopped":
        return `${opened}、「ロゴをいますぐ集める」を先にしました`;
      case "ranOut":
        if (received)
          return `${opened}途中まで読みました。次に空いたときに続きから読みます`;
        // SDTT が来ていればダウンロードは出ている。それでも読み進まなければ同じく間をあける (`collect` の `carouselWatch`)
        if (counts !== null && counts.sdtt > 0)
          return `${opened}、ダウンロードは出ていましたが、ロゴは届きませんでした。${OFF_PERIOD_RETRY / 3_600_000} 時間あけて開き直します`;
        return `${opened}もロゴが流れてこなかったので、ダウンロードの期間の外とみなして ${OFF_PERIOD_RETRY / 3_600_000} 時間あけて開き直します`;
      default:
        return null;
    }
  })();
  return line === null || counts === null
    ? line
    : `${line} (${countsNote(counts)})`;
}

/** 読んだ数の書き出し。数だけで、放送の中身は出さない */
function countsNote(counts: Readonly<CarouselCounts>): string {
  return [
    `TS ${counts.packets} パケット`,
    `誤り ${counts.errors}`,
    `PMT ${counts.pmt ? "あり" : "なし"}`,
    `ロゴの ES ${counts.esPids} 本に ${counts.esPackets} パケット`,
    `DII ${counts.dii}`,
    `DDB ${counts.ddb}`,
    `共通データの SDTT ${counts.sdtt}`,
  ].join("・");
}

/**
 * **いま開いている選局を共有して**ロゴを取得する。
 *
 * 番組表の取得も録画も、物理チャンネルを丸ごと開く。そこへ同じチャンネルを要求すると
 * **エージェントは新しいチューナーを使わずに選局を共有させる**ので、こちらはチューナーを増やさずに電波を
 * 読める。空いた時間に自分で開き直すより早く埋まり、チューナーの取り合いも起きない。
 *
 * 合図はエージェントの `tuners`。開いたときに届くので、閉じるまでの間に読み切る。
 * 相手が先に閉じれば、こちらは取り合いでいちばん後に回る順で開いたまま残り、次に要る人が来たら譲る。
 */
export async function ride(): Promise<number> {
  if (planning) {
    replan = true;
    return 0;
  }
  planning = true;
  const rides: Promise<{ found: number }>[] = [];
  try {
    do {
      replan = false;
      // 立っているだけでファイルが無い局を先に取得し直す。そうしないと
      // 「もう持っている」とみなして永久に取得しない
      reconcile();
      const need = missing();
      if (need.length === 0) break;

      const open = shareable(await getTuners());
      for (const target of need) {
        // 開いているエージェントのその選局にだけ送る (ほかのエージェントで開き直さない)
        const place = strictPlaces(target.places).find((p) =>
          open.has(placesKey([p])),
        );
        if (place === undefined) continue;
        // 自分で開けたものは共有しない。同じチャンネルを二重に読むことになる
        // (`collect` は開きに行く前に `collecting` へ入れるので、選び直しても二重にならない)
        if (collecting.has(target.ts)) continue;
        rides.push(
          collect(target, RIDE_TIMEOUT, undefined, [], SWEEP_PRIORITY, [place]),
        );
      }
    } while (replan);
  } catch {
    // エージェントに聞けなければ何もしない。次の通知でまた来る
  } finally {
    planning = false;
  }
  const results = await Promise.all(rides);
  return results.reduce((sum, { found }) => sum + found, 0);
}

/** 自分で開いて待っている当たりの中継。「いますぐ」が押されたら閉じて譲る */
let idle: { use: StreamUse; controller: AbortController } | null = null;

/**
 * **衛星のロゴが足りない間は、空いているチューナーで当たりの中継を開いて待つ。**
 *
 * 共有 (`ride`) だけでは揃わなかった (docs/logo.md「衛星は共有だけでは揃わなかった」)。
 *
 * 待つのは**当たりと分かっている中継だけ** (`carriers`)、**その種別のチューナーが空いているとき**だけ。
 * **ダウンロードの期間中だけ**、取り合いの順は番組表の取得の 1 つ先 (`carouselPriority`) で、空くたびに開く。録画・ライブ・スキャンが来れば取り上げられ、
 * 読みかけは残る (`CarouselProgress`) ので、次に空いたときに続きから読む。どう終わったかは 1 行残す (`waitedMessage`)。
 * **期間の外では**取り合いでいちばん後に回る順で、`OFF_PERIOD_RETRY` おきにだけ開く (`nextCarouselAttempt`)。ロゴは期間の外には
 * 流れてこないので、番組表の取得を押しのけてまで待たない (docs/logo.md「衛星はダウンロードの期間にだけ流れてくる」)。
 *
 * 当たりがまだ分からなければ、確かめていない衛星の中継を順に開いて探す。外れは PAT を見た時点
 * (1 秒ほど) で閉じ、1 週間は開き直さない (`RELAY_RETRY`)
 */
async function awaitCarousel(): Promise<number> {
  if (missingCarousel() === 0) return 0;
  const attempt = nextCarouselAttempt(carouselWatch, Date.now());
  if (attempt.at > Date.now()) return 0;
  let found = 0;
  /** ここで閉じたばかりの外れの中継。次を開くときに引き継ぐ (`countFree`) */
  let left: StreamUse[] = [];
  for (;;) {
    const target = await freeRelay(left);
    if (target === null) return found;
    // 空きを訊いている間に、共有や「いますぐ」が同じ TS を開いたかもしれない
    if (collecting.has(target.ts) || state.running) return found;
    const controller = new AbortController();
    idle = { use: logoUse(target), controller };
    const startedAt = Date.now();
    try {
      const result = await collect(
        target,
        config.logoCarouselWait,
        controller.signal,
        left,
        attempt.period ? carouselPriority(target) : SWEEP_PRIORITY,
      );
      found += result.found;
      // 当たりの中継と分かった回だけ控える (外れか、PAT を見る前に切れた回で 7 時間あけない)
      if (result.carrier)
        noteCarrier(target.channel, "wait", startedAt, result);
      // 外れなら次の中継へ。それ以外 (読み切った・譲った・来なかった) はここまで
      if (result.outcome !== "miss") return found;
    } finally {
      idle = null;
    }
    left = [logoUse(target)];
  }
}

/**
 * 次に開く中継。当たりと分かっている TS があればその中から、無ければ確かめていない TS から選ぶ。
 * **その種別のチューナーが空いているものを選ぶ。** 同じ TS をアンテナとケーブルの両方で受けられるとき、
 * アンテナの衛星のチューナーが塞がっていればケーブルのチャンネルで開く。
 * 誰かが読んでいる TS (`collecting`) は選ばない
 */
async function freeRelay(left: readonly StreamUse[]): Promise<Target | null> {
  const carriers = carrierTargets();
  const candidates = carriers.length > 0 ? carriers : unprobedRelays();
  for (const target of candidates) {
    if (collecting.has(target.ts)) continue;
    if ((await freeTuners(target.type, left, target)) > 0) return target;
  }
  return null;
}

/**
 * まだ当たり外れを確かめていないカルーセルの TS を受けられるチャンネル。
 * アンテナの BS → ケーブルの BS の再送信 → アンテナの CS → ケーブルの CS の再送信の順 (`relayRank`)
 */
function unprobedRelays(): Target[] {
  const known = notes();
  return channelsOf(
    tunableServices()
      .filter(
        (s) =>
          s.source === "carousel" &&
          known.carriers[s.ts] === undefined &&
          !skipRelay(s.ts),
      )
      .sort((a, b) => relayRank(a) - relayRank(b)),
  );
}

/**
 * 当たりと分かっている TS を、いま受けられるチャンネル。いちばん最近当たった TS から、同じ TS ならアンテナを先に (`relayRank`)。
 * アンテナの `BS15:16625` で当たった TS は、それを再送信するケーブルのチャンネルでも当たりになる (控えのキーが TS のため)
 */
function carrierTargets(): Target[] {
  const tunable = tunableServices();
  const known = Object.entries(notes().carriers).sort(([, a], [, b]) => b - a);
  return channelsOf(
    known
      .filter(([ts]) => !skipRelay(ts))
      .flatMap(([ts]) =>
        tunable
          .filter((s) => s.source === "carousel" && s.ts === ts)
          .sort((a, b) => relayRank(a) - relayRank(b)),
      ),
  );
}

/**
 * 定期チェック。**ほかの選局を共有する** (`ride`)。
 *
 * 番組表の取得は全チャンネルを定期的に開くので、その選局を共有すればチューナーを増やさずに読める
 * (実機では BS の 38 局ぶんが番組表の取得の選局を一度共有しただけで揃った)。録画とチューナーを取り合う理由がない。
 *
 * **衛星だけは、足りない間は空いているチューナーで当たりの中継を待つ** (`awaitCarousel`)。
 * 地上波は共有を重ねるうちに揃う (1 回の共有は `RIDE_TIMEOUT` までで、当たらないことも多い)。
 * すぐ欲しいときは画面の「ロゴをいますぐ集める」(`sweepNow`) がある。
 */
export async function sweep(): Promise<number> {
  const [shared, waited] = await Promise.all([ride(), awaitCarousel()]);
  return shared + waited;
}

/**
 * 画面の「ロゴをいますぐ集める」。残っているぶんを、チューナー 2 台 (`SWEEP_TUNERS`) までで一気に取得する。
 *
 * **衛星も混ぜる。** ロゴを運ぶ中継は 1 つだけで、当たれば BS と CS の全局ぶんが
 * まとめて揃い、外れは PAT を見た時点 (1 秒ほど) で次へ行く。外れの控えは押すたびに捨てるが、
 * 当たりと分かっている中継から開くので、揃えばほかの中継は開かない。
 */
export async function sweepNow(): Promise<{
  started: boolean;
  message: string;
}> {
  /*
   * 前の取得が回っていても譲ってもらう。1 チャンネルに数分〜20 分開くので、
   * 待たせると押した人の用が済まない。チューナーを増やさない共有 (ride) は
   * 別勘定なので、ここでは触らない
   */
  if (state.running) {
    inflight?.abort();
    if (!(await settled()))
      return { started: false, message: "まだ前の分を集めています" };
  }
  reconcile();
  /*
   * **押されたら「カルーセルに載っていない」「この中継は外れ」の控えを捨てて当たり直す。** 控えが間違っていると
   * (読み切る前に見切った、前の選局の PAT を見て当たりの中継を外れとした、など)、押しても「すべて集め終えています」と
   * 出て、1 週間 (`RELAY_RETRY`) は取り直せない。外れの中継は PAT で 1 秒ほどで見切るので、当たり直しても安い
   */
  const known = notes();
  if (
    Object.keys(known.absent).length > 0 ||
    Object.keys(known.noCarousel).length > 0
  )
    save({ ...known, absent: {}, noCarousel: {} });
  const targets = missing();
  if (targets.length === 0) {
    return { started: false, message: "ロゴはすべて集め終えています" };
  }
  /*
   * 空いているチューナーで待っている当たりの中継 (`awaitCarousel`) は閉じて、ここから開き直す。
   * 読みかけは残るので損はしない。閉じたことがエージェントに届く前に空きを訊くので、引き継ぐ (`countFree`)
   */
  const leaving: StreamUse[] = [];
  if (idle !== null) {
    leaving.push(idle.use);
    idle.controller.abort();
  }
  // 空きは**種別ごとに数える** (`freeTuners`)
  const free = new Map<string, number>();
  for (const type of new Set(targets.map((target) => target.type))) {
    free.set(type, await freeTuners(type, leaving));
  }
  if ([...free.values()].every((count) => count === 0)) {
    return { started: false, message: "空いているチューナーがありません" };
  }
  // 空きを訊いている間に、もう 1 回押されたぶんが先に始めていることがある (並べて走らせると、片方を止められなくなる)
  if (state.running)
    return { started: false, message: "まだ前の分を集めています" };
  /*
   * CDT (地上波・ケーブル) を先に回す。中継ごとに違う局が入っているので、数が捌けるのはこちら。
   * 衛星は**当たりと分かっている中継を外れ探しより先に**開く。外れの控えは上で捨てたので、並びのままだと
   * `BS01:16400` から順に当たり直し、途中でチューナーが塞がると当たりの中継 (`BS15:16625`) まで行き着かない (#1939)
   */
  const carriers = notes().carriers;
  const order = (target: Target) =>
    target.source === "cdt" ? 0 : carriers[target.ts] !== undefined ? 1 : 2;
  const ordered = [...targets].sort((a, b) => order(a) - order(b));
  const parallel = Math.min(SWEEP_TUNERS, Math.max(...free.values()));
  // 終わるのは数分後。押した人を待たせず、進み具合は画面へ流す
  void run(ordered, parallel, leaving);
  return {
    started: true,
    message:
      `${targets.length} チャンネルをチューナー ${parallel} 台で集めます。` +
      "ロゴが流れてくるまで数分かかります",
  };
}

/** 走っている取得を外から止めるための手段。譲ってもらうときに使う */
let inflight: AbortController | null = null;

/** 止まるのを待つ。開いているストリームを閉じるだけなのですぐ終わる */
async function settled(): Promise<boolean> {
  for (let i = 0; i < 50 && state.running; i++) await Bun.sleep(100);
  return !state.running;
}

/**
 * 各局のロゴの書き込み時刻 (無ければ 0)。取得を始める前に控えておく。
 *
 * **取得できた数は「開いた中継で減った数」では数えない。** 1 つの TS に他の中継の局の
 * ロゴが入ってくることがあり (衛星は 1 つの中継に全局ぶん。偽の放送 (`tests/fake`) は
 * 地上波も各中継に全局ぶん流す)、開いた中継の局だけを数えると、画面の「14 / 14 局」の下に
 * 「12 局のロゴを集めました」と出る。共有 (`ride`) が同じ間に取得したものも
 * 入らない。**この取得の間にロゴが書き込まれた局**を数えれば、どこから来ても数が合う
 */
export function logoStamps(
  ids: Iterable<number> = tunableServices().map((s) => s.id),
): Map<number, number> {
  const stamps = new Map<number, number>();
  for (const id of ids) stamps.set(id, writtenAt(id));
  return stamps;
}

/** その局のロゴを書き込んだ時刻。まだ持っていなければ 0 */
function writtenAt(serviceId: number): number {
  try {
    return statSync(logoPath(serviceId)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 控えた時刻 (`logoStamps`) よりあとにロゴが書き込まれた局の数。
 *
 * 数えるのは**いまの局**。取得の途中で局の取り込みが走ると、控えたときには無かった
 * 局が増える。そういう局は「控えた時刻 0」(何も持っていなかった) とみなす。
 * 控えにだけあって今は無い局 (消えた局) は数えない
 */
export function writtenSince(
  stamps: Map<number, number>,
  ids: Iterable<number> = tunableServices().map((s) => s.id),
): number {
  let count = 0;
  for (const id of ids) {
    const now = writtenAt(id);
    if (now > 0 && now > (stamps.get(id) ?? 0)) count++;
  }
  return count;
}

/** 実際に回すところ。走っている印を立て、終わったら結果を残す */
async function run(
  targets: Target[],
  parallel: number,
  leaving: readonly StreamUse[] = [],
): Promise<void> {
  const controller = new AbortController();
  inflight = controller;
  const stamps = logoStamps();
  state = {
    ...IDLE,
    running: true,
    total: targets.length,
    startedAt: Date.now(),
  };
  emit("logos");
  try {
    await drain([...targets], parallel, controller.signal, stamps, leaving);
  } finally {
    inflight = null;
    const found = writtenSince(stamps);
    /*
     * 残りも**局で**数える (画面の「14 / 14 局」と同じ物差し)。取得するチャンネルの
     * 数 (`missing`) で出すと、局の数と並べたときに何の数なのか読めない。放送に載っていない局は残りに入れない
     */
    const { have, total, unavailable } = stats();
    const left = total - have - unavailable;
    update({
      running: false,
      channels: [],
      finishedAt: Date.now(),
      found,
      message:
        state.message !== ""
          ? state.message
          : `${found} 局のロゴを集めました${left > 0 ? ` (まだの局は残り ${left})` : ""}`,
    });
    if (state.found > 0) console.log(`[logo] ${state.message}`);
    emit("services");
  }
}

/**
 * 何局ぶん持っているか。「本当に取れているのか」を画面で確かめられるように。
 *
 * `pending` はこれから取得する物理チャンネルの数。0 ならボタンを出さない。
 *
 * `unavailable` は**カルーセルに載っていないので取れない**衛星の局の数。
 * 数えておかないと「N 局ぶん足りない」という表示が永久に残り、こちらの不具合と
 * 見分けが付かない。
 *
 * **中継にロゴが無いこと (`skipRelay`) では数えない。** CS の 12 中継にはロゴの
 * カルーセルが無いが、CS のロゴは BS の中継から流れてくるので、中継で数えると
 * 取れる局まで「取れません」と出てしまう。
 * カルーセルを読み切った後になお足りない局だけが、本当に取れない局。
 *
 * `satellite` は**カルーセルでまだ取れていない局 (ケーブルの BS・CS の再送信も入る) の数と、ロゴを積んだ中継** (分かっていなければ null。`carrierLabel`)。
 * 衛星のロゴはダウンロードの期間にしか流れてこず、揃うまで何回か開き直すことがある。黙っていると
 * 止まっているように見えるので、画面に「いつ続きを読むか」を出す
 */
export function stats(): {
  have: number;
  total: number;
  pending: number;
  unavailable: number;
  satellite: { missing: number; carrier: string | null };
} {
  const rows = tunableServices().map((service) => ({
    satellite: service.source === "carousel",
    state: logoState(service.id),
  }));
  const states = rows.map((row) => row.state);
  // 持っていて取り直しを待っているだけの局は数えない。画面ではもうロゴが出ている
  const satellite = rows.filter(
    (row) => row.satellite && row.state === "missing",
  ).length;
  return {
    have: states.filter((state) => state === "have").length,
    total: states.length,
    pending: missing().length,
    unavailable: states.filter((state) => state === "absent").length,
    satellite: {
      missing: satellite,
      carrier: satellite > 0 ? carrierLabel() : null,
    },
  };
}

/**
 * 画面に出す、ロゴを積んだ中継の名前 (`stats`)。当たりの TS を受けられるチャンネルの先頭 (`carrierTargets`)。
 * ケーブルのチャンネルなら後ろに「(ケーブル)」を付ける (`QC42` だけでは何のチャンネルか読めない)
 */
function carrierLabel(): string | null {
  const target = carrierTargets()[0];
  if (target === undefined) return null;
  return target.type === "CATV"
    ? `${target.channel} (ケーブル)`
    : target.channel;
}

/**
 * 局 1 つぶんのロゴの具合。設定の「受信できるチャンネル」の表で局ごとに出す。
 *
 * - `have` … 持っている
 * - `absent` … カルーセルに載っていないと分かった局 (取れない。`stats` の `unavailable`)
 * - `missing` … まだ取れていない
 */
export function logoState(serviceId: number): "have" | "absent" | "missing" {
  if (existsSync(logoPath(serviceId))) return "have";
  return absentFromCarousel(serviceId) ? "absent" : "missing";
}
