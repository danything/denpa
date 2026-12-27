/**
 * **局と実況のチャンネル (`jk1` など) の対応表。** NX-Jikkyo のチャンネルに当て、ほかの局はコメントなし (null)。
 *
 * サーバ (局の一覧の `jikkyo`・勢いの中継) と単体テストが読む。画面は表を読まず、局の一覧の `jikkyo` を使う。
 *
 * どれも**局の番号 (service_id) で引く。**
 *
 * - **BS・CS** は全国どこでも同じ番号なので、ここに並べた。
 *   ケーブルで受けた 4K の局 (MMT/TLV。network_id 0x000B) は、NX-Jikkyo に 4K のチャンネルが無いので当てない。
 *   番号は BS の局と同じ (NHK BS4K は 101) だが、`origin` が `BS4K` を返すので BS の表は引かない
 * - **地上波**は `terrestrial.ts` の表で引く (出どころはそのファイルの冒頭)。系列の地方局はキー局のチャンネルに当たる
 *   (例: 毎日放送 → jk6)。地方局が独自の番組を流している間もキー局のコメントが流れる (見分けられないので、そのまま)
 * - **ケーブル (CATV)** の再送信は、元の放送 (`origin`。original_network_id) の表で引く。ケーブルの自主放送は当てない
 *
 * **サブチャンネル (マルチ編成の 2 つ目・3 つ目、MX2 など) は当てない (コメントなし)。** 動いているときは
 * たいてい本チャンネルと別の番組なので、本チャンネルのコメントや勢いを出すと食い違う
 */
import { origin } from "../types";
import { TERRESTRIAL } from "./terrestrial";

/** BS の局の番号 → チャンネル。本チャンネルだけ */
const BS: ReadonlyMap<number, string> = new Map([
  [101, "jk101"],
  [141, "jk141"],
  [151, "jk151"],
  [161, "jk161"],
  [171, "jk171"],
  [181, "jk181"],
  [191, "jk191"],
  [192, "jk192"],
  [193, "jk193"],
  [200, "jk200"],
  [201, "jk201"],
  [211, "jk211"],
  [222, "jk222"],
  [236, "jk236"],
  [252, "jk252"],
  [260, "jk260"],
  [265, "jk265"],
]);

/** CS の局の番号 → チャンネル */
const CS: ReadonlyMap<number, string> = new Map([[333, "jk333"]]);

/** 局から引くのに要る列 (`services` の行) */
export interface JikkyoStation {
  type: string;
  service_id: number;
  /** original_network_id。ケーブル (CATV) の局で、元の放送 (地上波・BS・CS) を見分けるのに使う (`origin`) */
  network_id: number;
}

/** その局の実況のチャンネル (`jk1` など)。コメントの無い局は null */
export function jikkyoChannel(station: JikkyoStation): string | null {
  // ケーブルの再送信は、元の放送の局と同じ番号で引く (BS の再送信は BS の表、地上波の再送信は地上波の表)。ケーブルの自主放送は当てない
  const type =
    station.type === "CATV" ? origin(station.network_id) : station.type;
  if (type === "BS") return BS.get(station.service_id) ?? null;
  if (type === "CS") return CS.get(station.service_id) ?? null;
  if (type !== "GR") return null;
  const jk = TERRESTRIAL.get(station.service_id);
  return jk === undefined ? null : `jk${jk}`;
}

/**
 * その局の放送時刻に書かれたコメントが、その局の番組のものと言えるチャンネル。言えない局は null。
 *
 * 地上波の jk1〜8 には全国の局が当たっているが、書かれるのは関東の放送のコメント。ほかの地域の局が違う時刻に流した番組では、
 * 別の番組のコメントになるので、関東広域の局 (service_id 1024〜1072) だけにする
 */
export function sourceChannel(station: JikkyoStation): string | null {
  const channel = jikkyoChannel(station);
  if (channel === null || !/^jk[1-8]$/.test(channel)) return channel;
  return station.service_id >= 1024 && station.service_id <= 1072
    ? channel
    : null;
}
