import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nitSection, packetize, sdtSection } from "@danything/arib/synth";
import { and, eq } from "drizzle-orm";

import type { Agent } from "./agents";
import type { AgentChannel, AgentTuner } from "./tuner";

/**
 * **エージェント 2 台のうち 1 台だけが失敗したときの、局の削除とスキャン。** エージェントの代わりに `./tuner` の
 * 控えの読み書きと選局を差し替える。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-scan-agents-"));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
config.agentUrl = "https://a:1#pair=x,https://b:2#pair=y";
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** エージェントごとの控え */
const held = new Map<number, AgentChannel[]>();
/** 控えを書き換えられないエージェント */
const broken = new Set<number>();
/** 番組表の取得が呼ばれた回数 (スキャンの後始末の最後に呼ばれる) */
let collected = 0;

function writable(agent: Agent): void {
  if (broken.has(agent.id)) throw new Error("繋がりません");
}

const actualTuner = await import("./tuner");
mock.module("./tuner", () => ({
  ...actualTuner,
  tunerSnapshot: async () => null,
  tunerList: async (agent: Agent) => ({
    tuners: [
      {
        index: 0,
        name: "tuner",
        types: ["GR"],
        disabled: false,
        rank: 0,
        device: null,
        pin: "0",
        lnb: null,
        channel: null,
        users: [],
        error: null,
        signal: null,
        agent: agent.id,
      } satisfies AgentTuner,
    ],
    detected: false,
  }),
  getChannels: async (agent: Agent) => held.get(agent.id) ?? [],
  putChannels: async (found: AgentChannel[], _: string[], agent: Agent) => {
    writable(agent);
    held.set(agent.id, found);
    return found;
  },
  deleteChannels: async (type: string, agent: Agent) => {
    writable(agent);
    const rest = (held.get(agent.id) ?? []).filter((c) => c.type !== type);
    held.set(agent.id, rest);
    return rest;
  },
  openChannel: async (
    _type: string,
    places: readonly { agent: number; channel: string }[],
  ) => {
    const place = places[0]!;
    if (place.channel !== "T13") throw new Error("ロックしませんでした");
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(FOUND);
          controller.close();
        },
      }),
      transport: "ts",
      tsmfStreams: 1,
      place,
    };
  },
}));
const actualCollect = await import("./epg-collect");
mock.module("./epg-collect", () => ({
  ...actualCollect,
  collectChanged: async () => ++collected,
}));

const { listAgents } = await import("./agents");
const { orm } = await import("./db");
const { sync } = await import("./epg");
const { removedSatellites } = await import("./satellite-lineup");
const { removeType, scanState, start } = await import("./scan");
const { agentChannels, services } = await import("./schema");

/** NIT と SDT が揃った TS。局が 1 つ見つかる */
const FOUND = Uint8Array.from([
  ...packetize(
    0x0010,
    nitSection(0x7fe0, 6, [[0x0408, 0x0004, [[1024, 0x01]]]]),
  ),
  ...packetize(0x0011, sdtSection(0x0408, 0x0004, [[1024, 0x01, "TOKYO MX1"]])),
]);

const BS: AgentChannel = {
  type: "BS",
  channel: "BS01:16400",
  networkId: 4,
  transportStreamId: 16400,
  remoteControlKeyId: null,
  services: [
    {
      serviceId: 151,
      serviceType: 1,
      name: "BSでんぱ",
      partialReception: false,
    },
  ],
};

/** 一覧に出ている局の数 */
const listed = (type: "BS" | "GR") =>
  orm()
    .select({ id: services.id })
    .from(services)
    .where(and(eq(services.type, type), eq(services.listed, true)))
    .all().length;

/** 写しにその種別があるエージェント */
const copies = (type: "BS" | "GR") =>
  orm()
    .select({ agent: agentChannels.agent_id })
    .from(agentChannels)
    .where(eq(agentChannels.type, type))
    .all()
    .map((row) => row.agent);

const [a, b] = listAgents() as [Agent, Agent];

beforeEach(() => {
  broken.clear();
  held.clear();
});

describe("局の削除", () => {
  test("1 台から消せなくても、消せたエージェントのぶんは片付け、消せなかったエージェントの名前を返す", async () => {
    // 並びの先頭が失敗しても、あとのエージェントから消す
    for (const agent of [a, b]) held.set(agent.id, [BS]);
    await sync();
    expect(copies("BS")).toEqual([a.id, b.id]);
    broken.add(a.id);

    await expect(removeType("BS")).rejects.toThrow(`${a.name}: 繋がりません`);
    expect(copies("BS")).toEqual([a.id]);
    // 消せたほうにだけ、放送の一覧から入れ直さない印を付ける
    expect(removedSatellites(a.id)).toEqual([]);
    expect(removedSatellites(b.id)).toEqual(["BS"]);
    // a で受けられるので、局は残る
    expect(listed("BS")).toBe(1);

    // 残った 1 台だけを選んで消し直す。最後の種別なので、取り込みは空の一覧を読まない
    broken.clear();
    expect((await removeType("BS", [a.id])).removed).toBe(true);
    expect(copies("BS")).toEqual([]);
    expect(listed("BS")).toBe(0);
  });
});

describe("スキャンの保存", () => {
  test("1 台の控えに書けなくても、ほかのエージェントの局を取り込み、書けなかった理由を失敗に出す", async () => {
    broken.add(a.id);
    collected = 0;
    expect(start({ types: ["GR"] }).started).toBe(true);
    const deadline = Date.now() + 10_000;
    while (collected === 0 && Date.now() < deadline) await Bun.sleep(20);

    expect(scanState().state).toBe("failed");
    expect(scanState().error).toBe(`${a.name}: 繋がりません`);
    expect(collected).toBe(1);
    expect(copies("GR")).toEqual([b.id]);
    expect(listed("GR")).toBe(1);
  });
});
