import { readdirSync, readFileSync } from "node:fs";

/**
 * SIGTERM を受けて、録画が終わるまで終了を待っている最中か (runtime.ts の drain)。
 *
 * 終了を待つ間も始まる録画は始める (始めないでいた頃は番組の先頭が丸ごと落ちた。
 * `scheduler.ts`) ので、この印は止めるためではなく、記録に「止まる途中で始めた」と
 * 書くためだけにある。なぜ古い Pod が終了しないのかを外から読めるようにしている。
 *
 * 別モジュールなのは、runtime と scheduler の読み込みが循環しないため。
 */

let draining = false;

export function beginDraining(): void {
  draining = true;
}

export function isDraining(): boolean {
  return draining;
}

/**
 * 録画の終わりを待たずに止まる合図か。**Android の SIGINT だけ。** アプリが通知の「すぐ終了」で送る (`DenpaService.kt`)。
 * 止めた録画は続きを録らないので、常駐サービスがシステムに止められたときには送らない (起動し直して続きを録る)。
 *
 * 2 度目の SIGTERM では決めない。Android でも、保存先を切り替えたあとの起動し直し (`transfer.restartSoon`) が先に SIGTERM を送り、
 * そのあとの「終了」(録画の終わりを待つ) が 2 度目になる。ほかの環境では、2 度目の合図が来ても録画の終わりを待つ (docs/architecture.md)
 */
export function stopsAtOnce(
  signal: NodeJS.Signals,
  platform: string = process.platform,
): boolean {
  return platform === "android" && signal === "SIGINT";
}

/** 録画を止めてから、後始末 (残りの書き込み・行の更新) が終わるまで待つ上限 (ms)。選局の掛け直しの待ちの途中なら、その待ちのあとに終わる */
const CUT_WAIT = 10_000;

/**
 * 録っているものを全部止め、後始末が終わるまで待つ。止めた録画は、ここまでの長さの「録画済み」になる。
 * 待っている間に始まった録画も止める。`wait` を過ぎたら待つのをやめる (残った録画は、次の起動で回収する)
 */
export async function cutRecordings(
  active: () => number[],
  stop: (id: number) => void,
  wait = CUT_WAIT,
): Promise<void> {
  const until = Date.now() + wait;
  while (active().length > 0 && Date.now() < until) {
    for (const id of active()) stop(id);
    await Bun.sleep(50);
  }
}

/**
 * 起動した子プロセス (ffmpeg・denpa-asr) を SIGKILL で終わらせる。**終わる直前に呼ぶ。**
 * コンテナでは PID 1 の denpa が終われば一緒に終わるが、Android では親が終わっても動き続ける。途中のジョブは次の起動でやり直す。
 * `/proc` から親がこのプロセスのものを探す (起動する所が多く、1 か所で覚えていないため)
 */
export function killChildren(): void {
  let entries: string[] = [];
  try {
    entries = readdirSync("/proc");
  } catch (error) {
    console.warn(`[boot] 子プロセスを調べられませんでした: ${error}`);
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // 「pid (名前) 状態 親の pid …」。名前には括弧や空白も入りうるので、最後の括弧から後ろを読む
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const parent = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
      if (Number(parent) === process.pid)
        process.kill(Number(entry), "SIGKILL");
    } catch {
      // 読む間に終わった
    }
  }
}
