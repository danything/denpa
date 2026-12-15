/**
 * ホームの「まとめて表示」(issue #480)。**画面に触らない所だけ**を置く (単体テストで見る)。
 * 時間軸の両側 (予約と録れたもの) に効かせるのは `#lib/timeline.ts`。
 *
 * まとめる単位は**番組 (シリーズ)**。キーはサーバが付ける (`series-heads.ts` の
 * `seriesGroup`。`GET /api/recordings` の `groupKey` も同じ)。番組名から決めたシリーズ名 (`series-heads.seriesName`) で、エンコードしたものを置くフォルダと同じ決め方。
 * フォルダは録ったときの名前のままなので、あとで学んだ先頭で分かれたフォルダも一覧では 1 つにまとまる。
 *
 * **同じ番組の録画と予約は 1 つの見出しにまとめる** (issue #3240)。予約が多くても、見出しの数は番組の数で済む。
 * 見出しを置く側と位置は `groupBySeries`。
 *
 * 並びは 2 段。
 *
 * - **番組どうしは時刻の遅い順** (ホームの時間軸はふだん逆にして早い順に並べ、新しい順で表示のときはこのまま使う)
 * - **番組の中は放送順** (第 1 話が上)。録画の側の回のあとにこれからの予約が続き、開いたときはその間に「いま」の境目を挟む。
 *   開いた番組を上から読めば話が進む。新しい順で表示のときも放送順のまま
 *
 * **1 本しか無い番組はまとめない。** 見出しを押してやっと 1 行出るのでは手間が増える
 * だけなので、ふつうの行としてその日付の位置に混ぜる。
 */

/** まとめられる行。予約・録画・録り逃しの行を、この形式にして渡す */
export interface Groupable {
  /** 行のキー (`res-5` / `rec-12` / `missed-3`) */
  key: string;
  /** 放送の開始時刻。並びはこれで決める */
  at: number;
  /** まとめるキー (番組名から決めたシリーズ名を、ファイル名と同じに寄せたもの) */
  group: string;
  /** 見出しに出す番組名 */
  groupName: string;
}

/** 2 本以上ある番組 */
export interface SeriesGroup<T extends Groupable> {
  /** 見出しのキー。行のキー (`rec-` / `missed-`) と混ざらないよう接頭辞を付ける */
  key: string;
  /** まとめるキーそのもの。開いているかどうかはこれで覚える */
  group: string;
  /** いちばん新しい回 (これからの予約を含めて) の番組名から決めた名前 */
  name: string;
  /** 放送順 (古い回が先)。録画の側の回 (先頭から `past` 本) のあとに、これからの予約が続く */
  items: T[];
  /** 録画の側の回 (録れたもの・録り逃し・終わった予約) の数 */
  past: number;
}

export type GroupEntry<T extends Groupable> =
  { kind: "single"; item: T } | { kind: "group"; group: SeriesGroup<T> };

/**
 * 画面に描く 1 行。見出しか、行そのもの (`nested` は番組の中の行) か、開いた番組の中の「いま」の境目
 * (`split`。録画の側の回と予約の間。両方がある番組だけ)
 */
type GroupLine<T extends Groupable> =
  | { kind: "head"; key: string; group: SeriesGroup<T>; open: boolean }
  | { kind: "row"; key: string; item: T; nested: boolean }
  | { kind: "split"; key: string };

/** 番組ごとにまとめたものを、置く側ごとに分けたもの。どちらも時刻の遅い順 */
interface SeriesSides<T extends Groupable> {
  past: GroupEntry<T>[];
  future: GroupEntry<T>[];
}

/**
 * 番組ごとにまとめ、見出しを置く側 (「いま」の行の上の録画の側か、下の予約の側か) に分けて並べる。渡す順は問わない。
 * 同じ時刻どうしは渡した順を保つ (並べ替えは安定)。見出しの位置は、どちらも「いま」の行にいちばん近い回で決める。
 *
 * - 録画の側の回が 1 本でもある番組 … 録画の側の、最新の回の位置
 * - 予約だけの番組 … 予約の側の、次の回の位置
 *
 * こうすると、録画は「いま」の行の上、予約だけの番組は下という分け方を保てる。
 * 1 本だけの番組はまとめず、その回の側に置く
 *
 * @param past 録画の側の回 (録れたもの・録り逃し・終わった予約)
 * @param future これからの予約
 */
export function groupBySeries<T extends Groupable>(
  past: T[],
  future: T[] = [],
): SeriesSides<T> {
  const buckets = new Map<string, { past: T[]; future: T[] }>();
  const add = (item: T, side: "past" | "future") => {
    let bucket = buckets.get(item.group);
    if (bucket === undefined) {
      bucket = { past: [], future: [] };
      buckets.set(item.group, bucket);
    }
    bucket[side].push(item);
  };
  for (const item of past) add(item, "past");
  for (const item of future) add(item, "future");

  const byTime = (a: T, b: T) => a.at - b.at;
  const sides: Record<
    "past" | "future",
    { at: number; entry: GroupEntry<T> }[]
  > = { past: [], future: [] };
  for (const [group, bucket] of buckets) {
    const before = [...bucket.past].sort(byTime);
    const after = [...bucket.future].sort(byTime);
    const items = [...before, ...after];
    const side = before.length > 0 ? sides.past : sides.future;
    const nearest = before.at(-1) ?? after[0]!;
    if (items.length === 1) {
      side.push({ at: nearest.at, entry: { kind: "single", item: nearest } });
      continue;
    }
    side.push({
      at: nearest.at,
      entry: {
        kind: "group",
        group: {
          key: `group-${group}`,
          group,
          name: items[items.length - 1]!.groupName,
          items,
          past: before.length,
        },
      },
    });
  }
  const latestFirst = (list: { at: number; entry: GroupEntry<T> }[]) =>
    list.sort((a, b) => b.at - a.at).map(({ entry }) => entry);
  return { past: latestFirst(sides.past), future: latestFirst(sides.future) };
}

/**
 * 描く行に開く。閉じている番組は見出しだけ、開いている番組は見出しの下に中身を続ける。
 * 録画の側の回と予約の両方がある番組は、その間に「いま」の境目 (`split`) を挟む
 *
 * @param isOpen その番組 (まとめるキー) を開いているか
 */
export function groupLines<T extends Groupable>(
  entries: GroupEntry<T>[],
  isOpen: (group: string) => boolean,
): GroupLine<T>[] {
  const lines: GroupLine<T>[] = [];
  for (const entry of entries) {
    if (entry.kind === "single") {
      lines.push({
        kind: "row",
        key: entry.item.key,
        item: entry.item,
        nested: false,
      });
      continue;
    }
    const { group } = entry;
    const open = isOpen(group.group);
    lines.push({ kind: "head", key: group.key, group, open });
    if (!open) continue;
    group.items.forEach((item, i) => {
      if (i > 0 && i === group.past)
        lines.push({ kind: "split", key: `${group.key}-now` });
      lines.push({ kind: "row", key: item.key, item, nested: true });
    });
  }
  return lines;
}

/**
 * 端末ごとに覚える cookie。**読むのはサーバ** (`+page.server.ts`)。描く前に
 * どちらの表示か分かっていれば、覚えを読むまで枠を隠さずに済む
 */
export const GROUPED_COOKIE = "denpa_recordings_grouped";

/** 覚えていた値。**既定はまとめない** (今までどおりの一覧) */
export function storedGrouped(saved: string | undefined): boolean {
  return saved === "1";
}
