/**
 * **ルールの下見と当て直しの重さを測る** (CI では流さない)。
 *
 * 実機の量 (ルール 318 本、これから放送される番組 25,608 件) の DB を作り、
 * 当て直し (`rules.applyRules`。ルールを作る・直す・局を付け替えるときも同じ) と、
 * 書く欄を打ち直したときの下見 (`rule-preview.previewFor`) を何回か測って中央値を出す。
 * 下見は打ち直し 1 回 100 ms 以下を目安にする。
 *
 *     docker compose --profile test run --rm unit bun run src/lib/server/rule-preview.bench.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-bench-")), "denpa.db");
// エージェントには繋がない (チューナーの台数は空 = 競合は出さない)
config.agentUrl = "https://127.0.0.1:9";

const { now, orm } = await import("./db");
const { placeServices } = await import("./fake-channels");
const { applyRules } = await import("./rules");
const { previewFor } = await import("./rule-preview");
const { draftRule } = await import("./rule-form");
const { programs, rules: ruleTable, services } = await import("./schema");

const SERVICES = 60;
const PROGRAMS = 25_608;
const RULES = 318;
const SERIES = 8_000;

let seed = 7;
const random = () =>
  (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = <T>(list: readonly T[]): T =>
  list[Math.floor(random() * list.length)]!;

const WORDS = [
  "魔法",
  "少女",
  "勇者",
  "探偵",
  "料理",
  "旅",
  "鉄道",
  "ニュース",
  "天気",
  "将棋",
  "野球",
  "サッカー",
  "ドラマ",
  "映画",
  "アニメ",
  "ドキュメント",
  "音楽",
  "歴史",
  "科学",
  "世界",
  "日本",
  "東京",
  "海",
  "山",
  "猫",
  "犬",
  "宇宙",
  "ロボット",
  "恋",
  "学園",
  "異世界",
  "転生",
  "王国",
  "騎士",
  "怪獣",
  "忍者",
];
const series = Array.from(
  { length: SERIES },
  (_, i) => `${pick(WORDS)}${pick(WORDS)}${pick(WORDS)}${i}`,
);

const at = now();
orm().transaction((tx) => {
  const rows = Array.from({ length: SERVICES }, (_, i) => ({
    id: (32000 + i) * 100000 + 1024 + i,
    service_id: 1024 + i,
    network_id: 32000 + i,
    name: `測定局${i + 1}`,
    type: i < 40 ? ("GR" as const) : ("BS" as const),
    service_type: 1,
    updated_at: at,
  }));
  tx.insert(services).values(rows).run();
  const perService = Math.ceil(PROGRAMS / SERVICES);
  let id = 1;
  for (const service of rows) {
    let start = at + 10 * 60 * 1000;
    for (let n = 0; n < perService && id <= PROGRAMS; n++) {
      const length = pick([15, 30, 30, 30, 60, 60, 90, 120]) * 60 * 1000;
      const title = pick(series);
      tx.insert(programs)
        .values({
          id,
          service_id: service.id,
          network_id: service.network_id,
          event_id: id,
          start_at: start,
          end_at: start + length,
          name: `${title} #${1 + Math.floor(random() * 24)}`,
          description: `${pick(WORDS)}の${pick(WORDS)}を${pick(WORDS)}で`,
          genres: [Math.floor(random() * 16)],
          updated_at: at,
        })
        .run();
      id++;
      start += length;
    }
  }
  for (let i = 1; i <= RULES; i++) {
    const keyword =
      random() < 0.95 ? pick(series) : `${pick(WORDS)} ${pick(WORDS)}`;
    tx.insert(ruleTable)
      .values({
        id: i,
        name: keyword,
        keyword,
        search_fields: random() < 0.05 ? "name,description" : "name",
        enabled: true,
        dedupe: random() < 0.6,
        skip_earlier: random() < 0.2,
        created_at: at,
      })
      .run();
  }
});
placeServices(
  Array.from({ length: SERVICES }, (_, i) => ({
    id: (32000 + i) * 100000 + 1024 + i,
    channel:
      i < 40
        ? `T${20 + Math.floor(i / 2)}`
        : `BS${String(i).padStart(2, "0")}_0`,
  })),
);

async function measure(
  label: string,
  runs: number,
  run: () => unknown,
): Promise<void> {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(
    `${label}: 中央値 ${times[Math.floor(runs / 2)]!.toFixed(1)} ms (最小 ${times[0]!.toFixed(1)} / 最大 ${times.at(-1)!.toFixed(1)})`,
  );
}

const first = applyRules();
console.log(`予約 ${first.created} 件を立てた`);
await measure("当て直し (applyRules)", 5, () => applyRules());

const ids = Array.from({ length: 50 }, (_, i) => i * 500 + 1);
const form = (values: Record<string, string>) => new URLSearchParams(values);
const narrow = draftRule(form({ keyword: series[0]! }))!;
const broad = draftRule(form({ keyword: "魔法" }))!;
const editing = orm().select().from(ruleTable).limit(1).get()!;
await measure("下見・新しいルール・狭い条件", 10, () =>
  previewFor(narrow, { ids }),
);
await measure("下見・新しいルール・広い条件", 10, () =>
  previewFor(broad, { ids }),
);
await measure("下見・編集中のルール", 10, () =>
  previewFor(draftRule(form({ keyword: editing.keyword }))!, { editing, ids }),
);
