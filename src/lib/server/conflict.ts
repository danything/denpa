/**
 * チューナーの割り当てと競合判定。DB にもエージェントにも触らない純粋な計算にしてあるので、
 * 「2 台のチューナーで 3 局を同時に録ろうとした」ような状況を単体テストで固定できる。
 *
 * ## エージェントとの約束の上で数える
 *
 * **どのチューナーを使うかを決めるのはエージェント**で、denpa は名指ししない (ライブや番組表の取得も
 * 同じチューナーを使うので、denpa が「このチューナーで」と決めると食い違う)。代わりにエージェントは
 * **選ぶ順** (`GET /denpa/tuners` の `rank`) を公開し、次の約束を守る
 * ([agent.md](../../../docs/agent.md#選ぶ順の約束)。`agent/conformance.test.ts` が押さえている。番号は agent.md と同じ)。
 *
 * 2. 取り合いで同じか先になる利用者が同じ物理チャンネルを読んでいなければ、**空いているチューナーのうち、受けられて
 *    `rank` がいちばん小さいチューナー**を使う。録画より後に回る相手 (ライブ・番組表の取得など) しか
 *    いないチューナーも空いているとみなす。同じ `rank` のチューナーは受けられる種別が同じで、どれを使ってもよい
 * 3. 1 回の選局の利用者は、**終わるまで同じチューナーにいる**。取り合いで同じか先になる利用者が同じチャンネルを
 *    読んでいれば、どのチューナーでもその選局を共有する
 * 4. 引き継ぐ利用者 (`after`。スケジューラが同じ定期チェックで止めた録画) は、もう離れたものとして選ぶ。
 *    なのでここでは、離すのと使うのが同じ時刻なら離すほうを先に数える
 *
 * ここではその約束どおりに**開始順になぞって**、どの予約も最後までチューナーを使えるかを見る。
 * 瞬間ごとの台数だけを数えていた頃は、どの瞬間も足りているのに、地上波が兼用のチューナー
 * (PX-MLT など) に先に入ったせいで後の衛星が使えない組を通していた (#668)。
 *
 * **「種別の少ないチューナーから」という決まりはここには書かない。** 同じエージェントの中の順はエージェントが決め、
 * こちらは `rank` を読むだけ。エージェントをまたぐ順は `agent-order.orderGroups` の 1 か所に置く。
 * 決まりを両方に持つと、片方だけ直したときに黙ってずれる。
 * 同じ場面を両方のテストに通して、ずれたら落ちるようにしてある (`tests/fake/tuner-scenes.ts`)。
 *
 * **予約しか見ない。** ライブや番組表の取得の予定は読めないが、約束の 2 で録画には必ず譲るので、
 * 予約どうしの割り振りはそれらに左右されない。
 *
 * **エージェントが何台あっても 1 つの順で数える。** 組 (`Capacity`) は全部のエージェントの組を選ぶ順に並べたもの
 * (`agent-order.orderGroups`。選局の振り分け `tuner.route` と同じ関数)。予約は局を受けられるエージェントの組にだけ入り、
 * 共有するのは同じエージェントの同じチャンネルだけ (docs/agent.md「エージェントが何台もあるとき」)。
 */

import { beforeJapanese, typeNames } from "../format";
import { isSatellite } from "../types";
import { orderGroups, parsePlaces, type TunerGroup } from "./agent-order";

export interface Assignable {
  id: number;
  start_at: number;
  end_at: number;
  priority: number;
  /** 局の種別 (`ChannelType`)。受けられるかはチューナーごとに決まる (`Capacity`) */
  type: string;
  /**
   * 局を受けられる所 (エージェントとそのチャンネル。`agent-order.placesKey`・`agent-channels.shareKey`)。
   * 同じ文字列なら同じ TS で、同じエージェントの同じチャンネルなら 1 台のチューナーを共有できる。
   * エージェントを書かない名前だけのもの (`T16`) は、どのエージェントの組にも入る (単体テスト)
   */
  channel: string;
}

/**
 * 採用したもの。**使ってよい区間つき** (前後マージン込み)。
 *
 * 丸ごと入らないときは**入るところまで**にする (`assign` の「入るところまで録る」)。
 * `from`/`to` が番組の時刻にかかっていれば、その録画は先頭か末尾が欠ける
 */
export interface Accepted<T extends Assignable> {
  reservation: T;
  /** チューナーを使ってよい始まり (マージン込み) */
  from: number;
  /** 使ってよい終わり (マージン込み) */
  to: number;
}

interface AssignResult<T extends Assignable> {
  accepted: Accepted<T>[];
  rejected: { reservation: T; reason: string }[];
}

/**
 * 実際にチューナーを使っている区間。
 *
 * 番組の時刻そのままで数えると、22:00 終了と 22:00 開始の予約が「重ならない」ことに
 * なってしまう。実際には前の録画は終了マージンぶん伸び、次の録画は開始マージンぶん
 * 早く始まるので、その間チューナーは 2 台要る。ここを見落とすと予約表では通っているのに
 * 実行時に「チューナーが空かない」で録り逃す。
 */
function window(a: { start_at: number; end_at: number }, margins: Margins) {
  return { from: a.start_at - margins.start, to: a.end_at + margins.end };
}

interface Margins {
  /** 開始何 ms 前から録り始めるか */
  start: number;
  /** 終了何 ms 後まで録り続けるか */
  end: number;
}

/**
 * **チューナー不足の文言で使う単位。** 画面の名前で言い、BS と CS は同じ衛星チューナーで受けるので 1 つに言う (「BS・CS」)
 */
function poolOf(type: string): string {
  return typeNames(isSatellite(type) ? ["BS", "CS"] : [type]);
}

/**
 * 動いているチューナーを、**選ぶ順** (`agent-order.orderGroups`。全部のエージェントの `rank` をまとめた順) に組にして並べたもの。
 * **空なら台数不明。**
 *
 * 単位ごとの台数で持たないのは、PX-MLT のように**地上波も衛星も受ける 1 台**があるから。
 * 台数で持つと、その 1 台を地上波でも衛星でも 1 台ずつ数えてしまう
 */
export type Capacity = readonly TunerGroup[];

/**
 * エージェントの一覧から作る。**`rank` の無いチューナー (無効にしたもの) は数えない。**
 * エージェントもそれを選ばない。並べ方は選局の振り分け (`tuner.route`) と同じ関数 (`orderGroups`)
 */
export function capacityOf(
  tuners: readonly {
    agent?: number;
    types: readonly string[];
    rank: number | null;
  }[],
): Capacity {
  return orderGroups(tuners);
}

/**
 * **録画中で、もうどれかのチューナーに入っているもの。** なぞり始めの状態になる。
 *
 * 録り始めた予約は割り振り直さないが、終わるまでチューナーを塞ぐ。どのチューナーにいるかは
 * エージェントの一覧で分かる (`GET /denpa/tuners` の `users`。tuner.ts の `recordingHolds`)
 */
export interface Busy {
  /** 入っているエージェント (`agents.id`)。無ければどのエージェントのものとも決めない (単体テスト) */
  agent?: number;
  type: string;
  /** 入っているチューナーが選局しているチャンネル (そのエージェントの控えでの名前) */
  channel: string;
  /** 入っているチューナーの `rank` */
  rank: number;
  /** 離す時刻 */
  until: number;
}

/** その種別を受けられるチューナーが 1 台も無ければ、台数不明として数えない */
function known(capacity: Capacity, type: string): boolean {
  return capacity.some((group) => group.types.has(type));
}

/**
 * 予約や下見の 1 件が使うものの印 (種別と、受けられる所の文字列)。同じ印なら同じ TS で、1 台のチューナーを共有できる。
 * チューナーの様子 (`Tuners`) は、これを実際に入った選局 (エージェントとそのチャンネル。`Spot`) に直して数える
 */
function keyOf(type: string, channel: string): string {
  return `${type}:${channel}`;
}

/** 受けられる所の 1 つ。`key` は実際に入った選局の印 (同じエージェントの同じチャンネルで同じ) */
interface Spot {
  agent: number | null;
  key: string;
}

/** `keyOf` の印を受けられる所に分けたもの。同じ印を何度も読むので覚えておく */
const spotsCache = new Map<string, readonly Spot[]>();

function spotsOf(key: string): readonly Spot[] {
  let spots = spotsCache.get(key);
  if (spots === undefined) {
    const colon = key.indexOf(":");
    const type = key.slice(0, colon);
    spots = parsePlaces(key.slice(colon + 1)).map((place) => ({
      agent: place.agent,
      key:
        place.agent === null
          ? `${type}:${place.channel}`
          : `${type}:${place.agent}\t${place.channel}`,
    }));
    if (spotsCache.size > 100_000) spotsCache.clear();
    spotsCache.set(key, spots);
  }
  return spots;
}

/** 録画中のものの印。入っているエージェントとチャンネルの 1 か所 (`keyOf` と同じ形式) */
function busyKey(busy: Busy): string {
  return keyOf(
    busy.type,
    busy.agent === undefined ? busy.channel : `${busy.agent}\t${busy.channel}`,
  );
}

/** その所がその組のエージェントのものか。エージェントを決めていない所は、どの組にも入る */
function fits(spot: Spot, group: TunerGroup): boolean {
  return spot.agent === null || spot.agent === group.agent;
}

interface Hold {
  type: string;
  channel: string;
  from: number;
  to: number;
}

/**
 * 使っているチューナーの様子。**約束どおりに 1 台ずつ取って、離す。**
 *
 * 「なぞる」の中身は予約 (`assign`) と下見 (`contentions`) で同じものを使う
 */
class Tuners {
  private readonly free: number[];
  /** 実際に入った選局の印 (`Spot.key`) → 入っている組と、使っている数 */
  private readonly held = new Map<string, { group: number; refs: number }>();
  /**
   * 使っている人 (`take` の `id`) → 入った選局の印 (`Spot.key`)。離すときはその選局を離す。
   * 受けられる所は局ごとに違う (カードで絞る) ので、印から探し直すと、同じ TS のほかの人が入った選局を離すことがある
   */
  private readonly mine = new Map<unknown, string>();

  constructor(private readonly capacity: Capacity) {
    this.free = capacity.map((group) => group.count);
  }

  /** 録画中のものを入れる。capacity に無い組のチューナー (無効にしたものなど) は数えない */
  place(busy: Busy): string | null {
    const group = this.capacity.findIndex(
      (g) =>
        g.rank === busy.rank &&
        (busy.agent === undefined || g.agent === busy.agent),
    );
    if (group < 0) return null;
    const key = busyKey(busy);
    this.hold(spotsOf(key)[0]!.key, group);
    return key;
  }

  /** 実際の選局 `spot` に入る。もう入っていればそれを共有し、無ければ組 `group` から 1 台取る。入った組の番号 */
  private hold(spot: string, group: number): number {
    const held = this.held.get(spot);
    if (held !== undefined) {
      held.refs++;
      return held.group;
    }
    this.free[group]!--;
    this.held.set(spot, { group, refs: 1 });
    return group;
  }

  /** 印 `key` の受けられる所のうち、もう入っている選局 (並びの前から) */
  private heldSpot(key: string): string | undefined {
    return spotsOf(key).find((spot) => this.held.has(spot.key))?.key;
  }

  /**
   * 使う。同じエージェントの同じチャンネルが入っていればそれを共有し、無ければ**空いていて受けられる組の
   * うち選ぶ順のいちばん前の組**から 1 台取る (約束の 2。見るのは局を受けられるエージェントの組だけ)。
   * 取れた組の番号 (取れなければ -1)
   */
  take(type: string, channel: string, id?: unknown): number {
    const key = keyOf(type, channel);
    const held = this.heldSpot(key);
    if (held !== undefined) {
      if (id !== undefined) this.mine.set(id, held);
      return this.hold(held, this.held.get(held)!.group);
    }
    const spots = spotsOf(key);
    const group = this.capacity.findIndex(
      (g, i) =>
        this.free[i]! > 0 &&
        g.types.has(type) &&
        spots.some((spot) => fits(spot, g)),
    );
    if (group < 0) return -1;
    const spot = spots.find((s) => fits(s, this.capacity[group]!))!;
    if (id !== undefined) this.mine.set(id, spot.key);
    return this.hold(spot.key, group);
  }

  /**
   * 離す。最後の 1 人が離れたらチューナーが空く (空いたら true)。
   * `id` を渡せば、その人が `take` で入った選局を離す (渡さなければ、印の受けられる所のうち入っているもの。録画中のものは所が 1 つ)
   */
  drop(key: string, id?: unknown): boolean {
    const own = id === undefined ? undefined : this.mine.get(id);
    if (id !== undefined) this.mine.delete(id);
    const spot = own ?? this.heldSpot(key);
    if (spot === undefined) return false;
    const held = this.held.get(spot)!;
    if (--held.refs > 0) return false;
    this.held.delete(spot);
    this.free[held.group]!++;
    return true;
  }

  /** いまの様子の写し。中身はチューナーの数ぶんしか無い */
  clone(): Tuners {
    const copy = new Tuners(this.capacity);
    copy.free.splice(0, copy.free.length, ...this.free);
    for (const [key, { group, refs }] of this.held)
      copy.held.set(key, { group, refs });
    for (const [id, spot] of this.mine) copy.mine.set(id, spot);
    return copy;
  }

  /** 同じ様子か。同じなら、この先は同じように進む */
  same(other: Tuners): boolean {
    if (
      this.held.size !== other.held.size ||
      this.mine.size !== other.mine.size
    )
      return false;
    for (const [id, spot] of this.mine)
      if (other.mine.get(id) !== spot) return false;
    for (const [key, { group, refs }] of this.held) {
      const theirs = other.held.get(key);
      if (
        theirs === undefined ||
        theirs.group !== group ||
        theirs.refs !== refs
      )
        return false;
    }
    return true;
  }
}

/**
 * 約束どおりに開始順になぞると、それぞれがどのエージェントのどの `rank` のチューナーに入るか (入れなければ null)。
 * 同じ時刻は**離すほうが先** (区間は半開。スケジューラも止めるほうを先にやる)。
 * 同じ時刻に使うものどうしは渡した順。
 *
 * **エージェントの適合テストと選局の振り分けのテストと同じ場面を通すための入口** (`tests/fake/tuner-scenes.ts`)。
 * 片方だけ直してずれたら、どちらかのテストが落ちる
 */
export function placements(
  holds: readonly Hold[],
  capacity: Capacity,
  busy: readonly Busy[] = [],
): ({ agent: number; rank: number } | null)[] {
  const tuners = new Tuners(capacity);
  const events: { at: number; delta: 1 | -1; i: number; key: string | null }[] =
    [];
  for (const b of busy) {
    const key = tuners.place(b);
    if (key !== null) events.push({ at: b.until, delta: -1, i: -1, key });
  }
  holds.forEach((hold, i) => {
    // 長さの無いものはチューナーを使わない
    if (hold.to <= hold.from) return;
    events.push(
      { at: hold.from, delta: 1, i, key: null },
      { at: hold.to, delta: -1, i, key: null },
    );
  });
  events.sort((a, b) => a.at - b.at || a.delta - b.delta || a.i - b.i);

  const placed: ({ agent: number; rank: number } | null)[] = holds.map(
    () => null,
  );
  const keys: (string | null)[] = holds.map(() => null);
  for (const event of events) {
    if (event.i < 0) {
      tuners.drop(event.key!);
      continue;
    }
    const hold = holds[event.i]!;
    if (event.delta < 0) {
      const key = keys[event.i];
      if (key !== null && key !== undefined) tuners.drop(key, event.i);
      continue;
    }
    const group = tuners.take(hold.type, hold.channel, event.i);
    if (group < 0) continue;
    placed[event.i] = {
      agent: capacity[group]!.agent,
      rank: capacity[group]!.rank,
    };
    keys[event.i] = keyOf(hold.type, hold.channel);
  }
  return placed;
}

/**
 * 優先度が高い順・開始が早い順に採用していき、入らなかったものを競合として返す。
 *
 * 採用するたびに、**それまでに採ったものと合わせて開始順になぞり直し**、全員が最後まで
 * チューナーを使えるかを見る (`Timeline`)。後から足したものの選局で先に採ったものの入るチューナーが変わる
 * ことがあるので、足すたびに確かめる。なので**後から低い優先度を足したせいで、
 * 高いほうが録れなくなることは無い**。
 *
 * 同じ物理チャンネルの同時録画はエージェントが 1 台のチューナーで捌く。
 * 受けられるチューナーが分からない種別 (`known`) は無制限に扱う。
 *
 * ## 入るところまで録る
 *
 * **丸ごと入らないからといって、丸ごと捨てない。** 1 台のチューナーに最後まで収まる
 * 一番長い区間を見つけて、そこだけ使う。
 *
 * 取り合いは**番組まるごと**で起きるとは限らない。実機で出たのは次の例。
 *
 *     23:45 ────片田舎(テレ朝)──── 00:15
 *     00:00 ────落第賢者(MX)────────────── 00:30
 *     00:00 ────LV999(テレ東)───────────── 00:30
 *
 * 3 チャンネル要るのは **00:00〜00:15 の 15 分だけ**で、そこを越えれば
 * 2 台で足りる。丸ごとで判断していた頃は LV999 が**まるまる録れなかった**。
 *
 * **切られるのは優先度の低いほう。** 採るのが優先度の高い順なので、
 * チューナーが埋まったところへ来るのは必ず低いほう。上の例では落第賢者 (優先度 1) が
 * 00:15 から始まり、LV999 (優先度 2) は丸ごと録れる。優先度が同じなら
 * 開始が早いほう・古いほうが丸ごと残る。
 *
 * **短くても録る。** 5 分でも残っていれば、何も無いより録っておく。
 * 「録る価値のある長さ」は番組しだいで意味が変わるので置いていない。
 *
 * ## 番組はマージンに勝つ
 *
 * マージンは「番組が延びたときのための保険」なので、他所の**番組**とぶつかったら
 * 相手が優先度の高い予約でもマージンのほうを削る (削っただけなら欠けたとは言わない。`format.clipNote`)。
 * 削るのは要るぶんだけで、削らずに入るならそのまま、削れば長く入るなら削る
 */
export function assign<T extends Assignable>(
  candidates: T[],
  capacity: Capacity,
  margins: Margins = { start: 0, end: 0 },
  busy: readonly Busy[] = [],
): AssignResult<T> {
  const ordered = [...candidates].sort(
    (a, b) => b.priority - a.priority || a.start_at - b.start_at || a.id - b.id,
  );

  const accepted: Accepted<T>[] = [];
  const rejected: { reservation: T; reason: string }[] = [];

  const timeline = new Timeline(capacity, busy);
  /** 採用したもの → `timeline` の中の番号 (台数の分からない種別は入れない) */
  const number = new Map<Accepted<T>, number>();

  for (const candidate of ordered) {
    const mine = window(candidate, margins);
    if (!known(capacity, candidate.type)) {
      accepted.push({ reservation: candidate, from: mine.from, to: mine.to });
      continue;
    }
    // 使いはじめの順。要らない削りを戻す順 (`room`) もこれで決まる
    const rivals = accepted
      .filter((a) => number.has(a) && a.from < mine.to && mine.from < a.to)
      .sort((a, b) => a.from - b.from);
    const hold = (from: number, to: number): Hold => ({
      type: candidate.type,
      channel: candidate.channel,
      from,
      to,
    });
    const changes = (trims: readonly Trim<T>[]) =>
      new Map(
        trims.map((t) => [number.get(t.rival)!, { from: t.from, to: t.to }]),
      );
    const found = room(candidate, mine, rivals, busy, (from, to, trims) =>
      timeline.check(hold(from, to), changes(trims)),
    );
    if (found === null) {
      rejected.push({
        reservation: candidate,
        reason: `${beforeJapanese(poolOf(candidate.type))}を受けられるチューナーが足りません (同時に ${worst(capacity, candidate, mine, rivals, busy)} チャンネル必要です)`,
      });
      continue;
    }
    timeline.commit(hold(found.from, found.to), changes(found.trims));
    for (const trim of found.trims) {
      trim.rival.from = trim.from;
      trim.rival.to = trim.to;
    }
    const taken = { reservation: candidate, from: found.from, to: found.to };
    accepted.push(taken);
    number.set(taken, timeline.size - 1);
  }

  return { accepted, rejected };
}

/** 出入りの印。`i` は使うものの番号 (録画中のものは -1) */
interface Mark {
  at: number;
  delta: 1 | -1;
  i: number;
  key: string;
}

/** 時刻順。同じ時刻は離すほうが先、その中は番号順 (`placements` と同じ) */
const byTime = (a: Mark, b: Mark) =>
  a.at - b.at || a.delta - b.delta || a.i - b.i;

/** `before(i)` が真である先頭からの並びの長さ (二分探索。`before` は先頭から一度だけ偽に変わる) */
function bound(length: number, before: (i: number) => boolean): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (before(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 並んだ印のうち、`at` 以降の最初の位置 */
function firstAt(marks: readonly Mark[], at: number): number {
  return bound(marks.length, (i) => marks[i]!.at < at);
}

/**
 * **採用済みを開始順になぞった様子を、時刻ごとに覚えておいたもの。** 候補を足したら
 * どうなるかを、変わるところだけなぞり直して確かめる (`check`)。足したら覚え直す (`commit`)。
 *
 * 候補ごと・区間の候補ごとに先頭から全部なぞっていた頃は、重なり続ける予約が千件あると
 * 割り振りだけで秒に届いた。足したもの・削ったものより前は何も変わらないので、その時刻の
 * 様子から始める。後ろは、様子が足す前と同じに戻った時点で、その先も同じに進むので打ち切る
 */
class Timeline {
  private readonly holds: Hold[] = [];
  private marks: Mark[] = [];
  /** 出入りのある時刻 (昇順) */
  private times: number[] = [];
  /** `times[k]` の出入りを反映する前の様子。最後の 1 つは、全部反映した後の様子 */
  private before: Tuners[];

  constructor(capacity: Capacity, busy: readonly Busy[]) {
    const tuners = new Tuners(capacity);
    for (const b of busy) {
      const key = tuners.place(b);
      if (key !== null) this.marks.push({ at: b.until, delta: -1, i: -1, key });
    }
    this.marks.sort(byTime);
    this.before = [tuners.clone()];
    for (const mark of this.marks) {
      if (this.times.at(-1) !== mark.at) this.times.push(mark.at);
      tuners.drop(mark.key);
      this.before[this.times.length] = tuners.clone();
    }
  }

  get size(): number {
    return this.holds.length;
  }

  /** `at` 以上の最初の時刻の番号 */
  private index(at: number): number {
    return bound(this.times.length, (i) => this.times[i]! < at);
  }

  /** 足す前と違ってくる範囲 (始まりと、そこまで見れば足りる終わり) */
  private span(
    extra: Hold,
    changed: ReadonlyMap<number, { from: number; to: number }>,
  ) {
    let start = extra.to > extra.from ? extra.from : Infinity;
    let end = extra.to > extra.from ? extra.to : -Infinity;
    for (const [i, w] of changed) {
      const was = this.holds[i]!;
      if (w.from !== was.from) start = Math.min(start, was.from);
      if (w.to !== was.to) start = Math.min(start, w.to);
      end = Math.max(end, w.from, was.to);
    }
    return { start, end };
  }

  /** 使う・離すを 1 つ反映する。使えなければ false */
  private apply(tuners: Tuners, mark: Mark, extra?: Hold): boolean {
    if (mark.delta < 0) {
      tuners.drop(mark.key, mark.i < 0 ? undefined : mark.i);
      return true;
    }
    const hold =
      mark.i === this.holds.length && extra !== undefined
        ? extra
        : this.holds[mark.i]!;
    return tuners.take(hold.type, hold.channel, mark.i) >= 0;
  }

  /**
   * `extra` を足し、`changed` (番号 → 縮めた区間) を縮めたら、誰かが使えなくなるか。
   * 使えなくなる最初の時刻を返す (全員使えるなら null)
   */
  check(
    extra: Hold,
    changed: ReadonlyMap<number, { from: number; to: number }>,
  ): number | null {
    const { start, end } = this.span(extra, changed);
    if (start === Infinity) return null;
    const self = this.holds.length;
    const added: Mark[] = [];
    if (extra.to > extra.from) {
      const key = keyOf(extra.type, extra.channel);
      added.push(
        { at: extra.from, delta: 1, i: self, key },
        { at: extra.to, delta: -1, i: self, key },
      );
    }
    for (const [i, w] of changed) {
      const hold = this.holds[i]!;
      const key = keyOf(hold.type, hold.channel);
      if (w.to <= w.from) continue;
      // 使いはじめが変わらず、変わる前から使っているなら、その様子から始まる
      if (w.from >= start) added.push({ at: w.from, delta: 1, i, key });
      added.push({ at: w.to, delta: -1, i, key });
    }
    added.sort(byTime);

    const tuners = this.before[this.index(start)]!.clone();
    let n = firstAt(this.marks, start);
    let x = 0;
    const next = (): Mark | undefined => {
      while (n < this.marks.length && changed.has(this.marks[n]!.i)) n++;
      const base = this.marks[n];
      const mine = added[x];
      if (base === undefined) return mine;
      if (mine === undefined) return base;
      return byTime(base, mine) <= 0 ? base : mine;
    };
    for (let mark = next(); mark !== undefined;) {
      const at = mark.at;
      for (; mark !== undefined && mark.at === at; mark = next()) {
        if (mark === this.marks[n]) n++;
        else x++;
        if (!this.apply(tuners, mark, extra)) return at;
      }
      // 足す前の、この時刻を過ぎた後の様子と同じなら、この先も同じに進む (足す前は全員使えている)
      if (at >= end && tuners.same(this.before[this.index(at + 1)]!))
        return null;
    }
    return null;
  }

  /** 足して、覚え直す。`check` で全員使えると分かっているものだけ渡すこと */
  commit(
    extra: Hold,
    changed: ReadonlyMap<number, { from: number; to: number }>,
  ): void {
    const { start, end } = this.span(extra, changed);
    const insert = (mark: Mark) =>
      this.marks.splice(
        bound(this.marks.length, (i) => byTime(this.marks[i]!, mark) <= 0),
        0,
        mark,
      );
    if (changed.size > 0)
      this.marks = this.marks.filter((mark) => !changed.has(mark.i));
    for (const [i, w] of changed) {
      const hold = { ...this.holds[i]!, from: w.from, to: w.to };
      this.holds[i] = hold;
      const key = keyOf(hold.type, hold.channel);
      if (w.to <= w.from) continue;
      insert({ at: w.from, delta: 1, i, key });
      insert({ at: w.to, delta: -1, i, key });
    }
    const self = this.holds.length;
    this.holds.push(extra);
    if (extra.to > extra.from) {
      const key = keyOf(extra.type, extra.channel);
      insert({ at: extra.from, delta: 1, i: self, key });
      insert({ at: extra.to, delta: -1, i: self, key });
    }
    if (start === Infinity) return;

    // 変わった時刻から、足す前の様子に戻るまでだけ覚え直す
    const k0 = this.index(start);
    const tuners = this.before[k0]!.clone();
    const times: number[] = [];
    const before: Tuners[] = [];
    let resume: number | null = null;
    for (let n = firstAt(this.marks, start); n < this.marks.length;) {
      const at = this.marks[n]!.at;
      times.push(at);
      before.push(tuners.clone());
      for (; n < this.marks.length && this.marks[n]!.at === at; n++)
        this.apply(tuners, this.marks[n]!);
      const k = this.index(at + 1);
      if (at >= end && tuners.same(this.before[k]!)) {
        resume = k;
        break;
      }
    }
    this.times = [
      ...this.times.slice(0, k0),
      ...times,
      ...(resume === null ? [] : this.times.slice(resume)),
    ];
    this.before = [
      ...this.before.slice(0, k0),
      ...before,
      ...(resume === null ? [tuners.clone()] : this.before.slice(resume)),
    ];
  }
}

interface Trim<T extends Assignable> {
  rival: Accepted<T>;
  from: number;
  to: number;
}

/**
 * 1 台のチューナーに最後まで収まる、いちばん長い区間 (無ければ null)。`fails` は、候補をその区間で足し、
 * 相手をそう削ったら使えなくなる最初の時刻 (全員使えるなら null)。
 *
 * 区切りの候補は、相手が使いはじめる・離す・番組の始まりと終わりの時刻だけ (その間では
 * 誰の出入りも無いので、入れるかどうかも変わらない)。
 * 相手のマージンを削らない場合と削る場合を両方試し、長いほうを採る (同じなら削らないほう)。
 *
 * **始まりを決めたら、終わりは使えなくなる時刻より前に限る。** 候補が `t` まで使い続けるなら、
 * そこまでのなぞり方は終わりをもっと先にしたときと同じなので、そこで使えなくなった誰かは
 * やはり使えない。なので終わりを 1 つずつ縮めて試さず、使えなくなった時刻まで一気に縮める
 */
function room<T extends Assignable>(
  candidate: T,
  mine: { from: number; to: number },
  rivals: Accepted<T>[],
  busy: readonly Busy[],
  fails: (from: number, to: number, trims: readonly Trim<T>[]) => number | null,
): { from: number; to: number; trims: Trim<T>[] } | null {
  const edges = new Set<number>([
    mine.from,
    mine.to,
    candidate.start_at,
    candidate.end_at,
  ]);
  for (const a of rivals) {
    edges
      .add(a.from)
      .add(a.to)
      .add(a.reservation.start_at)
      .add(a.reservation.end_at);
  }
  for (const b of busy) edges.add(b.until);
  const points = [...edges]
    .filter((p) => p >= mine.from && p <= mine.to)
    .sort((a, b) => a - b);
  const key = keyOf(candidate.type, candidate.channel);

  /** 候補の番組本体と重なる相手のマージンを、相手の番組の端まで縮める。番組本体は削らない */
  const trimsFor = (from: number, to: number): Trim<T>[] => {
    const bodyFrom = Math.max(from, candidate.start_at);
    const bodyTo = Math.min(to, candidate.end_at);
    if (bodyTo <= bodyFrom) return [];
    const trims: Trim<T>[] = [];
    for (const rival of rivals) {
      // 同じチャンネルは選局を共有するので、相手を外しても何も空かない
      if (keyOf(rival.reservation.type, rival.reservation.channel) === key)
        continue;
      let { from: rFrom, to: rTo } = rival;
      const { start_at, end_at } = rival.reservation;
      if (end_at < bodyTo && rTo > bodyFrom && rTo > end_at)
        rTo = Math.min(rTo, Math.max(end_at, bodyFrom));
      if (start_at > bodyFrom && rFrom < bodyTo && rFrom < start_at) {
        rFrom = Math.max(rFrom, Math.min(start_at, bodyTo));
      }
      if (rFrom !== rival.from || rTo !== rival.to)
        trims.push({ rival, from: rFrom, to: rTo });
    }
    return trims;
  };

  const search = (push: boolean) => {
    let best: { from: number; to: number; trims: Trim<T>[] } | null = null;
    const last = points.length - 1;
    for (let i = 0; i < last; i++) {
      const from = points[i]!;
      if (best !== null && points[last]! - from <= best.to - best.from) break;
      let j = last;
      while (j > i) {
        const to = points[j]!;
        if (best !== null && to - from <= best.to - best.from) break;
        const trims = push ? trimsFor(from, to) : [];
        // 削るものが無ければ、削らない場合と同じ
        if (push && trims.length === 0) {
          j--;
          continue;
        }
        const failed = fails(from, to, trims);
        if (failed === null) {
          best = { from, to, trims };
          break;
        }
        /*
         * 使えなくなった時刻までしか使えない (その時刻ちょうどなら、離すほうが先なので入る)。
         * 終わりを縮めると削り方も変わるが、変わるのは縮めた終わりより後の出入りだけなので、
         * それより前に使えなくなったものはやはり使えない
         */
        while (j > i && points[j]! > failed) j--;
        if (points[j] === to) j--;
      }
    }
    if (best === null || !push) return best;
    // 要らない削りは戻す。保険のマージンは、削らずに済むなら残す
    const needed = [...best.trims];
    for (const trim of best.trims) {
      const without = needed.filter((t) => t !== trim);
      if (fails(best.from, best.to, without) === null)
        needed.splice(needed.indexOf(trim), 1);
    }
    return { ...best, trims: needed };
  };

  const plain = search(false);
  if (plain !== null && plain.from === mine.from && plain.to === mine.to)
    return plain;
  const pushed = search(true);
  if (
    pushed !== null &&
    (plain === null || pushed.to - pushed.from > plain.to - plain.from)
  )
    return pushed;
  return plain;
}

/**
 * 断るときに添える数。候補の区間のうち、同時に要るチャンネルがいちばん多い瞬間の数。
 * 数えるのは候補と同じチューナーを取り合うもの (同じ組で受けられる種別) だけ。別の組のチューナーで録る地上波は BS の不足に入れない
 */
function worst<T extends Assignable>(
  capacity: Capacity,
  candidate: T,
  mine: { from: number; to: number },
  rivals: Accepted<T>[],
  busy: readonly Busy[],
): number {
  const points = [mine.from, ...rivals.map((a) => a.from)].filter(
    (p) => p >= mine.from && p < mine.to,
  );
  const shares = (type: string) =>
    capacity.some((g) => g.types.has(candidate.type) && g.types.has(type));
  let most = 0;
  for (const at of points) {
    const keys = new Set([keyOf(candidate.type, candidate.channel)]);
    for (const a of rivals) {
      if (a.from <= at && at < a.to && shares(a.reservation.type))
        keys.add(keyOf(a.reservation.type, a.reservation.channel));
    }
    // 録画中のチャンネルを受けられる所に含む予約は、その選局を共有するので 1 つに数える
    const shared = new Set(
      [...keys].flatMap((key) => spotsOf(key).map((spot) => spot.key)),
    );
    for (const b of busy) {
      const key = busyKey(b);
      if (at < b.until && shares(b.type) && !shared.has(spotsOf(key)[0]!.key))
        keys.add(key);
    }
    most = Math.max(most, keys.size);
  }
  return most;
}

/**
 * 同じ時間帯にチューナーを使うもの。ルールの下見用。
 *
 * **予約と下見を 1 つに混ぜて数える。** まだ保存していないルールにも、
 * ルール自身が同時に録ろうとするぶんの重なりを出すため。
 */
export interface Occupant {
  programId: number;
  name: string;
  serviceName: string;
  /** 局の種別。取り合うかどうかはチューナーしだい (`Capacity`) */
  type: string;
  channel: string;
  start_at: number;
  end_at: number;
}

/**
 * **誰も使っていない瞬間まで、`at` からさかのぼった時刻。** 下見はここからなぞる。
 *
 * どのチューナーに入るかは、その前に誰がどのチューナーに入ったかで変わる (#668 の例では、先に終わった
 * 地上波のせいで後の衛星が兼用のチューナーを取れない)。なので知りたい時間帯の相手だけ
 * 渡すと答えが変わる。誰も使っていない瞬間を挟めば振り出しに戻るので、そこから先を渡す
 */
export function settled(
  occupants: Iterable<Occupant>,
  margins: Margins,
  at: number,
): number {
  const spans = [...occupants]
    .map((o) => window(o, margins))
    .filter((w) => w.to > w.from && w.from <= at)
    .sort((a, b) => a.from - b.from);
  let start = at;
  let end = -Infinity;
  for (const span of spans) {
    if (span.from >= end) start = span.from;
    end = Math.max(end, span.to);
  }
  return end > at ? start : at;
}

/**
 * **チューナーが足りなくなる相手だけ**を返す (番組 ID → 相手)。ただ時間が重なっているだけでは出さない。
 *
 * 数え方は上の `assign` と同じ約束の上でなぞる (同じファイルに置いてあるのもそのため)。
 * ここだけ違う物差しで数えると、画面が「重なっています」と言っているのに
 * スケジューラは通す、という食い違いが出る。
 *
 * - **優先度は見ない。** 皆同じ扱いで開始順になぞり、入れなかったものは空くのを待つ
 *   (空いたら開始順に入る。後から来たほうが「入るところまで録る」のに当たる)
 * - **同じ物理チャンネルは 1 台で足りる。** テレ東 1 と 2 のように同じ選局を共有するものは何本並んでも 1 台。
 * - **入れずに待つものがいるときだけ競合。** 地上波チューナーが 2 台あるなら、別チャンネルの
 *   2 番組が重なっていても録れる。
 * - **台数が分からないときは何も言わない** (エージェントにつながらないとき)。
 *   `assign` も同じ扱いで、勝手に競合扱いにはしない。
 *
 * 名指しするのは、待っているものが受けられるチューナーを**使っている相手と、同じチューナーを待っている相手**。
 * 同じチャンネルの相手がいるものは言わない (その 1 台を共有するので、自分だけ外しても何も空かない)。
 * 番組 ID は重ならないこと (呼ぶ側で番組 ID ごとに 1 つにまとめてある)。
 *
 * **渡すのは、誰も使っていない瞬間から先** (`settled`)。途中から渡すと、その前に誰が
 * どのチューナーに入ったかが抜けて答えが変わる。
 *
 * ## 時刻順に 1 回なぞって数える
 *
 * - **数えるのは、誰かが使いはじめた瞬間に待っているものがいるときだけ。** 離すだけでは取り合いは
 *   増えない。待つものがいなければ誰も困っていない
 * - **名指しするのは、その瞬間のうち相手がいちばん多いもの** (同数なら早いほう)
 * - **名前は最後に 1 回だけ集める。** いちばん多い瞬間が更新されるたびに集めていた頃は、
 *   同時に使う数を K として全体が K の 3 乗で伸びた。瞬間だけ覚えておき、もう 1 度なぞって集める
 */
export function contentions(
  occupants: Iterable<Occupant>,
  capacity: Capacity,
  margins: Margins,
  busy: readonly Busy[] = [],
): Map<number, string[]> {
  // 時刻順に並べる。安定ソートなので同時刻は渡された順のまま。使いはじめの早い順が、名指しの並びになる
  const edges = [...occupants]
    .flatMap((o): Edge[] => {
      if (!known(capacity, o.type)) return [];
      const { from, to } = window(o, margins);
      // 長さの無いものはチューナーを使わない
      if (to <= from) return [];
      return [
        { at: from, o, delta: 1 },
        { at: to, o, delta: -1 },
      ];
    })
    .sort((a, b) => a.at - b.at);

  // 番組ごとに、名指しする相手がいちばん多い瞬間 (同数なら早いほう)
  const best = new Map<number, Worst>();
  for (const moment of sweep(edges, capacity, busy)) {
    for (const w of judge(moment, capacity)) {
      if (w.size > (best.get(w.o.programId)?.size ?? 0))
        best.set(w.o.programId, w);
    }
  }

  const due = Map.groupBy(best.values(), (w) => w.at);
  const named = new Map<number, string[]>();
  for (const moment of sweep(edges, capacity, busy)) {
    for (const { o, types, mask } of due.get(moment.at) ?? []) {
      const member = membership(moment, capacity, types);
      const rivals = [...moment.active].filter(
        (x) => (member(x) & mask) !== 0 && x.channel !== o.channel,
      );
      named.set(
        o.programId,
        rivals.map((x) => `${x.name} (${x.serviceName})`),
      );
    }
  }
  return named;
}

/** 使いはじめ (+1) と離す (-1) の印 */
interface Edge {
  at: number;
  o: Occupant;
  delta: 1 | -1;
}

/** 誰かが使いはじめ、待っているものがいる瞬間の様子 (`sweep`) */
interface Moment {
  at: number;
  /** 待っているものの種別 */
  waiting: readonly string[];
  /** いま使っているか待っている番組 (使いはじめの早い順) */
  active: ReadonlySet<Occupant>;
  /** 番組 → 入っている組の番号。待っているなら -1 */
  where: ReadonlyMap<Occupant, number>;
}

const WAITING = -1;

/**
 * 時刻順になぞり、**誰かが使いはじめた瞬間に、入れずに待つものがいれば**止まる。同時刻は離すほうを先に反映する (区間は半開)。
 *
 * 入れなかった番組は待たせ、どこかが空くたびに開始順に入れ直す。
 * **中身は使い回している。** 次へ進むと書き換わるので、止まったその場で読むこと
 */
function* sweep(
  edges: readonly Edge[],
  capacity: Capacity,
  busy: readonly Busy[],
): Generator<Moment> {
  const tuners = new Tuners(capacity);
  const releases = busy
    .flatMap((b) => {
      const key = tuners.place(b);
      return key === null ? [] : [{ at: b.until, key }];
    })
    .sort((a, b) => a.at - b.at);
  let next = 0;
  const active = new Set<Occupant>();
  const where = new Map<Occupant, number>();
  const waiting = new Set<Occupant>();
  const enter = (o: Occupant) => {
    const group = tuners.take(o.type, o.channel, o);
    where.set(o, group < 0 ? WAITING : group);
    return group >= 0;
  };

  for (const [at, batch] of Map.groupBy(edges, (edge) => edge.at)) {
    let freed = false;
    for (; next < releases.length && releases[next]!.at <= at; next++) {
      freed = tuners.drop(releases[next]!.key) || freed;
    }
    for (const { o, delta } of batch) {
      if (delta > 0) continue;
      if (where.get(o) === WAITING) waiting.delete(o);
      else freed = tuners.drop(keyOf(o.type, o.channel), o) || freed;
      active.delete(o);
      where.delete(o);
    }
    if (freed) {
      for (const o of waiting) if (enter(o)) waiting.delete(o);
    }
    let starts = false;
    for (const { o, delta } of batch) {
      if (delta < 0) continue;
      starts = true;
      active.add(o);
      if (!enter(o)) waiting.add(o);
    }
    if (starts && waiting.size > 0) {
      yield {
        at,
        waiting: [...new Set([...waiting].map((o) => o.type))],
        active,
        where,
      };
    }
  }
}

/** 名指しする相手がいちばん多い瞬間と、そのとき待っていたものの種別 */
interface Worst {
  o: Occupant;
  /** 名指しする相手の数 */
  size: number;
  at: number;
  types: readonly string[];
  /** `types` のうち、自分が巻き込まれているもの (ビット) */
  mask: number;
}

/**
 * 番組が、待っている種別のどれの取り合いに入っているか (`types` の順のビット)。
 *
 * 入っているのは、**その種別を受けられるチューナーを使っている番組と、受けられるチューナーが重なる
 * 待ちの番組**。それ以外を外しても、待っているものは入れない
 */
function membership(
  moment: Moment,
  capacity: Capacity,
  types: readonly string[],
): (x: Occupant) => number {
  const receivers = (type: string) =>
    new Set(capacity.flatMap((g, i) => (g.types.has(type) ? [i] : [])));
  const wanted = types.map(receivers);
  const overlap = new Map<string, number>();
  return (x) => {
    const group = moment.where.get(x) ?? WAITING;
    if (group !== WAITING) {
      return wanted.reduce(
        (mask, set, i) => (set.has(group) ? mask | (1 << i) : mask),
        0,
      );
    }
    let mask = overlap.get(x.type);
    if (mask === undefined) {
      const mine = receivers(x.type);
      mask = wanted.reduce(
        (m, set, i) => ([...set].some((g) => mine.has(g)) ? m | (1 << i) : m),
        0,
      );
      overlap.set(x.type, mask);
    }
    return mask;
  };
}

/** その瞬間に取り合いに入っている番組と、名指しする相手の数 */
function judge(moment: Moment, capacity: Capacity): Worst[] {
  const types = moment.waiting;
  const member = membership(moment, capacity, types);
  const masks = new Map<Occupant, number>();
  for (const x of moment.active) {
    const mask = member(x);
    if (mask !== 0) masks.set(x, mask);
  }
  /*
   * 自分の入っている取り合いの相手の数 (同じチャンネルは除く。1 台で足りるので、
   * 外しても何も空かない)。種別は高々数個なので、組み合わせごとに数えておく
   */
  const combos = 1 << types.length;
  const size = new Array<number>(combos).fill(0);
  const sameChannel = Array.from(
    { length: combos },
    () => new Map<string, number>(),
  );
  for (const [x, mask] of masks) {
    for (let c = 1; c < combos; c++) {
      if ((c & mask) === 0) continue;
      size[c]!++;
      sameChannel[c]!.set(x.channel, (sameChannel[c]!.get(x.channel) ?? 0) + 1);
    }
  }
  /*
   * 同じチャンネルの相手がいるものは言わない。その 1 台を共有するので、
   * 自分だけ外しても何も空かない (名指しの相手には入る)
   */
  const riders = new Map<string, number>();
  for (const x of moment.active) {
    const key = keyOf(x.type, x.channel);
    riders.set(key, (riders.get(key) ?? 0) + 1);
  }
  return [...masks].flatMap(([o, mask]) => {
    if (riders.get(keyOf(o.type, o.channel))! > 1) return [];
    const n = size[mask]! - (sameChannel[mask]!.get(o.channel) ?? 0);
    return n > 0 ? [{ o, size: n, at: moment.at, types, mask }] : [];
  });
}

/** ホームの「競合」の絞り込みに並べる 1 件 (`contenders`) */
interface Involved {
  id: number;
  /** 局の種別 */
  type: string;
  /** 競合 (チューナーが足りずに録れない予約) か。偽なら、チューナーを使う予約か録画中の予約 */
  conflict: boolean;
  /** チューナーを使う区間 (マージン込み。譲った予約は譲ったあとの区間) */
  from: number;
  to: number;
}

/**
 * **競合している予約と、それとチューナーを取り合っている予約・録画中の予約** (ID の集合)。
 * ホームの「競合」の絞り込みで、録れない予約と一緒に、どれを取り消せば録れるかの候補を並べるため。
 *
 * 取り合っているとみなすのは、競合の予約と**区間が重なり**、**両方の種別を受けられる組が 1 つでもある**もの。
 * `assign` のなぞり直しはしない近似で、次の 2 つは数えない。
 *
 * - どのエージェントで受けられるか (カードの契約や、エージェントごとのチャンネル)。組は全部のエージェントのものを見る
 * - 選局の共有。同じチャンネルの相手も取り合いに入れる
 *
 * なので、取り消しても競合が解けない相手が混ざることはあるが、解ける相手を落とすことは無い
 * (`assign` が競合にするのは、受けられるチューナーを区間のどこかで使っている相手がいるときだけ)。
 * 台数が分からないとき (`capacity` が空) は、種別が同じか、どちらも衛星 (BS・CS) なら取り合うとみなす
 */
export function contenders(
  items: readonly Involved[],
  capacity: Capacity,
): Set<number> {
  const shares = (a: string, b: string) =>
    capacity.length === 0
      ? poolOf(a) === poolOf(b)
      : capacity.some((g) => g.types.has(a) && g.types.has(b));
  const conflicts = items.filter((i) => i.conflict);
  const out = new Set(conflicts.map((c) => c.id));
  for (const item of items) {
    if (item.conflict || item.to <= item.from) continue;
    if (
      conflicts.some(
        (c) =>
          c.from < item.to && item.from < c.to && shares(c.type, item.type),
      )
    )
      out.add(item.id);
  }
  return out;
}
