import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResponseMessage } from "@danything/arib/bml-protocol";
import { CLOCK } from "@danything/arib/pes";
import {
  BML_TS,
  bmlHead,
  ddbSection,
  diiSection,
  multipartModule,
  packetize,
  patSection,
  pcrPacket,
  programMap,
  stream,
  tdtPacket as tdt,
} from "@danything/arib/synth";
import { packetizePes, pes } from "@danything/arib/synth-av";
import { eq } from "drizzle-orm";

import { replayAt } from "#lib/ts/data-timeline.js";

import type { Recording } from "../types";

// DB は一時ファイルへ (番組情報を組むのに services を引く)
const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-bml-db-")), "denpa.db");
const { orm } = await import("./db");
const { recordings, services } = await import("./schema");
const {
  AUTO_START_KEEP,
  loadRecordedBml,
  recordedAutoStart,
  recordedData,
  saveRecordedBml,
  withProgramInfo,
} = await import("./recorded-bml");

/*
 * 録画のデータ放送。**TS から取り出してサイドカーに置き、再生時に読み直す。**
 * デコード方法は ts/data-timeline.ts が持つので、ここはファイルの出し入れと、
 * 書いた時刻がエンコードしたものの再生位置に合っているかを確かめる。
 */

/** モジュール 1 つぶんの multipart (ファイル 1 枚の形式) */
const multipart = (body: string) =>
  multipartModule([["/startup.bml", "text/X-arib-bml", body]]);

/** DII と DDB を並べて、1 つのモジュールを配りきる。バージョンごとに回 (transaction) を変える */
function carousel(body: string, version: number): Uint8Array[] {
  const module = multipart(body);
  const spec = {
    moduleId: 1,
    moduleSize: module.length,
    moduleVersion: version,
    contentType: "multipart/mixed",
  };
  return [
    packetize(
      BML_TS.bmlPid,
      diiSection(BML_TS.downloadId, 4066, spec, version),
    ),
    packetize(
      BML_TS.bmlPid,
      ddbSection(BML_TS.downloadId, 1, version, 0, module),
    ),
  ];
}

const dir = mkdtempSync(join(tmpdir(), "denpa-bml-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 番組の始まり */
const T = Date.UTC(2026, 7, 12, 0, 0, 30);
/** 先頭の PCR (秒)。中身に意味は無い */
const PCR = 500;

/**
 * **合成の録画。番組の始まり (`T`) の 10 秒前から録っている** (前のマージン)。
 * 時計 (PCR・TDT) は実時間どおりに進み、データ放送は番組の始まりで ver1、1 分後に ver2 に変わる。
 * 元の TS の物差しでは ver1 が 10 秒、ver2 が 70 秒
 */
function recorded(): Uint8Array {
  const at = (seconds: number) => [
    pcrPacket(BML_TS.videoPid, PCR + seconds),
    tdt(T - 10_000 + seconds * 1000),
  ];
  return stream(
    pcrPacket(BML_TS.videoPid, PCR),
    // 入れ物の始まり (音声の最初の PTS) を最初の PCR と同じ時刻に置く
    packetizePes(0x112, pes(0xc0, PCR * CLOCK, new Uint8Array(7)), 0).packets,
    ...bmlHead(),
    ...at(0),
    ...at(5),
    ...at(10),
    ...carousel("<bml>ver1</bml>", 1),
    ...at(40),
    ...at(70),
    ...carousel("<bml>ver2</bml>", 2),
    ...at(90),
  );
}

/** 録画の行の要るところだけ。局は services に 1 つ入れておく (network 4, service 1024) */
function recording(startAt: number): Recording {
  orm().delete(services).run();
  orm()
    .insert(services)
    .values({
      id: 7,
      service_id: 1024,
      network_id: 4,
      name: "テスト局",
      type: "GR",
      updated_at: 0,
    })
    .run();
  return {
    id: 1,
    service_id: 7,
    program_id: 999,
    name: "録画のテスト",
    start_at: startAt,
    end_at: startAt + 60_000,
  } as unknown as Recording;
}

function bmlBody(message: ResponseMessage): string | null {
  if (message.type !== "moduleDownloaded") return null;
  return Buffer.from(message.files[0]!.dataBase64, "base64").toString();
}

/** サイドカーを読み直して、再生位置 `ms` で出ている画面 */
function shownAt(sidecar: string, ms: number): string | null {
  const module = replayAt(loadRecordedBml(sidecar), ms).find(
    (m) => m.type === "moduleDownloaded",
  );
  return module === undefined ? null : bmlBody(module);
}

/** 書いた変化のうち、モジュールが揃った再生位置 (ms) */
function switchesAt(sidecar: string): number[] {
  return loadRecordedBml(sidecar)
    .filter((item) => item.message.type === "moduleDownloaded")
    .map((item) => item.at);
}

describe("saveRecordedBml / loadRecordedBml", () => {
  test("TS から取り出して書き、読み直すと同じ変化が並ぶ", async () => {
    const ts = join(dir, "rec.ts");
    const sidecar = join(dir, "rec.bml.jsonl");
    writeFileSync(ts, recorded());

    const changes = await saveRecordedBml(ts, sidecar, recording(T), 0);
    expect(changes).toBeGreaterThan(0);

    const loaded = loadRecordedBml(sidecar);
    const done = loaded.find(
      (item) => item.message.type === "moduleDownloaded",
    );
    if (done === undefined) throw new Error("moduleDownloaded が無い");
    expect(bmlBody(done.message)).toContain("ver1");
    // **番組情報 (`programInfo`) が先頭に入っている。** 描く側はこれが来るまで入口を開かない
    const info = loaded[0]!.message;
    if (info.type !== "programInfo")
      throw new Error("programInfo が先頭に無い");
    expect(info.serviceId).toBe(1024);
    expect(info.eventName).toBe("録画のテスト");
    // 読む側でも足すが、既に在れば重ねない
    expect(
      withProgramInfo(loaded, recording(T)).filter(
        (i) => i.message.type === "programInfo",
      ),
    ).toHaveLength(1);
  });

  /*
   * **時刻の基準は録画の先頭で、番組の始まりではない。** 番組の始まり (`start_at`) を基準にしていた頃は、
   * 前のマージン (10 秒) のぶん切り替わりが映像より早く出ていた
   */
  test("録画の先頭から数えて、先頭から捨てたぶんを引いた位置で切り替わる", async () => {
    const ts = join(dir, "plain-cut.ts");
    const sidecar = join(dir, "plain-cut.bml.jsonl");
    writeFileSync(ts, recorded());

    await saveRecordedBml(ts, sidecar, recording(T), 1);
    // 元の TS の 10 秒・70 秒 → エンコードしたものの 9 秒・69 秒
    expect(switchesAt(sidecar)).toEqual([9_000, 69_000]);
    expect(shownAt(sidecar, 8_999)).toBeNull();
    expect(shownAt(sidecar, 9_000)).toContain("ver1");
    expect(shownAt(sidecar, 68_999)).toContain("ver1");
    expect(shownAt(sidecar, 69_000)).toContain("ver2");
  });

  test("番組情報を書いていなかった頃のサイドカーには、読むときに足す", () => {
    const old = [{ at: 0, message: { type: "pmt" as const, components: [] } }];
    const fixed = withProgramInfo(old, recording(T));
    expect(fixed[0]!.message.type).toBe("programInfo");
    expect(fixed).toHaveLength(2);
    // 空 (データ放送を持たない録画) には足さない。「出せない」のままにする
    expect(withProgramInfo([], recording(T))).toEqual([]);
  });

  test("途中で切れた最後の行は飛ばし、その前までの変化を読む", async () => {
    const ts = join(dir, "torn.ts");
    const sidecar = join(dir, "torn.bml.jsonl");
    writeFileSync(ts, recorded());
    await saveRecordedBml(ts, sidecar, recording(T), 0);
    const whole = loadRecordedBml(sidecar);
    const text = readFileSync(sidecar, "utf8");
    writeFileSync(sidecar, text.slice(0, -5));
    expect(loadRecordedBml(sidecar)).toEqual(whole.slice(0, -1));
  });

  test("データ放送を持たない TS では書かない・読めば空", async () => {
    const ts = join(dir, "plain.ts");
    const sidecar = join(dir, "plain.bml.jsonl");
    // BML の ES が無い PMT (映像だけ)
    const { service, pmtPid, videoPid } = BML_TS;
    writeFileSync(
      ts,
      stream(
        packetize(0x0000, patSection([[service, pmtPid]])),
        packetize(
          pmtPid,
          programMap(service, videoPid, [[0x02, videoPid, [0x52, 0x01, 0x00]]]),
        ),
      ),
    );

    expect(await saveRecordedBml(ts, sidecar, recording(T), 0)).toBe(0);
    expect(loadRecordedBml(sidecar)).toEqual([]);
  });
});

describe("saveRecordedBml と録画の先頭の放送時刻", () => {
  /** 録画の行を 1 つ入れる (`ts_head` を見るため) */
  function row(tsHead: number | null): void {
    orm().delete(recordings).run();
    orm()
      .insert(recordings)
      .values({
        id: 1,
        service_id: 7,
        name: "録画のテスト",
        start_at: T,
        end_at: T + 60_000,
        ts_head: tsHead,
        created_at: 0,
        updated_at: 0,
      })
      .run();
  }
  const tsHeadOf = () =>
    orm()
      .select({ ts_head: recordings.ts_head })
      .from(recordings)
      .where(eq(recordings.id, 1))
      .get()?.ts_head;

  test("空なら、TS の先頭の放送時刻を書く (データ放送の有る無しに関わらず)", async () => {
    const ts = join(dir, "head.ts");
    writeFileSync(ts, recorded());
    row(null);
    await saveRecordedBml(ts, join(dir, "head.bml.jsonl"), recording(T), 0);
    // 最初の TDT は録画の先頭 (番組の始まりの 10 秒前) と同じ PCR に来ている
    expect(tsHeadOf()).toBe(T - 10_000);
  });

  test("録っている間に測れていれば上書きしない", async () => {
    const ts = join(dir, "head2.ts");
    writeFileSync(ts, recorded());
    row(T - 9_500);
    await saveRecordedBml(ts, join(dir, "head2.bml.jsonl"), recording(T), 0);
    expect(tsHeadOf()).toBe(T - 9_500);
  });
});

describe("recordedAutoStart", () => {
  /** 変化ログの PMT から、入口の部品の自動起動の指定を外したもの (`at` は書いた位置のまま) */
  function flagless(sidecar: string): string {
    return loadRecordedBml(sidecar)
      .map((item) => {
        const { message } = item;
        if (message.type !== "pmt") return JSON.stringify(item);
        const components = message.components.map((component) =>
          component.bxmlInfo?.entryPointInfo === undefined
            ? component
            : {
                ...component,
                bxmlInfo: {
                  ...component.bxmlInfo,
                  entryPointInfo: {
                    ...component.bxmlInfo.entryPointInfo,
                    autoStartFlag: false,
                  },
                },
              },
        );
        return JSON.stringify({ ...item, message: { ...message, components } });
      })
      .join("\n");
  }

  test("変化ログの PMT の入口の部品に自動起動の指定があれば true", async () => {
    const ts = join(dir, "auto.ts");
    const sidecar = join(dir, "auto.bml.jsonl");
    writeFileSync(ts, recorded());
    await saveRecordedBml(ts, sidecar, recording(T), 0);
    expect(await recordedAutoStart(sidecar)).toBe(true);

    const off = join(dir, "auto-off.bml.jsonl");
    writeFileSync(off, `${flagless(sidecar)}\n`);
    expect(await recordedAutoStart(off)).toBe(false);

    // 途中で指定が付いた録画も true (再生位置では分けない)
    const later = join(dir, "auto-later.bml.jsonl");
    writeFileSync(
      later,
      `${flagless(sidecar)}\n${readFileSync(sidecar, "utf8")}`,
    );
    expect(await recordedAutoStart(later)).toBe(true);
  });

  test("サイドカーが無ければ false", async () => {
    expect(await recordedAutoStart(join(dir, "none.bml.jsonl"))).toBe(false);
  });

  test("書きかけで読めない PMT の行は飛ばす (例外にしない)", async () => {
    const ts = join(dir, "cut.ts");
    const sidecar = join(dir, "cut.bml.jsonl");
    writeFileSync(ts, recorded());
    await saveRecordedBml(ts, sidecar, recording(T), 0);
    const pmt = readFileSync(sidecar, "utf8")
      .split("\n")
      .find((line) => line.includes('"type":"pmt"'))!;

    // PMT の行が途中で切れていて、ほかに PMT が無い
    const broken = join(dir, "cut-only.bml.jsonl");
    writeFileSync(broken, pmt.slice(0, pmt.length - 5));
    expect(await recordedAutoStart(broken)).toBe(false);

    // 切れた行のあとに読める PMT があれば、そちらで決める
    const after = join(dir, "cut-then.bml.jsonl");
    writeFileSync(after, `${pmt.slice(0, pmt.length - 5)}\n${pmt}\n`);
    expect(await recordedAutoStart(after)).toBe(true);
  });

  /** 指定のある PMT の行と、指定を外した PMT の行 */
  async function pmtLines(): Promise<{ on: string; off: string }> {
    const ts = join(dir, "memo.ts");
    const sidecar = join(dir, "memo.bml.jsonl");
    writeFileSync(ts, recorded());
    await saveRecordedBml(ts, sidecar, recording(T), 0);
    const isPmt = (line: string) => line.includes('"type":"pmt"');
    return {
      on: readFileSync(sidecar, "utf8").split("\n").find(isPmt)!,
      off: flagless(sidecar).split("\n").find(isPmt)!,
    };
  }

  /** 中身を同じ大きさの空白に替え、更新時刻を `at` (秒) に戻す。読み直せば指定は無い */
  function blank(path: string, at: number): void {
    writeFileSync(path, " ".repeat(statSync(path).size));
    utimesSync(path, at, at);
  }

  test("大きさと更新時刻が同じなら読み直さない", async () => {
    const { on } = await pmtLines();
    const sidecar = join(dir, "memo-hit.bml.jsonl");
    writeFileSync(sidecar, `${on}\n`);
    utimesSync(sidecar, 1_700_000_000, 1_700_000_000);
    expect(await recordedAutoStart(sidecar)).toBe(true);
    blank(sidecar, 1_700_000_000);
    expect(await recordedAutoStart(sidecar)).toBe(true);
    // 更新時刻が変われば読み直す
    utimesSync(sidecar, 1_700_000_100, 1_700_000_100);
    expect(await recordedAutoStart(sidecar)).toBe(false);
  });

  test("伸びたら読み直す (あとから指定のある PMT が足された)", async () => {
    const { on, off } = await pmtLines();
    const sidecar = join(dir, "memo-grow.bml.jsonl");
    writeFileSync(sidecar, `${off}\n`);
    utimesSync(sidecar, 1_700_000_000, 1_700_000_000);
    expect(await recordedAutoStart(sidecar)).toBe(false);
    appendFileSync(sidecar, `${on}\n`);
    // 更新時刻は同じでも、大きさが違えば読み直す
    utimesSync(sidecar, 1_700_000_000, 1_700_000_000);
    expect(await recordedAutoStart(sidecar)).toBe(true);
  });

  test("消えたサイドカーは false で、覚えていた答えを使わない", async () => {
    const { on } = await pmtLines();
    const sidecar = join(dir, "memo-gone.bml.jsonl");
    writeFileSync(sidecar, `${on}\n`);
    expect(await recordedAutoStart(sidecar)).toBe(true);
    rmSync(sidecar);
    expect(await recordedAutoStart(sidecar)).toBe(false);
  });

  test(`覚えるのは ${AUTO_START_KEEP} 件まで。長く開いていないものから捨てて読み直す`, async () => {
    const { on } = await pmtLines();
    const many = mkdtempSync(join(dir, "memo-many-"));
    const paths = Array.from({ length: AUTO_START_KEEP + 1 }, (_, i) =>
      join(many, `${i}.bml.jsonl`),
    );
    for (const path of paths) {
      writeFileSync(path, `${on}\n`);
      utimesSync(path, 1_700_000_000, 1_700_000_000);
    }
    const [first, second, ...rest] = paths as [string, string, ...string[]];
    expect(await recordedAutoStart(first)).toBe(true);
    expect(await recordedAutoStart(second)).toBe(true);
    // 最初のものを開き直すと新しい側へ移り、次に捨てられるのは 2 番目になる
    expect(await recordedAutoStart(first)).toBe(true);
    for (const path of rest) expect(await recordedAutoStart(path)).toBe(true);
    blank(first, 1_700_000_000);
    blank(second, 1_700_000_000);
    // 最初のものはまだ覚えている。2 番目は捨てられていて読み直す
    expect(await recordedAutoStart(first)).toBe(true);
    expect(await recordedAutoStart(second)).toBe(false);
  });
});

/** 観る画面とアプリ向けの観方 (`playback` の `data`) が使う、録画のデータ放送の様子 */
describe("recordedData", () => {
  test("エンコード済みの隣にサイドカーがあれば、入口の自動起動の指定を返す。無ければ null", async () => {
    const encoded = join(dir, "data.mkv");
    writeFileSync(encoded, "");
    const ts = join(dir, "data.ts");
    writeFileSync(ts, recorded());
    const placed = {
      ...recording(T),
      library_path: encoded,
      hevc_path: null,
      alt_path: null,
    };
    expect(await recordedData(placed)).toBeNull();
    await saveRecordedBml(ts, join(dir, "data.bml.jsonl"), placed, 0);
    expect(await recordedData(placed)).toEqual({ autoStart: true });
    // 保存先にまだ置いていない録画は見ない
    expect(
      await recordedData({ ...placed, library_path: null } as Recording),
    ).toBeNull();
  });
});
