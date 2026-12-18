// 型の検査 (tsc 7)。.svelte は tsconfig の contentMappers で TS に変換して検査する。
// 変換は --runExternalCode が無いと動かず、tsc は TS18068 を出すだけで 0 で終わる (.svelte を見ないまま通る)。
// その通知 (TS18068〜18070) が出たら落とす。Service Worker (WebWorker の型) と packages/arib は別の tsconfig で検査する
let failed = false;
for (const project of [
  "tsconfig.json",
  "src/service-worker/tsconfig.json",
  "packages/arib",
]) {
  const tsc = Bun.spawnSync([
    "node",
    "node_modules/@typescript/native/bin/tsc",
    "--noEmit",
    "--runExternalCode",
    "-p",
    project,
  ]);
  const out = tsc.stdout.toString() + tsc.stderr.toString();
  process.stdout.write(out);
  if (tsc.exitCode !== 0 || /TS1806[89]|TS18070/.test(out)) failed = true;
}
if (failed) process.exit(1);
