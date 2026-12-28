import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { cutRecordings, stopsAtOnce } from "./shutdown";

describe("録画の終わりを待たずに止まる", () => {
  test("待たないのは Android の SIGINT だけ", () => {
    expect(stopsAtOnce("SIGINT", "android")).toBe(true);
    // 「終了」と、保存先を切り替えたあとの起動し直し。何度来ても待つ
    expect(stopsAtOnce("SIGTERM", "android")).toBe(false);
    for (const platform of ["linux", "darwin", "win32"]) {
      expect(stopsAtOnce("SIGINT", platform)).toBe(false);
      expect(stopsAtOnce("SIGTERM", platform)).toBe(false);
    }
  });

  test("録画を全部止め、後始末が終わるまで待つ", async () => {
    const active = new Set([1, 2]);
    const finished: number[] = [];
    await cutRecordings(
      () => [...active],
      (id) => {
        setTimeout(() => {
          if (!active.delete(id)) return;
          finished.push(id);
          // 待っている間に始まった録画も止める
          if (id === 1) active.add(3);
        }, 10);
      },
    );
    expect(finished.sort()).toEqual([1, 2, 3]);
  });

  test("後始末が終わらない録画は、上限で待つのをやめる", async () => {
    let stops = 0;
    await cutRecordings(
      () => [1],
      () => {
        stops += 1;
      },
      20,
    );
    expect(stops).toBeGreaterThan(0);
  });

  // テストのプロセスの子を巻き込まないよう、別の bun で動かす
  test.skipIf(process.platform !== "linux")(
    "起動した子プロセスを終わらせる",
    () => {
      const script = `
        const { killChildren } = await import(${JSON.stringify(join(import.meta.dir, "shutdown.ts"))});
        const child = Bun.spawn(["sleep", "60"]);
        killChildren();
        await child.exited;
        console.log(child.signalCode);
      `;
      const run = Bun.spawnSync([process.execPath, "-e", script], {
        timeout: 20_000,
      });
      expect(run.stdout.toString().trim()).toBe("SIGKILL");
    },
    30_000,
  );
});
