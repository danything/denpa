import { describe, expect, test } from "bun:test";

import { concatBytes } from "@danything/arib/bytes";
import { packetize, patSection, programMap } from "@danything/arib/synth";

import { DataServiceWatch } from "./data-services";

/** データの ES に付けるデータ符号化方式記述子 (0xFD) と部品タグ */
const data = (tag: number, componentId: number): number[] => [
  0x52,
  0x01,
  tag,
  0xfd,
  0x02,
  componentId >> 8,
  componentId & 0xff,
];

/** 本番の T22 の形。Gガイドの局 (1183) は BML の ES 1 つと Gガイドの ES 3 つ、テレビの局 (1072) はデータの ES が BML だけ */
const TSID = 0x7fe0;
const gguidePmt = programMap(1183, 0x1fff, [
  [0x0d, 0x0740, data(0x40, 0x000c)],
  [0x0d, 0x0741, data(0x41, 0x000a)],
  [0x0d, 0x0742, data(0x42, 0x000a)],
  [0x0d, 0x0743, data(0x43, 0x000a)],
]);
const dataPmt = programMap(1184, 0x1fff, [[0x0d, 0x0750, data(0x40, 0x000c)]]);

describe("データ放送の局の PMT (DataServiceWatch)", () => {
  test("PAT から読む局の PMT を引き、ES の data_component_id を集める", () => {
    const watch = new DataServiceWatch(TSID, [1183, 1184]);
    watch.feed(
      concatBytes([
        packetize(
          0x0000,
          patSection(
            [
              [1072, 0x01f0],
              [1183, 0x01f8],
              [1184, 0x01f9],
            ],
            TSID,
          ),
        ),
        packetize(0x01f8, gguidePmt),
      ]),
    );
    // 1184 の PMT がまだ
    expect(watch.done).toBe(false);
    watch.feed(packetize(0x01f9, dataPmt));
    expect(watch.done).toBe(true);
    expect(watch.found()).toEqual(
      new Map([
        [1183, [0x000c, 0x000a]],
        [1184, [0x000c]],
      ]),
    );
  });

  test("PAT に無い局は決めずに揃ったことにする", () => {
    const watch = new DataServiceWatch(TSID, [1183, 1190]);
    watch.feed(
      concatBytes([
        packetize(0x0000, patSection([[1183, 0x01f8]], TSID)),
        packetize(0x01f8, gguidePmt),
      ]),
    );
    expect(watch.done).toBe(true);
    expect([...watch.found().keys()]).toEqual([1183]);
  });

  test("PAT の transport_stream_id が控えと違えば読まない", () => {
    const watch = new DataServiceWatch(TSID, [1183]);
    watch.feed(
      concatBytes([
        packetize(0x0000, patSection([[1183, 0x01f8]], TSID + 1)),
        packetize(0x01f8, gguidePmt),
      ]),
    );
    expect(watch.done).toBe(false);
    expect(watch.found().size).toBe(0);
  });

  test("PAT より先に来た PMT と、PMT が来ない局は決めない", () => {
    const watch = new DataServiceWatch(TSID, [1183]);
    watch.feed(
      concatBytes([
        packetize(0x01f8, gguidePmt),
        packetize(0x0000, patSection([[1183, 0x01f8]], TSID)),
      ]),
    );
    expect(watch.done).toBe(false);
    expect(watch.found().size).toBe(0);
  });
});
