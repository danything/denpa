import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cableDeliveryDescriptor,
  nitSection,
  packetize,
  sdtSection,
} from "@danything/arib/synth";

import type { Agent } from "./agents";
import type { AgentChannel, AgentTuner } from "./tuner";

/**
 * **総当たり (`Scanner`) の数え方と、ロックしなかったチャンネルの扱い。** エージェントの代わりに `./tuner` の
 * チューナーの一覧・今の控え・選局を差し替え、`start` から回して進み具合 (`scanState`) を見る。
 * 偽の放送を通した総当たりは `tests/e2e/16-scan.spec.ts` にある。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-scan-run-"));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const AGENT: Agent = {
  id: 1,
  name: "agent",
  origin: "https://agent.invalid",
  pair: null,
};

/** 偽のエージェントのチューナー 1 台。受ける種別だけを変える */
function tuner(types: AgentTuner["types"]): AgentTuner {
  return {
    index: 0,
    name: "tuner",
    types,
    disabled: false,
    rank: 0,
    device: null,
    pin: "0",
    lnb: null,
    channel: null,
    users: [],
    error: null,
    signal: null,
    agent: AGENT.id,
  };
}

/** そのまま閉じるストリーム。`bytes` が空なら選局できても何も来なかった */
function closed(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

interface Opened {
  stream: ReadableStream<Uint8Array>;
  transport: "ts" | "tlv";
  /** 搬送波が束ねている TS の数 (TSMF)。省けば 1 */
  tsmfStreams?: number;
}

/** 偽のエージェントが返すもの。テストごとに入れ替える */
const fake: {
  tuners: AgentTuner[];
  previous: AgentChannel[];
  /** 控えを返すのを待たせる (無ければすぐ返す) */
  hold: Promise<void> | null;
  /** 結果を預かるのを待たせる (無ければすぐ預かる) */
  saving: Promise<void> | null;
  open: (
    channel: string,
    attempt: number,
    signal: AbortSignal,
  ) => Opened | Promise<Opened>;
} = {
  tuners: [],
  previous: [],
  hold: null,
  saving: null,
  open: () => {
    throw new Error("ロックしませんでした");
  },
};
/** チャンネルごとの選局の回数 */
const attempts = new Map<string, number>();
/** 最後に控えへ書いたときの、置き換える種別 */
let replaced: string[] = [];
/** 番組表の取得が呼ばれた回数 (スキャンの後始末の最後に呼ばれる) */
let collected = 0;

/** 選局の答えを返さない。リクエストが打ち切られたら失敗する */
function unanswered(signal: AbortSignal): Promise<Opened> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

const actualTuner = await import("./tuner");
mock.module("./tuner", () => ({
  ...actualTuner,
  tunerList: async () => ({ tuners: fake.tuners, detected: false }),
  getChannels: async () => {
    await fake.hold;
    return fake.previous;
  },
  putChannels: async (found: AgentChannel[], scanned: string[]) => {
    replaced = scanned;
    await fake.saving;
    return found;
  },
  openChannel: async (
    _type: string,
    places: readonly { channel: string }[],
    signal: AbortSignal,
  ) => {
    const channel = places[0]!.channel;
    const attempt = (attempts.get(channel) ?? 0) + 1;
    attempts.set(channel, attempt);
    const opened = await fake.open(channel, attempt, signal);
    return {
      tsmfStreams: 1,
      ...opened,
      place: { agent: AGENT.id, channel },
    };
  },
}));
const actualAgents = await import("./agents");
mock.module("./agents", () => ({
  ...actualAgents,
  listAgents: () => [AGENT],
}));
const actualCollect = await import("./epg-collect");
mock.module("./epg-collect", () => ({
  ...actualCollect,
  collectChanged: async () => ++collected,
}));

const { TunerUnusableError } = actualTuner;
const { scanState, start, stop } = await import("./scan");

/** 進み具合が `check` を満たすまで待つ */
async function until(
  check: (state: ReturnType<typeof scanState>) => boolean,
  ms = 10_000,
): Promise<ReturnType<typeof scanState>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const state = scanState();
    if (check(state)) return state;
    if (Date.now() > deadline)
      throw new Error(`待ちきれませんでした: ${state.log.at(-1)}`);
    await Bun.sleep(20);
  }
}

/** TS の null パケット 1 つ。電波は来たが、局の表が無い */
const NULL_PACKET = Uint8Array.from({ length: 188 }, (_, i) =>
  i === 0 ? 0x47 : i === 1 ? 0x1f : i === 2 ? 0xff : i === 3 ? 0x10 : 0xff,
);

/** NIT と SDT が揃った TS。局が 1 つ見つかる */
const FOUND = Uint8Array.from([
  ...packetize(
    0x0010,
    nitSection(0x7fe0, 6, [[0x0408, 0x0004, [[1024, 0x01]]]]),
  ),
  ...packetize(0x0011, sdtSection(0x0408, 0x0004, [[1024, 0x01, "TOKYO MX1"]])),
]);

describe("回し直しの列", () => {
  test("回し直しで選局できるチューナーが無くなっても、進み具合を二重に数えない", async () => {
    attempts.clear();
    fake.tuners = [tuner(["GR"])];
    fake.previous = [];
    // T13 は電波が来るのに局の表が揃わず、回し直しの列に入る。回し直すと、エージェントが電源を入れ直すまで使えないと返す
    fake.open = (channel, attempt) => {
      if (channel !== "T13") throw new Error("ロックしませんでした");
      if (attempt === 1)
        return { stream: closed(NULL_PACKET), transport: "ts" };
      throw new TunerUnusableError("503", "電源を入れ直してください");
    };
    expect(start({ types: ["GR"] }).started).toBe(true);
    const state = await until((state) => state.state !== "running");
    expect(attempts.get("T13")).toBe(2);
    expect(state.log).toContain(
      "GR: 選局できるチューナーがありません。電源を入れ直してください",
    );
    expect(state.total).toBe(50);
    expect(state.scanned).toBe(state.total);
    expect(state.agents[0]?.scanned).toBe(50);
  });

  test("回し直しで 1 つの並びが止まったら、戻したチャンネルを残りの並びで回す", async () => {
    attempts.clear();
    fake.tuners = [tuner(["GR"]), tuner(["GR"])];
    fake.previous = [];
    // 回し直しの列は T13 の 1 つだけ。もう片方の並びは、503 で列に戻る前に列が尽きて止まっている
    fake.open = (channel, attempt) => {
      if (channel !== "T13") throw new Error("ロックしませんでした");
      if (attempt === 1)
        return { stream: closed(NULL_PACKET), transport: "ts" };
      if (attempt === 2)
        throw new TunerUnusableError("503", "電源を入れ直してください");
      throw new Error("ロックしませんでした");
    };
    expect(start({ types: ["GR"] }).started).toBe(true);
    const state = await until((state) => state.state !== "running");
    expect(attempts.get("T13")).toBe(3);
    expect(state.scanned).toBe(state.total);
  });
});

describe("中断", () => {
  test("選局の答えを待っている間でも、すぐ中断する", async () => {
    attempts.clear();
    fake.tuners = [tuner(["GR"])];
    fake.previous = [];
    fake.open = (_channel, _attempt, signal) => unanswered(signal);
    expect(start({ types: ["GR"] }).started).toBe(true);
    await until(() => attempts.size > 0);
    expect(stop().stopped).toBe(true);
    const state = await until((state) => state.state !== "running", 2_000);
    expect(state.state).toBe("canceled");
    expect(attempts.size).toBe(1);
  });

  test("前のスキャンの後始末が終わっても、次のスキャンを中断できる", async () => {
    attempts.clear();
    collected = 0;
    fake.tuners = [tuner(["GR"])];
    fake.previous = [];
    fake.open = (channel) => {
      if (channel !== "T13") throw new Error("ロックしませんでした");
      return { stream: closed(FOUND), transport: "ts" };
    };
    // 「完了しました」のあとの局の取り込みを、次のスキャンが始まるまで待たせる
    let release = (): void => {};
    fake.hold = new Promise((_, reject) => {
      release = () => reject(new Error("控えを読めませんでした"));
    });
    expect(start({ types: ["GR"] }).started).toBe(true);
    expect((await until((state) => state.state !== "running")).state).toBe(
      "done",
    );

    fake.open = (_channel, _attempt, signal) => unanswered(signal);
    expect(start({ types: ["GR"] }).started).toBe(true);
    release();
    await until(() => collected > 0);
    await Bun.sleep(0);
    fake.hold = null;
    expect(stop().stopped).toBe(true);
    expect((await until((state) => state.state !== "running")).state).toBe(
      "canceled",
    );
  });
});

describe("保存を始めたあとの中断", () => {
  test("断って、保存を最後まで進める", async () => {
    attempts.clear();
    fake.tuners = [tuner(["GR"])];
    fake.previous = [];
    fake.open = (channel) => {
      if (channel !== "T13") throw new Error("ロックしませんでした");
      return { stream: closed(FOUND), transport: "ts" };
    };
    let release = (): void => {};
    fake.saving = new Promise((resolve) => (release = resolve));
    expect(start({ types: ["GR"] }).started).toBe(true);
    await until((state) => state.phase === "保存");
    expect(stop()).toEqual({
      stopped: false,
      message: "チャンネルを保存しているため、中断できません",
    });
    expect(scanState().phase).toBe("保存");
    release();
    fake.saving = null;
    expect((await until((state) => state.state !== "running")).state).toBe(
      "done",
    );
  });
});

describe("TS を出さない受信機", () => {
  test("TS が届かなかったチャンネルは、1 周したあとにほかの並びだけで回し直す", async () => {
    attempts.clear();
    fake.tuners = [tuner(["GR"]), tuner(["GR"])];
    fake.previous = [];
    let open = 0;
    let most = 0;
    fake.open = (channel, attempt) => {
      if (channel !== "T20" && channel !== "T21")
        throw new Error("ロックしませんでした");
      if (attempt === 1 && channel === "T20")
        throw new Error("A: 30 秒待っても TS が届きませんでした");
      if (attempt === 1)
        return { stream: closed(NULL_PACKET), transport: "ts" };
      most = Math.max(most, ++open);
      return {
        stream: new ReadableStream<Uint8Array>({
          async start(controller) {
            await Bun.sleep(50);
            open--;
            controller.close();
          },
        }),
        transport: "ts",
      };
    };
    expect(start({ types: ["GR"] }).started).toBe(true);
    const state = await until((state) => state.state !== "running");
    expect(attempts.get("T20")).toBe(2);
    expect(attempts.get("T21")).toBe(2);
    expect(attempts.get("T22")).toBe(1);
    expect(most).toBe(1);
    expect(state.scanned).toBe(state.total);
  });
});

describe("TS を出さない受信機しか無いとき", () => {
  test("並びを 1 つだけ動かして、もう一度だけ回す", async () => {
    attempts.clear();
    fake.tuners = [tuner(["GR"])];
    fake.previous = [];
    fake.open = (channel) => {
      throw new Error(
        channel === "T20"
          ? "A: ロックしましたが、TS が 1 パケットも届きません (ブリッジから先で TS が止まっています)"
          : "ロックしませんでした",
      );
    };
    expect(start({ types: ["GR"] }).started).toBe(true);
    const state = await until((state) => state.state !== "running");
    expect(attempts.get("T20")).toBe(2);
    expect(attempts.get("T21")).toBe(1);
    expect(state.scanned).toBe(state.total);
  });
});

describe("ケーブルの 4K の局 (TLV)", () => {
  test("選局できても何も来なければロックしなかったと数え、前の控えにあるチャンネルとして試し直す", async () => {
    attempts.clear();
    fake.tuners = [tuner(["CATV"])];
    // 前のスキャンで QC28 に 4K の局を見つけていた
    fake.previous = [
      {
        type: "CATV",
        channel: "QC28",
        networkId: 0x000b,
        transportStreamId: 0x0001,
        remoteControlKeyId: null,
        transport: "tlv",
        services: [
          {
            serviceId: 0x0065,
            serviceType: 0x01,
            name: "BS4K",
            partialReception: false,
          },
        ],
      },
    ];
    fake.open = (channel) => {
      if (channel !== "QC28") throw new Error("ロックしませんでした");
      return { stream: closed(new Uint8Array(0)), transport: "tlv" };
    };
    expect(start({ types: ["CATV"] }).started).toBe(true);
    const state = await until(
      (state) =>
        state.state !== "running" ||
        state.log.some((line) => line.includes("もう一度試します")),
    );
    expect(attempts.get("QC28")).toBe(1);
    expect(state.log).toContain(
      "CATV: NIT か前のスキャンにあるのにロックしなかった 1 チャンネルを、10 秒後にもう一度試します",
    );
    // 試し直しを待たずに終える。中断したスキャンは控えを書き換えない
    expect(stop().stopped).toBe(true);
    expect((await until((state) => state.state !== "running")).state).toBe(
      "canceled",
    );
  });
});

describe("ケーブルの回し直しで増えたチャンネル", () => {
  /** 1 回目の選局だけ失敗させる。TS が届かなかったと返したチャンネルは、1 周したあとすぐ回し直す */
  const silentOnce = (attempt: number) => {
    if (attempt === 1)
      throw new Error("A: 30 秒待っても TS が届きませんでした");
  };

  test("回し直しで NIT を読めて増えた搬送波を、総数と回した数の両方に数える", async () => {
    attempts.clear();
    fake.tuners = [tuner(["CATV"])];
    fake.previous = [];
    const sdt = (ts: number, sid: number) =>
      packetize(0x0011, sdtSection(ts, 0xfffe, [[sid, 0x01, "自主放送"]]));
    // QC30 の NIT に、総当たりに無い周波数 (498 MHz) の搬送波が載っている
    const entrance = Uint8Array.from([
      ...packetize(
        0x0010,
        nitSection(0xfffe, null, [
          [0x0001, 0xfffe, [[101, 0x01]], cableDeliveryDescriptor(267_000_000)],
          [0x0002, 0xfffe, [[102, 0x01]], cableDeliveryDescriptor(498_000_000)],
        ]),
      ),
      ...sdt(0x0001, 101),
    ]);
    fake.open = (channel, attempt) => {
      if (channel === "QF498000")
        return { stream: closed(sdt(0x0002, 102)), transport: "ts" };
      if (channel !== "QC30") throw new Error("ロックしませんでした");
      silentOnce(attempt);
      return { stream: closed(entrance), transport: "ts" };
    };
    expect(start({ types: ["CATV"] }).started).toBe(true);
    const state = await until((state) => state.state !== "running");
    expect(state.state).toBe("done");
    expect(attempts.get("QF498000")).toBe(1);
    expect(state.total).toBe(114);
    expect(state.scanned).toBe(114);
    expect(state.agents[0]?.scanned).toBe(114);
  });

  test("回し直しでロックした搬送波が TSMF で束ねた TS も回す", async () => {
    attempts.clear();
    fake.tuners = [tuner(["CATV"])];
    fake.previous = [];
    fake.open = (channel, attempt) => {
      if (channel === "QC30:1")
        return { stream: closed(NULL_PACKET), transport: "ts" };
      if (channel !== "QC30") throw new Error("ロックしませんでした");
      silentOnce(attempt);
      return { stream: closed(FOUND), transport: "ts", tsmfStreams: 2 };
    };
    expect(start({ types: ["CATV"] }).started).toBe(true);
    const state = await until((state) => state.state !== "running");
    expect(attempts.get("QC30")).toBe(2);
    expect(attempts.get("QC30:1")).toBe(1);
    expect(state.total).toBe(114);
    expect(state.scanned).toBe(114);
  });
});

describe("控えを置き換える種別", () => {
  test("ほかの種別が見つかっても、1 件も見つからなかった種別と、チューナーの無い種別は置き換えない", async () => {
    attempts.clear();
    // SKY は総当たりしてもロックせず、CATV は受けられるチューナーが無い
    fake.tuners = [tuner(["GR", "SKY"])];
    fake.previous = [];
    fake.open = (channel) => {
      if (channel !== "T13") throw new Error("ロックしませんでした");
      return { stream: closed(FOUND), transport: "ts" };
    };
    expect(start({ types: ["GR", "SKY", "CATV"] }).started).toBe(true);
    expect((await until((state) => state.state !== "running")).state).toBe(
      "done",
    );
    expect(attempts.get("H01")).toBe(1);
    expect(replaced).toEqual(["GR"]);
  });
});
