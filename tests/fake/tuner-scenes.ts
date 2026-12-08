/**
 * **チューナーの選び方の場面。エージェントと denpa の両方のテストが同じものを読む。**
 *
 * どのチューナーを使うかはエージェントが決め、denpa はその決まりを前提に予約を割り振る
 * (`src/lib/server/conflict.ts`)。決まりの中身はエージェントだけが持ち、両者の間にあるのは
 * 約束 (docs/agent.md「選ぶ順の約束」) だけ。片方だけ変わって食い違ったら、どちらかが落ちる:
 *
 * - `agent/conformance.test.ts` は本物のエージェントに開かせて、入ったチューナーの `rank` を見る
 * - `src/lib/server/conflict.test.ts` は denpa のなぞり方 (`placements`) で同じ答えになるかを見る
 *
 * 偽の放送にいるのは地上波 T16・T21・T27、衛星 BS11:18000・BS03:16432 だけ (`tests/fake/services.ts`)。
 */

interface SceneTuner {
  name: string;
  types: string[];
  /** エージェントが返すはずの順位 (`GET /denpa/tuners` の `rank`) */
  rank: number;
}

type SceneStep =
  /**
   * 開く。`rank` は入るはずのチューナーの順位、null なら断られる (409)。
   * `after` は引き継ぐ利用者 (もう離れたものとして選ぶ)。`ended` は、この選局で正常に
   * 終わらされるはずの利用者 (引き継いだ相手)。denpa から見ると `after` の利用者はこの時点で離れている
   */
  | {
      open: string;
      type: string;
      channel: string;
      priority: number;
      rank: number | null;
      after?: string[];
      ended?: string[];
      /** `after` に挙げたが、選ばれなかったチューナーにいるので読み続けているはずの利用者 */
      kept?: string[];
    }
  /** 読むのをやめる */
  | { close: string };

export interface Scene {
  name: string;
  tuners: SceneTuner[];
  steps: SceneStep[];
}

/** 録画の優先度 (`config.priority.recording`)。denpa が割り振るのはこれだけ */
export const RECORDING = 10;

/** 録画として開く */
const rec = (
  open: string,
  type: string,
  channel: string,
  rank: number | null,
  more: { after?: string[]; ended?: string[]; kept?: string[] } = {},
): SceneStep => ({ open, type, channel, priority: RECORDING, rank, ...more });

/** いちばんよく使う組。兼用 (順位 1) と地上波専用 (順位 0) */
const MLT9_GR9: SceneTuner[] = [
  { name: "mlt9", types: ["GR", "BS", "CS"], rank: 1 },
  { name: "gr9", types: ["GR"], rank: 0 },
];

export const scenes: Scene[] = [
  {
    /*
     * Issue #668 のケース 1。順どおりに選ぶので、先の予定は見ない。
     * T16 を兼用、T21 を専用に入れていれば録れたが、エージェントはそうしない
     * (denpa は、そうしないことを前提に予約を割り振る)
     */
    name: "空いていて受けられるチューナーのうち、順位のいちばん前を使う。先の予定は見ない",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "GR", "T16", 0),
      rec("b", "GR", "T21", 1),
      // gr9 が空いても、T21 は mlt9 から移らない (1 回の選局の途中でチューナーを替えない)
      { close: "a" },
      rec("c", "BS", "BS11:18000", null),
    ],
  },
  {
    name: "受けられる種別が同じチューナーは同じ順位。その順位が埋まってから次へ行く",
    tuners: [
      { name: "bs8", types: ["BS", "CS"], rank: 1 },
      { name: "mlt8", types: ["GR", "BS", "CS"], rank: 2 },
      { name: "gr8", types: ["GR"], rank: 0 },
      { name: "gr7", types: ["GR"], rank: 0 },
    ],
    steps: [
      rec("a", "GR", "T16", 0),
      rec("b", "BS", "BS11:18000", 1),
      rec("c", "BS", "BS03:16432", 2),
      rec("d", "GR", "T21", 0),
    ],
  },
  {
    /*
     * 番組表集めが前のチューナーを使っていても、録画は空いている兼用のチューナーへ逃げずに取り上げて入る。
     * 逃げると、あとの衛星の録画が兼用のチューナーを取れない (denpa は予約しか見ていない)
     */
    name: "取り合いで後に回る相手しかいないチューナーも空いているとみなす",
    tuners: MLT9_GR9,
    steps: [
      { open: "epg", type: "GR", channel: "T16", priority: 3, rank: 0 },
      rec("a", "GR", "T21", 0),
      rec("b", "BS", "BS11:18000", 1),
    ],
  },
  {
    /*
     * 利用者がいなくなって余韻 (5 秒) で残っているだけのチューナーは空いている。兼用のチューナーが
     * 余韻で残っていても、地上波は前のチューナーを使う
     */
    name: "余韻で残っているだけのチューナーは空いている。それでも順位のいちばん前を使う",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "BS", "BS11:18000", 1),
      { close: "a" },
      rec("b", "GR", "T16", 0),
      rec("c", "BS", "BS03:16432", 1),
    ],
  },
  {
    name: "同じチャンネルを読んでいる選局があれば、どのチューナーでもそれを共有する",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "GR", "T16", 0),
      rec("b", "GR", "T21", 1),
      { close: "a" },
      // gr9 が空いていても、T21 を読んでいる mlt9 を共有する
      rec("c", "GR", "T21", 1),
    ],
  },
  {
    /*
     * 録画が別のチャンネルへ続くとき。前の録画を止めたことがエージェントに届く前に次が来ても、
     * `after` で渡せば前のチューナーがまだ塞がって見えない。選局を共有していた番組表集めはチューナーを取り上げられる
     */
    name: "引き継ぐ利用者はもう離れたものとして選び、そのチューナーを選んだら終わらせて選局し直す",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "GR", "T16", 0),
      rec("b", "GR", "T21", 1),
      { open: "epg", type: "GR", channel: "T21", priority: 3, rank: 1 },
      rec("c", "BS", "BS11:18000", 1, { after: ["b"], ended: ["b"] }),
      { close: "b" },
    ],
  },
  {
    name: "引き継ぐときも、順位のより前のチューナーが空いていればそちらを使い、前の利用者には触らない",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "GR", "T16", 0),
      rec("b", "GR", "T21", 1),
      { close: "a" },
      rec("c", "GR", "T16", 0, { after: ["b"], kept: ["b"] }),
      { close: "b" },
    ],
  },
  {
    name: "引き継ぐ相手のチューナーが受けられない種別なら、ふつうに選ぶ",
    tuners: [
      { name: "gr9", types: ["GR"], rank: 0 },
      { name: "bs9", types: ["BS", "CS"], rank: 1 },
    ],
    steps: [
      rec("a", "BS", "BS11:18000", 1),
      rec("b", "GR", "T16", 0, { after: ["a", "nobody"] }),
      { close: "a" },
    ],
  },
  {
    /*
     * 録画が同じチャンネルで続くとき。後ろは前の選局を共有するだけで、引き継ぐことも選局し直す
     * ことも無い。前が離れても後ろはそのチューナーにい続ける
     */
    name: "同じチャンネルで続くなら共有するだけ。前が離れても後ろは同じチューナーに残る",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "GR", "T16", 0),
      rec("b", "GR", "T21", 1),
      // b がまだ読んでいるうちに来るので、b の選局を共有する (マージンで前後が重なる)
      rec("c", "GR", "T21", 1),
      { close: "b" },
      { close: "a" },
      // gr9 が空いても c は mlt9 にいるので、衛星は入れない
      rec("d", "BS", "BS11:18000", null),
    ],
  },
  {
    /*
     * 取り合いで後に回る利用者 (番組表の取得) が広いチューナーで同じチャンネルを読んでいても、録画はそれを共有せずに
     * 順位のいちばん前のチューナーへ入る。共有すると、録画の入るチューナーが録画以外に左右される
     */
    name: "取り合いで後に回る利用者しかいない同じチャンネルは、そのチューナーが順位で先頭の組のときだけ共有する",
    tuners: MLT9_GR9,
    steps: [
      rec("a", "GR", "T21", 0),
      { open: "epg", type: "GR", channel: "T16", priority: 3, rank: 1 },
      { close: "a" },
      rec("b", "GR", "T16", 0),
      rec("c", "BS", "BS11:18000", 1),
    ],
  },
  {
    /*
     * 衛星のロゴを流す中継で待つ選局 (`config.priority.carousel` = 4) は、番組表集め (3) には取り上げられず、
     * ライブ (9) と録画には取り上げられる。衛星のチューナーが少ない環境で、番組表集めが次のチャンネルへ
     * 移るたびにロゴの選局を取り上げて、十数分に一度のカルーセルを読み切れなかった (#1939)
     */
    name: "ロゴを流す中継で待つ選局は、番組表集めには譲らず、ライブと録画には譲る",
    tuners: [
      { name: "gr9", types: ["GR"], rank: 0 },
      { name: "bs9", types: ["BS", "CS"], rank: 1 },
    ],
    steps: [
      {
        open: "carousel",
        type: "BS",
        channel: "BS11:18000",
        priority: 4,
        rank: 1,
      },
      {
        open: "epg",
        type: "BS",
        channel: "BS03:16432",
        priority: 3,
        rank: null,
      },
      { open: "live", type: "BS", channel: "BS03:16432", priority: 9, rank: 1 },
      { close: "live" },
      {
        open: "again",
        type: "BS",
        channel: "BS11:18000",
        priority: 4,
        rank: 1,
      },
      rec("a", "BS", "BS03:16432", 1),
      { close: "a" },
    ],
  },
];

/**
 * **エージェントが 2 台のときの場面。** どのエージェントに送るかは denpa が決める (`src/lib/server/tuner.ts` の `route`)。
 * エージェントの中のチューナーは、それぞれのエージェントが上の約束どおりに選ぶ。
 * 同じ場面を、予約の割り振り (`src/lib/server/conflict.test.ts` の `placements`) と、偽のエージェント 2 台に送る振り分け
 * (`src/lib/server/agent-routing.test.ts`) の両方に通す。どちらも全部のエージェントの組をまとめた 1 つの順 (`agent-order.ts`) で数える
 */
export interface AgentScene {
  name: string;
  /** エージェントの並びの順 */
  agents: {
    name: string;
    tuners: SceneTuner[];
    /** 受けられる TS (場面の中の名前) と、そのエージェントの控えでのチャンネルの名前 */
    channels: Record<string, string>;
  }[];
  steps: (
    | {
        open: string;
        type: string;
        /** 開く TS (場面の中の名前。`agents[].channels` のキー) */
        ts: string;
        priority: number;
        /** 入るはずのエージェントの名前とチューナーの順位。null なら断られる */
        at: { agent: string; rank: number } | null;
      }
    | { close: string }
  )[];
}

const agentRec = (
  open: string,
  type: string,
  ts: string,
  at: { agent: string; rank: number } | null,
) => ({ open, type, ts, priority: RECORDING, at });

export const agentScenes: AgentScene[] = [
  {
    /*
     * エージェントの並びだけで決めると、居間の兼用のチューナーに地上波が入り、あとの衛星が録れない (#668 と同じこと)。
     * 受けられる種別が狭いほうを先に使うので、書斎の地上波専用に入る
     */
    name: "兼用と専用が別々のエージェントにあれば、受けられる種別が狭いほうを先に使う",
    agents: [
      {
        name: "living",
        tuners: [{ name: "mlt", types: ["GR", "BS", "CS"], rank: 0 }],
        channels: { t16: "T16", t21: "T21", bs11: "BS11:18000" },
      },
      {
        name: "study",
        tuners: [{ name: "gr", types: ["GR"], rank: 0 }],
        channels: { t16: "T16", t21: "T21" },
      },
    ],
    steps: [
      agentRec("a", "GR", "t16", { agent: "study", rank: 0 }),
      agentRec("b", "BS", "bs11", { agent: "living", rank: 0 }),
      agentRec("c", "GR", "t21", null),
    ],
  },
  {
    name: "同じ TS を両方が受けられるなら、塞がっていないほうに入る。共有は同じエージェントの同じチャンネルでだけ",
    agents: [
      {
        name: "living",
        tuners: [{ name: "gr", types: ["GR"], rank: 0 }],
        channels: { t16: "T16", t21: "T21" },
      },
      {
        // 中継局が違い、同じ TS を別のチャンネルで受ける
        name: "study",
        tuners: [{ name: "gr", types: ["GR"], rank: 0 }],
        channels: { t16: "T27", t21: "T21" },
      },
    ],
    steps: [
      agentRec("a", "GR", "t16", { agent: "living", rank: 0 }),
      agentRec("b", "GR", "t21", { agent: "study", rank: 0 }),
      // 書斎の T27 も同じ TS だが、共有するのは居間の T16 を読んでいる選局
      agentRec("c", "GR", "t16", { agent: "living", rank: 0 }),
      { close: "a" },
      { close: "c" },
      agentRec("d", "GR", "t16", { agent: "living", rank: 0 }),
    ],
  },
  {
    name: "片方のエージェントだけが受けられる TS は、そのエージェントにだけ入る",
    agents: [
      {
        name: "living",
        tuners: [{ name: "gr", types: ["GR"], rank: 0 }],
        channels: { t16: "T16" },
      },
      {
        name: "study",
        tuners: [
          { name: "bs", types: ["BS", "CS"], rank: 0 },
          { name: "gr", types: ["GR"], rank: 1 },
        ],
        channels: { t16: "T16", bs11: "BS11:18000", bs03: "BS03:16432" },
      },
    ],
    steps: [
      agentRec("a", "BS", "bs11", { agent: "study", rank: 0 }),
      agentRec("b", "GR", "t16", { agent: "living", rank: 0 }),
      agentRec("c", "BS", "bs03", null),
    ],
  },
];
