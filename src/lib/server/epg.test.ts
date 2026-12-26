import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { and, count, eq, inArray, sql } from "drizzle-orm";

import type { ChannelType, Transport } from "../types";
import { fakeAgentTls, fakeAgentUrl } from "./fake-agent";
import { trustFakeAgent } from "./fake-agent-trust";

/**
 * 局だけの取り込み。
 *
 * どの局があるかは**エージェント**の控え (チャンネルスキャンの結果) で決まり、
 * 番組表を取得するのは denpa 自身。取得するほうは 1 チャンネルに数分かかるので、
 * 局だけ先に取り込めることを確かめる。
 *
 * 環境変数ではなく設定そのものを書き換えている (`config` は読み込んだときに 1 度だけ環境変数を読むため)。
 */
const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-epg-")), "denpa.db");
// 置き場 (組んだエージェントの証明書など) も同じ一時ディレクトリに。既定の /data は CI では書けない
config.dataDir = dirname(config.dbPath);

/** 何を取りに来たか。番組表を取得していないことまで見る */
const asked: string[] = [];

function channel(serviceId: number, name: string, serviceType = 1) {
  const services: {
    serviceId: number;
    serviceType: number;
    name: string;
    partialReception?: boolean;
  }[] = [{ serviceId, serviceType, name }];
  return {
    type: "GR",
    channel: "T16",
    networkId: 32391,
    transportStreamId: 32391,
    remoteControlKeyId: 9,
    services,
  };
}

/** エージェントが返すチャンネル。テストの途中で入れ替える */
let offered: ReturnType<typeof channel>[] = [
  channel(23608, "ＴＯＫＹＯ　ＭＸ"),
  // 部分受信の印の無い控え (印を書く前のスキャン) のデータ放送。ワンセグかもしれないので取り込まない
  channel(700, "ＭＸデータ１", 192),
];

/** 立ち上がる前のエージェントのように、局の一覧を返さない間は true */
let starting = false;

const server = Bun.serve({
  port: 0,
  tls: fakeAgentTls(),
  fetch(request) {
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/denpa/channels")
      return starting
        ? new Response("starting", { status: 503 })
        : Response.json(offered);
    // 通知は繋いだまま、心拍のコメント行だけ流す (本物と同じく、繋いだ時点でヘッダが届く)
    if (path === "/denpa/events")
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    return new Response("not found", { status: 404 });
  },
});
config.agentUrl = fakeAgentUrl(server.port!);
trustFakeAgent();

const { orm } = await import("./db");
const { programs, recordings, reservations, rules, services } =
  await import("./schema");
const {
  airing,
  followOnAir,
  savePrograms,
  SERVICE_ORDER,
  SERVICE_FORGET_AFTER,
  SERVICE_TYPE_ORDER,
  serviceCounts,
  markGGuide,
  setHidden,
  shownServices,
  settle,
  readChannels,
  sync,
  syncPending,
  syncServicesOnly,
  typeRank,
  unlistType,
  unwatchableServices,
  widenServices,
} = await import("./epg");
const { subscribe } = await import("./events");
const { serviceKey } = await import("./tuner");

describe("syncServicesOnly", () => {
  test("番組表を待たずに局だけ取り込む", async () => {
    expect(syncServicesOnly(await readChannels())).toBe(1);

    const rows = orm()
      .select({ id: services.id, name: services.name, type: services.type })
      .from(services)
      .all();
    // 局名は放送のとおり (全角の英数は全角のまま)。比べるときに寄せる
    // 内部 ID は networkId * 100000 + serviceId。録画が参照しているので変えられない
    expect(rows).toEqual([
      { id: 3239123608, name: "ＴＯＫＹＯ　ＭＸ", type: "GR" },
    ]);

    // 選局していないこと。局の一覧はスキャンの結果を読むだけで手に入る
    expect(asked).toEqual(["/denpa/channels"]);
    expect(orm().select({ n: count() }).from(programs).get()).toEqual({ n: 0 });
  });

  test("何度呼んでも増えない", async () => {
    syncServicesOnly(await readChannels());
    expect(orm().select({ n: count() }).from(services).get()).toEqual({ n: 1 });
  });

  test("ラジオと、部分受信でないと控えにあるデータ放送の局を取り込む。ワンセグと、印の無いデータ放送の局は落とす", async () => {
    const before = offered;
    const ids = () =>
      orm()
        .select({ id: services.id, type: services.service_type })
        .from(services)
        .orderBy(services.id)
        .all();
    offered = [
      {
        ...channel(23608, "ＴＯＫＹＯ　ＭＸ"),
        services: [
          { serviceId: 23608, serviceType: 1, name: "ＴＯＫＹＯ　ＭＸ" },
          { serviceId: 23620, serviceType: 2, name: "ＭＸラジオ" },
          {
            serviceId: 23615,
            serviceType: 192,
            name: "ＭＸデータ",
            partialReception: false,
          },
          {
            serviceId: 24136,
            serviceType: 192,
            name: "ＭＸワンセグ",
            partialReception: true,
          },
          // スキャンし直す前の控え。ワンセグかもしれないので落とす
          { serviceId: 700, serviceType: 192, name: "ＭＸデータ１" },
          // エンジニアリング
          { serviceId: 23699, serviceType: 0xa4, name: "ＥＮＧ" },
        ],
      },
    ];
    try {
      syncServicesOnly(await readChannels());
      expect(ids()).toEqual([
        { id: 3239123608, type: 1 },
        { id: 3239123615, type: 192 },
        { id: 3239123620, type: 2 },
      ]);
    } finally {
      offered = before;
      orm().delete(services).run();
      syncServicesOnly(await readChannels());
    }
  });
});

/**
 * 局名の幅。エージェントの控えはスキャンしたときの読み方のままなので、英数を半角で
 * 読んでいた頃のスキャンなら「TOKYO MX」。放送のとおりの幅は SDT から入れる (`widenServices`)
 */
describe("局名の幅", () => {
  const name = () =>
    orm()
      .select({ name: services.name })
      .from(services)
      .where(eq(services.id, 3239123608))
      .get()?.name;

  test("SDT の幅に直す。録画の局名も一緒に", async () => {
    // 半角に寄せて取り込んでいた頃の行と、英数を半角で読んでいた頃のスキャン
    orm()
      .update(services)
      .set({ name: "TOKYO MX" })
      .where(eq(services.id, 3239123608))
      .run();
    offered = [channel(23608, "TOKYO MX")];
    syncServicesOnly(await readChannels());
    expect(name()).toBe("TOKYO MX");
    const at = Date.now();
    const recording = (id: number, service_name: string) => ({
      id,
      service_id: 3239123608,
      service_name,
      name: "番組",
      start_at: at,
      end_at: at + 1000,
      created_at: at,
      updated_at: at,
    });
    orm()
      .insert(recordings)
      .values([recording(1, "TOKYO MX"), recording(2, "昔の局名")])
      .run();

    expect(
      widenServices(
        32391,
        [{ serviceId: 23608, name: "ＴＯＫＹＯ　ＭＸ" }],
        "GR",
      ),
    ).toBe(1);
    expect(name()).toBe("ＴＯＫＹＯ　ＭＸ");
    expect(
      orm()
        .select({ id: recordings.id, service_name: recordings.service_name })
        .from(recordings)
        .all(),
    ).toEqual([
      { id: 1, service_name: "ＴＯＫＹＯ　ＭＸ" },
      // 局名が変わる前に録ったものは、その頃の名前のまま
      { id: 2, service_name: "昔の局名" },
    ]);
    orm().delete(recordings).run();
  });

  test("毎分の取り込みは幅だけ違う名前で戻さない。名前そのものが変われば入れ替える", async () => {
    syncServicesOnly(await readChannels());
    expect(name()).toBe("ＴＯＫＹＯ　ＭＸ");

    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ２")];
    syncServicesOnly(await readChannels());
    expect(name()).toBe("ＴＯＫＹＯ　ＭＸ２");
  });

  test("SDT は名前そのものを変えない (スキャンが決める)", () => {
    expect(
      widenServices(32391, [{ serviceId: 23608, name: "別の局" }], "GR"),
    ).toBe(0);
    expect(name()).toBe("ＴＯＫＹＯ　ＭＸ２");
    offered = [
      channel(23608, "ＴＯＫＹＯ　ＭＸ"),
      channel(700, "ＭＸデータ１", 192),
    ];
  });
});

/**
 * 選局できなくなった局の片付け。
 *
 * スキャンをやり直すと局は普通に入れ替わる。番組表を置いたままにすると、
 * もう選局できない局の番組が残り、検索にも引っかかり続ける。
 */
describe("消えた局の片付け", () => {
  function seed(serviceId: number): void {
    orm().delete(programs).run();
    orm().delete(reservations).run();
    const at = Date.now();
    orm()
      .insert(programs)
      .values({
        id: 1,
        service_id: serviceId,
        network_id: 32391,
        event_id: 1,
        start_at: at,
        end_at: at + 1800_000,
        name: "消える局の番組",
        updated_at: at,
      })
      .run();
    orm()
      .insert(reservations)
      .values({
        id: 1,
        program_id: 1,
        service_id: serviceId,
        name: "消える局の予約",
        start_at: at,
        end_at: at + 1800_000,
        created_at: at,
        updated_at: at,
      })
      .run();
  }

  /** いま一覧にある局 (`services.listed`) */
  function listedIds(): number[] {
    return orm()
      .select({ id: services.id })
      .from(services)
      .where(eq(services.listed, true))
      .all()
      .map((row) => row.id)
      .sort((a, b) => a - b);
  }

  /** その局を「しばらく見かけていない」「外してからしばらく経った」ことにする。時計を進める代わり */
  function unseenFor(serviceId: number, ms: number): void {
    orm()
      .update(services)
      .set({ updated_at: Date.now() - ms })
      .where(eq(services.id, serviceId))
      .run();
  }

  test("番組表は消し、まだ始めていない予約は取り消す。局の行は残す", async () => {
    syncServicesOnly(await readChannels());
    seed(3239123608);

    // 局が丸ごと入れ替わった (スキャンのやり直し)
    offered = [channel(23609, "別の局")];
    syncServicesOnly(await readChannels());
    unseenFor(3239123608, SERVICE_FORGET_AFTER + 1);
    syncServicesOnly(await readChannels());

    expect(orm().select({ n: count() }).from(programs).get()).toEqual({ n: 0 });
    expect(
      orm()
        .select({ state: reservations.state })
        .from(reservations)
        .where(eq(reservations.id, 1))
        .get(),
    ).toEqual({
      state: "canceled",
    });
    /*
     * 局の行そのものは残す。消すと、その局で録った録画や過去の予約が
     * 辿れなくなる。画面に出さない仕組みは別にある (currentServices)
     */
    expect(orm().select({ n: count() }).from(services).get()).toEqual({ n: 2 });
  });

  test("1 局も返ってこなかった回では何もしない", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    seed(3239123608);

    /*
     * エージェントは起動直後や不調で空を返すことがある。それを「全部消えた」と
     * 読むと、次の取り込みまで番組表が丸ごと消える
     */
    offered = [];
    syncServicesOnly(await readChannels());

    expect(orm().select({ n: count() }).from(programs).get()).toEqual({ n: 1 });
    expect(
      orm()
        .select({ state: reservations.state })
        .from(reservations)
        .where(eq(reservations.id, 1))
        .get(),
    ).toEqual({
      state: "scheduled",
    });
  });

  /*
   * エージェントからは空だけでなく*欠けた*一覧も返る。
   * そちらは「1 局も返ってこなかった」の条件に掛からないので、すぐ片付けると、まだ現役の局の
   * 予約がまとめて取り消される (実機で 44 件)。
   * 一覧は 1 分ごとに取り直しているので、1 回ぐらい欠けても待てばいい
   */
  test("1 回見かけなかっただけでは片付けない", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ"), channel(23609, "別の局")];
    syncServicesOnly(await readChannels());
    seed(3239123608);

    // 一覧が欠けた回
    offered = [channel(23609, "別の局")];
    syncServicesOnly(await readChannels());

    expect(orm().select({ n: count() }).from(programs).get()).toEqual({ n: 1 });
    expect(
      orm()
        .select({ state: reservations.state })
        .from(reservations)
        .where(eq(reservations.id, 1))
        .get(),
    ).toEqual({
      state: "scheduled",
    });
  });

  // 最後に見かけた時刻から数えると、止まっていた時間まで「見かけなかった時間」に入る
  test("エージェントが長く止まったあと、最初の一覧に入っていなくてもすぐには片付けない", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ"), channel(23609, "別の局")];
    syncServicesOnly(await readChannels());
    seed(3239123608);
    unseenFor(3239123608, SERVICE_FORGET_AFTER + 1);

    offered = [channel(23609, "別の局")];
    syncServicesOnly(await readChannels());

    expect(orm().select({ n: count() }).from(programs).get()).toEqual({ n: 1 });
    expect(
      orm()
        .select({ state: reservations.state })
        .from(reservations)
        .where(eq(reservations.id, 1))
        .get(),
    ).toEqual({ state: "scheduled" });
  });

  test("見かけなかった局は、すぐに一覧から外す (片付けるのは待つ)", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ"), channel(23609, "別の局")];
    syncServicesOnly(await readChannels());
    offered = [channel(23609, "別の局")];
    syncServicesOnly(await readChannels());
    expect(listedIds()).toEqual([3239123609]);
    // 1 局も返ってこなかった回は、一覧をそのままにする
    offered = [];
    syncServicesOnly(await readChannels());
    expect(listedIds()).toEqual([3239123609]);
  });

  /*
   * 最後の 1 種別を消すとエージェントの一覧が空になり、取り込みは何もしない。
   * 「いちばん新しい取り込みの時刻」で決めると、消した局が「いまの局」のまま残る
   */
  test("種別を消すと、最後の 1 種別でもその場で一覧から外し、番組表と予約を片付ける", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    seed(3239123608);

    expect(unlistType("GR")).toBe(1);
    offered = [];
    syncServicesOnly(await readChannels());

    expect(listedIds()).toEqual([]);
    expect(orm().select({ n: count() }).from(programs).get()).toEqual({ n: 0 });
    // 局の行は残す (録画を辿るため)。スキャンし直せば戻る
    expect(
      orm().select({ n: count() }).from(services).get()!.n,
    ).toBeGreaterThan(0);
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    expect(listedIds()).toEqual([3239123608]);
  });

  /*
   * 本チャンネルだけ隠すと、残ったサブがいちばん若い局になって本チャンネル扱いになり、ずっと並ぶ。
   * 隠すのは取り込みが書かない列なので、スキャンし直しても隠したまま
   */
  test("局を隠すと同じ放送局のサブチャンネルも隠し、取り込み直しても隠したまま。戻すと揃って戻る", async () => {
    orm().delete(programs).run();
    orm().delete(reservations).run();
    // ほかの局 (`channel` は TS 32391) と別の TS
    const station = {
      ...channel(1072, "テレ東1"),
      channel: "T23",
      transportStreamId: 32_736,
    };
    station.services.push({ serviceId: 1073, serviceType: 1, name: "テレ東2" });
    // 同じ TS のデータ放送の局は束ねない (別の局として隠す・戻す)
    station.services.push({
      serviceId: 1076,
      serviceType: 192,
      name: "テレ東データ",
      partialReception: false,
    });
    offered = [station, channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    const hiddenIds = () =>
      orm()
        .select({ id: services.id })
        .from(services)
        .where(eq(services.hidden, true))
        .all()
        .map((row) => row.id)
        .sort();

    expect((await setHidden(3239101072, true)).sort()).toEqual([
      3239101072, 3239101073,
    ]);
    expect(hiddenIds()).toEqual([3239101072, 3239101073]);
    // タブの数からは外し、局が無いときの案内の数には入れる
    expect(serviceCounts()).toEqual({ GR: 2 });
    expect(serviceCounts(true)).toEqual({ GR: 4 });

    syncServicesOnly(await readChannels());
    expect(hiddenIds()).toEqual([3239101072, 3239101073]);

    expect((await setHidden(3239101072, false)).sort()).toEqual([
      3239101072, 3239101073,
    ]);
    expect(hiddenIds()).toEqual([]);
    // 一覧に無い局は書き換えない
    expect(await setHidden(1, true)).toEqual([]);
    // あとのテストは局の行を 1 つだけと見ているものがあるので、足した局を消しておく
    orm()
      .delete(services)
      .where(sql`${services.id} IN (3239101072, 3239101073, 3239101076)`)
      .run();
  });

  /*
   * 局が一覧から外れて予約が取り消されたあと、局が戻ると番組表も同じ番組 (同じ program_id) で戻る。
   * 取り消しの行が残っていると、ルールは同じ番組に予約を立てられず (`INSERT OR IGNORE`)、
   * 番組表に出ているのに録らなかった (本番で 27 件)
   */
  test("局が戻ると、システムが取り消した予約を戻す。人の取り消しと録り始めたものは戻さない", async () => {
    const MX = 3239123608;
    const OTHER = 3239123609;
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ"), channel(23609, "別の局")];
    syncServicesOnly(await readChannels());
    orm().delete(reservations).run();
    orm().delete(programs).run();
    orm().delete(rules).run();
    const at = Date.now();
    const start = at + 3 * 3600_000;
    orm()
      .insert(rules)
      .values({
        id: 1,
        name: "戻る番組",
        keyword: "戻る番組",
        priority: 3,
        created_at: at,
      })
      .run();
    const lineup = [
      { id: 1, service_id: MX, name: "戻る番組 #1" },
      { id: 2, service_id: MX, name: "手動の番組" },
      { id: 3, service_id: MX, name: "人が取り消した番組" },
      { id: 4, service_id: MX, name: "列を足す前に取り消した番組" },
      { id: 5, service_id: MX, name: "録り始めた番組" },
      { id: 6, service_id: OTHER, name: "戻らない局の番組" },
    ].map((row) => ({
      ...row,
      network_id: 32391,
      event_id: row.id,
      start_at: start,
      end_at: start + 1800_000,
      updated_at: at,
    }));
    orm().insert(programs).values(lineup).run();
    const reservation = (
      id: number,
      fields: Partial<typeof reservations.$inferInsert>,
    ) => ({
      id,
      program_id: id,
      service_id: lineup[id - 1]!.service_id,
      name: lineup[id - 1]!.name,
      start_at: start,
      end_at: start + 1800_000,
      created_at: at,
      updated_at: at,
      ...fields,
    });
    orm()
      .insert(reservations)
      .values([
        // ルールの予約。取り消されている間にルールの優先度を上げた
        reservation(1, { rule_id: 1, priority: 1 }),
        reservation(2, { manual: true, priority: 2 }),
        reservation(3, {
          manual: true,
          state: "canceled",
          canceled_by: "user",
        }),
        reservation(4, { manual: true, state: "canceled" }),
        reservation(5, { manual: true, started_at: at }),
        reservation(6, { manual: true }),
      ])
      .run();
    const states = () =>
      orm()
        .select({
          id: reservations.id,
          state: reservations.state,
          canceled_by: reservations.canceled_by,
        })
        .from(reservations)
        .orderBy(reservations.id)
        .all();

    // 2 局とも一覧から外れ、しばらくして片付く (システムの取り消し)
    offered = [channel(23699, "ほかの局")];
    syncServicesOnly(await readChannels());
    unseenFor(MX, SERVICE_FORGET_AFTER + 1);
    unseenFor(OTHER, SERVICE_FORGET_AFTER + 1);
    syncServicesOnly(await readChannels());
    expect(states()).toEqual([
      { id: 1, state: "canceled", canceled_by: "system" },
      { id: 2, state: "canceled", canceled_by: "system" },
      { id: 3, state: "canceled", canceled_by: "user" },
      { id: 4, state: "canceled", canceled_by: null },
      { id: 5, state: "scheduled", canceled_by: null },
      { id: 6, state: "canceled", canceled_by: "system" },
    ]);

    // MX だけ戻る。番組表が戻るまでは戻さない
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    expect(settle().restored).toBe(0);
    // 番組表も同じ番組で戻る。録り始めた予約は、システムの取り消しが付いていても戻さない
    orm().insert(programs).values(lineup).run();
    orm()
      .update(reservations)
      .set({ state: "canceled", canceled_by: "system" })
      .where(eq(reservations.id, 5))
      .run();
    expect(settle().restored).toBe(2);
    expect(states()).toEqual([
      { id: 1, state: "scheduled", canceled_by: null },
      { id: 2, state: "scheduled", canceled_by: null },
      { id: 3, state: "canceled", canceled_by: "user" },
      { id: 4, state: "canceled", canceled_by: null },
      { id: 5, state: "canceled", canceled_by: "system" },
      // 局が一覧に戻っていない
      { id: 6, state: "canceled", canceled_by: "system" },
    ]);
    // 戻したルールの予約は、当て直しがいまのルールの優先度に合わせる
    expect(
      orm()
        .select({
          rule_id: reservations.rule_id,
          priority: reservations.priority,
        })
        .from(reservations)
        .where(eq(reservations.id, 1))
        .get(),
    ).toEqual({ rule_id: 1, priority: 3 });
    orm().delete(rules).run();
    orm().delete(reservations).run();
  });
});

/**
 * 番組の取り込み。
 *
 * 番組表は「基本」(タイトル) と「詳細」(番組内容) の 2 つの表に分かれて放送されていて、
 * 読むほうも分けて届く ([packages/arib/src/eit.ts](../../../packages/arib/src/eit.ts) の EpgReader.merge)。
 * 片方しか読めなかった回に、もう片方を消させない。
 */
describe("savePrograms", () => {
  function event(overrides: Record<string, unknown> = {}) {
    return {
      serviceId: 23608,
      transportStreamId: 32391,
      originalNetworkId: 32391,
      eventId: 7,
      startAt: Date.now(),
      duration: 1800_000,
      isFree: true,
      runningStatus: 0,
      name: "テスト番組",
      description: "これは説明です",
      extended: {},
      genres: [],
      audios: [],
      video: null,
      copyNever: false,
      ...overrides,
    } as Parameters<typeof savePrograms>[0][number];
  }

  /*
   * コピー禁止の印 (docs/data.md「コピー禁止の番組」)。詳細の表は記述子を載せないので
   * 「言っていない」(null) で来る。そこで外さない
   */
  test("コピー禁止の印を持つ。言っていない回 (null) では前のまま", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();
    const copyNever = () =>
      orm().select({ copy_never: programs.copy_never }).from(programs).get()
        ?.copy_never;

    savePrograms([event({ copyNever: null })], { type: "GR" });
    expect(copyNever()).toBe(false);
    savePrograms([event({ copyNever: true })], { type: "GR" });
    expect(copyNever()).toBe(true);
    savePrograms([event({ copyNever: null })], { type: "GR" });
    expect(copyNever()).toBe(true);
    savePrograms([event({ copyNever: false })], { type: "GR" });
    expect(copyNever()).toBe(false);
  });

  /* シリーズ (docs/data.md「シリーズ」)。詳細の表は記述子を載せないので、項目ごと無い回では前のまま */
  test("シリーズを持つ。言っていない回では前のまま、載せずに来たら外す", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();
    const series = () =>
      orm()
        .select({
          id: programs.series_id,
          repeat: programs.series_repeat,
          episode: programs.series_episode,
          last: programs.series_last_episode,
          name: programs.series_name,
        })
        .from(programs)
        .get();
    const told = {
      seriesId: 0x1234,
      repeatLabel: 1,
      programPattern: 2,
      episode: 12,
      lastEpisode: 12,
      name: "連続ドラマ",
    };

    savePrograms([event()], { type: "GR" });
    expect(series()).toEqual({
      id: null,
      repeat: null,
      episode: null,
      last: null,
      name: null,
    });
    savePrograms([event({ series: told })], { type: "GR" });
    expect(series()).toEqual({
      id: 0x1234,
      repeat: 1,
      episode: 12,
      last: 12,
      name: "連続ドラマ",
    });
    // 詳細の表から (項目ごと無い)
    savePrograms([event({ name: "" })], { type: "GR" });
    expect(series()?.episode).toBe(12);
    // 話数を言わないシリーズ
    savePrograms(
      [event({ series: { ...told, episode: null, lastEpisode: null } })],
      { type: "GR" },
    );
    expect(series()).toMatchObject({ id: 0x1234, episode: null, last: null });
    // 基本の表が載せずに来た
    savePrograms([event({ series: null })], { type: "GR" });
    expect(series()?.id).toBeNull();
  });

  test("タイトルの無い回で、入っているタイトルを消さない", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();

    savePrograms([event()], { type: "GR" });
    // 詳細だけ読めた回。タイトルも説明も空で来る
    savePrograms(
      [
        event({
          name: "",
          description: "",
          extended: { 番組内容: "あらすじ" },
        }),
      ],
      { type: "GR" },
    );

    expect(
      orm()
        .select({
          name: programs.name,
          description: programs.description,
          extended: programs.extended,
        })
        .from(programs)
        .all(),
    ).toEqual([
      {
        name: "テスト番組",
        description: "これは説明です",
        extended: { 番組内容: "あらすじ" },
      },
    ]);
  });

  // 文を使い回すようにしたとき (drizzle の placeholder)、null が文字の "null" になりかけた
  test("空の JSON 列は NULL のまま、中身があれば JSON の文字で入る", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();

    savePrograms(
      [
        event({ eventId: 1 }),
        event({
          eventId: 2,
          startAt: Date.now() + 3600_000,
          isFree: false,
          extended: { 番組内容: "あらすじ" },
          genres: [{ lv1: 7, lv2: 0 }],
          audios: [{ componentType: 3, langs: ["jpn"], text: "解説" }],
          video: { type: "mpeg2", resolution: "1080i" },
        }),
      ],
      { type: "GR" },
    );

    const raw = orm().all<Record<string, unknown>>(
      sql`SELECT event_id, typeof(extended) AS kind, extended, genres, genre_detail, audios, audio_type, is_free, video_type, video_resolution FROM programs ORDER BY event_id`,
    );
    expect(raw).toEqual([
      {
        event_id: 1,
        kind: "null",
        extended: null,
        genres: null,
        genre_detail: null,
        audios: null,
        audio_type: null,
        is_free: 1,
        video_type: null,
        video_resolution: null,
      },
      {
        event_id: 2,
        kind: "text",
        extended: '{"番組内容":"あらすじ"}',
        genres: "[7]",
        genre_detail: '[{"lv1":7,"lv2":0}]',
        audios: '[{"componentType":3,"langs":["jpn"],"text":"解説"}]',
        audio_type: 3,
        is_free: 0,
        video_type: "mpeg2",
        video_resolution: "1080i",
      },
    ]);
  });

  /*
   * **予約の追従。** 番組表が書き換わったぶんを、まだ始めていない予約に写す。
   * 時刻だけでなく名前も (「[新]」が付く、サブタイトルが入る)。録り始めた予約は動かさない
   */
  test("番組表が動いたら、まだ始めていない予約だけ追従する", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();
    orm().delete(reservations).run();

    const base = Date.now() + 3 * 3600_000;
    savePrograms(
      [
        event({ eventId: 1, startAt: base, duration: 1800_000 }),
        event({
          eventId: 2,
          name: "録画中の番組",
          startAt: base + 3600_000,
          duration: 1800_000,
        }),
      ],
      { type: "GR" },
    );
    const [waiting, started] = orm()
      .select({ id: programs.id })
      .from(programs)
      .orderBy(programs.event_id)
      .all();
    if (waiting === undefined || started === undefined)
      throw new Error("番組が入っていない");
    // 予約は古い時刻と名前のまま
    // 手で入れた予約 (ルールに紐付かないものは、当て直しで引っ込められないように manual)
    const stale = {
      service_id: 3239123608,
      name: "古い名前",
      manual: true,
      created_at: base,
      updated_at: base,
    };
    orm()
      .insert(reservations)
      .values([
        {
          id: 1,
          program_id: waiting.id,
          start_at: base - 60_000,
          end_at: base + 1800_000,
          ...stale,
        },
        // 録り始めている
        {
          id: 2,
          program_id: started.id,
          start_at: base + 3600_000 - 60_000,
          end_at: base + 5400_000,
          started_at: base,
          ...stale,
        },
      ])
      .run();

    expect(settle().retimed).toBe(1);
    expect(
      orm()
        .select({
          id: reservations.id,
          name: reservations.name,
          start_at: reservations.start_at,
        })
        .from(reservations)
        .orderBy(reservations.id)
        .all(),
    ).toEqual([
      { id: 1, name: "テスト番組", start_at: base },
      { id: 2, name: "古い名前", start_at: base + 3600_000 - 60_000 },
    ]);
    // 二度目は何も動かない
    expect(settle().retimed).toBe(0);
  });

  test("タイトルだけ読めた回で、入っている番組内容を消さない", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();

    savePrograms(
      [
        event({
          name: "",
          description: "",
          extended: { 番組内容: "あらすじ" },
        }),
      ],
      { type: "GR" },
    );
    savePrograms([event()], { type: "GR" });

    expect(
      orm()
        .select({ name: programs.name, extended: programs.extended })
        .from(programs)
        .all(),
    ).toEqual([{ name: "テスト番組", extended: { 番組内容: "あらすじ" } }]);
  });

  test("タイトルの書き換えはこれまでどおり通る", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();

    savePrograms([event()], { type: "GR" });
    savePrograms([event({ name: "[新]テスト番組" })], { type: "GR" });

    expect(orm().select({ name: programs.name }).from(programs).all()).toEqual([
      { name: "[新]テスト番組" },
    ]);
  });

  test("延長で重なった番組は消える (あとから来たほうが勝つ)", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();

    const base = Date.now();
    // 野球 10:15〜11:05 と、その後の 2 本
    savePrograms(
      [
        event({
          eventId: 1,
          name: "野球",
          startAt: base,
          duration: 50 * 60_000,
        }),
        event({
          eventId: 2,
          name: "きょうの料理",
          startAt: base + 50 * 60_000,
          duration: 25 * 60_000,
        }),
        event({
          eventId: 3,
          name: "うまいッ!",
          startAt: base + 75 * 60_000,
          duration: 24 * 60_000,
        }),
      ],
      { type: "GR" },
    );

    // 野球が 11:54 まで延長 (EIT[p/f])。潰された 2 本は局の送り直しまで書き換わらない
    savePrograms(
      [
        event({
          eventId: 1,
          name: "野球",
          startAt: base,
          duration: 99 * 60_000,
        }),
      ],
      { type: "GR" },
    );

    expect(
      orm()
        .select({ name: programs.name })
        .from(programs)
        .orderBy(programs.start_at)
        .all(),
    ).toEqual([{ name: "野球" }]);
  });

  test("隣り合っているだけ (境界が同じ) の番組は消えない", async () => {
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
    orm().delete(programs).run();

    const base = Date.now();
    savePrograms(
      [
        event({
          eventId: 1,
          name: "前の番組",
          startAt: base,
          duration: 30 * 60_000,
        }),
        event({
          eventId: 2,
          name: "次の番組",
          startAt: base + 30 * 60_000,
          duration: 30 * 60_000,
        }),
      ],
      { type: "GR" },
    );
    // 同じものをもう一度読んでも (カルーセルは回り続ける) 隣は消えない
    savePrograms(
      [
        event({
          eventId: 1,
          name: "前の番組",
          startAt: base,
          duration: 30 * 60_000,
        }),
      ],
      { type: "GR" },
    );

    expect(
      orm()
        .select({ name: programs.name })
        .from(programs)
        .orderBy(programs.start_at)
        .all(),
    ).toEqual([{ name: "前の番組" }, { name: "次の番組" }]);
  });

  /**
   * **ライブで観ている局の「いま・次」(EIT[p/f]) を写す** (`server/live.ts`)。
   * 番組表と違うときだけ書き、画面に読み直させる (`programs` の通知)
   */
  describe("followOnAir", () => {
    /** 写して、書いたかと届いた通知 (`programs`) の数を返す */
    function follow(events: ReturnType<typeof event>[]): {
      wrote: boolean;
      told: number;
    } {
      let told = 0;
      const unsubscribe = subscribe((name) => {
        if (name === "programs") told++;
      });
      try {
        return { wrote: followOnAir(events, "GR"), told };
      } finally {
        unsubscribe();
      }
    }

    async function fresh(): Promise<number> {
      offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
      syncServicesOnly(await readChannels());
      orm().delete(programs).run();
      return Date.now();
    }

    test("番組表と同じなら書かず、知らせない", async () => {
      const base = await fresh();
      savePrograms(
        [
          event({
            eventId: 1,
            name: "前の番組",
            startAt: base,
            duration: 30 * 60_000,
          }),
        ],
        { type: "GR" },
      );
      const same = event({
        eventId: 1,
        name: "前の番組",
        startAt: base,
        duration: 30 * 60_000,
      });
      expect(follow([same])).toEqual({ wrote: false, told: 0 });
    });

    test("延びたら書き直して知らせる。重なった後ろの番組は消える", async () => {
      const base = await fresh();
      savePrograms(
        [
          event({
            eventId: 1,
            name: "野球",
            startAt: base,
            duration: 30 * 60_000,
          }),
          event({
            eventId: 2,
            name: "ニュース",
            startAt: base + 30 * 60_000,
            duration: 30 * 60_000,
          }),
        ],
        { type: "GR" },
      );
      const extended = event({
        eventId: 1,
        name: "野球",
        startAt: base,
        duration: 45 * 60_000,
      });
      expect(follow([extended])).toEqual({ wrote: true, told: 1 });
      const rows = orm()
        .select({ name: programs.name, end_at: programs.end_at })
        .from(programs)
        .all();
      expect(rows).toEqual([{ name: "野球", end_at: base + 45 * 60_000 }]);
    });

    test("番組表に無い番組 (差し替え) は書いて知らせる", async () => {
      const base = await fresh();
      const special = event({
        eventId: 9,
        name: "臨時ニュース",
        startAt: base,
        duration: 10 * 60_000,
      });
      expect(follow([special])).toEqual({ wrote: true, told: 1 });
      const rows = orm().select({ name: programs.name }).from(programs).all();
      expect(rows).toEqual([{ name: "臨時ニュース" }]);
    });

    test("p/f を写しても、番組表を取得した時刻 (epg_at) は進めない", async () => {
      const base = await fresh();
      orm().update(services).set({ epg_at: null }).run();
      const epgAt = () =>
        orm().select({ at: services.epg_at }).from(services).get()?.at;
      follow([
        event({ eventId: 9, name: "臨時", startAt: base, duration: 60_000 }),
      ]);
      expect(epgAt()).toBeNull();
      savePrograms(
        [event({ eventId: 1, name: "番組", startAt: base, duration: 60_000 })],
        { type: "GR" },
      );
      expect(epgAt()).toBeNumber();
    });

    test("時刻が未定の番組と、局の表に無い局の番組は写さない", async () => {
      await fresh();
      const undecided = event({ eventId: 3, duration: null });
      const stranger = event({ eventId: 4, serviceId: 99 });
      expect(follow([undecided, stranger])).toEqual({ wrote: false, told: 0 });
      expect(orm().select({ count: count() }).from(programs).get()?.count).toBe(
        0,
      );
    });
  });
});

/**
 * 番組表とライブに出す局。本チャンネルは番組が無くても出し、外すのは次の 2 つ。
 *
 * - 終わったチャンネル (BS103 は 2024 年 3 月で放送終了。SDT に枠だけ残り、局名は「-」)
 * - 本チャンネルと同じ番組を流しているサブチャンネル (NHK総合2 は、マルチ編成でない間ずっと名前が無い)
 */
describe("番組表に出す局", () => {
  // 別々の放送局 (TS が違う)。サブチャンネルは下で別に作る
  const service = (
    id: number,
    channel = `T${id}`,
    type = "GR",
    name = `局${id}`,
  ) => ({
    id,
    name,
    service_id: 1024 + id,
    network_id: 0x7fe0,
    transport_stream_id: [...channel].reduce(
      (h, c) => (h * 31 + c.charCodeAt(0)) % 65_521,
      0,
    ),
    type,
    service_type: 1,
  });
  const program = (serviceId: number, name: string, start = 0, end = 1) => ({
    service_id: serviceId,
    name,
    start_at: start,
    end_at: end,
  });

  test("番組が無くても本チャンネルは出す", () => {
    // スキャンしたばかりのケーブルの局のように、番組表がまだ無い局
    const services = [service(1), service(2)];

    expect(airing(services, [program(1, "ニュース")]).map((s) => s.id)).toEqual(
      [1, 2],
    );
    expect(airing(services, []).map((s) => s.id)).toEqual([1, 2]);
  });

  test("局名が「-」の終わったチャンネルは出さない", () => {
    const services = [
      service(1),
      service(2, "T2", "GR", "-"),
      service(3, "T3", "GR", " "),
      service(4, "T4", "GR", "－"),
    ];

    expect(airing(services, []).map((s) => s.id)).toEqual([1]);
  });

  test("番組の無いサブチャンネルと、名前の無い番組だけのサブチャンネルは出さない", () => {
    // 1 が本チャンネル、2・3 はサブ (同じ TS)。どちらも本チャンネルと同じ番組を流している
    const services = [service(1, "T9"), service(2, "T9"), service(3, "T9")];
    const programs = [program(1, "ニュース"), program(3, ""), program(3, "")];

    expect(airing(services, programs).map((s) => s.id)).toEqual([1]);
  });

  test("分割放送をしているサブチャンネルは出す", () => {
    // マルチ編成の日だけサブチャンネルにも本チャンネルと違う名前が付く
    const services = [service(1, "T9"), service(2, "T9")];
    const programs = [
      program(1, "ニュース"),
      program(2, ""),
      program(2, "大相撲"),
    ];

    expect(airing(services, programs).map((s) => s.id)).toEqual([1, 2]);
  });

  test("本チャンネルと同じ名前の番組を流しているサブチャンネルは出さない", () => {
    // 1 が本チャンネル、2・3 はサブ (同じ TS)。番組表の `splitOf` と同じ決め方
    const services = [service(1, "T9"), service(2, "T9"), service(3, "T9")];
    const programs = [
      program(1, "ニュース", 0, 10),
      program(2, "ニュース", 5, 15),
      program(3, "野球", 0, 10),
    ];

    expect(airing(services, programs).map((s) => s.id)).toEqual([1, 3]);
  });

  test("BS も同じ TS のサブは同じ番組を流している間は出さない。TS が別なら同じ会社でも出す", () => {
    const bs = (sid: number, channel: string) => ({
      id: sid,
      name: `BS${sid}`,
      service_id: sid,
      network_id: 4,
      transport_stream_id: [...channel].reduce(
        (h, c) => (h * 31 + c.charCodeAt(0)) % 65_521,
        0,
      ),
      type: "BS",
      service_type: 1,
    });
    const services = [
      // BS朝日1〜3
      bs(151, "BS01_3"),
      bs(152, "BS01_3"),
      bs(153, "BS01_3"),
      // NHK BS。103 は番組の来ない枠 (局名「-」)
      bs(101, "BS15_0"),
      bs(103, "BS15_0"),
      // WOWOW プライム・ライブ・シネマ。TS が別々
      bs(191, "BS03_3"),
      bs(192, "BS05_3"),
      bs(193, "BS05_1"),
      // J SPORTS 1・2
      bs(242, "BS19_1"),
      bs(243, "BS19_2"),
    ];
    const programs = [
      program(151, "ニュース", 0, 10),
      program(152, "ニュース", 0, 10),
      program(153, "野球", 0, 10),
      program(101, "ニュース", 0, 10),
      program(191, "映画", 0, 10),
      program(192, "ライブ", 0, 10),
      program(193, "映画", 0, 10),
      program(242, "サッカー", 0, 10),
      program(243, "サッカー", 0, 10),
    ];

    expect(airing(services, programs).map((s) => s.id)).toEqual([
      151, 153, 101, 191, 192, 193, 242, 243,
    ]);
  });

  test("CS は同じ TS でも束ねない", () => {
    const services = [service(1, "CS2", "CS"), service(2, "CS2", "CS")];
    const programs = [program(1, "ニュース"), program(2, "ニュース")];

    expect(airing(services, programs).map((s) => s.id)).toEqual([1, 2]);
  });

  test("映像の無い局 (ラジオ・データ放送) は、テレビの局と同じ TS でも束ねない", () => {
    // データ放送の局 (0) はテレビの局 (1) よりサービス ID が若い。束ねるとテレビの局がサブチャンネルになって消える
    const data = { ...service(0, "T9"), service_type: 0xc0 };
    const radio = { ...service(2, "T9"), service_type: 2 };
    const services = [data, service(1, "T9"), radio];
    const programs = [program(1, "ニュース"), program(2, "ニュース")];

    expect(airing(services, programs).map((s) => s.id)).toEqual([0, 1, 2]);
  });
});

/**
 * 局の並び。**テレビと同じ順にする。**
 *
 * リモコン番号を持つのは地上波だけで、BS と CS はサービス ID がそのまま
 * テレビの 3 桁番号にあたる。物理チャンネル順ではテレビと食い違う。
 */
describe("SERVICE_ORDER", () => {
  function put(
    id: number,
    serviceId: number,
    type: "GR" | "BS" | "CS" | "CATV" | "SKY",
    _channel: string,
    key: number | null,
    name: string,
    /** 取り込みが決める値 (`syncServices`)。ここでは SKY だけを復号できないものにする */
    decodable = type !== "SKY",
    /** 番組表を読めるか (`syncServices`)。復号できる局はいつも読める */
    epgReadable = decodable,
  ) {
    orm()
      .insert(services)
      .values({
        id,
        service_id: serviceId,
        network_id: 4,
        name,
        type,
        service_type: 1,
        remote_control_key: key,
        decodable,
        epg_readable: epgReadable,
        updated_at: 1,
      })
      .run();
  }

  const ordered = (order: string) =>
    orm()
      .select({ name: services.name })
      .from(services)
      .orderBy(sql.raw(order))
      .all()
      .map((row) => row.name);

  test("BS は物理チャンネルではなく 3 桁番号の順に並ぶ", () => {
    orm().delete(services).run();
    // 実機の並び。BS-TBS (161) は BS朝日 (151) より前の中継に入っている
    put(400161, 161, "BS", "BS01_1", null, "BS-TBS");
    put(400151, 151, "BS", "BS01_3", null, "BS朝日1");
    put(400191, 191, "BS", "BS03_3", null, "WOWOWプライム");

    expect(ordered(SERVICE_ORDER)).toEqual([
      "BS朝日1",
      "BS-TBS",
      "WOWOWプライム",
    ]);
  });

  test("地上波はリモコン番号順。同じ番号ならサービス ID 順", () => {
    orm().delete(services).run();
    put(3273601025, 1025, "GR", "T27", 1, "NHK総合2");
    put(3273601024, 1024, "GR", "T27", 1, "NHK総合1");
    put(3239123608, 23608, "GR", "T16", 9, "TOKYO MX1");

    expect(ordered(SERVICE_ORDER)).toEqual([
      "NHK総合1",
      "NHK総合2",
      "TOKYO MX1",
    ]);
  });

  test("地上波 → BS → CS → ケーブル → スカパー！プレミアムの順。テレビの切り替えもこの順", () => {
    orm().delete(services).run();
    put(1000600, 600, "SKY", "H40", null, "プレミアム");
    put(6553900101, 101, "CATV", "QC30", null, "ケーブル1");
    put(400151, 151, "BS", "BS01_3", null, "BS朝日1");
    put(600292, 292, "CS", "CS04", null, "時代劇専門ch");
    put(3239123608, 23608, "GR", "T16", 9, "TOKYO MX1");

    expect(ordered(`${SERVICE_TYPE_ORDER}, ${SERVICE_ORDER}`)).toEqual([
      "TOKYO MX1",
      "BS朝日1",
      "時代劇専門ch",
      "ケーブル1",
      "プレミアム",
    ]);
    // JS で並べるときも同じ順
    expect(
      ["SKY", "CATV", "CS", "GR", "BS"].sort(
        (a, b) => typeRank(a) - typeRank(b),
      ),
    ).toEqual(["GR", "BS", "CS", "CATV", "SKY"]);
  });

  test("番組表のタブと局が無いときの案内に使う数には、番組表を読めない局を入れない", () => {
    orm().delete(services).run();
    put(1000600, 600, "SKY", "H40", null, "プレミアム");
    // B-CAS 以外の方式でスクランブルされた CATV の局。番組表もスクランブルされている
    put(6553900102, 102, "CATV", "QC31", null, "ケーブル2", false);
    expect(serviceCounts()).toEqual({});
    put(400151, 151, "BS", "BS01_3", null, "BS朝日1");
    put(6553900101, 101, "CATV", "QC30", null, "ケーブル1");
    expect(serviceCounts()).toEqual({ BS: 1, CATV: 1 });
    // 復号できなくても、番組表を読める局は数える (番組表に「観られません」で出る)
    put(1000601, 601, "SKY", "H41", null, "プレミアム2", false, true);
    put(6554700161, 161, "CATV", "QC26", null, "ＢＳでんぱ　４Ｋ", false, true);
    expect(serviceCounts()).toEqual({ BS: 1, CATV: 2, SKY: 1 });
  });
});

/**
 * ケーブルの局。BS の再送信はアンテナの BS と同じ original_network_id と service_id を持つ (`tuner.serviceKey`)
 */
describe("ケーブルの局", () => {
  const BS_ASAHI = 400151;
  const CABLE_ASAHI = (0x10000 + 4) * 100000 + 151;
  const CABLE_PAY = (0x10000 + 4) * 100000 + 152;
  const CABLE_4K = (0x10000 + 0x000b) * 100000 + 161;

  function event(serviceId: number, eventId: number) {
    return {
      serviceId,
      transportStreamId: 16400,
      originalNetworkId: 4,
      eventId,
      startAt: Date.now() + 3600_000,
      duration: 1800_000,
      isFree: true,
      runningStatus: 0,
      name: `番組 ${eventId}`,
      description: "",
      extended: {},
      genres: [],
      audios: [],
      video: null,
      copyNever: false,
    } as Parameters<typeof savePrograms>[0][number];
  }

  test("取り込みのたびに復号できるか・番組表を読めるか・伝送の形式を決め、CATV の局はアンテナの局と別の ID で入れる", async () => {
    orm().delete(programs).run();
    orm().delete(services).run();
    offered = [
      {
        type: "BS",
        channel: "BS01:16400",
        networkId: 4,
        transportStreamId: 16400,
        remoteControlKeyId: null,
        services: [{ serviceId: 151, serviceType: 1, name: "BS朝日1" }],
      },
      {
        type: "CATV",
        channel: "QC30",
        networkId: 4,
        transportStreamId: 16400,
        remoteControlKeyId: null,
        services: [
          {
            serviceId: 151,
            serviceType: 1,
            name: "BS朝日1",
            caSystemIds: [0x0005],
          },
          // B-CAS 以外の方式でスクランブルされた局。スキャンで番組表もスクランブルされていると分かった
          {
            serviceId: 152,
            serviceType: 1,
            name: "有料の局",
            caSystemIds: [0x000a],
            epgReadable: false,
          },
        ],
      },
      // 4K の局 (TLV)。0x0005 は B-CAS と同じ値でも ACAS が要るので復号できない。スクランブルしていない局は復号できる。
      // どちらも番組表 (MH-EIT) は読める
      {
        type: "CATV",
        channel: "QC26",
        networkId: 0x000b,
        transportStreamId: 0xb111,
        remoteControlKeyId: null,
        transport: "tlv",
        services: [
          {
            serviceId: 161,
            serviceType: 1,
            name: "ＢＳでんぱ　４Ｋ",
            caSystemIds: [0x0005],
            epgReadable: true,
          },
          {
            serviceId: 162,
            serviceType: 1,
            name: "無料の 4K",
            caSystemIds: [],
            epgReadable: true,
          },
        ],
      },
      {
        type: "SKY",
        channel: "H40",
        networkId: 10,
        transportStreamId: 1,
        remoteControlKeyId: null,
        services: [{ serviceId: 600, serviceType: 1, name: "プレミアム" }],
      },
    ] as unknown as typeof offered;
    syncServicesOnly(await readChannels());

    const rows = orm()
      .select({
        id: services.id,
        type: services.type,
        network_id: services.network_id,
        decodable: services.decodable,
        epg_readable: services.epg_readable,
        transport: services.transport,
      })
      .from(services)
      .orderBy(services.id)
      .all();
    const row = (
      id: number,
      type: ChannelType,
      network_id: number,
      decodable: boolean,
      epg_readable: boolean,
      transport: Transport = "ts",
    ) => ({ id, type, network_id, decodable, epg_readable, transport });
    expect(rows).toEqual([
      row(BS_ASAHI, "BS", 4, true, true),
      // スキャンが番組表を読めると書いていない (EIT がスクランブルされている) SKY の局は、番組表にも出さない
      row(1000600, "SKY", 10, false, false),
      row(CABLE_ASAHI, "CATV", 4, true, true),
      row(CABLE_PAY, "CATV", 4, false, false),
      row(CABLE_4K, "CATV", 0x000b, false, true, "tlv"),
      row(CABLE_4K + 1, "CATV", 0x000b, true, true, "tlv"),
    ]);
    // 番組表に出す局の数。番組表を読める 4K の局は、復号できなくても数える
    expect(serviceCounts()).toEqual({ BS: 1, CATV: 3 });
    // 番組表に出すが観られない局と、そのわけ
    expect(unwatchableServices()).toEqual({
      [CABLE_4K]:
        "4K の放送のスクランブル (ACAS) には、まだ対応していないため観られません",
    });
  });

  test("CATV で読んだ番組表は CATV の局にだけ書き、アンテナの BS には書かない", () => {
    expect(savePrograms([event(151, 1)], { type: "CATV" })).toBe(1);
    const owners = () =>
      orm()
        .select({ id: programs.id, service_id: programs.service_id })
        .from(programs)
        .orderBy(programs.id)
        .all();
    expect(owners()).toEqual([
      { id: CABLE_ASAHI * 100000 + 1, service_id: CABLE_ASAHI },
    ]);

    // アンテナで読んだ同じ番組は、アンテナの局に別の ID で入る
    expect(savePrograms([event(151, 1)], { type: "BS" })).toBe(1);
    expect(owners()).toEqual([
      { id: BS_ASAHI * 100000 + 1, service_id: BS_ASAHI },
      { id: CABLE_ASAHI * 100000 + 1, service_id: CABLE_ASAHI },
    ]);

    // 番組表を読めない局の番組は書かない (番組表に出さない)
    expect(savePrograms([event(152, 2)], { type: "CATV" })).toBe(0);
    // 番組表を読める 4K の局の番組は、復号できなくても書く (番組表に「観られません」で出す)
    expect(
      savePrograms(
        [
          {
            ...event(161, 3),
            originalNetworkId: 0x000b,
            transportStreamId: 0xb111,
          },
        ],
        { type: "CATV" },
      ),
    ).toBe(1);
    expect(owners().map((row) => row.service_id)).toContain(CABLE_4K);
  });
});

describe("読めなかったエージェントの取り込み直し", () => {
  test("控えを読めなかったエージェントは、読めるまで取り込み直しを待つ", async () => {
    // denpa とエージェントを同時に入れ替えると、起動直後の取り込みはエージェントに繋がらない
    const { listAgents } = await import("./agents");
    const agent = listAgents()[0]!;
    // --isolate を付けずに動かすと、前のファイルで読めなかったエージェントの印が残っている。読める間に取り込んで消しておく
    await sync(agent);
    expect(syncPending(agent.id)).toBe(false);

    starting = true;
    await expect(sync()).rejects.toThrow();
    expect(syncPending(agent.id)).toBe(true);

    // 定期の局の取り込みが読めても、予約を組み直していないので残す
    starting = false;
    syncServicesOnly(await readChannels());
    expect(syncPending(agent.id)).toBe(true);

    await sync(agent);
    expect(syncPending(agent.id)).toBe(false);
  });

  test("起動して最初に購読が始まったときも知らせる", async () => {
    const { listAgents } = await import("./agents");
    const { listen } = await import("./agent-events");
    const agent = listAgents()[0]!;
    let subscribed = 0;
    const { promise, resolve } = Promise.withResolvers<void>();
    const stop = listen(
      agent,
      () => {},
      undefined,
      () => {
        subscribed += 1;
        resolve();
      },
    );
    await promise;
    stop();
    // 繋ぎ直しと同じく知らせる (`onReachable` は起動時に呼ばない)。起動時の取り込みが読めなかったときに使うため
    expect(subscribed).toBe(1);
  });
});

/**
 * **Gガイドの局ははじめから非表示にする** (`markGGuide`・`schema.hiddenService`)。PMT のデータの ES に Gガイドの
 * data_component_id (0x000A) があるデータ放送の局だけを隠す。BML の ES は Gガイドの局にもあるので見分けに使わない。
 * どのテストも、局を取り込み直したまっさらな状態から始める
 */
describe("Gガイドの局 (markGGuide)", () => {
  /** 本番の T22 の形。テレビの局 1072、Gガイドの局 1183、ふつうのデータ放送の局 1184 */
  const station = (type: ChannelType, name: string) => {
    const at = {
      ...channel(1072, "テレ東1"),
      type,
      channel: name,
      transportStreamId: 32_737,
    };
    at.services.push(
      {
        serviceId: 1183,
        serviceType: 192,
        name: "Ｇガイド",
        partialReception: false,
      },
      {
        serviceId: 1184,
        serviceType: 192,
        name: "テレ東データ",
        partialReception: false,
      },
    );
    return at;
  };
  const id = (serviceId: number, type: ChannelType = "GR") =>
    serviceKey(32391, serviceId, type);
  const ids = [1072, 1183, 1184].map((serviceId) => id(serviceId));
  const catv = [1072, 1183, 1184].map((serviceId) => id(serviceId, "CATV"));
  const read = () =>
    orm()
      .select({
        id: services.id,
        hidden: services.hidden,
        gguide: services.gguide,
      })
      .from(services)
      .where(inArray(services.id, ids))
      .orderBy(services.id)
      .all();
  const shown = () =>
    orm()
      .select({ id: services.id })
      .from(services)
      .where(and(shownServices(), inArray(services.id, ids)))
      .orderBy(services.id)
      .all()
      .map((row) => row.id);
  /** 本番の T22 で読んだ PMT。テレビの局が 0x000A を持っていても、データ放送の局でなければ書かない */
  const t22 = new Map([
    [1072, [0x000a]],
    [1183, [0x000c, 0x000a]],
    [1184, [0x000c]],
  ]);

  beforeEach(async () => {
    orm()
      .delete(services)
      .where(inArray(services.id, [...ids, ...catv]))
      .run();
    offered = [station("GR", "T22")];
    syncServicesOnly(await readChannels());
  });
  afterAll(async () => {
    orm()
      .delete(services)
      .where(inArray(services.id, [...ids, ...catv]))
      .run();
    offered = [channel(23608, "ＴＯＫＹＯ　ＭＸ")];
    syncServicesOnly(await readChannels());
  });

  test("Gガイドの data_component_id があるデータ放送の局だけを隠し、テレビの局は隠さない", () => {
    // まだ PMT を読んでいなければ、どの局も出す
    expect(shown()).toEqual(ids);

    expect(markGGuide("GR:T22", 32391, "GR", t22)).toBe(2);
    expect(read()).toEqual([
      { id: id(1072), hidden: null, gguide: null },
      { id: id(1183), hidden: null, gguide: true },
      { id: id(1184), hidden: null, gguide: false },
    ]);
    expect(shown()).toEqual([id(1072), id(1184)]);
    // 同じ結果は書き直さない
    expect(markGGuide("GR:T22", 32391, "GR", t22)).toBe(0);
  });

  test("一度 Gガイドと決めた局は、Gガイドの ES が PMT から外れても出し直さない", () => {
    expect(markGGuide("GR:T22", 32391, "GR", t22)).toBe(2);
    expect(markGGuide("GR:T22", 32391, "GR", new Map([[1183, [0x000c]]]))).toBe(
      0,
    );
    expect(shown()).toEqual([id(1072), id(1184)]);
  });

  test("「再表示」は残り、番組表を取得し直しても局を取り込み直しても隠し直さない", async () => {
    expect(markGGuide("GR:T22", 32391, "GR", t22)).toBe(2);
    expect(await setHidden(id(1183), false)).toEqual([id(1183)]);
    expect(shown()).toEqual(ids);

    expect(markGGuide("GR:T22", 32391, "GR", t22)).toBe(0);
    syncServicesOnly(await readChannels());
    expect(shown()).toEqual(ids);
    expect(read()[1]).toEqual({ id: id(1183), hidden: false, gguide: true });
  });

  test("ケーブルで読んだ PMT は、ケーブルの局にだけ書く (アンテナの同じ局とは ID が違う)", async () => {
    offered = [station("GR", "T22"), station("CATV", "C22")];
    syncServicesOnly(await readChannels());

    expect(
      markGGuide("CATV:C22", 32391, "CATV", new Map([[1183, [0x000a]]])),
    ).toBe(1);
    const gguide = (serviceId: number) =>
      orm()
        .select({ gguide: services.gguide })
        .from(services)
        .where(eq(services.id, serviceId))
        .get()?.gguide;
    expect(gguide(id(1183, "CATV"))).toBe(true);
    expect(gguide(id(1183))).toBeNull();
  });
});
