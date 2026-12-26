/**
 * 偽の選局コマンド。**実チューナーの代わり** (エージェントの `FAKE_TUNE` 専用)。
 *
 * エージェントの `FAKE_TUNE` にこれを渡すと、本物のエージェントを実チューナー無しで
 * 動かせる (エージェントが `<種別> <チャンネル>` を足して起こす)。エージェントから見れば「起こすと TS を標準出力に流し続ける子プロセス」
 * でしかないので、**取り合いも止め方もスキャンも本物のまま**試せる。
 *
 *     bun tests/fake/tune.ts GR T16
 *
 * 受信できないチャンネルでは 1 で終わる。総当たりのスキャンは、この落ち方で
 * 「いない」を判断する。
 *
 * つまみ (`Knobs`) は既定のまま。テストから切り替えるのは偽エージェント (`agent.ts`) だけ。
 */
import { broadcast, DEFAULT_KNOBS, on } from "./broadcast";

const [type, channel] = process.argv.slice(2);
if (type === undefined || channel === undefined) {
  process.stderr.write("usage: tune.ts <type> <channel>\n");
  process.exit(2);
}

const services = on(type, channel);
if (services.length === 0) {
  // 電波を受けられなかったときの落ち方 (非 0 で終わる)。スキャンはここを見て次へ行く
  process.stderr.write(`Cannot tune to ${channel}: no signal\n`);
  process.exit(1);
}

const out = Bun.stdout.writer({ highWaterMark: 1 << 20 });
let closed = false;

const knobs = () => DEFAULT_KNOBS;
const stop = broadcast(services, knobs, (data) => {
  if (closed || data.length === 0) return;
  try {
    out.write(data);
    out.flush();
  } catch {
    // 読む側がいなくなった (エージェントに止められた)。何も出さずに終える
    closed = true;
    stop();
  }
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    stop();
    process.exit(0);
  });
}
