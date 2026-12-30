import { describe, expect, test } from "bun:test";

import { STALL_MS, stallReason, stallWatch } from "./stall";

/** 時計を手で進める見張り。間隔の確かめは呼ばれないほど長くしておき、`check` を手で呼ぶ */
function watchWith(ms = 1000, every = 3_600_000) {
  let clock = 0;
  let stalls = 0;
  const watch = stallWatch(
    () => {
      stalls++;
    },
    { ms, every, now: () => clock },
  );
  return {
    watch,
    advance(by: number) {
      clock += by;
      watch.check();
    },
    get stalls() {
      return stalls;
    },
  };
}

/** `-progress` の 1 区切り */
function block(totalSize: string, frame = "0"): Record<string, string> {
  return { frame, total_size: totalSize, progress: "continue" };
}

describe("書き出しが進まなくなった ffmpeg を止める", () => {
  test("出力が増え続けている間は止めない", () => {
    const w = watchWith();
    for (let i = 1; i <= 10; i++) {
      w.advance(900);
      w.watch.block(block(String(i * 4096)));
    }
    expect(w.stalls).toBe(0);
    expect(w.watch.stalled).toBe(false);
    w.watch.stop();
  });

  test("出力が増えないまま上限を過ぎたら 1 回だけ止める", () => {
    const w = watchWith();
    w.watch.block(block("4096"));
    w.advance(600);
    // コマ数が増えても、出力が増えなければ進んでいない (書き出さずに溜めている)
    w.watch.block(block("4096", "120"));
    w.advance(500);
    expect(w.stalls).toBe(1);
    expect(w.watch.stalled).toBe(true);
    w.advance(5000);
    expect(w.stalls).toBe(1);
  });

  test("最初の行が来ないまま固まっても止める", () => {
    const w = watchWith();
    w.advance(1000);
    expect(w.stalls).toBe(1);
  });

  test("PC がスリープしていた時間は数えず、復帰してから数え直す", () => {
    const w = watchWith(1000, 100);
    w.advance(100);
    w.advance(3_600_000);
    expect(w.stalls).toBe(0);
    for (let i = 0; i < 9; i++) w.advance(100);
    expect(w.stalls).toBe(0);
    w.advance(100);
    expect(w.stalls).toBe(1);
  });

  test("出力の大きさが数でなければコマ数を見る", () => {
    const w = watchWith();
    for (let i = 1; i <= 5; i++) {
      w.advance(900);
      w.watch.block(block("N/A", String(i * 30)));
    }
    expect(w.stalls).toBe(0);
    w.advance(1000);
    expect(w.stalls).toBe(1);
  });

  test("標準エラーの行は progress= の行で 1 区切りとして読む", () => {
    const w = watchWith();
    w.advance(900);
    for (const line of ["frame=10", "total_size=1024", "progress=continue"])
      w.watch.line(line);
    w.advance(900);
    expect(w.stalls).toBe(0);
    // 区切りの途中の行だけでは進んだことにしない
    w.watch.line("total_size=2048");
    w.advance(200);
    expect(w.stalls).toBe(1);
  });

  test("上限は 20 分で、理由の文に分で出る", () => {
    expect(STALL_MS).toBe(20 * 60_000);
    expect(stallReason()).toBe(
      "出力が 20 分増えなかったため、ffmpeg を止めました",
    );
  });

  /**
   * 偽の ffmpeg (1 度だけ進み具合を出して黙り込む) を本当に止める。時計は本物で、上限を短くする
   */
  test.skipIf(process.platform === "win32")(
    "偽の ffmpeg: 進み具合が止まったら SIGKILL で終わらせる",
    async () => {
      const proc = Bun.spawn(
        [
          "sh",
          "-c",
          "printf 'frame=1\\ntotal_size=4096\\nprogress=continue\\n' >&2; exec sleep 30",
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      const watch = stallWatch(() => proc.kill("SIGKILL"), {
        ms: 300,
        every: 50,
      });
      const started = Date.now();
      const decoder = new TextDecoder();
      let pending = "";
      for await (const chunk of proc.stderr) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) watch.line(line);
      }
      await proc.exited;
      watch.stop();
      expect(watch.stalled).toBe(true);
      expect(proc.signalCode).toBe("SIGKILL");
      expect(Date.now() - started).toBeLessThan(10_000);
    },
    15_000,
  );
});
