import { fetchAgent } from "./agent-client";
import type { Agent } from "./agents";
import { chunks } from "./stream";

/**
 * エージェントが起きたことを知らせるエンドポイント (`GET /denpa/events`。SSE)。
 *
 * これがあれば、チューナーの様子も局の入れ替わりも定期的に問い合わせなくてよい。
 * 定期実行は**通知が途切れたときの保険**として残してある
 * (下で繋ぎ直すが、黙って止まる可能性は消せない)。
 *
 * 流れてくるイベント
 *
 * | イベント | denpa の使い道 |
 * | --- | --- |
 * | `tuners` | 設定の「チューナー」を更新し、開いた選局をロゴの取得が共有する |
 * | `channels` | スキャンで局が入れ替わった。取り込み直す |
 * | `card` | カードが契約の更新 (EMM) を受け入れた。10 秒置いて契約を確かめ直す (runtime.ts) |
 * | `fault` | 機材の異常 (IT930x のブリッジの溢れ)。`data` の行と直前の記録を DB に残す (`agent-faults.ts`) |
 *
 * スキャンの進み具合は流れてこない (走らせているのは denpa 自身。`scan.ts`)。
 */

interface AgentEvent {
  name: string;
  /** `data:` を JSON として読んだもの。無い・読めなければ null (名前だけの通知は `{}`) */
  data: unknown;
}

/** つなぎ直しの待ち。すぐ繋ぎ直すと、相手が落ちている間に呼び続けることになる */
const RETRY_MIN = 1000;
const RETRY_MAX = 60_000;

/**
 * SSE の 1 ブロックを解釈する。`event:` と `data:` を読む。`data:` が何行かあれば改行でつなぎ (SSE の決まり)、JSON として読む。
 * 名前だけの通知の `data:` は `{}` (agent の `Events.cs`)。中身を使うのは `fault` だけ
 */
export function parseBlock(block: string): AgentEvent | null {
  let name = "";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:"))
      data.push(line.slice(5).replace(/^ /, ""));
  }
  if (name === "") return null;
  return { name, data: readData(data.join("\n")) };
}

function readData(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * 流れてきたバイト列をブロックに割る。
 * SSE の区切りは空行なので、途中で切れた分は次のチャンクまで持ち越す。
 */
export async function* blocks(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of chunks(stream)) {
    buffer += decoder.decode(chunk, { stream: true });
    let at = buffer.indexOf("\n\n");
    while (at !== -1) {
      yield buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      at = buffer.indexOf("\n\n");
    }
  }
}

/** チューナー (エージェント) に繋がらない状態がこれ (ms) 続いたら通知する。一瞬の切れ (デプロイ・つなぎ直し) で鳴らさないため */
const AGENT_DOWN_GRACE = 3 * 60_000;

/**
 * **繋がらないと知らせたエージェントと、繋がらなくなった時刻** (`agents.id` →)。猶予 (`AGENT_DOWN_GRACE`) を超えて
 * 繋がらないと決めたものだけ入れ、繋がったら消す。設定の「エージェント」の 2 段目に出す (`agentDownSince`)
 */
const down = new Map<number, number>();

/** 猶予を超えて繋がらないエージェントの、繋がらなくなった時刻。繋がっている・猶予の中なら null */
export function agentDownSince(agent: number): number | null {
  return down.get(agent) ?? null;
}

/**
 * 1 台のエージェントに繋ぎっぱなしにして、届いたものを渡す。切れたら間を置いて繋ぎ直す。
 * エージェントごとに 1 つずつ呼ぶ (`runtime.ts` が全部のエージェントに)。
 * 戻り値を呼ぶと止まる。
 *
 * `onReachable` は**繋がる/繋がらないが切り替わったときだけ**呼ぶ。一瞬の切れで
 * 鳴らさないよう、繋がらない状態が `AGENT_DOWN_GRACE` 続いて初めて `false`。起動時に
 * すんなり繋がったときは何も呼ばない (「復帰」ではないため)。`false` を出した
 * あとに繋がったときだけ `true`。エージェントが黙って落ちても、録画が失敗するまで
 * 気付けなかったのを埋める (webhook は `runtime.ts` が繋ぐ)
 *
 * `onSubscribe` は購読が始まるたびに (起動時の 1 回目も、切れて繋ぎ直したときも) 呼ぶ。
 * 起動時に局を読めなかったエージェントを、繋がったところで取り込み直すのに使う (`runtime.ts`)
 *
 * `downAt` は、繋がらないと知らせたまま宛先を付け替えたときの、繋がらなくなった時刻 (`agentDownSince`)。
 * 渡すと、繋がったときに `onReachable(true)` を呼び、繋がらなければ `false` をもう一度は呼ばない
 */
export function listen(
  agent: Agent,
  onEvent: (event: AgentEvent) => void,
  onReachable?: (up: boolean) => void,
  onSubscribe?: () => void,
  downAt: number | null = null,
): () => void {
  let stopped = false;
  const controller = new AbortController();
  let retry = RETRY_MIN;
  /** いま繋がっていると報告済みか。null は起動直後 (まだどちらも報告していない) */
  let reachable: boolean | null = downAt === null ? null : false;
  /** 繋がらなくなった時刻。猶予を測る起点。繋がっている間は null */
  let downSince: number | null = downAt;
  if (downAt !== null) down.set(agent.id, downAt);

  const loop = async () => {
    while (!stopped) {
      try {
        const res = await fetchAgent(agent, "/denpa/events", {
          signal: controller.signal,
          headers: { Accept: "text/event-stream" },
        });
        if (!res.ok || res.body === null)
          throw new Error(`/denpa/events -> ${res.status}`);

        // 繋がった時点で待ち時間を戻す。長く繋がっていたのに 1 度切れただけで
        // 1 分待つ、ということにならないように
        retry = RETRY_MIN;
        downSince = null;
        down.delete(agent.id);
        // 落ちていると知らせたあとに繋がったときだけ「復帰」を鳴らす
        if (reachable === false) onReachable?.(true);
        reachable = true;
        console.log(`[agent] ${agent.name} の通知の購読を開始しました`);
        onSubscribe?.();

        for await (const block of blocks(res.body)) {
          const event = parseBlock(block);
          if (event !== null) onEvent(event);
        }
        if (!stopped)
          console.warn(
            `[agent] ${agent.name} の通知が途切れました。繋ぎ直します`,
          );
      } catch (error) {
        if (stopped) return;
        console.warn(
          `[agent] ${agent.name} の通知に繋げません (${Math.round(retry / 1000)} 秒後に再試行): ${error}`,
        );
      }
      // 繋がらない状態が猶予を超えて続いたら、一度だけ「落ちている」を鳴らす
      if (downSince === null) downSince = Date.now();
      if (reachable !== false && Date.now() - downSince >= AGENT_DOWN_GRACE) {
        reachable = false;
        down.set(agent.id, downSince);
        onReachable?.(false);
      }
      if (stopped) return;
      await Bun.sleep(retry);
      retry = Math.min(retry * 2, RETRY_MAX);
    }
  };

  void loop();

  return () => {
    stopped = true;
    controller.abort();
    down.delete(agent.id);
  };
}
