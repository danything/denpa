import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import type {
  APIRequestContext,
  APIResponse,
  Locator,
  Page,
} from "@playwright/test";

import { expect, liveWithoutMpeg2, test } from "../stack";

// テストは必ずここから test / expect を取る。素の @playwright/test から取ると
// ワーカーごとのアプリ (tests/stack.ts) が立たず、宛先も決まらない
export { expect, liveWithoutMpeg2, test };

/**
 * ページを開いてハイドレーション完了まで待つ。
 * SSR 済みの DOM にいきなり入力すると、その後のハイドレーションで値が初期値に戻り、
 * 空のまま絞り込みが実行されてしまう。フォームを触るテストは必ずこれを使う。
 */
export async function goto(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.locator('[data-hydrated="true"]').waitFor();
  /*
   * **番組表はマスだけ後から届く** (`guide/+page.ts` が `/api/guide` から取る)。
   * ハイドレーションだけ待って触りにいくと、まだ骨組みしか無いことがある。局や番組表が無ければ表の代わりに
   * 案内 (`empty-grid`) が出るので、どちらかが出るまで待つ
   */
  const pathname = new URL(url, "http://localhost").pathname;
  if (pathname === "/guide") {
    await page
      .locator('[data-testid="guide-grid"], [data-testid="empty-grid"]')
      .first()
      .waitFor();
    await guideDrawn(page);
  }
  /*
   * **ホームの一覧は少しずつしか描かない** (`#lib/paging.svelte`)。テストは行を
   * 番号で名指ししたり件数を数えたりするので、開いた時点で全部出させておく。
   * 61 件目から先は、スクロールして初めて描かれる
   */
  if (pathname === "/") {
    await revealAll(page, "timeline", "recording-more");
  }
}

/** マスは数百個ずつ描く (`guide/+page.svelte` の `drawGradually`)。数える前に描き終わるのを待つ */
async function guideDrawn(page: Page): Promise<void> {
  await expect(
    page.locator('[data-testid="guide-grid"][data-drawing]'),
  ).toHaveCount(0);
}

/**
 * リクエストした先が断ったときに、何を言われたのかまで出す。
 * 「false であるはず」とだけ出ても、状態番号も本文も分からず追いようがない
 */
async function ok(res: APIResponse, what: string): Promise<void> {
  if (res.ok()) return;
  throw new Error(
    `${what} が ${res.status()} で返しました: ${(await res.text()).slice(0, 500)}`,
  );
}

/** EPG を取り込む。定期取得は止めてあるので、テストは必ずこれを先に呼ぶ */
export async function syncEpg(request: APIRequestContext): Promise<void> {
  const res = await request.post("/api/sync");
  await ok(res, "EPG の取り込み");
  const body = await res.json();
  expect(body.services).toBeGreaterThan(0);
  expect(body.programs).toBeGreaterThan(0);
}

/**
 * テレビのアプリと同じようにペアリングしてアクセストークンを受け取る (31-device と同じ手順)。
 * 普段のスタックはローカルを信頼しているので、`/device` はログインなしで済ませられる
 */
export async function pairToken(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const code = await (
    await request.post("/api/device/code", { data: { name } })
  ).json();
  expect(
    (await request.post("/device", { form: { code: code.userCode } })).ok(),
  ).toBe(true);
  const { token } = await (
    await request.post("/api/device/token", {
      data: { deviceCode: code.deviceCode },
    })
  ).json();
  expect(token).toMatch(/^denpa_/);
  return token;
}

/**
 * フォームの action をアクセストークン付きで送り、断られることを確かめる (`tokenRefusal`。403)。
 * 画面と同じ送り方 (`use:enhance` の `x-sveltekit-action`) で送り、返ってくる JSON の `status` を見る
 */
export async function expectTokenRefused(
  request: APIRequestContext,
  token: string,
  origin: string,
  action: string,
  form: Record<string, string> = {},
): Promise<void> {
  const res = await request.post(`/settings/integrations?/${action}`, {
    headers: {
      authorization: `Bearer ${token}`,
      origin,
      accept: "application/json",
      "x-sveltekit-action": "true",
    },
    form,
  });
  const body = await res.json();
  expect(body, action).toMatchObject({ type: "failure", status: 403 });
  expect(body.data, action).toContain("アクセストークンでは使えません");
}

/** "HH:MM" の minutes 分あと (ライブの番組の時間帯が延びたのを比べる) */
export function later(clock: string, minutes: number): string {
  const [hours, mins] = clock.split(":").map(Number);
  const total = ((hours ?? 0) * 60 + (mins ?? 0) + minutes) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * 検索の結果の行の、放送の始まり (`10/22(木) 21:30〜22:00` の先頭)。年は出ないので、いまに近いほうの年にする
 * (画面もテストも TZ=Asia/Tokyo)。
 *
 * **行は放送中のものから並ぶ。** 先頭の行を予約するとその場で録り始め、「録る」かどうかも「放送中」に変わる。
 * BS11 は 5 秒の番組なので、すぐ始まる行も同じ。先の放送を選ぶのに使う
 */
export function searchRowStart(text: string): number {
  const [, month, day, hour, minute] = text.match(
    /(\d{1,2})\/(\d{1,2})\([^)]+\) (\d{2}):(\d{2})〜/,
  )!;
  const year = new Date().getFullYear();
  return [year - 1, year, year + 1]
    .map((y) =>
      new Date(
        y,
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
      ).getTime(),
    )
    .reduce((a, b) =>
      Math.abs(a - Date.now()) < Math.abs(b - Date.now()) ? a : b,
    );
}

interface Cell {
  programId: string;
  serviceId: string;
  startAt: number;
}

/**
 * 番組表に出ているうち、これから始まるものを放送順に返す。
 *
 * グリッドは日本の慣習どおり 4 時から 24 時間ぶんを出すので、先頭は「もう終わった番組」。
 * 位置で選ぶと過去の番組を予約してしまい、いつまでも録画が始まらない。
 */
async function allCells(page: Page): Promise<Cell[]> {
  return await page.getByTestId("grid-program").evaluateAll((nodes) =>
    nodes.map((node) => ({
      programId: node.getAttribute("data-program-id") ?? "",
      serviceId: node.getAttribute("data-service-id") ?? "",
      startAt: Number(node.getAttribute("data-start-at")),
    })),
  );
}

async function cellsOn(page: Page): Promise<Cell[]> {
  return (await allCells(page))
    .filter((c) => c.startAt > Date.now())
    .sort(
      (a, b) =>
        a.startAt - b.startAt || Number(a.serviceId) - Number(b.serviceId),
    );
}

/**
 * 番組表を翌日 / 前日に送り、**表が新しい日のものに入れ替わって描き終わるまで待つ。**
 *
 * ハイドレーションは済んでいるので、それを待っても即座に抜ける。表は後から流れてきて
 * 少しずつ描くので (`goto` と同じ)、押した直後に数えると**前の日のマス**を数え、
 * 入れ替わった後には無いマスを押していた (放送日の終わり際の 3 時台に CI で落ちた)
 */
async function turnDay(
  page: Page,
  which: "next-day" | "prev-day",
): Promise<void> {
  const before = page.url();
  /*
   * **広い画面は日付を並べて直接押す** (← → は入りきらないときだけ)。
   * 矢印が隠れていれば、選んでいる日の隣を押す
   */
  const arrow = page.getByTestId(which);
  if (await arrow.isVisible()) await arrow.click();
  else
    await page
      .locator(
        which === "next-day"
          ? '[data-testid="guide-day"][aria-current="date"] + [data-testid="guide-day"]'
          : '[data-testid="guide-day"]:has(+ [data-testid="guide-day"][aria-current="date"])',
      )
      .click();
  await page.waitForURL((url) => url.href !== before);
  await page.locator('[data-hydrated="true"]').waitFor();
  /*
   * 送った先の日は `start` (その日の 4:00) から 24 時間。いちばん遅く始まるマスがその中に
   * 入っていれば、入れ替わっている (前の日の表は、翌日へ送ったなら手前、前日へ送ったなら先に外れる)
   */
  const start = Number(new URL(page.url()).searchParams.get("start"));
  const day = 24 * 60 * 60 * 1000;
  await expect
    .poll(
      async () => {
        const last = Math.max(...(await allCells(page)).map((c) => c.startAt));
        return last >= start && last < start + day;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await guideDrawn(page);
}

/** 番組表に出ているうち、もう終わったもの。放送日の先頭(4 時台)では前日に送って探す */
export async function past(page: Page): Promise<Cell[]> {
  const stale = (cells: Cell[]) =>
    cells.filter((c) => c.startAt < Date.now() - 60 * 60 * 1000);
  let found = stale(await allCells(page));
  if (found.length === 0) {
    await turnDay(page, "prev-day");
    found = stale(await allCells(page));
  }
  expect(found.length).toBeGreaterThan(0);
  return found;
}

/** 1 つは要る。型でも「先頭がある」と言う (`const [target] = await upcoming(page)` がそのまま使える) */
function atLeastOne(cells: Cell[], what: string): [Cell, ...Cell[]] {
  const [head, ...rest] = cells;
  if (head === undefined) throw new Error(`${what}が1つも無い`);
  return [head, ...rest];
}

/**
 * 番組表に出ているうち、**いま流れているもの。** 局ごとに 1 つ。
 *
 * 偽の放送は隙間なく並べてある (`tests/fake/broadcast.ts`) ので、始まったものの
 * うちいちばん新しいものがそれにあたる。終わりの時刻はマスに出ていない
 */
export async function airing(page: Page): Promise<[Cell, ...Cell[]]> {
  const at = Date.now();
  const latest = new Map<string, Cell>();
  for (const cell of await allCells(page)) {
    if (cell.startAt > at) continue;
    const held = latest.get(cell.serviceId);
    if (held === undefined || cell.startAt > held.startAt)
      latest.set(cell.serviceId, cell);
  }
  return atLeastOne([...latest.values()], "いま流れている番組");
}

/**
 * 局 `service` でいま放送中の番組 (`/api/services` の `now.id`)。ライブの録画ボタンと同じ API で録るテストが、止めるのに使う。
 *
 * **番組の残りが `need` (ms) より短ければ、次の番組に替わるまで待つ。** 地上波の偽番組は毎時 0 分と 30 分に替わる。
 * 替わる間際に録ると、開く前に録り終えて追っかけが観る画面へ送られるか、録り始めないまま予約が終わる。
 * 待ったぶんはテストの制限時間に足す
 */
export async function airingProgram(
  request: APIRequestContext,
  service: { id: number; name: string },
  need = 60_000,
): Promise<number> {
  const read = async () => {
    const services = (await (await request.get("/api/services")).json()) as {
      id: number;
      now: { id: number; endAt: number } | null;
    }[];
    const now = services.find((s) => s.id === service.id)?.now;
    expect(now, `${service.name} にいま放送中の番組が要る`).toBeTruthy();
    return now!;
  };
  const now = await read();
  const left = now.endAt - Date.now();
  if (left >= need) return now.id;
  const wait = Math.max(0, left) + 500;
  test.setTimeout(test.info().timeout + wait);
  await new Promise((resolve) => setTimeout(resolve, wait));
  return (await read()).id;
}

export async function upcoming(page: Page): Promise<[Cell, ...Cell[]]> {
  let soon = await cellsOn(page);
  if (soon.length === 0) {
    // 放送日の終わり際(深夜 3 時台など)は、この日にこれから始まる番組が
    // 1 つも残っていない。翌日に送って探す
    await turnDay(page, "next-day");
    soon = await cellsOn(page);
  }
  return atLeastOne(soon, "これから始まる番組");
}

/**
 * いま開いている番組表の日を、`start` を名指しした URL で返す。
 *
 * **番組表を開き直すときはこれを使う。** `upcoming` は放送日の終わり際 (3 時台) に翌日へ
 * 送って選ぶので、`/guide?type=GR` で開き直すと今日の表に戻り、選んだ番組が無い
 * (3:30〜4:00 に CI で落ちていた)。4 時を跨いで「今日」が変わっても同じ日が開く
 */
export async function shownDay(page: Page): Promise<string> {
  const href = await page
    .locator('[data-testid^="type-"][aria-current="page"]')
    .getAttribute("href");
  if (href === null) throw new Error("番組表の種別のリンクが無い");
  return href;
}

/**
 * ブラウザの時計を、今日の番組表の先頭 (日本時間の 4:00) から `hours` 時間あとに止める。
 *
 * 番組表は開くと「いま」を表の 4 分の 1 あたりへ送るので、表のどこが映るかは時刻で変わる。
 * 夜遅くは表の最後に近く、下へ送れる量が足りない (390×844 では 0:30 から表の最後に着いている)。
 * 位置で結果が変わるテストは、これで時刻を決めてから開く。止めるのはブラウザの時計だけで、番組はサーバの今のまま
 */
export async function stopGuideClock(page: Page, hours: number): Promise<void> {
  const HOUR = 3_600_000;
  // 4:00 前はまだ前の日の表
  const jst = new Date(Date.now() + 9 * HOUR);
  if (jst.getUTCHours() < 4) jst.setUTCDate(jst.getUTCDate() - 1);
  const head =
    Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(), 4) -
    9 * HOUR;
  await page.clock.setFixedTime(head + hours * HOUR);
}

/** 番組表のマスを ID で探す。番組が終わると並びがずれるので位置では追わない */
export function cellOf(page: Page, programId: string) {
  return page.locator(
    `[data-testid="grid-program"][data-program-id="${programId}"]`,
  );
}

/**
 * 指定した局の「少し先の番組」を予約する。
 *
 * BS の偽番組は 5 秒しかなく、番組表のグリッドではマスが潰れて押せない。
 * ここで見たいのは録画そのものなので、予約は画面ではなくアクションへ直接送る。
 */
export async function reserveSoon(
  page: Page,
  request: APIRequestContext,
  type: string,
  skip = 0,
) {
  await goto(page, `/guide?type=${type}`);
  const cells = await upcoming(page);
  const target = cells[Math.min(skip, cells.length - 1)]!;
  const res = await request.post("/guide?/reserve", {
    form: { programId: target.programId },
  });
  await ok(res, "予約");
  return target.programId;
}

/**
 * 1 回開いて、行の状態が変わるのを待つ。**開き直さない。** 画面はサーバからの
 * 通知 (liveUpdates) で自分で書き換わるので、待っている間は裏の録画とエンコードに
 * CPU を回せる。`waitWatchable` はこれの「視聴可能」専用で、あちらは開き直す
 * (行が通知で書き換わらない場面 = 予約が録画の行に化けるところ を跨ぐため)
 */
export async function waitRowState(
  page: Page,
  url: string,
  row: Locator,
  expected: string,
  timeoutMs = 90_000,
): Promise<void> {
  await goto(page, url);
  await expect(
    row
      .getByTestId("recording-state")
      .or(row.getByTestId("reservation-state"))
      .first(),
  ).toContainText(expected, { timeout: timeoutMs });
}

/**
 * 一覧を読み直しながら、その録画が「視聴可能」になるまで待つ。
 *
 * **短い間隔で見に行く。** 中の `toHaveText` に既定の待ち (30 秒) を使わせると、
 * 「録画中」のうちは 30 秒粘ってから読み直すので、5 秒で終わる録画に気づくのが
 * 最悪 90 秒後になっていた (録画を待つテストが軒並み 1〜2 分掛かっていた正体)。
 * 1 秒待って読み直すほうが、待ち時間が録画の実尺に近づく
 */
export async function waitWatchable(
  page: Page,
  row: Locator,
  path = "/",
  timeout = 120_000,
): Promise<void> {
  await expect(async () => {
    await goto(page, path);
    await expect(row.getByTestId("recording-state")).toHaveText("視聴可能", {
      timeout: 1_000,
    });
  }).toPass({ timeout, intervals: [500] });
}

/**
 * 1 本録って、視聴可能になるまで待つ。
 *
 * 「外から消されたとき」のような、実体のある録画が要る試験のためのもの。
 * 以前は録画の通しテスト(03)が残した 1 本を借りていたが、ワーカーごとに別のアプリが
 * 立つようになったので、自分のぶんは自分で用意する
 */
export async function recordOne(
  page: Page,
  request: APIRequestContext,
): Promise<{ id: string; libraryPath: string }> {
  await syncEpg(request);
  // BS の偽番組は 5 秒。すぐ録り終わる
  const programId = await reserveSoon(page, request, "BS");
  const row = page.locator(
    `[data-testid="recording-row"][data-program-id="${programId}"]`,
  );
  await waitWatchable(page, row);
  return {
    id: (await row.getAttribute("data-recording-id")) ?? "",
    libraryPath: (await row.getAttribute("data-library-path")) ?? "",
  };
}

/**
 * ワーカーの DB に直に書く。`script` の中では `db` と `rows` (渡した行) が使え、`console.log` したものを返す。
 * Playwright は CI では node で動くので、`bun:sqlite` は bun を 1 回起こして使う
 */
export function sqlite(db: string, script: string, rows: unknown = []): string {
  const done = spawnSync(
    "bun",
    [
      "-e",
      `import { Database } from 'bun:sqlite';
       const db = new Database(process.env.SEED_DB);
       db.exec('PRAGMA busy_timeout = 5000');
       const rows = JSON.parse(process.env.SEED_ROWS);
       ${script}`,
    ],
    {
      env: { ...process.env, SEED_DB: db, SEED_ROWS: JSON.stringify(rows) },
      encoding: "utf8",
    },
  );
  if (done.status !== 0)
    throw new Error(`DB に書けませんでした: ${done.stderr}`);
  return done.stdout;
}

/** `setParallel` で書き換える前の行 (JSON)。書き換えていなければ null */
let parallelBefore: string | null = null;

/**
 * **CPU で並べられる本数を測ったことにする** (表 `encode_measurements` に直に書く)。書くと、その場の変換の枠がデバイスごとになり、
 * CPU には測った本数にかかわらず 2 本残る (`encode-room.transcodeRoom`)。`null` で戻す (測る前なら 1 つの枠に戻る)。
 * サーバは枠を取るたびに表を読むので、書いたらすぐ効く。
 *
 * サーバの機材の組み合わせ (`measure-store.measuredRows` の `rig`) の行が優先されるので、表にある組み合わせ全部と `e2e` に書く
 * (サーバが自分で測った行があっても上書きされないため)。書く前の行は覚えておき、`null` で書き戻す。
 * 書き換えていないとき (前のテストが途中で落ちた) の `null` は、`e2e` の行だけを消す
 */
export function setParallel(db: string, parallel: number | null): void {
  const where =
    "purpose = 'parallel' AND encoder = 'software' AND kind = 'software' AND codec = 'h264' AND point = 300";
  const script =
    parallel === null
      ? parallelBefore === null
        ? `db.run("DELETE FROM encode_measurements WHERE rig = 'e2e'");`
        : `db.run("DELETE FROM encode_measurements WHERE ${where}");
         for (const row of rows) {
           const keys = Object.keys(row);
           db.prepare("INSERT INTO encode_measurements (" + keys.join(",") + ") VALUES (" + keys.map(() => "?").join(",") + ")").run(...keys.map((k) => row[k]));
         }`
      : `const before = db.query("SELECT * FROM encode_measurements WHERE ${where}").all();
         const rigs = new Set(db.query("SELECT DISTINCT rig FROM encode_measurements").all().map((r) => r.rig));
         rigs.add("e2e");
         db.run("DELETE FROM encode_measurements WHERE ${where}");
         for (const rig of rigs)
           db.prepare("INSERT INTO encode_measurements (rig, purpose, encoder, kind, identity, codec, point, parallel, busy, measured_at) VALUES (?, 'parallel', 'software', 'software', '', 'h264', 300, ${parallel}, 0, ${Date.now()})").run(rig);
         console.log(JSON.stringify(before));`;
  const before = sqlite(db, script, JSON.parse(parallelBefore ?? "[]"));
  if (parallel === null) parallelBefore = null;
  else parallelBefore ??= before.trim() || "[]";
}

/**
 * 録画のしかたを変える。全体で 1 つの設定なので、番組ごとの指定は無い。
 * 設定画面のフォームと同じものを送る (チェックを外した状態はキーごと消える)。
 * エンコードしないときは codec に 'none' を渡す (専用のチェックは無い)
 */
export async function setRecording(
  request: APIRequestContext,
  patch: {
    /** エンコードするコーデック。いくつもエンコードするなら `["av1", "hevc", "h264"]`、エンコードしないなら `[]`。省けば av1 */
    codecs?: string[];
    keepOriginal?: boolean;
    /**
     * 録画のエンコーダ (コーデックごとに `software`・デバイスの path・`every`)。渡せば、書いていないコーデックは自動にする。省けば前のまま
     */
    hwChoice?: Partial<Record<"av1" | "hevc" | "h264", string>>;
    /** ライブのエンコーダ。持ち方と省いたときは `hwChoice` と同じ */
    liveHwChoice?: Partial<Record<"av1" | "hevc" | "h264", string>>;
  } = {},
): Promise<void> {
  const chosen = patch.codecs ?? ["av1"];

  /*
   * **`codecs` は同じ名前で複数送る** (`codecs=av1&codecs=h264`)。
   * サーバは `formData().getAll('codecs')` で読む。Playwright の `form`
   * オブジェクトは同じキーを繰り返せないので、body を手で組む
   */
  const encoding = new URLSearchParams();
  for (const codec of chosen) encoding.append("codecs", codec);
  // H.265 の行を出した画面から送ったことにする (出していない画面から来ると、H.265 のチェックは前のまま)
  encoding.append("codecsShown", "hevc");
  if (patch.keepOriginal === true) encoding.append("keepOriginal", "on");
  for (const [prefix, choice] of [
    ["hw", patch.hwChoice],
    ["liveHw", patch.liveHwChoice],
  ] as const) {
    if (choice === undefined) continue;
    for (const codec of ["av1", "hevc", "h264"] as const)
      encoding.append(`${prefix}.${codec}`, choice[codec] ?? "auto");
  }
  await saveRecordingPart(request, "saveEncoding", encoding);
}

/** 偽 ffmpeg がエンコードしていた 1 回 (`stack.encodeSpansFile`)。`end` が null なら終わらなかった (止められた) */
export interface EncodeSpan {
  output: string;
  start: number;
  end: number | null;
}

/**
 * 偽 ffmpeg がその録画の元の TS をエンコードしていた間。作業ファイル (`….<コーデック>.encoding`) へ書いたものだけ
 * (サムネイルなどは除く)。始まった順
 */
export function encodeSpans(file: string, recordingId: string): EncodeSpan[] {
  if (!existsSync(file)) return [];
  const mine = new RegExp(`-${recordingId}\\.m2ts$`);
  const spans: EncodeSpan[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [kind, at, input, output] = line.split("\t");
    if (input === undefined || output === undefined) continue;
    if (!mine.test(input) || !output.endsWith(".encoding")) continue;
    if (kind === "start") spans.push({ output, start: Number(at), end: null });
    if (kind === "end") {
      const open = [...spans]
        .reverse()
        .find((s) => s.output === output && s.end === null);
      if (open !== undefined) open.end = Number(at);
    }
  }
  return spans;
}

/** 偽 ffmpeg に渡された引数 (`stack.encodeArgsFile`)。1 回ぶんずつ */
export function encodeRuns(file: string): string[][] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("---\n")
    .map((run) => run.split("\n"));
}

async function saveRecordingPart(
  request: APIRequestContext,
  action: string,
  body: URLSearchParams,
): Promise<void> {
  /*
   * **1 回だけ送り直す。**
   *
   * CI で 1 回、**中身の空の 400** が返って落ちました (保存の action は
   * 不正な値でしか 400 を出さず、そのときは理由の入ったページを返すので、
   * 出どころはこちらのフォームではない)。手元では同じ条件で走らせても出ず、
   * いくつも並べて走らせている CI でだけ出ています。
   *
   * ここは**確かめたいことではなく前準備**なので、1 回送り直す。それでも
   * 駄目なら落とす。本当に壊れているなら、どのみち後の assert が落ちる
   */
  for (let 回 = 0; ; 回++) {
    const res = await request.post(`/settings/recording?/${action}`, {
      data: body.toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    if (res.ok() || 回 >= 1) {
      await ok(res, `録画のしかたの保存 (${action})`);
      return;
    }
  }
}

/** ルールを 1 件消す。一覧 (`/rules`) の行の削除を 2 回押す */
export async function deleteRule(row: Locator): Promise<void> {
  await row.getByTestId("rule-delete").click();
  await row.getByTestId("rule-delete-confirm").click();
}

/**
 * **ルールを 1 件作る** (検索の画面の「ルールとして保存」)。書く欄の値は URL に載せて始める
 * (`/search?keyword=…`。`dedupe: false` で「同じ回は最初の放送だけ」を外す)。狭い画面なら下から出してから押す。
 * 作ったら保存したルールへのリンクが出るまで待つ。画面は検索のまま
 */
export async function makeRule(
  page: Page,
  keyword: string,
  options: {
    dedupe?: boolean;
    fields?: Record<string, string | string[]>;
  } = {},
): Promise<void> {
  const params = new URLSearchParams({ q: keyword, keyword });
  if (options.dedupe === false) params.set("dedupe", "0");
  for (const [key, value] of Object.entries(options.fields ?? {})) {
    params.delete(key);
    for (const v of Array.isArray(value) ? value : [value])
      params.append(key, v);
  }
  await goto(page, `/search?${params}`);
  const open = page.getByTestId("rule-draft-open");
  if (await open.isVisible()) await open.click();
  await page.getByTestId("rule-submit").click();
  await expect(page.getByTestId("rule-saved-link")).toBeVisible();
}

/**
 * 前のテストが残したルールを全部消す。
 *
 * **件数で判定するテストの前に要る。** 同じワーカーの前のファイルが作った
 * ルールが残っていると、`toHaveCount(1)` の類が理由もなく落ちます。
 * 消すと、そのルールが立てた予約も一緒に引っ込みます。
 */
export async function clearRules(page: Page): Promise<void> {
  await goto(page, "/rules");
  /*
   * **消えるのを待ってから次を押す。** 数えた直後に前の削除が反映されて
   * 行が消える (か、送信中で `disabled` になる) と、`first().click()` が
   * 押せる要素をテストのタイムアウトいっぱい (2 分) 待っていた
   */
  const rows = page.getByTestId("rule-row");
  for (let i = 0; i < 20; i++) {
    const count = await rows.count();
    if (count === 0) break;
    await deleteRule(rows.first());
    await expect(rows).toHaveCount(count - 1);
  }
  await expect(rows).toHaveCount(0);
}

/**
 * 少しずつ出す一覧を**全部出させる** (`#lib/paging.svelte`)。
 *
 * ホームの予約・録画の一覧は、最初は 1 画面と少しだけ描き、末尾の印
 * (`<一覧>-more`。`use:sentinel`) が画面に入るたびに続きを足す。件数を数える・
 * 行を番号で名指しするテストは、その前にこれを呼ぶ (ホームは `goto` が呼ぶ)。
 *
 * **印までスクロールして見せる**のはブラウザの `scrollIntoView` で。足されたかどうかは
 * **行の数**で見る (印の文言で見ていた頃は、読む前に足されると比べる相手が同じになって
 * 5 秒ずつ空回りし、テストごと時間切れになった)。
 *
 * @param listTestId 一覧の `data-testid` (`timeline` など)
 * @param moreTestId 続きを足す印の `data-testid`
 */
async function revealAll(
  page: Page,
  listTestId: string,
  moreTestId: string,
): Promise<void> {
  const list = page.getByTestId(listTestId);
  const more = page.getByTestId(moreTestId);
  const rows = list.locator('[data-testid$="-row"]');
  for (let i = 0; i < 100; i++) {
    if ((await more.count()) === 0) return;
    const before = await rows.count();
    await more
      .first()
      .evaluate((node) => node.scrollIntoView({ block: "center" }));
    await expect
      .poll(
        async () => (await more.count()) === 0 || (await rows.count()) > before,
        {
          timeout: 10_000,
          message: `${listTestId} の続きが出ません (${before} 行のまま)`,
        },
      )
      .toBe(true);
  }
  await expect(more).toHaveCount(0);
}

/** 通知先を全部消す (10-webhook の後片付け)。消えるのを待ってから次を押す */
export async function clearWebhooks(page: Page): Promise<void> {
  await goto(page, "/settings/integrations");
  const rows = page.getByTestId("webhook-delete");
  for (let i = 0; i < 10; i++) {
    const count = await rows.count();
    if (count === 0) break;
    // 削除は 2 回押し (`ArmedDelete`)。1 回目で「確定」に変わるだけなので、確定まで押す
    await rows.first().click();
    await page.getByTestId("webhook-delete-confirm").click();
    await expect(page.getByTestId("webhook-row")).toHaveCount(count - 1);
  }
}

/**
 * 残っている予約を全部取り消す。
 *
 * **消し切れたことを確かめてから返します。** 途中で諦めると、そのあとの
 * 件数の検証が「何を数えているのか分からない」ものになります。
 */
export async function cancelAllReservations(page: Page): Promise<void> {
  await goto(page, "/");
  // 消えるのを待ってから次を押す (clearRules と同じ理由)
  const buttons = page.getByTestId("cancel-button");
  for (let i = 0; i < 80; i++) {
    const count = await buttons.count();
    if (count === 0) break;
    await buttons.first().click();
    await expect(buttons).toHaveCount(count - 1);
  }
  await expect(page.getByTestId("reservation-row")).toHaveCount(0);
}

/**
 * 操作バーを出し直す。**触らないでいると 2.5 秒で引っ込む**ので
 * ([controls.svelte.ts](../../src/lib/components/player/controls.svelte.ts))、
 * 引っ込んでいる間の操作バーは押せません (`pointer-events: none`)。
 *
 * 開いた直後は出ているため、続けて押すだけのテストは通ってしまいます。
 * **待ちを挟んだ先でボタンを押すときは、ここで起こしてから押すこと。**
 *
 * 同じ場所への `pointermove` は捨てられるので (止まっているカーソルの下で
 * 中身が動いただけでもブラウザは送ってくる)、**2 回、違う場所へ動かします**
 */
export async function wakeControls(page: Page, stage: string): Promise<void> {
  const box = await page.getByTestId(stage).boundingBox();
  if (box === null) return;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.move(x, y - 4);
}

/**
 * **舞台の真ん中にカーソルを置いたまま、操作バーが引っ込むのを待ち、そこから出てきた回数を数え始める**。
 * 返す関数で数を読む。止まったカーソルの下で映像を入れ替えても出ないことを確かめるため、カーソルは舞台の上に残す
 */
export async function countBarWakes(
  page: Page,
  stage: string,
  bar: string,
): Promise<() => Promise<number>> {
  await wakeControls(page, stage);
  const controls = page.getByTestId(bar);
  await expect(controls).toHaveAttribute("data-shown", "false", {
    timeout: 6000,
  });
  await controls.evaluate((element) => {
    const seen = window as unknown as { __barWakes: number };
    seen.__barWakes = 0;
    new MutationObserver(() => {
      if (element.getAttribute("data-shown") === "true") seen.__barWakes++;
    }).observe(element, { attributes: true, attributeFilter: ["data-shown"] });
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { __barWakes: number }).__barWakes,
    );
}

/**
 * GPU で描ける端末として開く。E2E のブラウザは GPU を切っていて `<html data-lite>` が付く (`#lib/lite.ts`) ので、
 * WebGL のレンダラの名前を差し替える。時間で動き続けるもの (アンビエントの光など) を回したまま見るテストで使う
 */
export async function pretendGpu(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const read = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (name: number) {
      const value: unknown = read.call(this, name);
      return typeof value === "string" ? "Test GPU" : value;
    };
  });
}

/**
 * 再生の設定 (⚙ `SettingsMenu`) を開く。開いていればそのまま。`prefix` は `live` / `chase` / `watch`。
 * 操作バーが引っ込んでいると押せないので、待ちを挟んだ先では先に `wakeControls` を呼ぶ
 */
export async function openSettings(page: Page, prefix: string): Promise<void> {
  const menu = page.getByTestId(`${prefix}-settings-menu`);
  if (await menu.isVisible()) return;
  await page.getByTestId(`${prefix}-settings`).click();
  await expect(menu).toBeVisible();
}

/** 再生の設定からコーデックを選ぶ (選ぶとメニューは閉じる) */
export async function pickCodec(
  page: Page,
  prefix: string,
  codec: string,
): Promise<void> {
  await openSettings(page, prefix);
  await page.getByTestId(`${prefix}-codec`).click();
  await page
    .locator(`[data-testid="${prefix}-codec-option"][data-codec="${codec}"]`)
    .click();
  await expect(page.getByTestId(`${prefix}-settings-menu`)).toBeHidden();
}

/** 再生の設定の切り替え (`skip-cm` / `ambient` / `background`) を押して、メニューを閉じる */
export async function flipSetting(
  page: Page,
  prefix: string,
  id: string,
): Promise<void> {
  await openSettings(page, prefix);
  await page.getByTestId(`${prefix}-${id}`).click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(`${prefix}-settings-menu`)).toBeHidden();
}

/**
 * 舞台の上のボタン (`.ov-btn`) が**丸ごと見えているか**を見る。どれか 2 つが重なって
 * いないか (箱が交わらないか)、枠からはみ出していないか。見えていないもの (畳んだもの・
 * 幅 0) は数えない。返すのは困りごとの一覧 (空なら良し)
 */
export async function overlayTroubles(
  page: Page,
  stage: string,
): Promise<string[]> {
  return page.evaluate((testid) => {
    const root = document.querySelector(`[data-testid="${testid}"]`);
    if (root === null) return [`${testid} がありません`];
    const frame = root.getBoundingClientRect();
    const name = (el: Element) =>
      el.getAttribute("data-testid") ??
      el.getAttribute("aria-label") ??
      el.textContent;
    const boxes = [...root.querySelectorAll(".ov-btn")]
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.height > 0);
    const troubles: string[] = [];
    for (const { el, r } of boxes) {
      if (
        r.left < frame.left - 0.5 ||
        r.right > frame.right + 0.5 ||
        r.top < frame.top - 0.5 ||
        r.bottom > frame.bottom + 0.5
      )
        troubles.push(`${name(el)} が枠の外`);
    }
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!.r;
        const b = boxes[j]!.r;
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 0.5 && h > 0.5)
          troubles.push(
            `${name(boxes[i]!.el)} と ${name(boxes[j]!.el)} が重なる`,
          );
      }
    }
    return troubles;
  }, stage);
}

/**
 * **操作バーのボタンが 1 行に並んでいるか** (`ControlRow`。狭い幅で見る)。見えているボタン (`.ov-btn`) の
 * 上端がそろい、行の高さが 1 段ぶん (いちばん高いボタンと同じ)、行からはみ出したものが無く、
 * どれも 40px 以上あること。畳んだもの (幅 0) は数えない。返すのは困りごとの一覧 (空なら良し)
 */
export async function oneRowTroubles(
  page: Page,
  row: string,
): Promise<string[]> {
  return page.evaluate((testid) => {
    const root = document.querySelector(`[data-testid="${testid}"]`);
    if (root === null) return [`${testid} がありません`];
    const frame = root.getBoundingClientRect();
    const name = (el: Element) =>
      el.getAttribute("data-testid") ??
      el.getAttribute("aria-label") ??
      el.textContent ??
      "";
    const buttons = [...root.querySelectorAll(".ov-btn")]
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.height > 0);
    if (buttons.length === 0) return ["ボタンが1つも見えていない"];
    const top = Math.min(...buttons.map(({ r }) => r.top));
    const tallest = Math.max(...buttons.map(({ r }) => r.height));
    const troubles: string[] = [];
    for (const { el, r } of buttons) {
      if (r.top - top > 1.5)
        troubles.push(
          `${name(el)} が別の行 (上端が ${Math.round(r.top - top)}px 下)`,
        );
      if (r.left < frame.left - 0.5 || r.right > frame.right + 0.5)
        troubles.push(`${name(el)} が行からはみ出す`);
      if (Math.min(r.width, r.height) < 39.5)
        troubles.push(`${name(el)} が 40px より小さい`);
    }
    if (frame.height > tallest + 1.5) {
      troubles.push(
        `行の高さが ${Math.round(frame.height)}px (1段は ${Math.round(tallest)}px)`,
      );
    }
    return troubles;
  }, row);
}

/**
 * **全画面をやめる。** 指の端末の観る画面は、開いた時点で全画面に入る。全画面でない狭い枠を
 * 見るときに呼ぶ
 */
export async function leaveFullscreen(page: Page): Promise<void> {
  await page.evaluate(
    () => document.fullscreenElement && document.exitFullscreen(),
  );
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === null))
    .toBe(true);
}

/**
 * **字幕は操作バーの下に潜らない** (`PlayerStage` の持ち上げ)。字幕の canvas に「下の方に
 * 字が載っている」(`data-ink`。描く係が書くもの) と書き込み、字の下端が操作バーの上端より
 * 上へ来るのを待つ。偽の放送には字幕が乗っていないので、載っている範囲だけを作る
 */
export async function captionsClearOfBar(
  page: Page,
  canvas: string,
  bar: string,
): Promise<void> {
  await page
    .getByTestId(canvas)
    .evaluate((el) => el.setAttribute("data-ink", "0.8000,0.9700"));
  await expect
    .poll(() =>
      page.evaluate(
        ([c, b]) => {
          const canvasBox = document
            .querySelector(`[data-testid="${c}"]`)!
            .getBoundingClientRect();
          const barBox = document
            .querySelector(`[data-testid="${b}"]`)!
            .getBoundingClientRect();
          return Math.round(
            canvasBox.top + canvasBox.height * 0.97 - barBox.top,
          );
        },
        [canvas, bar] as const,
      ),
    )
    .toBeLessThanOrEqual(0);
}

/**
 * **偽のデータ放送。** 1 枚だけの BML で、映像を右下の小窓 (`DATA_WINDOW`。960x540 の面の上の
 * 位置) に映し、まわりを青で塗る。実際の局の画面と同じく、小窓の外は面に塞がれる。
 *
 * 作りものの放送にはデータ放送が載っていないので、出したときの見え方 (字幕が映像と一緒に
 * 小窓へ縮むか) はこれを流して確かめる。中身は `ResponseMessage` (`packages/arib/src/bml-protocol.ts`) そのまま
 * (ライブは WebSocket の 0x30、録画はサイドカーの `.bml.jsonl` で渡す)。
 *
 * `extra` は `<body>` の終わりに足す BML (放送が書くものを試すとき。tests/e2e/35-csp.spec.ts)
 */
const DATA_WINDOW = { left: 480, top: 270, width: 480, height: 270 } as const;
export function fakeDataBroadcast(extra = ""): Record<string, unknown>[] {
  const { left, top, width, height } = DATA_WINDOW;
  const bml = [
    '<?xml version="1.0" encoding="EUC-JP" ?>',
    '<!DOCTYPE bml PUBLIC "+//ARIB STD-B24:1999//DTD BML Document for Japanese//JA" "http://www.arib.or.jp/B24/DTD/bml_1_0.dtd">',
    '<?bml bml-version="1.0" ?>',
    "<bml><head><title>e2e</title></head>",
    '<body style="background-color:#0000ff;">',
    `<object type="video/X-arib-mpeg2" style="left:${left}px;top:${top}px;width:${width}px;height:${height}px;"/>`,
    extra,
    "</body></bml>",
  ].join("\n");
  const dataEventId = 1;
  return [
    {
      type: "pmt",
      components: [
        {
          pid: 0x0740,
          componentId: 0x40,
          streamType: 0x0d,
          // 地上波 (A プロファイル)
          dataComponentId: 0x0c,
          bxmlInfo: {
            transmissionFormat: 0,
            entryPointFlag: true,
            entryPointInfo: {
              autoStartFlag: true,
              documentResolution: 0,
              useXML: false,
              defaultVersionFlag: true,
              independentFlag: true,
              styleForTVFlag: false,
              bmlMajorVersion: 1,
              bmlMinorVersion: 0,
            },
          },
        },
      ],
    },
    {
      type: "moduleListUpdated",
      componentId: 0x40,
      modules: [{ id: 0, version: 1, size: bml.length }],
      dataEventId,
    },
    {
      type: "moduleDownloaded",
      componentId: 0x40,
      moduleId: 0,
      version: 1,
      dataEventId,
      files: [
        {
          contentLocation: "startup.bml",
          contentType: {
            type: "text",
            originalType: "text",
            subtype: "x-arib-bml",
            originalSubtype: "X-arib-bml",
            parameters: [
              {
                attribute: "charset",
                originalAttribute: "charset",
                value: "euc-jp",
              },
            ],
          },
          dataBase64: Buffer.from(bml).toString("base64"),
        },
      ],
    },
  ];
}

/** 取っておいた要素 (`holdMedia`)。ページの中の `window.__media` */
interface HeldMedia {
  __media: {
    video: HTMLElement;
    captions: HTMLCanvasElement;
    stage: HTMLElement;
  };
}

/**
 * 映像・字幕・枠の要素を取っておく (`captionsSeenInDataWindow` が使う)。d を押す前に呼ぶ
 */
export async function holdMedia(
  page: Page,
  video: string,
  captions: string,
  stage: string,
): Promise<void> {
  await page.evaluate(
    ([v, c, s]) => {
      const held = window as unknown as HeldMedia;
      held.__media = {
        video: document.querySelector(`[data-testid="${v}"]`) as HTMLElement,
        captions: document.querySelector(
          `[data-testid="${c}"]`,
        ) as HTMLCanvasElement,
        stage: document.querySelector(`[data-testid="${s}"]`) as HTMLElement,
      };
    },
    [video, captions, stage] as const,
  );
}

/**
 * **データ放送を出しても字幕が見えているかを、画像で確かめる。**
 *
 * データ放送を出すと、映像の箱ごと BML の小窓へ寄せる (`DataBroadcast` の `placeVideo`)。字幕の
 * canvas がその外にあると、映像だけ小窓へ行き、字幕は枠いっぱいのままデータ放送の面
 * (`z-index: 5`) の下に隠れる (実機で「データ放送を出すと字幕が消える」)。見るのは:
 * - 映像が小窓 (`DATA_WINDOW`) に縮んでいる (流した BML が効いている)
 * - 映像の箱は影の中へ移さない (その場で寄せる)
 * - 字幕の canvas が映像と同じ箱に入っていて、小窓の中に収まる。持ち上げ (`translate`) も残っていない
 * - 字幕を目立つ色で塗って画面を撮ると、**小窓の真ん中はその色** (上に何も被っていない)、
 *   小窓の外 (左上) はその色でない (字幕が枠いっぱいに残っていない)
 */
export async function captionsSeenInDataWindow(page: Page): Promise<void> {
  type Box = { x: number; y: number; width: number; height: number };
  const boxes = () =>
    page.evaluate(() => {
      const { video, captions, stage } = (window as unknown as HeldMedia)
        .__media;
      const box = (el: Element): Box => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return {
        video: box(video),
        captions: box(captions),
        stage: box(stage),
        sameBox: captions.parentElement === video.parentElement,
        inShadow: video.getRootNode() !== document,
        translate: getComputedStyle(captions).translate,
      };
    });
  // 映像が小窓に縮むまで (BML を組むのはエンジンができてから)
  await expect
    .poll(
      async () => {
        const { video, stage } = await boxes();
        const want = {
          x: stage.x + (stage.width * DATA_WINDOW.left) / 960,
          y: stage.y + (stage.height * DATA_WINDOW.top) / 540,
          width: (stage.width * DATA_WINDOW.width) / 960,
        };
        return [
          video.x - want.x,
          video.y - want.y,
          video.width - want.width,
        ].every((d) => Math.abs(d) < 2);
      },
      { message: "映像がデータ放送の小窓へ移らない (偽の BML が効いていない)" },
    )
    .toBe(true);
  // 持ち上げを戻すのは `--dp-duration` かけて動く (PlayerStage の transition)。戻り終わるまで待つ
  await expect
    .poll(async () => (await boxes()).translate, {
      message: "小窓の中で字幕が持ち上げられたまま",
    })
    .toBe("none");
  /*
   * 観る画面の字幕の位置と大きさは、映像の大きさが変わったあとの `ResizeObserver` で書き直す (`player/core-recording.svelte.ts` の `place`)。
   * 画面に出る前に済むが、その間に測ると映像だけが縮んで見える。2 回目の rAF は、1 回目のフレームの `ResizeObserver` のあとに来る
   */
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  const { video, captions, stage, sameBox, inShadow, translate } =
    await boxes();
  expect.soft(inShadow, "映像の箱が影の中へ移されている").toBe(false);
  expect
    .soft(sameBox, "字幕が映像と同じ箱に入っていない (小窓へ一緒に行かない)")
    .toBe(true);
  expect.soft(translate, "小窓の中で字幕が持ち上げられたまま").toBe("none");
  // 字幕の面は小窓 (映像の箱) の中に収まる
  expect.soft(captions.x).toBeGreaterThanOrEqual(video.x - 1);
  expect.soft(captions.y).toBeGreaterThanOrEqual(video.y - 1);
  expect
    .soft(captions.x + captions.width)
    .toBeLessThanOrEqual(video.x + video.width + 1);
  expect
    .soft(captions.y + captions.height)
    .toBeLessThanOrEqual(video.y + video.height + 1);

  /*
   * **画像で見る。** 字幕を塗りつぶして撮り、塗った色の画素の割合を数える。字幕を描く係が
   * 描き直すと塗りが消えるので、塗るのと撮るのを 1 組にして待つ
   */
  const share = async (clip: Box): Promise<number> => {
    await page.evaluate(() => {
      const canvas = (window as unknown as HeldMedia).__media.captions;
      const ctx = canvas.getContext("2d");
      if (ctx === null) return;
      ctx.fillStyle = "#ff00ff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    });
    const png = await page.screenshot({ clip });
    return page.evaluate(async (b64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${b64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
      ctx.drawImage(image, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let hit = 0;
      for (let i = 0; i < data.length; i += 4) {
        // 塗った色 (マゼンタ)。読み込み中の幕 (半透明の黒) が被っていても色味で見分ける
        const [r = 0, g = 255, b = 0] = [data[i], data[i + 1], data[i + 2]];
        if (r > 90 && b > 90 && g * 3 < r && g * 3 < b) hit++;
      }
      return hit / (data.length / 4);
    }, png.toString("base64"));
  };
  const around = (x: number, y: number): Box => ({
    x: Math.round(x) - 10,
    y: Math.round(y) - 10,
    width: 20,
    height: 20,
  });
  await expect
    .poll(
      () =>
        share(around(video.x + video.width / 2, video.y + video.height / 2)),
      {
        message:
          "小窓の真ん中に字幕が見えない (データ放送の面の下に隠れている)",
      },
    )
    .toBeGreaterThan(0.9);
  expect(
    await share(around(stage.x + stage.width / 4, stage.y + stage.height / 4)),
    "字幕が枠いっぱいに残っている (映像と一緒に縮んでいない)",
  ).toBeLessThan(0.1);
}

/** 字幕の canvas を取っておく先 (`holdCaptions`) */
interface HeldCaptions {
  __captions: HTMLCanvasElement;
}

/** 字幕の canvas を取っておく */
export async function holdCaptions(page: Page, testid: string): Promise<void> {
  await page.evaluate((id) => {
    (window as unknown as HeldCaptions).__captions = document.querySelector(
      `[data-testid="${id}"]`,
    ) as HTMLCanvasElement;
  }, testid);
}

/**
 * **字幕の canvas は、見えている大きさ × 画面の画素で描いてある** (`caption-draw.ts` の `CaptionPainter`)。
 *
 * 描く画素 (`width`/`height` 属性) と、実際に見えている字幕の面 (`getBoundingClientRect`。
 * 祖先の `transform: scale` 込み。`object-fit: contain` なら収めた中身) × `devicePixelRatio` を
 * 比べる。食い違うと、描いた画像がブラウザに引き伸ばされて字がぼやける。データ放送の小窓の中で
 * 字幕がぼやけていた (面ごと `scale` で伸ばしていた頃と、`%` の大きさで端数が出るとき)。
 * `holdCaptions` で取ってから呼ぶ。描いていない (`data-drawn` が無い) うちは待つ
 */
export async function expectSharpCaptions(
  page: Page,
  where: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const canvas = (window as unknown as HeldCaptions).__captions;
          if (canvas.dataset["drawn"] === undefined) return "描いていない";
          const rect = canvas.getBoundingClientRect();
          let { width, height } = rect;
          if (getComputedStyle(canvas).objectFit === "contain") {
            const scale = Math.min(
              width / canvas.width,
              height / canvas.height,
            );
            width = canvas.width * scale;
            height = canvas.height * scale;
          }
          const dpr = window.devicePixelRatio;
          const shown = [width * dpr, height * dpr];
          const sharp =
            Math.abs(canvas.width - shown[0]!) <= 1 &&
            Math.abs(canvas.height - shown[1]!) <= 1;
          return sharp
            ? "ok"
            : `描く画素 ${canvas.width}x${canvas.height} / 見えている大きさ × DPR ${shown.map((n) => n.toFixed(1)).join("x")} (DPR ${dpr})`;
        }),
      {
        message: `${where}: 字幕の canvas の画素が見えている大きさ × DPR と合わない (ぼやける)`,
      },
    )
    .toBe("ok");
}

/** 開いた WebSocket を覚えておく (`feedCaption`・`feedData`)。**開く前に呼ぶ** */
export async function captureSockets(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen = window as unknown as { __sockets: WebSocket[] };
    seen.__sockets = [];
    const Original = window.WebSocket;
    window.WebSocket = class extends Original {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        seen.__sockets.push(this);
      }
    };
  });
}

/**
 * **データ放送の通知を流す** (`CHANNEL.data` = 0x30 + 多重化の先頭 8 バイト + JSON。時刻は 0)。
 * `captureSockets` してから開いた画面で、エンジンができてから呼ぶ (`fakeDataBroadcast` など)
 */
export async function feedData(
  page: Page,
  messages: Record<string, unknown>[],
): Promise<void> {
  await feedFrames(
    page,
    messages.map((message) => [0x30, JSON.stringify(message)]),
  );
}

/**
 * **制御の通知を流す** (`CHANNEL.control` = 0x40。`pace` など。`#lib/live.ts` の `Notice`)。
 * `captureSockets` してから開いた画面で呼ぶ
 */
export async function feedNotice(
  page: Page,
  notices: Record<string, unknown>[],
): Promise<void> {
  await feedFrames(
    page,
    notices.map((notice) => [0x40, JSON.stringify(notice)]),
  );
}

/** 最後に開いた WebSocket に、チャンネル番号 + 多重化の先頭 8 バイト (時刻 0) + JSON の通知を流す */
async function feedFrames(
  page: Page,
  frames: (readonly [number, string])[],
): Promise<void> {
  await page.evaluate((frames) => {
    const socket = (
      window as unknown as { __sockets: WebSocket[] }
    ).__sockets.at(-1);
    for (const [kind, json] of frames) {
      const body = new TextEncoder().encode(json);
      const data = new Uint8Array(9 + body.length);
      data[0] = kind;
      data.set(body, 9);
      socket?.dispatchEvent(new MessageEvent("message", { data: data.buffer }));
    }
  }, frames);
}

/** データ放送の描いたものから探す (エンジンは開いた影に描く)。見つからなければ null */
export function dataElement(page: Page, selector: string) {
  return page.evaluate((query) => {
    for (const host of document.querySelectorAll(
      '[data-testid="live-data"] div',
    )) {
      const found = host.shadowRoot?.querySelector(query);
      if (found)
        return {
          text: found.textContent,
          attributes: [...found.attributes].map((a) => a.name),
        };
    }
    return null;
  }, selector);
}

/**
 * 試しの字幕 1 枚 (文字の配置。`caption-text.ts` の `CaptionPage`)。面の下の方に白地に黒の字が 1 行。
 * 偽の放送にも偽の録画にも字幕は乗っていないので、これを渡して描かせる
 */
export const FAKE_CAPTION = {
  v: 1,
  plane: [960, 540],
  duration: null,
  runs: [
    {
      x: 240,
      y: 450,
      w: 40,
      h: 60,
      fx: 2,
      fy: 12,
      size: 36,
      scaleX: 1,
      text: "字幕はくっきり",
      fg: "#000000ff",
      bg: "#ffffffff",
    },
  ],
};

/**
 * **字幕を 1 枚流して描かせる** (ライブ・追っかけ。`prefix` は `live` か `chase`)。
 *
 * 字幕が 1 本あると通知 (`CHANNEL.control` = 0x40 の `captions`)、`FAKE_CAPTION` を字幕のチャンネル
 * (`CHANNEL.captionText` = 0x22、時刻 0) で渡す。偽の放送は映像が出ず再生位置が進まないので、
 * 描くきっかけ (`paint`) は字幕のボタンを 2 回押して作る (消して出す)。
 * `captureSockets` してから開いた画面で呼ぶ
 */
export async function feedCaption(
  page: Page,
  prefix: "live" | "chase",
): Promise<void> {
  const captions = {
    type: "captions",
    tracks: [{ index: 0, lang: "jpn", label: "字幕" }],
    track: 0,
  };
  await feedFrames(page, [
    [0x40, JSON.stringify(captions)],
    [0x22, JSON.stringify(FAKE_CAPTION)],
  ]);
  // 押すのは要素に直に (操作バーが引っ込んでいても、データ放送の面が上に被っていても届く)
  const button = page.getByTestId(`${prefix}-caption`);
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await button.evaluate((el) => (el as HTMLElement).click());
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await button.evaluate((el) => (el as HTMLElement).click());
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

/**
 * 字幕のくっきり具合を見る画面の大きさ (`expectSharpCaptions`)。PC (DPR 1 と 2) と
 * スマホの縦 (DPR 3)。`browser.newContext` にそのまま渡す
 */
export const CAPTION_SCREENS = [
  [
    "PC 1600x900 (DPR 1)",
    { viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 },
  ],
  [
    "PC 1600x900 (DPR 2)",
    { viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 },
  ],
  [
    "スマホ縦 390x844 (DPR 3)",
    {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    },
  ],
] as const;

/**
 * **観る画面に字幕を 1 枚渡す。** 偽の録画は中身が無く再生位置は 0 のまま動かないので、
 * `captions.json` を `FAKE_CAPTION` を 0 秒に置いたものに差し替える。開く前に呼ぶ
 */
export async function routeCaptions(page: Page): Promise<void> {
  await page.route("**/api/recordings/*/captions.json", (route) =>
    route.fulfill({ json: { v: 1, pages: [{ at: 0, page: FAKE_CAPTION }] } }),
  );
}

/**
 * ホームの**表示の切り替え** (まとめて表示・完了した予約も表示・削除済みも表示・ファイルと照合) の入れ物を返す。
 * 広い画面 (1000px 以上) はサイドバーの「表示」、狭い画面は下のタブのすぐ上の 1 行の「⋯」から出るメニュー
 */
export async function homeTools(page: Page): Promise<Locator> {
  const side = page.getByTestId("sidebar");
  if (await side.isVisible()) return side;
  const menu = page.getByTestId("view-menu");
  if (!(await menu.isVisible())) await page.getByTestId("view-toggle").click();
  await expect(menu).toBeVisible();
  return menu;
}

/**
 * ホームの絞り込み (すべて・録画中・未視聴、見てほしいことの競合・失敗・録り逃し・CM の判定) を押す。
 * 広い画面はサイドバーの行、狭い画面は下のタブのすぐ上の 1 行のチップ
 */
export async function homeFilter(page: Page, id: string): Promise<void> {
  const side = page.getByTestId("sidebar");
  const box = (await side.isVisible())
    ? side
    : page.getByTestId("timeline-toolbar");
  const button = box.locator(`[data-filter="${id}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

/**
 * **目に見える映像の上端と、右の列の最初のもの (の外枠) の上端がそろっている** (1px まで)。
 * 観る・ライブ・追っかけで同じ 1 つの値 (`PlayerLayout` の `--dp-side-top`) から決まるので、片方だけ動くとここで分かる。
 *
 * 映像は枠 (舞台) ではなく、**映像の出ている所**を測る。`media` の要素 (video か、ライブの MPEG-2 の canvas) の
 * 中で、映像の縦横比 (`videoWidth`/`width`) を `object-fit: contain` で収めた矩形。映像の大きさがまだ分からなければ
 * 要素そのもの。列の最初のものは外枠 (枠線を含む `getBoundingClientRect`)。
 *
 * **2 つは同じ 1 回の処理の中で測る。** ウィンドウの幅を変えた直後は、スマホの形の印 (`<html data-phone>`) がまだ外れて
 * いないことがある。別々に測ると、その間にヘッダーが出て、ヘッダーのぶん (68px) ずれて見えた
 */
export async function expectSideAligned(
  page: Page,
  media: string,
  first: string,
): Promise<void> {
  await page.locator(first).first().waitFor();
  const [picture, head] = await page
    .locator(media)
    .first()
    .evaluate((el, first) => {
      const top = document.querySelector(first)!.getBoundingClientRect().top;
      const box = el.getBoundingClientRect();
      const [w, h] =
        el instanceof HTMLVideoElement
          ? [el.videoWidth, el.videoHeight]
          : el instanceof HTMLCanvasElement
            ? [el.width, el.height]
            : [0, 0];
      if (w === 0 || h === 0) return [box.top, top] as const;
      const scale = Math.min(box.width / w, box.height / h);
      return [box.top + (box.height - h * scale) / 2, top] as const;
    }, first);
  expect(
    Math.abs(picture - head),
    `${media} の映像と ${first} の上端`,
  ).toBeLessThanOrEqual(1);
}

/**
 * **映像の左の余白と、映像から右の列の中身までが同じ** (1px まで)。列の中身の右の余白は、映像の列の左の余白と同じ。
 * どれも `--dp-gutter` (`PlayerLayout`)。映像と列の間にも余白を足していた頃は、映像から列の字まで倍 (2rem) あった。
 *
 * 低い窓では枠が映像の形に縮んで、映像の列の真ん中に来る (`PlayerStage`)。映像の左右に同じだけ空きが足されるので、
 * 映像の左と映像から列の中身までは同じまま。列の右の余白は、映像の列 (`.main`) の左端と比べる。
 * どれも同じ 1 回の処理の中で測る (理由は `expectSideAligned`)
 */
export async function expectSideFrame(
  page: Page,
  media: string,
  first: string,
): Promise<void> {
  await page.locator(first).first().waitFor();
  const { picture, head, column, width } = await page
    .locator(media)
    .first()
    .evaluate((el, first) => {
      const boxOf = (node: Element) => {
        const { x, width } = node.getBoundingClientRect();
        return { x, width };
      };
      return {
        picture: boxOf(el),
        head: boxOf(document.querySelector(first)!),
        column: boxOf(document.querySelector("[data-player-layout] > .main")!),
        width: document.documentElement.clientWidth,
      };
    }, first);
  const left = picture.x;
  const gap = head.x - (picture.x + picture.width);
  const right = width - (head.x + head.width);
  expect(
    Math.abs(gap - left),
    `映像の左 ${left} と、映像から ${first} まで ${gap}`,
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(right - column.x),
    `映像の列の左 ${column.x} と、${first} の右 ${right}`,
  ).toBeLessThanOrEqual(1);
}

/**
 * **フレームが来たことにする** (切り抜き)。偽の放送・偽 ffmpeg の映像はブラウザが読めず、フレームは来ない。
 * 大きささえあれば写せる (中身の無い映像は黒く写る)。`testid` は `<video>` の目印
 */
export async function fakeFrame(page: Page, testid: string): Promise<void> {
  await page.getByTestId(testid).evaluate((video) => {
    Object.defineProperty(video, "videoWidth", { get: () => 320 });
    Object.defineProperty(video, "videoHeight", { get: () => 180 });
  });
}

/** 切り抜き 1 枚 (`POST /api/clips` の返事。`#lib/clips.ts` の `Clip`) */
interface ClipJson {
  id: number;
  place: "live" | "chase" | "watch";
  recordingId: number | null;
  serviceName: string;
  programName: string;
  offsetMs: number | null;
  captions: string;
  /** あとから出し入れできる重ね (`Clip.layers`) */
  layers: { captions?: boolean; comments?: boolean };
}

/**
 * 切り抜きのボタンを押して、サーバに置けたところまで待つ。**端末には落とさない** (落ちたら失敗)。
 * 返事 (201) の中身を返す
 */
export async function takeClip(page: Page, button: string): Promise<ClipJson> {
  let downloads = 0;
  const count = () => downloads++;
  page.on("download", count);
  try {
    const response = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname.endsWith("/api/clips"),
    );
    await page.getByTestId(button).click();
    const res = await response;
    expect(res.status()).toBe(201);
    await expect(
      page.getByText("保存しました", { exact: false }),
    ).toBeVisible();
    expect(downloads).toBe(0);
    return (await res.json()) as ClipJson;
  } finally {
    page.off("download", count);
  }
}

/** d で Hybridcast に対応しているかを訊き、起動を求める BML (結果を画面に書く) */
export const START_APP = [
  '<p id="hc" style="left:0px;top:0px;width:400px;height:40px;color-index:7;">-</p>',
  "<script><![CDATA[",
  "function go() {",
  '    var s = browser.getBrowserSupport("ARIB", "AITControlledAppEngineFunction", "IPTV-F", "HTML5_ph0");',
  "    var r = browser.startAITControlledApp(32391, 1);",
  '    document.getElementById("hc").firstChild.data = "s" + s + "r" + r;',
  "}",
  "]]></script>",
  '<bevent><beitem type="DataButtonPressed" onoccur="go();" subscribe="subscribe"/></bevent>',
].join("\n");
