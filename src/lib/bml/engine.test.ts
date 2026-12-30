import { afterEach, describe, expect, test } from "bun:test";

import type { ResponseMessage } from "@danything/arib/bml-protocol";

import type { BmlDocument } from "./document";
import {
  aribKey,
  type Bml,
  type BmlOptions,
  createBml,
  jpegDimensions,
  keyGroup,
  MAX_IMAGES,
  MAX_QUEUE,
  MAX_TIMERS,
  type Service,
  type TextInputRequest,
} from "./engine";
import { sampleMng } from "./mng.fixture";
import { type Plane, planeArea } from "./plane";
import type { ImageSource } from "./render";

/*
 * エンジンを丸ごと動かす。描く先はブラウザではないので、何でも受け取る小さな偽の DOM に描かせる
 * (中身は見ない。確かめるのはエンジンがメインスレッドを明け渡すか)
 */

type Loose = Record<PropertyKey, unknown>;

function fakeNode(): unknown {
  const store: Loose = {};
  const self: unknown = new Proxy(() => {}, {
    get(_, key) {
      if (key in store) return store[key];
      if (key === Symbol.toPrimitive) return () => "";
      if (key === Symbol.iterator) return function* () {};
      if (key === "then") return undefined;
      store[key] = fakeNode();
      return store[key];
    },
    set(_, key, value) {
      store[key] = value;
      return true;
    },
    apply: () => fakeNode(),
  });
  return self;
}

const globals = globalThis as unknown as Loose;
globals["ShadowRoot"] ??= class {};

const media = (type: string, subtype: string) => ({
  type,
  originalType: type,
  subtype,
  originalSubtype: subtype,
  parameters: [],
});

/** 入口 (/40/0000) に文書と添えるファイルを置いて、届いたことにする */
function carousel(
  files: [string, string, string][],
  version = 1,
): ResponseMessage[] {
  return [
    {
      type: "pmt",
      components: [{ pid: 0x140, componentId: 0x40, streamType: 0x0d }],
    },
    {
      type: "moduleListUpdated",
      componentId: 0x40,
      modules: [{ id: 0, version, size: 1 }],
      dataEventId: 1,
    },
    {
      type: "moduleDownloaded",
      componentId: 0x40,
      moduleId: 0,
      version,
      dataEventId: 1,
      files: files.map(([name, type, body]) => {
        const [major = "text", minor = "plain"] = type.split("/");
        return {
          contentLocation: name,
          contentType: media(major, minor),
          dataBase64: Buffer.from(body, "latin1").toString("base64"),
        };
      }),
    },
  ];
}

function startup(body: string, script = ""): [string, string, string] {
  return bmlFile("startup.bml", body, script);
}

const opened: Bml[] = [];
afterEach(() => {
  for (const bml of opened.splice(0)) bml.destroy();
});

function open(options: Partial<BmlOptions> = {}): { bml: Bml; logs: string[] } {
  const logs: string[] = [];
  const bml = createBml({
    root: { attachShadow: () => fakeNode() } as unknown as HTMLElement,
    fonts: { round: "a", boldRound: "a", square: "a" },
    ip: {
      connected: () => false,
      transmit: async () => ({
        resultCode: 0,
        status: "",
        body: new Uint8Array(),
      }),
      confirm: async () => null,
      get: async () => null,
    },
    store: { get: () => null, set: () => {} },
    clock: () => Date.UTC(2026, 9, 12, 3),
    log: (message) => logs.push(message),
    ...options,
  });
  opened.push(bml);
  return { bml, logs };
}

/** エンジンの中 (Engine の非公開のもの)。外から覗くのはテストだけ */
const inside = (bml: Bml) =>
  bml as unknown as {
    ureg: string[];
    resources: { fetch: (...args: unknown[]) => Promise<unknown> };
    image: (url: string, type: string) => ImageSource | null;
  };

/**
 * `until` が真になるまで待ちながら、メインスレッドが 100 ms 以上空かなかった回の割合を計る。
 * 0 ms のタイマーを回し続け、その間隔を見る (エンジンが動いている間はタイマーが来ない)。
 *
 * 最も長い間隔は見ない。GC やほかのプロセスとの CPU の取り合いで、エンジンが区切りを守っていても
 * たまに 100 ms を超える (2026-12-19 の CI で 169 ms。CPU を絞ったコンテナでは、間隔の中央値が
 * 5 ms のまま最大が 70 ms まで伸びた)。区切りを守らないエンジンは、ほとんどの回が長くなるか、
 * 明け渡す回が 1〜2 回しかなくて割合が大きくなる
 */
async function watch(
  until: () => boolean,
  limit = 10_000,
): Promise<{ stalled: number; done: boolean }> {
  let turns = 0;
  let long = 0;
  let last = performance.now();
  const started = last;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const now = performance.now();
    turns++;
    if (now - last >= 100) long++;
    last = now;
    if (until()) return { stalled: long / turns, done: true };
    if (now - started > limit) return { stalled: long / turns, done: false };
  }
}

/** 100 ms 以上空かなかった回が、これを超えたら区切りを守っていない */
const STALLED = 0.1;

describe("エンジンはページを固めない", () => {
  test("モジュールに無い画像を指す object で、描き直しと取得を繰り返さない", async () => {
    const { bml } = open();
    const resources = inside(bml).resources;
    // 直す前は、描く → 無いので取得する → すぐ「無い」と返る → 描き直す… がマイクロタスクで
    // 回り続けてページが固まった。数えて、多すぎたら止める (テストが固まらないように)
    let fetches = 0;
    const fetch = resources.fetch.bind(resources);
    resources.fetch = (...args) => {
      if (++fetches > 1000) throw new Error("取得しすぎ");
      return fetch(...args);
    };
    for (const message of carousel([
      startup(
        '<object type="image/jpeg" data="missing.jpg" style="left:0px;top:0px;width:100px;height:50px"/>',
        'function start() { browser.Ureg[1] = "ready"; }',
      ),
    ]))
      bml.feed(message);
    const { done } = await watch(() => inside(bml).ureg[1] === "ready");
    expect(done).toBe(true);
    await watch(() => false, 300);
    expect(bml.path).toBe("/40/0000/startup.bml");
    expect(fetches).toBeLessThan(10);
  });

  test("すぐ返る待ち (届いているファイルの BinaryTable) をくり返すスクリプトでも、メインスレッドを明け渡す", async () => {
    const { bml } = open();
    // 届いているファイルの BinaryTable はすぐ返る。直す前は、待ち → 続き → 待ち… が
    // マイクロタスクでつながり、ループが終わるまで一度もメインスレッドを明け渡さなかった
    const script = `function start() {
            var n = 0;
            for (var i = 0; i < 100000; i++) {
                var t = new BinaryTable("table.bin", "0,U:1B");
                if (t != null) n += t.nrow;
            }
            browser.Ureg[1] = "done:" + n;
        }`;
    for (const message of carousel([
      startup("", script),
      ["table.bin", "application/octet-stream", "\x01\x02\x03"],
    ]))
      bml.feed(message);
    const { stalled, done } = await watch(
      () => inside(bml).ureg[1]?.startsWith("done") === true,
      60_000,
    );
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("done:300000");
    expect(stalled).toBeLessThanOrEqual(STALLED);
  }, 70_000);

  test("長いループでも 1 回に占めるのは区切りの長さほど", async () => {
    const { bml } = open();
    const script = `function start() {
            var s = 0;
            for (var i = 0; i < 2000000; i++) s += i % 7;
            browser.Ureg[1] = "done:" + s;
        }`;
    for (const message of carousel([startup("", script)])) bml.feed(message);
    const { stalled, done } = await watch(
      () => inside(bml).ureg[1]?.startsWith("done") === true,
      60_000,
    );
    expect(done).toBe(true);
    expect(stalled).toBeLessThanOrEqual(STALLED);
  }, 70_000);

  test("ハンドラが自分を呼び直し続ける (lockModuleOnMemory の通知で押さえ直す) と、メインスレッドを明け渡しながら回る", async () => {
    const { bml } = open();
    // 押さえ直すと、届いているモジュールはすぐ通知が来る。直す前は、通知 → ハンドラ →
    // 押さえ直す → 通知… がマイクロタスクで回り続けた
    const script = `var n = 0;
            function start() { browser.lockModuleOnMemory("/40/0000"); }
            function locked() {
                n++;
                browser.Ureg[1] = "" + n;
                if (n >= 20000) return;
                browser.unlockModuleOnMemory("/40/0000");
                browser.lockModuleOnMemory("/40/0000");
            }`;
    for (const message of carousel([
      startup(
        '<bevent><beitem id="b" type="ModuleLocked" module_ref="/40/0000" subscribe="subscribe" onoccur="locked();"/></bevent>',
        script,
      ),
    ]))
      bml.feed(message);
    const { stalled, done } = await watch(
      () => Number(inside(bml).ureg[1]) >= 20000,
      20_000,
    );
    expect(done).toBe(true);
    expect(stalled).toBeLessThanOrEqual(STALLED);
  }, 30_000);

  test("setInterval のハンドラが間隔より重くても、待ちに重ねて積まない", async () => {
    const { bml } = open();
    // 1 ms ごとに、1 回に区切りを何度もまたぐハンドラ。直す前は動いている間の刻みが全部積まれ、
    // 止めた後も積んだ分が動き続けた
    const script = `var n = 0, id;
            function start() { id = browser.setInterval("tick();", 1, 0); }
            function tick() {
                n++;
                browser.Ureg[1] = "" + n;
                if (n >= 5) browser.clearTimer(id);
                var s = 0;
                for (var i = 0; i < 300000; i++) s += i;
            }`;
    for (const message of carousel([startup("", script)])) bml.feed(message);
    const { done } = await watch(
      () => Number(inside(bml).ureg[1]) >= 5,
      20_000,
    );
    expect(done).toBe(true);
    await watch(() => false, 500);
    expect(Number(inside(bml).ureg[1])).toBeLessThanOrEqual(6);
  }, 30_000);

  test("休みなく動き続ける文書は止めて知らせる", async () => {
    const { bml, logs } = open({ budget: { window: 100 } });
    // 1 ms ごとに重いハンドラを動かし続ける。1 回の呼び出しは命令の数の上限 (vm.ts の steps) より
    // ずっと少ない命令で終わるので、止めるのは動き続けた時間の上限だけ。
    // 前は終わらないループ (for (;;) {}) で、速い CI のランナーでは 100 ms の区間を締める前に
    // 命令の数の上限に届き、スクリプトの誤りで終わって文書が残った
    const script = `function start() { browser.setInterval("spin();", 1, 0); }
            function spin() { for (var i = 0; i < 1000000; i++) {} }`;
    for (const message of carousel([startup("", script)])) bml.feed(message);
    const { stalled, done } = await watch(
      () => bml.path === null && logs.length > 0,
      20_000,
    );
    expect(done).toBe(true);
    expect(stalled).toBeLessThanOrEqual(STALLED);
    expect(logs.some((line) => line.includes("止めました"))).toBe(true);
    // 止めた文書を勝手に出し直さない
    for (const message of carousel([startup("", "function start() {}")], 2))
      bml.feed(message);
    await watch(() => false, 200);
    expect(bml.path).toBeNull();
  }, 30_000);
});

describe("文書のスクリプト", () => {
  test("空の p の firstChild.data に書いても止まらず、後に続く処理まで動く", async () => {
    const { bml, logs } = open();
    // 2026-10-12 本番 (NHK 総合の録画) で、空の p に日時・局名を書くところで「null の data に
    // 書けません」と止まり、後に続くメニューと天気の表が出なかった形 (字は ASCII。偽のカルーセルは latin1 で詰める)
    const script = `function start() {
            document.getElementById("date").firstChild.data = "10/12 18:01";
            document.getElementById("area").firstChild.data = "Chiba";
            document.getElementById("blank").firstChild.data = "Typhoon";
            browser.Ureg[1] = document.getElementById("date").firstChild.data + "|" +
                document.getElementById("area").firstChild.data + "|" +
                document.getElementById("blank").firstChild.data;
        }`;
    for (const message of carousel([
      startup(
        '<p id="date" style="left:0px;top:0px;width:200px;height:30px"></p><p id="area"/><p id="blank">\n  \n</p>',
        script,
      ),
    ]))
      bml.feed(message);
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("10/12 18:01|Chiba|Typhoon");
    expect(logs.filter((line) => line.includes("スクリプトの誤り"))).toEqual(
      [],
    );
  });
});

/** 今の局 (programInfo) */
const PROGRAM: ResponseMessage = {
  type: "programInfo",
  originalNetworkId: 0x7fe1,
  transportStreamId: 0x7fe1,
  serviceId: 0x400,
  eventId: 0x1234,
  eventName: "x",
  startTimeUnixMillis: Date.UTC(2026, 9, 12, 2),
  durationSeconds: 3600,
  indefiniteDuration: false,
  networkId: 0x7fe1,
};

/** 文書を 1 つ足す (入口と同じモジュール) */
function bmlFile(
  name: string,
  body: string,
  script = "",
  style = "resolution:960x540",
): [string, string, string] {
  return [
    name,
    "text/X-arib-bml",
    `<?xml version="1.0" encoding="EUC-JP"?>
<bml><head><title>t</title><script><![CDATA[${script}]]></script></head>
<body style="${style}" onload="start();">${body}</body></bml>`,
  ];
}

const feedAll = (bml: Bml, messages: ResponseMessage[]): void => {
  for (const message of messages) bml.feed(message);
};

describe("setInterval", () => {
  test("引数つきの呼び出し (f(3);) も式として刻みごとに動かす", async () => {
    const { bml, logs } = open();
    const script = `var seen = "";
            function start() { browser.setInterval("add(3); add(4);", 5, 2); }
            function add(n) { seen += n; browser.Ureg[1] = seen; }`;
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[1] === "3434");
    expect(done).toBe(true);
    await watch(() => false, 100);
    // 回数 2 で止まる
    expect(inside(bml).ureg[1]).toBe("3434");
    expect(logs).toEqual([]);
  });

  test("回数を変数で渡しても、その回数だけ動く (放送大学の書き方)", async () => {
    const { bml } = open();
    const script = `var n = 0, times = 3;
            function start() { browser.setInterval("timeManager();", 5, times); }
            function timeManager() { n++; browser.Ureg[1] = "" + n; }`;
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[1] === "3");
    expect(done).toBe(true);
    await watch(() => false, 100);
    expect(inside(bml).ureg[1]).toBe("3");
  });

  test("ほかのハンドラが動いている間に刻みが来ていても、clearTimer のあとは動かさない", async () => {
    const { bml } = open();
    // sleep の間に tick の刻みが 1 つ積まれる。done は clearTimer のあとに積まれるので、tick が残っていれば先に動く
    const script = `function start() {
              var id = browser.setInterval("tick();", 5, 0);
              browser.sleep(100);
              browser.clearTimer(id);
              browser.setInterval("done();", 5, 1);
            }
            function tick() { browser.Ureg[1] = "tick"; }
            function done() { browser.Ureg[2] = "done"; }`;
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[2] === "done");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("");
  });

  test("sleep で待っている間に届いた画像を、待ちが終わる前に描く", async () => {
    const { bml } = open();
    const script = `function start() {
              browser.Ureg[1] = "ready";
              browser.sleep(1500);
              browser.Ureg[1] = "done";
            }`;
    const body = `<object type="image/jpeg" data="/40/0001/img.jpg" style="left:0px;top:0px;width:100px;height:50px"/>`;
    const [pmt, , page] = carousel([startup(body, script)]);
    feedAll(bml, [
      pmt!,
      {
        type: "moduleListUpdated",
        componentId: 0x40,
        modules: [
          { id: 0, version: 1, size: 1 },
          { id: 1, version: 1, size: 1 },
        ],
        dataEventId: 1,
      },
      page!,
    ]);
    await watch(() => inside(bml).ureg[1] === "ready");
    // sleep に入ってからの描画だけを見る
    const engine = inside(bml);
    const image = engine.image.bind(engine);
    let drawn = false;
    engine.image = (url, type) => {
      const source = image(url, type);
      if (source !== null) drawn = true;
      return source;
    };
    feedAll(bml, [
      {
        type: "moduleDownloaded",
        componentId: 0x40,
        moduleId: 1,
        version: 1,
        dataEventId: 1,
        files: [
          {
            contentLocation: "img.jpg",
            contentType: media("image", "jpeg"),
            dataBase64: Buffer.from("jpeg", "latin1").toString("base64"),
          },
        ],
      },
    ]);
    const { done } = await watch(() => drawn, 5_000);
    expect(done).toBe(true);
    expect(engine.ureg[1]).toBe("ready");
  });

  test("読めない式は NaN を返して知らせる", async () => {
    const { bml, logs } = open();
    feedAll(
      bml,
      carousel([
        startup(
          "",
          'function start() { browser.Ureg[1] = "" + browser.setInterval("f(;", 5, 1); }',
        ),
      ]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("NaN");
    expect(
      logs.some((line) => line.includes("setInterval の式が読めません")),
    ).toBe(true);
  });

  test("前後や中に空白のある呼ぶだけの形 ( f ( ) ; ) も呼ぶ", async () => {
    const { bml, logs } = open();
    const script = `var n = 0;
            function start() { browser.setInterval("  tick ( ) ;  ", 5, 2); }
            function tick() { n++; browser.Ureg[1] = "" + n; }`;
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[1] === "2");
    expect(done).toBe(true);
    expect(logs).toEqual([]);
  });

  test("空白を長く並べた式でも固まらない (正規表現が空白で行きつ戻りつしない)", async () => {
    const { bml, logs } = open();
    const script = `function start() {
              var s = " ";
              for (var i = 0; i < 17; i++) s = s + s;
              browser.Ureg[1] = "" + browser.setInterval("f()" + s + "x", 5, 1);
            }`;
    const started = performance.now();
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(inside(bml).ureg[1]).toBe("NaN");
    expect(
      logs.some((line) => line.includes("setInterval の式が読めません")),
    ).toBe(true);
  });
});

describe("文書の名前", () => {
  test("問い合わせつきの launchDocument: ファイルは問い合わせを外して引き、文書からは名前ごと読める", async () => {
    const { bml, logs } = open();
    feedAll(
      bml,
      carousel([
        startup(
          "",
          'function start() { browser.launchDocument("next.bml" + "?tsid=" + "7fe1", "cut"); }',
        ),
        bmlFile(
          "next.bml",
          "",
          "function start() { browser.Ureg[1] = browser.getActiveDocument(); }",
        ),
      ]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("/40/0000/next.bml?tsid=7fe1");
    expect(bml.path).toBe("/40/0000/next.bml?tsid=7fe1");
    expect(logs).toEqual([]);
  });

  test("規格に無い名前 (bml://) は今の文書のまま失敗を返して知らせる", async () => {
    const { bml, logs } = open();
    const script = `function start() {
            var r = browser.launchDocument("bml://menu.bml", "cut");
            browser.Ureg[1] = "" + r;
        }`;
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("NaN");
    expect(bml.path).toBe("/40/0000/startup.bml");
    expect(
      logs.some(
        (line) =>
          line.includes("規格に無いスキーム") &&
          line.includes("bml://menu.bml"),
      ),
    ).toBe(true);
  });
});

describe("移れない文書へ移ろうとしても閉じない", () => {
  test("DII に載っていてまだ届いていないモジュールへは、届くのを待って移る", async () => {
    const { bml } = open();
    const [pmt, , entry] = carousel([
      startup(
        "",
        'function start() { browser.launchDocument("/40/0001/next.bml", "cut"); }',
      ),
    ]);
    const list: ResponseMessage = {
      type: "moduleListUpdated",
      componentId: 0x40,
      modules: [
        { id: 0, version: 1, size: 1 },
        { id: 1, version: 1, size: 1 },
      ],
      dataEventId: 1,
    };
    feedAll(bml, [PROGRAM, pmt!, list, entry!]);
    const [, , next] = carousel([
      bmlFile(
        "next.bml",
        "",
        "function start() { browser.Ureg[1] = browser.getActiveDocument(); }",
      ),
    ]);
    await watch(() => bml.path === "/40/0000/startup.bml");
    // 入口の launchDocument が先に走り、モジュールを待っているところへ届ける
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bml.path).toBe("/40/0000/startup.bml");
    bml.feed({
      ...(next as Extract<ResponseMessage, { type: "moduleDownloaded" }>),
      moduleId: 1,
    });
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("/40/0001/next.bml");
  });

  test("1 ファイルだけのモジュール (名前が無い) の入口が読めない文書へ移ろうとしても、出直しを繰り返さない", async () => {
    const { bml, logs } = open();
    type Downloaded = Extract<ResponseMessage, { type: "moduleDownloaded" }>;
    const [pmt, , entry] = carousel([
      startup(
        "",
        `function start() {
          browser.Ureg[1] += "s";
          browser.launchDocument("/40/0001/none.bml", "cut");
        }`,
      ),
    ]);
    const [, , other] = carousel([["a.txt", "text/plain", "x"]]);
    const unnamed = entry as Downloaded;
    feedAll(bml, [
      PROGRAM,
      pmt!,
      {
        type: "moduleListUpdated",
        componentId: 0x40,
        modules: [
          { id: 0, version: 1, size: 1 },
          { id: 1, version: 1, size: 1 },
        ],
        dataEventId: 1,
      },
      { ...(other as Downloaded), moduleId: 1 },
      {
        ...unnamed,
        files: unnamed.files.map((file) => ({
          ...file,
          contentLocation: null,
        })),
      },
    ]);
    const { done } = await watch(() =>
      logs.some((line) => line.includes("文書が読めません")),
    );
    expect(done).toBe(true);
    await watch(() => false, 100);
    // 入口は 1 回だけ動き、入口のまま止まる
    expect(inside(bml).ureg[1]).toBe("s");
    expect(bml.path).toBe("/40/0000");
  });

  test("移る先を待っている間にキーを離し、移る先が読めずに入口に残っても、次のキーが効く", async () => {
    const { bml, logs } = open();
    type Downloaded = Extract<ResponseMessage, { type: "moduleDownloaded" }>;
    const [pmt, , entry] = carousel([
      startup(
        '<a id="go" href="/40/0001/none.bml" onkeydown="pressed();">x</a>',
        'function start() { document.getElementById("go").focus(); browser.Ureg[1] = "ready"; } function pressed() { browser.Ureg[2] += "k"; }',
      ),
    ]);
    const [, , other] = carousel([["a.txt", "text/plain", "x"]]);
    feedAll(bml, [
      PROGRAM,
      pmt!,
      {
        type: "moduleListUpdated",
        componentId: 0x40,
        modules: [
          { id: 0, version: 1, size: 1 },
          { id: 1, version: 1, size: 1 },
        ],
        dataEventId: 1,
      },
      entry!,
    ]);
    const ready = await watch(() => inside(bml).ureg[1] === "ready");
    expect(ready.done).toBe(true);
    bml.key(18, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inside(bml).ureg[2]).toBe("k");
    bml.key(18, false);
    bml.feed({ ...(other as Downloaded), moduleId: 1 });
    const failed = await watch(() =>
      logs.some((line) => line.includes("文書が読めません")),
    );
    expect(failed.done).toBe(true);
    expect(bml.path).toBe("/40/0000/startup.bml");
    bml.key(18, true);
    const again = await watch(() => inside(bml).ureg[2] === "kk", 1_000);
    expect(again.done).toBe(true);
  });

  test("移る先を待っている間に来た時刻とモジュールの更新は、移る先が読めずに入口に残ったら知らせる", async () => {
    let now = Date.UTC(2026, 9, 12, 3);
    const { bml, logs } = open({ clock: () => now });
    type Downloaded = Extract<ResponseMessage, { type: "moduleDownloaded" }>;
    const list = (...ids: number[]): ResponseMessage => ({
      type: "moduleListUpdated",
      componentId: 0x40,
      modules: ids.map((id) => ({ id, version: 1, size: 1 })),
      dataEventId: 1,
    });
    const [pmt, , entry] = carousel([
      startup(
        `<bevent>
          <beitem type="TimerFired" subscribe="subscribe" time_mode="absolute" time_value="20261012120010" onoccur="fired();"/>
          <beitem type="ModuleUpdated" subscribe="subscribe" module_ref="/40/0002" onoccur="updated();"/>
        </bevent><a id="go" href="/40/0001/none.bml">x</a>`,
        `function start() { document.getElementById("go").focus(); }
        function fired() { browser.Ureg[1] += "f"; }
        function updated() { browser.Ureg[2] += document.currentEvent.status; }`,
      ),
    ]);
    const [, , other] = carousel([["a.txt", "text/plain", "x"]]);
    feedAll(bml, [PROGRAM, pmt!, list(0, 1), entry!]);
    const ureg = inside(bml).ureg;
    // 初めの通知 (モジュールは無い)
    expect((await watch(() => ureg[2] === "1")).done).toBe(true);
    bml.key(18, true);
    bml.key(18, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 待っている間に、時刻が過ぎて (刻みは 1 秒ごと) モジュールが増える
    now += 20_000;
    bml.feed(list(0, 1, 2));
    await watch(() => false, 1_200);
    expect([ureg[1], ureg[2]]).toEqual(["", "1"]);
    bml.feed({ ...(other as Downloaded), moduleId: 1 });
    const failed = await watch(() =>
      logs.some((line) => line.includes("文書が読めません")),
    );
    expect(failed.done).toBe(true);
    const { done } = await watch(
      () => ureg[1] === "f" && ureg[2] === "12",
      3_000,
    );
    expect(done).toBe(true);
  });

  test("lockScreen してから読めない文書へ移ろうとして入口に残ったら、画面の固定を外す", async () => {
    const target = "https://www.example.com/a.bml";
    // 注釈が閉じていないので、要素が 1 つも読めない
    const { ip } = relay({
      [target]: { type: "text/X-arib-bml", body: "<!-- <bml></bml>" },
    });
    const { bml, logs } = open({ ip });
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        startup(
          "",
          `function start() { browser.lockScreen(); browser.launchDocument("${target}", "cut"); }`,
        ),
      ]),
    ]);
    const failed = await watch(() =>
      logs.some((line) => line.includes("文書が読めません")),
    );
    expect(failed.done).toBe(true);
    expect(bml.path).toBe("/40/0000/startup.bml");
    expect((bml as unknown as { screenLocked: boolean }).screenLocked).toBe(
      false,
    );
  });

  /**
   * 入口は invisible のまま次の文書へ渡し、次の文書が出てくる (NHK と同じ形)。入口から出直すと
   * 入口の invisible で隠れ、データ放送が閉じたように見える
   */
  function hiddenEntry(target: string): [string, string, string][] {
    return [
      [
        "startup.bml",
        "text/X-arib-bml",
        `<?xml version="1.0" encoding="EUC-JP"?>
<bml><head><title>t</title><script><![CDATA[function start() { browser.launchDocument("menu.bml", "cut"); }]]></script></head>
<body style="resolution:960x540" invisible="invisible" onload="start();"></body></bml>`,
      ],
      bmlFile(
        "menu.bml",
        "",
        `function start() {
                    var r = browser.launchDocument("${target}", "cut");
                    browser.Ureg[1] = "" + r;
                    browser.Ureg[2] = browser.getActiveDocument();
                }`,
      ),
    ];
  }

  for (const [what, target, message] of [
    [
      "双方向がオフで通信の文書 (https://)",
      "https://www.example.com/a.bml",
      "双方向がオフ",
    ],
    [
      "双方向がオフで通信の文書 (http://)",
      "http://www.example.com/a.bml",
      "双方向がオフ",
    ],
    [
      "別の局の文書 (arib-dc://)",
      "arib-dc://7fe1.7fe1.0401/40/0000/a.bml",
      "移れる文書の名前ではない",
    ],
    ["DII に無いモジュール", "/40/0005/a.bml", "モジュールが放送に無い"],
    ["PMT に無い部品", "/50/0000/a.bml", "モジュールが放送に無い"],
    ["ftp の文書", "ftp://www.example.com/a.bml", "移れる文書の名前ではない"],
  ] as const) {
    test(`${what}: 失敗 (NaN) を返し、今の文書のまま続きを動かす`, async () => {
      const visible: boolean[] = [];
      const { bml, logs } = open({ onVisible: (on) => visible.push(on) });
      feedAll(bml, [PROGRAM, ...carousel(hiddenEntry(target))]);
      const { done } = await watch(() => inside(bml).ureg[2] !== "");
      expect(done).toBe(true);
      expect(inside(bml).ureg[1]).toBe("NaN");
      expect(inside(bml).ureg[2]).toBe("/40/0000/menu.bml");
      // 少し待っても入口へ出直さない (出ている文書のまま)
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(bml.path).toBe("/40/0000/menu.bml");
      expect(visible.at(-1)).toBe(true);
      expect(
        logs.some((line) => line.includes(message) && line.includes(target)),
      ).toBe(true);
    });
  }

  test("a 要素の href が放送に無いモジュールを指す: 決定を押しても入口へ出直さず、今の文書のまま", async () => {
    const visible: boolean[] = [];
    const { bml, logs } = open({ onVisible: (on) => visible.push(on) });
    const files = hiddenEntry("menu.bml");
    files[1] = bmlFile(
      "menu.bml",
      '<a id="go" href="/40/0005/a.bml">x</a>',
      'function start() { document.getElementById("go").focus(); browser.Ureg[2] = browser.getActiveDocument(); }',
    );
    feedAll(bml, [PROGRAM, ...carousel(files)]);
    const { done } = await watch(() => inside(bml).ureg[2] !== "");
    expect(done).toBe(true);
    expect(bml.path).toBe("/40/0000/menu.bml");
    bml.key(18, true);
    bml.key(18, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bml.path).toBe("/40/0000/menu.bml");
    expect(visible.at(-1)).toBe(true);
    expect(
      logs.some(
        (line) =>
          line.includes("モジュールが放送に無い") &&
          line.includes("/40/0005/a.bml"),
      ),
    ).toBe(true);
  });

  /** 双方向をオンにして、決めた URL に決めたものを返す中継 (リクエストされた URL を控える) */
  function relay(
    pages: Record<string, { status?: number; type: string; body: string }>,
  ) {
    const asked: string[] = [];
    const ip = {
      connected: () => true,
      transmit: async () => ({
        resultCode: 0,
        status: "",
        body: new Uint8Array(),
      }),
      confirm: async () => null,
      get: async (uri: string) => {
        asked.push(uri);
        const page = pages[uri];
        if (page === undefined) return null;
        return {
          status: page.status ?? 200,
          contentType: page.type,
          body: Uint8Array.from(Buffer.from(page.body, "latin1")),
        };
      },
    };
    return { ip, asked };
  }

  for (const [what, page] of [
    ["中継が断った", undefined],
    [
      "相手が 404",
      { status: 404, type: "text/X-arib-bml", body: "<bml></bml>" },
    ],
    [
      "BML でない (案内の HTML)",
      { type: "text/html", body: "<html><body>x</body></html>" },
    ],
  ] as const) {
    test(`双方向がオンで通信の文書が取れない (${what}): 失敗 (NaN) を返し、今の文書のまま`, async () => {
      const target = "https://www.example.com/a.bml";
      const { ip, asked } = relay(page === undefined ? {} : { [target]: page });
      const visible: boolean[] = [];
      const { bml } = open({ ip, onVisible: (on) => visible.push(on) });
      feedAll(bml, [PROGRAM, ...carousel(hiddenEntry(target))]);
      const { done } = await watch(() => inside(bml).ureg[2] !== "");
      expect(done).toBe(true);
      expect(asked).toEqual([target]);
      expect(inside(bml).ureg[1]).toBe("NaN");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(bml.path).toBe("/40/0000/menu.bml");
      expect(visible.at(-1)).toBe(true);
    });
  }

  test("入口から移った通信の文書が壊れていて入口に残っても、d ボタンのハンドラが動く", async () => {
    const target = "https://www.example.com/a.bml";
    // 注釈が閉じていないので、要素が 1 つも読めない
    const { ip } = relay({
      [target]: { type: "text/X-arib-bml", body: "<!-- <bml></bml>" },
    });
    const { bml, logs } = open({ ip });
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        startup(
          '<bevent><beitem id="d" type="DataButtonPressed" subscribe="subscribe" onoccur="pressed();"/></bevent>',
          `function start() { browser.launchDocument("${target}", "cut"); } function pressed() { browser.Ureg[2] = "d"; }`,
        ),
      ]),
    ]);
    const failed = await watch(() =>
      logs.some((line) => line.includes("文書が読めません")),
    );
    expect(failed.done).toBe(true);
    expect(bml.path).toBe("/40/0000/startup.bml");
    bml.key(20, true);
    const { done } = await watch(() => inside(bml).ureg[2] === "d", 1_000);
    expect(done).toBe(true);
  });
});

describe("通信の文書", () => {
  test("https の文書へ移り、中の相対の名前は文書の URL から取る。arib-dc:// で放送へ戻れる", async () => {
    const remote = bmlFile(
      "x",
      "",
      `function start() {
                browser.Ureg[1] = browser.getActiveDocument() + "|" + fromScript;
                browser.launchDocument("arib-dc://-1.-1.-1/40/0000/back.bml", "cut");
            }`,
    )[2].replace("<head>", '<head><script src="lib/app.js"></script>');
    const asked: string[] = [];
    const pages: Record<string, { type: string; body: string }> = {
      "https://www.example.com/d/menu.bml?x=1": {
        type: "text/X-arib-bml; charset=EUC-JP",
        body: remote,
      },
      "https://www.example.com/d/lib/app.js": {
        type: "text/plain",
        body: 'var fromScript = "js";',
      },
    };
    const { bml } = open({
      ip: {
        connected: () => true,
        transmit: async () => ({
          resultCode: 0,
          status: "",
          body: new Uint8Array(),
        }),
        confirm: async () => null,
        get: async (uri) => {
          asked.push(uri);
          const page = pages[uri];
          return page === undefined
            ? null
            : {
                status: 200,
                contentType: page.type,
                body: Uint8Array.from(Buffer.from(page.body, "latin1")),
              };
        },
      },
    });
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        startup(
          "",
          'function start() { var r = browser.launchDocument("https://www.example.com/d/menu.bml?x=1#top", "cut"); browser.Ureg[3] = "" + r; }',
        ),
        bmlFile(
          "back.bml",
          "",
          "function start() { browser.Ureg[2] = browser.getActiveDocument(); }",
        ),
      ]),
    ]);
    const { done } = await watch(() => inside(bml).ureg[2] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe(
      "https://www.example.com/d/menu.bml?x=1|js",
    );
    expect(inside(bml).ureg[2]).toBe("/40/0000/back.bml");
    // 移ったので、入口の launchDocument の後は動いていない
    expect(inside(bml).ureg[3]).toBe("");
    expect(asked).toEqual([
      "https://www.example.com/d/menu.bml?x=1",
      "https://www.example.com/d/lib/app.js",
    ]);
  });

  test("通信の文書から unlockAllModulesOnMemory を呼んでも、放送の文書が押さえたものを外す", async () => {
    const remote = bmlFile(
      "x",
      "",
      `function start() {
                var before = browser.getLockedModuleInfo().length;
                browser.unlockAllModulesOnMemory();
                browser.Ureg[1] = before + "," + browser.getLockedModuleInfo().length;
            }`,
    )[2];
    const { bml } = open({
      ip: {
        connected: () => true,
        transmit: async () => ({
          resultCode: 0,
          status: "",
          body: new Uint8Array(),
        }),
        confirm: async () => null,
        get: async () => ({
          status: 200,
          contentType: "text/X-arib-bml; charset=EUC-JP",
          body: Uint8Array.from(Buffer.from(remote, "latin1")),
        }),
      },
    });
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        startup(
          "",
          'function start() { browser.lockModuleOnMemoryEx("/40/0000"); browser.launchDocument("https://www.example.com/d/menu.bml", "cut"); }',
        ),
      ]),
    ]);
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    // Ex で押さえたものは文書を替えても残る。通信の文書からでも全部外れる
    expect(inside(bml).ureg[1]).toBe("1,0");
  });
});

describe("lockModuleOnMemoryEx", () => {
  test("0x40・0x50・0x60 のほか (0x61 など) は NaN を返して知らせる", async () => {
    const { bml, logs } = open();
    const script = `function start() {
            browser.Ureg[1] = browser.lockModuleOnMemoryEx("/61/0000") + "," + browser.lockModuleOnMemoryEx("/40/0000");
        }`;
    feedAll(bml, carousel([startup("", script)]));
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("NaN,1");
    expect(logs.some((line) => line.includes("/61/0000"))).toBe(true);
  });

  test("前の文書が押さえて待っているモジュールを移った先の文書が押さえ直すと、届いたとき移った先の文書に ModuleLocked が来る", async () => {
    const { bml } = open();
    const [, , entry] = carousel([
      startup(
        "",
        `function start() {
            browser.lockModuleOnMemoryEx("/50/0001");
            browser.launchDocument("menu.bml", "cut");
        }`,
      ),
      bmlFile(
        "menu.bml",
        '<bevent><beitem id="l" type="ModuleLocked" module_ref="/50/0001" subscribe="subscribe" onoccur="locked();"/></bevent>',
        `function start() { browser.Ureg[1] = "" + browser.lockModuleOnMemoryEx("/50/0001"); }
        function locked() { browser.Ureg[2] = "" + document.currentEvent.status; }`,
      ),
    ]);
    feedAll(bml, [
      PROGRAM,
      {
        type: "pmt",
        components: [
          { pid: 0x140, componentId: 0x40, streamType: 0x0d },
          { pid: 0x150, componentId: 0x50, streamType: 0x0d },
        ],
      },
      {
        type: "moduleListUpdated",
        componentId: 0x40,
        modules: [{ id: 0, version: 1, size: 1 }],
        dataEventId: 1,
      },
      {
        type: "moduleListUpdated",
        componentId: 0x50,
        modules: [{ id: 1, version: 1, size: 1 }],
        dataEventId: 1,
      },
      entry!,
    ]);
    // 移った先の文書が押さえ直してから届ける (モジュールが遅れて届くライブと同じ順)
    expect((await watch(() => inside(bml).ureg[1] !== "")).done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("1");
    expect(bml.path).toBe("/40/0000/menu.bml");
    bml.feed({
      type: "moduleDownloaded",
      componentId: 0x50,
      moduleId: 1,
      version: 1,
      dataEventId: 1,
      files: [
        {
          contentLocation: "a.txt",
          contentType: media("text", "plain"),
          dataBase64: "",
        },
      ],
    });
    expect((await watch(() => inside(bml).ureg[2] !== "", 3000)).done).toBe(
      true,
    );
    expect(inside(bml).ureg[2]).toBe("0");
  });
});

/**
 * 自動で受信している端末 (`DataBroadcast` の `receive`)。**開く前から入口を裏で動かすのは、自動起動の
 * 指定 (`auto_start_flag`) がある入口だけ**。開いたら (`open`) 始め、閉じたら (`reset`) 入口へ戻す
 */
describe("開く前の入口", () => {
  /** 入口の部品に自動起動の指定を付けた PMT に差し替える (`undefined` は記述子の無いもの) */
  function entry(auto: boolean | undefined): ResponseMessage[] {
    const [, ...rest] = carousel([startup("")]);
    return [
      {
        type: "pmt",
        components: [
          {
            pid: 0x140,
            componentId: 0x40,
            streamType: 0x0d,
            ...(auto === undefined
              ? {}
              : {
                  bxmlInfo: {
                    transmissionFormat: 0,
                    entryPointFlag: true,
                    entryPointInfo: {
                      autoStartFlag: auto,
                      documentResolution: 3,
                      useXML: false,
                      defaultVersionFlag: true,
                      independentFlag: true,
                      styleForTVFlag: false,
                      bmlMajorVersion: 1,
                      bmlMinorVersion: 0,
                    },
                  },
                }),
          },
        ],
      },
      ...rest,
    ];
  }
  const ENTRY_PATH = "/40/0000/startup.bml";

  test("自動起動の指定がある入口は、開く前から始める", async () => {
    const { bml } = open({ opened: () => false });
    feedAll(bml, [PROGRAM, ...entry(true)]);
    const { done } = await watch(() => bml.path === ENTRY_PATH);
    expect(done).toBe(true);
  });

  test("入口のモジュールが PMT より先に揃っても、PMT が来て指定が分かったら始める", async () => {
    const { bml } = open({ opened: () => false });
    const [pmt, ...rest] = entry(true);
    feedAll(bml, [PROGRAM, ...rest]);
    await watch(() => false, 50);
    expect(bml.path).toBeNull();
    feedAll(bml, [pmt!]);
    const { done } = await watch(() => bml.path === ENTRY_PATH);
    expect(done).toBe(true);
  });

  test("指定が無い入口は、開くまで始めない。開いたら始める", async () => {
    for (const auto of [false, undefined]) {
      let opened = false;
      const { bml } = open({ opened: () => opened });
      feedAll(bml, [PROGRAM, ...entry(auto)]);
      await watch(() => false, 50);
      expect(bml.path).toBeNull();
      opened = true;
      bml.open();
      const { done } = await watch(() => bml.path === ENTRY_PATH);
      expect(done).toBe(true);
    }
  });

  test("開いているものとして作ったエンジン (`opened` が無い) は、指定が無くても始める", async () => {
    const { bml } = open();
    feedAll(bml, [PROGRAM, ...entry(false)]);
    const { done } = await watch(() => bml.path === ENTRY_PATH);
    expect(done).toBe(true);
  });

  test("閉じたら入口から出直す。指定が無い入口は、閉じたら止めたまま", async () => {
    // 入口を読むたびに Ureg に 1 字足す (Ureg は局が替わらなければ残る)
    const counted = startup(
      "",
      'function start() { browser.Ureg[3] = browser.Ureg[3] + "s"; }',
    );
    let opened = true;
    const first = open({ opened: () => opened }).bml;
    feedAll(first, [
      PROGRAM,
      ...entry(true).slice(0, 1),
      ...carousel([counted]).slice(1),
    ]);
    expect((await watch(() => inside(first).ureg[3] === "s")).done).toBe(true);
    opened = false;
    first.reset();
    expect((await watch(() => inside(first).ureg[3] === "ss")).done).toBe(true);
    expect(first.path).toBe(ENTRY_PATH);

    let shown = true;
    const second = open({ opened: () => shown }).bml;
    feedAll(second, [PROGRAM, ...entry(false)]);
    expect((await watch(() => second.path === ENTRY_PATH)).done).toBe(true);
    shown = false;
    second.reset();
    await watch(() => false, 50);
    expect(second.path).toBeNull();
  });

  /** 画面は開く前の起動を断る。1 と答えると、文書は起動を求めたまま返らなくなる */
  test("開く前は、Hybridcast のアプリを開けないと答える", () => {
    let shown = false;
    const { bml } = open({
      opened: () => shown,
      ip: {
        connected: () => true,
        transmit: async () => ({
          resultCode: 0,
          status: "",
          body: new Uint8Array(),
        }),
        confirm: async () => null,
        get: async () => null,
      },
      hybridcast: {
        ready: () => true,
        start: () => true,
        startFrom: () => true,
      },
    });
    const host = bml as unknown as {
      canStartApp(): boolean;
      canFetchAit(): boolean;
    };
    expect([host.canStartApp(), host.canFetchAit()]).toEqual([false, false]);
    shown = true;
    expect([host.canStartApp(), host.canFetchAit()]).toEqual([true, true]);
  });
});

describe("epgTune", () => {
  const script = `function start() {
        var r = browser.epgTune(target);
        browser.Ureg[1] = "after:" + r;
    }`;

  test("別の局は呼ぶ側に任せ、受けられたら文書を閉じる (後のスクリプトは動かない)", async () => {
    const asked: Service[] = [];
    const { bml } = open({
      onTune: (service) => {
        asked.push(service);
        return true;
      },
    });
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        startup("", `var target = "arib://7FE7.-1.0428"; ${script}`),
      ]),
    ]);
    const { done } = await watch(() => asked.length > 0 && bml.path === null);
    expect(done).toBe(true);
    expect(asked).toEqual([
      {
        originalNetworkId: 0x7fe7,
        transportStreamId: 0x7fe1,
        serviceId: 0x428,
      },
    ]);
    await watch(() => false, 50);
    expect(inside(bml).ureg[1]).toBe("");
    // 局が変わるまでに前の局のモジュールが届き直しても、入口から出直して選局をリクエストし直さない
    feedAll(
      bml,
      carousel(
        [startup("", `var target = "arib://7FE7.-1.0428"; ${script}`)],
        2,
      ),
    );
    await watch(() => false, 100);
    expect(asked.length).toBe(1);
    expect(bml.path).toBeNull();
  });

  test("呼ぶ側が断る・呼ぶ側がいない (録画) なら NaN を返して続ける", async () => {
    for (const onTune of [() => false, undefined]) {
      const { bml, logs } = open(onTune === undefined ? {} : { onTune });
      // BinaryTable の行から引いた値と同じ、ただの文字列
      feedAll(bml, [
        PROGRAM,
        ...carousel([
          startup("", `var target = "arib://7fe7.7fe7.428"; ${script}`),
        ]),
      ]);
      const { done } = await watch(() => inside(bml).ureg[1] !== "");
      expect(done).toBe(true);
      expect(inside(bml).ureg[1]).toBe("after:NaN");
      expect(bml.path).toBe("/40/0000/startup.bml");
      expect(logs.some((line) => line.includes("選局できません"))).toBe(true);
    }
  });

  test("今の局 (arib://-1.-1.-1) は呼ぶ側に任せず入口から出直す", async () => {
    const asked: Service[] = [];
    const { bml } = open({ onTune: (service) => asked.push(service) > 0 });
    const restart = `var target = "arib://-1.-1.-1";
            function start() {
                browser.Ureg[2] = browser.Ureg[2] + "s";
                if (browser.Ureg[2] == "s") browser.epgTune(target);
            }`;
    feedAll(bml, [PROGRAM, ...carousel([startup("", restart)])]);
    // Ureg は局が替わらないので残る。2 回目の入口で止まる
    const { done } = await watch(
      () => inside(bml).ureg[2]?.endsWith("ss") === true,
    );
    expect(done).toBe(true);
    expect(asked).toEqual([]);
    expect(bml.path).toBe("/40/0000/startup.bml");
  });

  test("今の局が分からないまま -1 で書かれたら NaN", async () => {
    const { bml, logs } = open({ onTune: () => true });
    feedAll(
      bml,
      carousel([startup("", `var target = "arib://-1.-1.-1"; ${script}`)]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] !== "");
    expect(done).toBe(true);
    expect(inside(bml).ureg[1]).toBe("after:NaN");
    expect(logs.some((line) => line.includes("今の局が分からない"))).toBe(true);
  });
});

describe("面の大きさと縦横比", () => {
  test("720x480 の 4v3 は 4:3、16v9 と 960x540 は 16:9 で知らせる", async () => {
    for (const [style, want] of [
      [
        "resolution:720x480;display-aspect-ratio:4v3",
        { width: 720, height: 480, aspect: "4:3" },
      ],
      ["resolution:720x480", { width: 720, height: 480, aspect: "16:9" }],
      [
        "resolution:960x540;display-aspect-ratio:4v3",
        { width: 960, height: 540, aspect: "16:9" },
      ],
    ] as const) {
      const planes: Plane[] = [];
      const { bml } = open({ onLoad: (plane) => planes.push(plane) });
      feedAll(
        bml,
        carousel([bmlFile("startup.bml", "", "function start() {}", style)]),
      );
      const { done } = await watch(() => planes.length > 0);
      expect(done).toBe(true);
      expect(planes[0]).toEqual(want);
    }
  });

  test("16:9 の枠では 4:3 の面は左右の真ん中、16:9 は枠いっぱい", () => {
    const box = { width: 1600, height: 900 };
    expect(planeArea(box, { aspect: "4:3" })).toEqual({
      left: 200,
      top: 0,
      width: 1200,
      height: 900,
    });
    expect(planeArea(box, { aspect: "16:9" })).toEqual({
      left: 0,
      top: 0,
      width: 1600,
      height: 900,
    });
    // 縦に長い枠では幅を合わせて上下の真ん中
    expect(planeArea({ width: 400, height: 900 }, { aspect: "4:3" })).toEqual({
      left: 0,
      top: 300,
      width: 400,
      height: 300,
    });
  });
});

describe("16:9 の面の配置", () => {
  test("スマホの縦長の枠では上下の真ん中に収める", () => {
    expect(planeArea({ width: 400, height: 900 }, { aspect: "16:9" })).toEqual({
      left: 0,
      top: 337.5,
      width: 400,
      height: 225,
    });
  });

  test("横長の枠では左右の真ん中に収める", () => {
    expect(planeArea({ width: 1920, height: 900 }, { aspect: "16:9" })).toEqual(
      {
        left: 160,
        top: 0,
        width: 1600,
        height: 900,
      },
    );
  });
});

describe("MNG", () => {
  test("コマを CLUT の色の PNG にして渡し、回し終えたら pause と最後のコマを書く", async () => {
    const { bml } = open();
    // 2 コマ・くり返し 1 回 (TERM 無し)
    const data = Buffer.from(sampleMng()).toString("latin1");
    feedAll(
      bml,
      carousel([
        startup(
          '<object id="o" type="image/X-arib-mng" data="a.mng" streamstatus="play" style="left:0px;top:0px;width:64px;height:32px"/>',
          'function start() { browser.Ureg[1] = "ready"; }',
        ),
        ["a.mng", "image/X-arib-mng", data],
      ]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] === "ready");
    expect(done).toBe(true);
    const source = inside(bml).image("a.mng", "image/x-arib-mng");
    expect(source?.animation?.frames.length).toBe(2);
    expect(source?.animation?.iterations).toBe(1);
    expect(source?.url).toBe(source?.animation?.frames[0]?.url ?? "");
    // 同じ文書のうちは作り直さない
    expect(inside(bml).image("a.mng", "image/x-arib-mng")).toBe(source);
  });
});

describe("イベントメッセージ (EventMessageFired)", () => {
  /** 部品 `component` のストリーム記述子。すぐ起きるイベントメッセージ 1 つ */
  const eventOn = (
    component: number,
    options: { group?: number; dataEventId?: number; id?: number } = {},
  ): ResponseMessage => ({
    type: "esEventUpdated",
    componentId: component,
    dataEventId: options.dataEventId ?? 1,
    events: [
      {
        type: "immediateEvent",
        eventMessageGroupId: options.group ?? 0,
        timeMode: 0,
        eventMessageType: 0,
        eventMessageId: ((options.id ?? 3) << 8) | 1,
        privateDataByte: [0x42, 0x41, 0x4c, 0x4c],
      },
    ],
  });
  const script = `function start() { browser.Ureg[1] = "ready"; }
        function fired() {
            var e = document.currentEvent;
            browser.Ureg[2] = e.privateData + "|" + e.esRef + "|" + e.messageId + "|" + e.messageGroupId;
            browser.Ureg[3] = browser.Ureg[3] + "|" + e.messageId + "." + e.messageVersion;
        }`;
  /** 文書を開き、`ready` になるまで待つ */
  async function opening(beitem: string): Promise<Bml> {
    return (await openingLogged(beitem)).bml;
  }
  /** `opening` と同じ。エンジンが出力したものも返す */
  async function openingLogged(
    beitem: string,
  ): Promise<{ bml: Bml; logs: string[] }> {
    const { bml, logs } = open();
    feedAll(
      bml,
      carousel([
        startup(
          `<bevent><beitem id="e" type="EventMessageFired" subscribe="subscribe" onoccur="fired();" ${beitem}/></bevent>`,
          script,
        ),
      ]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] === "ready");
    expect(done).toBe(true);
    return { bml, logs };
  }
  /** イベントメッセージの出力だけ */
  const eventLogs = (logs: string[]) =>
    logs.filter((line) => line.includes("イベントメッセージ"));

  test("文書と別の部品 (DII の無い部品) で送られたものも、今の文書の回と同じなら起こす", async () => {
    const bml = await opening('es_ref="/41"');
    bml.feed(eventOn(0x41));
    const { done } = await watch(() => inside(bml).ureg[2] !== "", 2_000);
    expect(done).toBe(true);
    expect(inside(bml).ureg[2]).toBe("BALL|/41|3|0");
  });

  test("message_group_id 0 は、今の文書の回 (data_event_id) と違えば起こさない", async () => {
    const bml = await opening('es_ref="/41"');
    bml.feed(eventOn(0x41, { dataEventId: 2 }));
    await watch(() => false, 200);
    expect(inside(bml).ureg[2]).toBe("");
  });

  test("message_group_id 1 は、回が違っても起こす", async () => {
    const bml = await opening('es_ref="/41" message_group_id="1"');
    bml.feed(eventOn(0x41, { group: 1, dataEventId: 2 }));
    const { done } = await watch(() => inside(bml).ureg[2] !== "", 2_000);
    expect(done).toBe(true);
    expect(inside(bml).ureg[2]).toBe("BALL|/41|3|1");
  });

  test("es_ref の部品と違う部品で送られたものは起こさない", async () => {
    const bml = await opening('es_ref="/41"');
    bml.feed(eventOn(0x42));
    await watch(() => false, 200);
    expect(inside(bml).ureg[2]).toBe("");
  });

  test("1 つのストリーム記述子に並んだものを、届いた順にどれも起こす。送り直されたものは起こさない", async () => {
    const bml = await opening('es_ref="/41" message_group_id="1"');
    const section: ResponseMessage = {
      type: "esEventUpdated",
      componentId: 0x41,
      dataEventId: 1,
      events: [
        [1, 7],
        [2, 4],
        [1, 8],
      ].map(([id, version]) => ({
        type: "immediateEvent" as const,
        eventMessageGroupId: 1,
        timeMode: 0 as const,
        eventMessageType: 0,
        eventMessageId: (id! << 8) | version!,
        privateDataByte: [],
      })),
    };
    bml.feed(section);
    bml.feed(section);
    const { done } = await watch(
      () => inside(bml).ureg[3]!.split("|").length > 3,
      2_000,
    );
    expect(done).toBe(true);
    await watch(() => false, 200);
    // 同じ message_id のバージョン違い (1.7 と 1.8) も、送り直されたときに起こし直さない
    expect(inside(bml).ureg[3]).toBe("|1.7|2.4|1.8");
  });

  test("起こしたか、起こさなかった理由を、扱いが変わったときだけ出力する", async () => {
    const { bml, logs } = await openingLogged('es_ref="/41"');
    bml.feed(eventOn(0x41, { dataEventId: 2 }));
    bml.feed(eventOn(0x41, { dataEventId: 2 }));
    bml.feed(eventOn(0x42));
    bml.feed(eventOn(0x41, { group: 1 }));
    bml.feed(eventOn(0x41));
    bml.feed(eventOn(0x41));
    expect(eventLogs(logs)).toEqual([
      "イベントメッセージ (部品 /41・グループ 0・message_id 3・message_version 1・回 2) を起こしませんでした: 回が今の文書 (1) と違います",
      "イベントメッセージ (部品 /42・グループ 0・message_id 3・message_version 1・回 1) を起こしませんでした: 部品が beitem (/41) と違います",
      "イベントメッセージ (部品 /41・グループ 1・message_id 3・message_version 1・回 1) を起こしませんでした: グループが beitem (0) と違います",
      "イベントメッセージ (部品 /41・グループ 0・message_id 3・message_version 1・回 1) を起こしました",
    ]);
  });

  test("時刻指定のものは、受け取ったことを出力して起こさない", async () => {
    const { bml, logs } = await openingLogged('es_ref="/41"');
    bml.feed({
      type: "esEventUpdated",
      componentId: 0x41,
      dataEventId: 1,
      events: [
        {
          type: "nptEvent",
          eventMessageGroupId: 0,
          timeMode: 2,
          eventMessageType: 0,
          eventMessageNPT: 90_000,
          eventMessageId: 0x0301,
          privateDataByte: [],
        },
      ],
    });
    await watch(() => false, 200);
    expect(inside(bml).ureg[2]).toBe("");
    expect(eventLogs(logs)).toEqual([
      "時刻指定のイベントメッセージ (部品 /41・グループ 0・message_id 3・message_version 1・回 1) を受け取りました。NPT が達するまで起こしません",
    ]);
  });
});

describe("NPT (getNPT・NPT の TimerFired)", () => {
  /** 時刻 `at` (ミリ秒) に NPT `npt` (ミリ秒) で、そこから進む参照 */
  const nptAt = (at: number, npt: number): ResponseMessage => ({
    type: "nptUpdated",
    componentId: 0x41,
    reference: {
      type: "nptReference",
      postDiscontinuityIndicator: false,
      dsmContentId: 0,
      STCReference: 0,
      NPTReference: npt * 90,
      scaleNumerator: 1,
      scaleDenominator: 1,
    },
    stc: 0,
    timeUnixMillis: at,
  });
  const script = `function start() { browser.Ureg[1] = "ready"; }
        function read() { browser.Ureg[3] = "" + browser.getNPT(); }
        function fired() { browser.Ureg[4] = "fired:" + browser.getNPT(); }
        function referred() { browser.Ureg[5] = browser.Ureg[5] + "|" + browser.getNPT(); }
        function again() {
            browser.Ureg[6] = browser.Ureg[6] + "|" + browser.getNPT();
            document.getElementById("t").timeValue = "" + (browser.getNPT() + 200);
        }`;

  async function opening(
    shownAt: () => number | null,
    timer = "",
  ): Promise<Bml> {
    const { bml } = open({ shownAt });
    feedAll(
      bml,
      carousel([
        startup(
          `<bevent><beitem type="EventMessageFired" subscribe="subscribe" onoccur="read();" es_ref="/41" message_group_id="1"/>${timer}</bevent>`,
          script,
        ),
      ]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] === "ready");
    expect(done).toBe(true);
    return bml;
  }

  /** 文書に getNPT を読ませて返す。すぐ起きるイベントメッセージを送る (同じ id は 1 回しか起きないので、毎回変える) */
  let asked = 0;
  async function read(bml: Bml): Promise<string> {
    const ureg = inside(bml).ureg;
    ureg[3] = "";
    asked++;
    bml.feed({
      type: "esEventUpdated",
      componentId: 0x41,
      dataEventId: 1,
      events: [
        {
          type: "immediateEvent",
          eventMessageGroupId: 1,
          timeMode: 0,
          eventMessageType: 0,
          eventMessageId: ((asked & 0xff) << 8) | 1,
          privateDataByte: [],
        },
      ],
    });
    const { done } = await watch(() => ureg[3] !== "", 2_000);
    expect(done).toBe(true);
    return ureg[3]!;
  }

  test("getNPT は届いた参照とコマの時刻から進み、止めれば止まり、飛べば付いてくる。届くまでは NaN", async () => {
    let shown = 10_000;
    const bml = await opening(() => shown);
    expect(await read(bml)).toBe("NaN");
    bml.feed(nptAt(10_000, 5_000));
    shown = 12_500;
    expect(await read(bml)).toBe("7500");
    // 止めている (コマの時刻が進まない)
    expect(await read(bml)).toBe("7500");
    // シーク
    shown = 70_000;
    expect(await read(bml)).toBe("65000");
    // コマの時刻が分からなくなった
    shown = Number.NaN;
    expect(await read(bml)).toBe("NaN");
  });

  test("NPT の TimerFired は、NPT が time_value (ミリ秒) に達したら 1 秒の刻みを待たずに 1 回だけ起きる", async () => {
    const started = performance.now();
    // コマは等速で進む
    const shown = () => 10_000 + (performance.now() - started);
    const bml = await opening(
      shown,
      '<beitem type="TimerFired" subscribe="subscribe" time_mode="NPT" time_value="5600" onoccur="fired();"/>',
    );
    const ureg = inside(bml).ureg;
    expect(ureg[4]).toBe("");
    // いまの NPT が 5 秒
    bml.feed(nptAt(shown(), 5_000));
    const { done } = await watch(() => ureg[4] !== "", 3_000);
    expect(done).toBe(true);
    const npt = Number(ureg[4]!.replace("fired:", ""));
    expect(npt).toBeGreaterThanOrEqual(5_600);
    // 刻み (1 秒) を待たず、達した所で起きる
    expect(npt).toBeLessThan(5_600 + 300);
    ureg[4] = "";
    await watch(() => false, 1_200);
    expect(ureg[4]).toBe("");
  });

  test("NPT が分からない間は、NPT の TimerFired を起こさない", async () => {
    const bml = await opening(
      () => 10_000,
      '<beitem type="TimerFired" subscribe="subscribe" time_mode="NPT" time_value="0" onoccur="fired();"/>',
    );
    await watch(() => false, 1_200);
    expect(inside(bml).ureg[4]).toBe("");
  });

  test("NPTReferred は、コマの時刻が参照の時刻に達してから起き、getNPT が読める。参照が替わるたびに 1 回ずつ起きる", async () => {
    let shown = 10_000;
    const bml = await opening(
      () => shown,
      '<beitem type="NPTReferred" subscribe="subscribe" es_ref="/41" onoccur="referred();"/>',
    );
    const ureg = inside(bml).ureg;
    // ライブでは参照がコマより先に届く。コマが参照の時刻 (20 秒) に達するまでは起こさない
    const first = nptAt(20_000, 5_000);
    bml.feed(first);
    await watch(() => false, 1_200);
    expect(ureg[5]).toBe("");
    shown = 20_500;
    expect((await watch(() => ureg[5] !== "", 2_000)).done).toBe(true);
    expect(ureg[5]).toBe("|5500");
    // 同じ参照を配り直されても起こさない (遅れて繋いだときの配り直し)
    bml.feed(first);
    await watch(() => false, 1_200);
    expect(ureg[5]).toBe("|5500");
    // 次の場面の参照
    shown = 30_000;
    bml.feed(nptAt(30_000, 0));
    expect((await watch(() => ureg[5] !== "|5500", 2_000)).done).toBe(true);
    expect(ureg[5]).toBe("|5500|0");
  });

  test("NPT の TimerFired は、time_value を書き換えると新しい値でもう一度起きる", async () => {
    const started = performance.now();
    const shown = () => 10_000 + (performance.now() - started);
    const bml = await opening(
      shown,
      '<beitem id="t" type="TimerFired" subscribe="subscribe" time_mode="NPT" time_value="5100" onoccur="again();"/>',
    );
    const ureg = inside(bml).ureg;
    bml.feed(nptAt(shown(), 5_000));
    const { done } = await watch(() => ureg[6]!.split("|").length > 2, 3_000);
    expect(done).toBe(true);
  });
});

describe("ライブのように流し続けても、持つものと占める時間が一定に収まる", () => {
  /** 入口の部品のモジュール 1 つ */
  const moduleOf = (
    id: number,
    version: number,
    files: [string, string, string][],
  ): ResponseMessage => ({
    type: "moduleDownloaded",
    componentId: 0x40,
    moduleId: id,
    version,
    dataEventId: 1,
    files: files.map(([name, type, body]) => {
      const [major = "text", minor = "plain"] = type.split("/");
      return {
        contentLocation: name,
        contentType: media(major, minor),
        dataBase64: Buffer.from(body, "latin1").toString("base64"),
      };
    }),
  });
  const diiOf = (modules: [number, number][]): ResponseMessage => ({
    type: "moduleListUpdated",
    componentId: 0x40,
    modules: modules.map(([id, version]) => ({ id, version, size: 1 })),
    dataEventId: 1,
  });
  const eventOf = (id: number, version: number): ResponseMessage => ({
    type: "esEventUpdated",
    componentId: 0x40,
    dataEventId: 1,
    events: [
      {
        type: "immediateEvent",
        eventMessageGroupId: 0,
        timeMode: 0,
        eventMessageType: 0,
        eventMessageId: (id << 8) | version,
        privateDataByte: [0x41, 0x42],
      },
    ],
  });
  const PMT: ResponseMessage = {
    type: "pmt",
    components: [{ pid: 0x140, componentId: 0x40, streamType: 0x0d }],
  };

  /** 作った blob: の URL のうち、まだ返していないものを数える */
  function countUrls(): { live: () => number; restore: () => void } {
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    const made = new Set<string>();
    URL.createObjectURL = (
      object: Parameters<typeof URL.createObjectURL>[0],
    ) => {
      const url = create.call(URL, object);
      made.add(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      made.delete(url);
      revoke.call(URL, url);
    };
    return {
      live: () => made.size,
      restore: () => {
        URL.createObjectURL = create;
        URL.revokeObjectURL = revoke;
      },
    };
  }

  /** エンジンの中で、長く流すと増えうるもの */
  const engine = (bml: Bml) =>
    bml as unknown as {
      ureg: string[];
      queue: unknown[];
      timers: Map<number, unknown>;
      missingImages: Set<string>;
      reported: Set<string>;
      halted: boolean;
      resources: { cache: Map<string, unknown>; pending: unknown[] };
    };

  test("バージョンの更新・イベントメッセージ・TOT を何千回流しても、増え続けない", async () => {
    const urls = countUrls();
    try {
      // 実行の上限で止めずに、持つものだけを見る (流す速さはライブの何百倍)。時計はライブと同じ TOT
      const { bml, logs } = open({ clock: () => null, budget: { ratio: 1 } });
      // 本番の局の書き方に寄せる: 1 回きりのタイマーをハンドラのたびに作り直す (chkRen)、
      // バージョンが上がったら押さえ直して字を書き換える、イベントのたびに消さないタイマーを足す (後始末し忘れ)
      const script = `var n = 0, m = 0;
                function start() { browser.setInterval("chk();", 1, 1); browser.Ureg[1] = "ready"; }
                function chk() { browser.setInterval("chk();", 1, 1); }
                function updated() {
                    n++;
                    browser.lockModuleOnMemory("/40/0001");
                    document.getElementById("t").firstChild.data = "u" + n;
                    browser.Ureg[2] = "" + n;
                }
                function locked() { browser.unlockModuleOnMemory("/40/0001"); }
                function fired() { m++; browser.Ureg[3] = "" + m; browser.setInterval("leak();", 100000, 0); }
                function leak() {}`;
      const body = `<object type="image/jpeg" data="/40/0001/img.jpg" style="left:0px;top:0px;width:100px;height:50px"/>
                <p id="t" style="left:0px;top:60px;width:200px;height:30px"></p>
                <bevent>
                <beitem id="u" type="ModuleUpdated" module_ref="/40/0001" subscribe="subscribe" onoccur="updated();"/>
                <beitem id="l" type="ModuleLocked" module_ref="/40/0001" subscribe="subscribe" onoccur="locked();"/>
                <beitem id="e" type="EventMessageFired" subscribe="subscribe" onoccur="fired();"/>
                </bevent>`;
      feedAll(bml, [
        PMT,
        diiOf([
          [0, 1],
          [1, 0],
        ]),
        moduleOf(0, 1, [startup(body, script)]),
        moduleOf(1, 0, [["img.jpg", "image/jpeg", "jpeg0"]]),
      ]);
      const { done } = await watch(() => engine(bml).ureg[1] === "ready");
      expect(done).toBe(true);

      let longest = 0;
      let last = performance.now();
      for (let round = 1; round <= 3000; round++) {
        const version = round & 0xff;
        feedAll(bml, [
          diiOf([
            [0, 1],
            [1, version],
          ]),
          moduleOf(1, version, [["img.jpg", "image/jpeg", `jpeg${round}`]]),
          eventOf(round % 200, version),
          // ライブは同じセクションが何度も来る
          eventOf(round % 200, version),
          {
            type: "currentTime",
            timeUnixMillis: Date.UTC(2026, 9, 12, 3) + round * 1000,
          },
        ]);
        if (round % 10 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          const now = performance.now();
          longest = Math.max(longest, now - last);
          last = now;
        }
      }
      await watch(() => false, 300);
      const inner = engine(bml);
      // ストリームは届いている (ハンドラが動いた)
      expect(Number(inner.ureg[2])).toBeGreaterThan(10);
      expect(Number(inner.ureg[3])).toBeGreaterThan(10);
      expect(inner.halted).toBe(false);
      expect(bml.path).toBe("/40/0000/startup.bml");
      // 持つものは一定
      expect(inner.queue.length).toBeLessThanOrEqual(MAX_QUEUE);
      expect(inner.timers.size).toBeLessThanOrEqual(MAX_TIMERS);
      expect(inner.resources.cache.size).toBeLessThanOrEqual(2);
      expect(inner.resources.pending.length).toBeLessThanOrEqual(1);
      expect(inner.missingImages.size).toBeLessThanOrEqual(1);
      expect(inner.reported.size).toBeLessThan(10);
      // 画像の URL は今のバージョンのぶんだけ (バージョンが上がるたびに返す)
      expect(urls.live()).toBeLessThanOrEqual(2);
      expect(logs.some((line) => line.includes("タイマーが"))).toBe(true);
      // メインスレッドが空かなかった間は短いまま (流し込む側の 10 回ぶんを含めて)
      expect(longest).toBeLessThan(200);
    } finally {
      urls.restore();
    }
  }, 120_000);

  test("ハンドラが届かないモジュールを待って止まっている間に来たイベントは、上限を超えたら捨てる", async () => {
    const { bml, logs } = open();
    // モジュール 2 は DII にあるが届かない。BinaryTable で待ったまま、次のハンドラが動けない
    const script = `function start() {
                browser.Ureg[1] = "waiting";
                var t = new BinaryTable("/40/0002/x.bin", "0,U:1B");
                browser.Ureg[1] = "never";
            }
            function fired() {}`;
    const body =
      '<bevent><beitem id="e" type="EventMessageFired" subscribe="subscribe" onoccur="fired();"/></bevent>';
    feedAll(bml, [
      PMT,
      diiOf([
        [0, 1],
        [2, 1],
      ]),
      moduleOf(0, 1, [startup(body, script)]),
    ]);
    const { done } = await watch(() => engine(bml).ureg[1] === "waiting");
    expect(done).toBe(true);
    for (let i = 0; i < 4000; i++) bml.feed(eventOf(i % 250, (i >> 4) & 0xff));
    await watch(() => false, 100);
    expect(engine(bml).ureg[1]).toBe("waiting");
    expect(engine(bml).queue.length).toBeLessThanOrEqual(MAX_QUEUE);
    expect(
      logs.filter((line) => line.includes("溢れた分を捨てます")).length,
    ).toBe(1);
  });
});

describe("主音声の切り替え (setMainAudioStream)", () => {
  const pmt = (audios: number[]): ResponseMessage => ({
    type: "pmt",
    components: [
      { pid: 0x100, componentId: 0x00, streamType: 0x02 },
      ...audios.map((tag) => ({
        pid: 0x1000 + tag,
        componentId: tag,
        streamType: 0x0f,
      })),
      { pid: 0x140, componentId: 0x40, streamType: 0x0d },
    ],
  });

  test("PMT の音声の何本目かを呼ぶ側に渡し、1 本目と、番組が替わって ES が無くなったときはふだんの音声に戻す", () => {
    const chosen: (number | null)[] = [];
    const { bml } = open({ onMainAudio: (index) => chosen.push(index) });
    const host = bml as unknown as {
      setMainAudio(ref: string): boolean;
      mainAudioRef(): string;
    };
    bml.feed(pmt([0x10, 0x70, 0x71, 0x72]));
    expect(host.mainAudioRef()).toBe("/10");
    // 音声でない部品・PMT に無い部品は替えない
    expect(host.setMainAudio("/40")).toBe(false);
    expect(host.setMainAudio("/73")).toBe(false);
    // いまの局を明示した書き方 (/-1/71) も、音声の object の data と同じく受ける
    expect(host.setMainAudio("/-1/71")).toBe(true);
    expect(host.mainAudioRef()).toBe("/71");
    expect(host.setMainAudio("/10")).toBe(true);
    expect(host.setMainAudio("/72")).toBe(true);
    // 同じ PMT が届き直しても渡し直さない。順番が替わって何本目かが変わったら渡し直す
    bml.feed(pmt([0x10, 0x70, 0x71, 0x72]));
    bml.feed(pmt([0x10, 0x72, 0x70]));
    expect(host.mainAudioRef()).toBe("/72");
    bml.feed(pmt([0x10]));
    expect(host.mainAudioRef()).toBe("/10");
    expect(chosen).toEqual([2, null, 3, 1, null]);
  });

  test("部品タグの無い音声の ES も数に入れる (画面の再生と ffmpeg の 0:a:<n> と同じ数え方)", () => {
    const chosen: (number | null)[] = [];
    const { bml } = open({ onMainAudio: (index) => chosen.push(index) });
    const host = bml as unknown as {
      setMainAudio(ref: string): boolean;
      mainAudioRef(): string;
    };
    // PMT の 1 本目の AAC に部品タグが無い。components には出ず、audios に null で並ぶ
    bml.feed({
      type: "pmt",
      components: [
        { pid: 0x1010, componentId: 0x10, streamType: 0x0f },
        { pid: 0x1070, componentId: 0x70, streamType: 0x0f },
        { pid: 0x140, componentId: 0x40, streamType: 0x0d },
      ],
      audios: [null, 0x10, 0x70],
    });
    // 1 本目は部品タグが分からないので /10
    expect(host.mainAudioRef()).toBe("/10");
    expect(host.setMainAudio("/70")).toBe(true);
    expect(host.setMainAudio("/10")).toBe(true);
    expect(chosen).toEqual([2, 1]);
  });

  test("データ放送を閉じたら (reset) ふだんの音声に戻す。別の局へ移るときは戻す指示を出さない", () => {
    for (const leave of ["reset", "tune"] as const) {
      const chosen: (number | null)[] = [];
      const { bml } = open({
        onMainAudio: (index) => chosen.push(index),
        onTune: () => true,
      });
      const host = bml as unknown as {
        setMainAudio(ref: string): boolean;
        mainAudioRef(): string;
        tune(ref: string): unknown;
      };
      feedAll(bml, [PROGRAM, pmt([0x10, 0x70, 0x71])]);
      expect(host.setMainAudio("/71")).toBe(true);
      if (leave === "reset") bml.reset();
      else host.tune("arib://7fe7.7fe7.0428");
      expect(chosen).toEqual(leave === "reset" ? [2, null] : [2]);
      expect(host.mainAudioRef()).toBe("/10");
    }
  });

  test("引数を読めないときは、読めないと記録に出す (PMT の音声に無いとは出さない)", () => {
    const { bml, logs } = open({ onMainAudio: () => {} });
    const host = bml as unknown as { setMainAudio(ref: string): boolean };
    bml.feed(pmt([0x10, 0x70]));
    expect(host.setMainAudio("70")).toBe(false);
    expect(host.setMainAudio("/71")).toBe(false);
    expect(logs).toEqual([
      "setMainAudioStream(70) は部品を指す書き方 (/70 の形) ではありません",
      "setMainAudioStream(/71) は PMT の音声にありません",
    ]);
  });
});

describe("音声の object で主音声を替える", () => {
  const withAudio: ResponseMessage = {
    type: "pmt",
    components: [
      { pid: 0x1010, componentId: 0x10, streamType: 0x0f },
      { pid: 0x1070, componentId: 0x70, streamType: 0x0f },
      { pid: 0x1071, componentId: 0x71, streamType: 0x0f },
      { pid: 0x140, componentId: 0x40, streamType: 0x0d },
    ],
  };
  const RADIO =
    '<object id="radio" type="audio/X-arib-mpeg2-aac" data="/70" streamstatus="play"/>';
  /** 移った先の文書。音声の object は無い。読み込んだら Ureg[1] に印を付ける */
  const NEXT = bmlFile(
    "next.bml",
    "",
    'function start() { browser.Ureg[1] = "next"; }',
  );

  test("音声の object の data を書き換えたら、その ES を主音声にする (objectChanged)", async () => {
    const chosen: (number | null)[] = [];
    const { bml } = open({ onMainAudio: (index) => chosen.push(index) });
    const [, ...rest] = carousel([
      startup(
        RADIO,
        'function start() { document.getElementById("radio").data = "/71"; }',
      ),
    ]);
    feedAll(bml, [withAudio, ...rest]);
    const { done } = await watch(() => chosen.length >= 2);
    expect(done).toBe(true);
    expect(chosen).toEqual([1, 2]);
  });

  test("PMT が文書より後に届いても、音声の object が指す ES が PMT に入ったらその音声にする", async () => {
    const chosen: (number | null)[] = [];
    const { bml, logs } = open({ onMainAudio: (index) => chosen.push(index) });
    // 先に届く PMT にはデータ放送の部品しか無い
    feedAll(
      bml,
      carousel([
        startup(RADIO, 'function start() { browser.Ureg[1] = "on"; }'),
      ]),
    );
    const { done } = await watch(() => inside(bml).ureg[1] === "on");
    expect(done).toBe(true);
    expect(chosen).toEqual([]);
    expect(logs.some((line) => line.includes("音声の object"))).toBe(true);
    bml.feed(withAudio);
    expect(chosen).toEqual([1]);
  });

  test("setMainAudioStream で選んだ音声は、音声の object が止まっても無くなっても戻さない", async () => {
    const chosen: (number | null)[] = [];
    const { bml } = open({ onMainAudio: (index) => chosen.push(index) });
    const [, ...rest] = carousel([
      startup(
        `${RADIO}<object id="tv" type="video/X-arib-mpeg2" data="/00"/>`,
        `function start() {
          document.getElementById("tv").setMainAudioStream("/71");
          document.getElementById("radio").streamStatus = "stop";
          browser.launchDocument("next.bml", "cut");
        }`,
      ),
      NEXT,
    ]);
    feedAll(bml, [withAudio, ...rest]);
    const { done } = await watch(() => inside(bml).ureg[1] === "next");
    expect(done).toBe(true);
    // object で /70 (1 本目)、setMainAudioStream で /71 (2 本目)。止めても移っても渡し直さない
    expect(chosen).toEqual([1, 2]);
    expect((bml as unknown as { mainAudioRef(): string }).mainAudioRef()).toBe(
      "/71",
    );
  });

  test("音声の object で選んだ音声は、object の無い文書へ移ったら戻す", async () => {
    const chosen: (number | null)[] = [];
    const { bml } = open({ onMainAudio: (index) => chosen.push(index) });
    const [, ...rest] = carousel([
      startup(
        RADIO,
        'function start() { browser.launchDocument("next.bml", "cut"); }',
      ),
      NEXT,
    ]);
    feedAll(bml, [withAudio, ...rest]);
    const { done } = await watch(() => inside(bml).ureg[1] === "next");
    expect(done).toBe(true);
    expect(chosen).toEqual([1, null]);
  });

  test("再生の音声の object の ES を主音声にし、止めたらふだんの音声に戻す。様子は記録に出す", async () => {
    const chosen: (number | null)[] = [];
    const { bml, logs } = open({ onMainAudio: (index) => chosen.push(index) });
    const [, ...rest] = carousel([
      startup(
        '<object id="radio" type="audio/X-arib-mpeg2-aac" data="/70" streamstatus="play"/>',
        `function start() {}`,
      ),
    ]);
    feedAll(bml, [withAudio, ...rest]);
    const { done } = await watch(() => chosen.length > 0);
    expect(done).toBe(true);
    expect(chosen).toEqual([1]);
    expect(logs.some((line) => line.includes("音声の object"))).toBe(true);

    const host = bml as unknown as {
      stream(element: unknown, status: string): void;
      doc: { getElementById(id: string): unknown } | null;
    };
    host.stream(host.doc!.getElementById("radio"), "stop");
    expect(chosen).toEqual([1, null]);
  });
});

/*
 * **キーの組** (TR-B14 第二分冊 5.3.1 表 5-5。web-bml の `keyCodeToKeyGroup` と同じ表)。
 * データ 1・2 (25・26) はどの組にも無いので、used-key-list に何を書いても文書に届かない
 */
describe("キーの組 (used-key-list)", () => {
  test("十字・決定・戻るは basic、色は data-button、数字 (0〜12) は numeric-tuning", () => {
    for (const code of [1, 2, 3, 4, 18, 19])
      expect(keyGroup(code)).toBe("basic");
    for (const code of [21, 22, 23, 24])
      expect(keyGroup(code)).toBe("data-button");
    for (let code = 5; code <= 17; code++)
      expect(keyGroup(code)).toBe("numeric-tuning");
  });

  test("d (20) とデータ 1・2 (25・26) はどの組にも入らない", () => {
    for (const code of [20, 25, 26]) expect(keyGroup(code)).toBeNull();
  });

  test("キーボードの e・f は割り当てない (f はプレイヤーの全画面に残す)。d・色・数字は割り当てる", () => {
    expect(aribKey("e")).toBe(-1);
    expect(aribKey("f")).toBe(-1);
    expect(aribKey("F")).toBe(-1);
    expect(aribKey("d")).toBe(20);
    expect(aribKey("B")).toBe(21);
    expect(aribKey("7")).toBe(12);
  });

  test("d は used-key-list を見ずに DataButtonPressed を起こす", async () => {
    const { bml } = open();
    feedAll(
      bml,
      carousel([
        bmlFile(
          "startup.bml",
          '<bevent><beitem id="d" type="DataButtonPressed" subscribe="subscribe" onoccur="pressed();"/></bevent>',
          'function start() { browser.Ureg[1] = "ready"; } function pressed() { browser.Ureg[2] = "d"; }',
          "resolution:960x540;used-key-list:none",
        ),
      ]),
    );
    expect((await watch(() => inside(bml).ureg[1] === "ready")).done).toBe(
      true,
    );
    bml.key(20, true);
    bml.key(20, false);
    expect((await watch(() => inside(bml).ureg[2] === "d")).done).toBe(true);
  });
});

/** 取得を待っている画像と「無い」と決めた画像は、名前が増え続けても `MAX_IMAGES` までしか持たない */
describe("画像の待ちと「無い」の上限", () => {
  const images = (bml: Bml) =>
    bml as unknown as {
      waitingImages: Set<string>;
      missingImages: Set<string>;
      imagesDeferred: boolean;
    };

  async function ready(): Promise<Bml> {
    const { bml } = open();
    feedAll(
      bml,
      carousel([
        startup("", 'function start() { browser.Ureg[1] = "ready"; }'),
      ]),
    );
    expect((await watch(() => inside(bml).ureg[1] === "ready")).done).toBe(
      true,
    );
    return bml;
  }

  test("返らない取得は上限より多く始めない。待ちが 1 つ終わったら描き直す", async () => {
    const bml = await ready();
    const resolvers: (() => void)[] = [];
    inside(bml).resources.fetch = () =>
      new Promise<void>((resolve) => resolvers.push(resolve));
    for (let i = 0; i < MAX_IMAGES + 50; i++)
      inside(bml).image(`/40/0002/a${i}.jpg`, "image/jpeg");
    expect(images(bml).waitingImages.size).toBe(MAX_IMAGES);
    expect(resolvers).toHaveLength(MAX_IMAGES);
    expect(images(bml).imagesDeferred).toBe(true);

    // 1 つが「無い」で終わっても、始めなかった画像のために描き直す
    resolvers[0]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(images(bml).imagesDeferred).toBe(false);
    expect(images(bml).waitingImages.size).toBe(MAX_IMAGES - 1);
    inside(bml).image(`/40/0002/a${MAX_IMAGES}.jpg`, "image/jpeg");
    expect(resolvers).toHaveLength(MAX_IMAGES + 1);
  });

  test("取れなかった通信の画像は、文書を替えたらもう一度取得する", async () => {
    const url = "https://www.example.com/a.jpg";
    let asked = 0;
    const { bml } = open({
      ip: {
        connected: () => true,
        transmit: async () => ({
          resultCode: 0,
          status: "",
          body: new Uint8Array(),
        }),
        confirm: async () => null,
        get: async () => {
          asked++;
          return null;
        },
      },
    });
    const ureg = inside(bml).ureg;
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        startup(
          '<a id="go" href="next.bml">x</a>',
          'function start() { document.getElementById("go").focus(); browser.Ureg[1] = "ready"; }',
        ),
        bmlFile(
          "next.bml",
          "",
          'function start() { browser.Ureg[1] = "next"; }',
        ),
      ]),
    ]);
    expect((await watch(() => ureg[1] === "ready")).done).toBe(true);
    const draw = async () => {
      inside(bml).image(url, "image/jpeg");
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await draw();
    await draw();
    expect(asked).toBe(1);
    bml.key(18, true);
    bml.key(18, false);
    expect((await watch(() => ureg[1] === "next")).done).toBe(true);
    await draw();
    expect(asked).toBe(2);
  });

  test("「無い」は古いものから消して、上限を超えない", async () => {
    const bml = await ready();
    inside(bml).resources.fetch = async () => undefined;
    const count = MAX_IMAGES + 50;
    for (let i = 0; i < count; i++) {
      inside(bml).image(`/40/0002/a${i}.jpg`, "image/jpeg");
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const missing = images(bml).missingImages;
    expect(missing.size).toBe(MAX_IMAGES);
    expect(images(bml).waitingImages.size).toBe(0);
    // 新しいものは残り、最初のものは消えている
    expect([...missing].some((key) => key.endsWith(`/a${count - 1}.jpg`))).toBe(
      true,
    );
    expect([...missing].some((key) => key.endsWith("/a0.jpg"))).toBe(false);
  });
});

describe("キーを離す", () => {
  test("決定を押している間にフォーカスが外れたら (releaseKeys)、押している間の見た目を戻す", async () => {
    const { bml } = open();
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        bmlFile(
          "startup.bml",
          '<a id="go">x</a>',
          'function start() { document.getElementById("go").focus(); browser.Ureg[1] = "ready"; }',
        ),
      ]),
    ]);
    const { done } = await watch(() => inside(bml).ureg[1] === "ready");
    expect(done).toBe(true);
    const focused = () =>
      (bml as unknown as { focusedElement: { state: string } | null })
        .focusedElement;
    bml.key(18, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(focused()?.state).toBe("active");
    bml.releaseKeys();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(focused()?.state).toBe("focus");
  });
});

describe("input の文字入力", () => {
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50));

  /** 欄 (nav-index 0) と、下に移る先の p (nav-index 1)。onchange で Ureg[2] に値を書く */
  async function start(attrs: string) {
    const asked: TextInputRequest[] = [];
    let answer: (value: string | null) => void = () => {};
    const { bml } = open({
      onTextInput: (request) => {
        asked.push(request);
        return new Promise((resolve) => (answer = resolve));
      },
    });
    feedAll(bml, [
      PROGRAM,
      ...carousel([
        bmlFile(
          "startup.bml",
          `<input id="f" ${attrs} onchange="changed();" style="left:0px;top:0px;width:200px;height:30px;nav-index:0;nav-down:1"/><p style="left:0px;top:40px;width:200px;height:30px;nav-index:1">x</p>`,
          'function start() { browser.Ureg[1] = "ready"; } function changed() { browser.Ureg[2] = document.getElementById("f").value; }',
        ),
      ]),
    ]);
    const { done } = await watch(() => inside(bml).ureg[1] === "ready");
    expect(done).toBe(true);
    const press = async (code: number) => {
      bml.key(code, true);
      bml.key(code, false);
      await wait();
    };
    const value = () =>
      (bml as unknown as { doc: BmlDocument | null }).doc?.getElementById("f")
        ?.value;
    return {
      bml,
      asked,
      answer: (v: string | null) => answer(v),
      press,
      value,
    };
  }

  test("決定で開き、決めた字を EUC-JP の字と maxlength に合わせて入れる。onchange はフォーカスが外れるとき", async () => {
    const { bml, asked, answer, press, value } = await start(
      'inputmode="indirect" maxlength="5" value="ab"',
    );
    expect(asked).toEqual([]);
    await press(18);
    expect(asked).toEqual([
      { value: "ab", maxLength: 5, characterType: "all", password: false },
    ]);
    answer("abあ😀xyz");
    await wait();
    expect(value()).toBe("abあxy");
    expect(inside(bml).ureg[2]).toBe("");
    await press(2);
    expect(inside(bml).ureg[2]).toBe("abあxy");
  });

  test("取消と同じ値では onchange を起こさない", async () => {
    const { bml, answer, press, value } = await start(
      'inputmode="indirect" value="ab"',
    );
    await press(18);
    answer(null);
    await wait();
    await press(18);
    answer("ab");
    await wait();
    await press(2);
    expect(value()).toBe("ab");
    expect(inside(bml).ureg[2]).toBe("");
  });

  test("direct はフォーカスが来たら開き、readonly と inputmode の無い欄は開かない", async () => {
    expect((await start('inputmode="direct"')).asked).toHaveLength(1);
    const readonly = await start('inputmode="indirect" readonly="readonly"');
    await readonly.press(18);
    expect(readonly.asked).toEqual([]);
    const none = await start("");
    await none.press(18);
    expect(none.asked).toEqual([]);
  });
});

describe("jpegDimensions", () => {
  test("マーカーの前の詰め物の 0xFF を飛ばして SOF の大きさを読む", () => {
    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
      // 詰め物の 0xFF が 2 つ続いてから SOF0
      0xff, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x1c, 0x03, 0xc0, 0x03,
      0x00, 0x00, 0x00,
    ]);
    expect(jpegDimensions(jpeg)).toEqual({ width: 960, height: 540 });
  });
});
