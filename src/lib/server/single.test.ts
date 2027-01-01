import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 同じ DB で denpa を 2 つ動かさない (`single.ts`、#4096)。プロセスごとのロックなので、別のプロセスで取る */
const root = mkdtempSync(join(tmpdir(), "denpa-single-"));

function hold(db: string, wait: number) {
  return Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { holdInstance } = await import(${JSON.stringify(join(import.meta.dir, "single.ts"))});
       console.log(holdInstance(${JSON.stringify(join(root, "data", db))}, ${wait}));
       setInterval(() => {}, 1000);`,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
}

async function firstLine(proc: ReturnType<typeof hold>): Promise<string> {
  for await (const chunk of proc.stdout)
    return new TextDecoder().decode(chunk).trim();
  return "";
}

test("同じ DB の 2 つ目は取れず、1 つ目が落ちれば取れる。ほかの DB は同じフォルダでも取れる", async () => {
  const one = hold("denpa.db", 100);
  expect(await firstLine(one)).toBe("true");
  const [two, other] = [hold("denpa.db", 100), hold("other.db", 100)];
  expect(await Promise.all([firstLine(two), firstLine(other)])).toEqual([
    "false",
    "true",
  ]);
  // 前のプロセスが終わるまで待つ
  const next = hold("denpa.db", 10_000);
  one.kill("SIGKILL");
  expect(await firstLine(next)).toBe("true");
  for (const proc of [two, other, next]) proc.kill();
}, 30_000);

test("server.js に引数を付けると、サーバを起動せずに終わる", () => {
  const run = (arg: string) =>
    Bun.spawnSync([process.execPath, "./server.js", arg], {
      env: { ...process.env, DENPA_DB: join(root, "args", "denpa.db") },
    });
  const help = run("--help");
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain("denpa に引数はありません");
  expect(run("--port=1").exitCode).toBe(2);
});
