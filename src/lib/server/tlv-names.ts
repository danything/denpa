/**
 * **スキャンで局名を受信できなかったケーブルの局の局名。**
 *
 * - 4K の局 (TLV): スキャンは、MH-SDT[actual] が待つ上限 (`scan.ts` の `TLV_TIMEOUT`) までに来なくても、TLV-NIT と PLT で分かる局を入れる
 *   (`scan.readTlvServices`)。局名は MH-SDT[actual] にしか無い
 * - ロックしなかった TS: ケーブル局の NIT に載っているのにロックしなかった TS は、NIT の局の一覧から入れる (`cable.listedEntries`)。
 *   局名は SDT にしか無い
 *
 * どちらも仮の名前 (`unnamedService`) を付けてエージェントの控えに書き込む。番組表の取得がそのチャンネルで MH-SDT[actual] か
 * SDT[actual] を受信したら、エージェントの控えの仮の名前を放送の局名に書き換える (`nameUnnamed`)。
 * エージェントは控えを書き換えると通知 (`channels`) を出し、denpa はそれを合図に局を取り込み直す
 */
import type { Transport } from "../types";
import { listAgents } from "./agents";
import { getChannels, putChannels } from "./tuner";

/** 仮の局名。`docs/writing.md` の「名前の無いルール」と同じ言い方に、見分けるための service_id を添える */
export function unnamedService(serviceId: number): string {
  return `名前の無い局 (${serviceId})`;
}

/** 書き換えを 1 つずつ進める (番組表の取得が同じ控えを読んで書き戻すのを重ねない) */
let queue: Promise<unknown> = Promise.resolve();

/**
 * 仮の名前 (`unnamedService`) の局を、MH-SDT[actual] か SDT[actual] で受信した局名にする。対象は全部のエージェントの、
 * original_network_id と `streamId` (TLV なら tlv_stream_id、TS なら transport_stream_id) と形式 (`transport`) が同じ CATV のチャンネル。
 * 仮の名前でない局 (スキャンで局名を受信した局) は変えない。
 * 書き換えたチャンネルのあるエージェントにだけ、そのエージェントの CATV の控えを書き戻す (`PUT /denpa/channels` は種別ごとに置き換える)。
 *
 * **スキャン中は書き換えない。** スキャンは終わりに CATV の控えを書き込むので、その前に読んだ控えを書き戻すと、スキャンの結果を古い控えで上書きする。
 * 書き換えなかった局は仮の名前のままなので、次に番組表を取得したときにもう一度書き換える
 *
 * @returns 書き換えた局の数
 */
export function nameUnnamed(
  networkId: number,
  streamId: number,
  found: readonly { serviceId: number; name: string }[],
  transport: Transport,
): Promise<number> {
  const run = queue.then(() => rename(networkId, streamId, found, transport));
  queue = run.catch(() => undefined);
  return run;
}

async function rename(
  networkId: number,
  streamId: number,
  found: readonly { serviceId: number; name: string }[],
  transport: Transport,
): Promise<number> {
  // scan.ts はこのファイルを読み込むので、使うときに読み込む
  const { scanState } = await import("./scan");
  const names = new Map(
    found
      .filter((service) => service.name !== "")
      .map((service) => [service.serviceId, service.name]),
  );
  let renamed = 0;
  for (const agent of listAgents()) {
    if (scanState().state === "running") return renamed;
    // 1 台が答えなくても、ほかのエージェントの局名は直す
    const channels = await getChannels(agent).catch(() => null);
    if (channels === null) continue;
    let changed = 0;
    const next = channels.map((channel) => {
      if (
        channel.type !== "CATV" ||
        (channel.transport ?? "ts") !== transport ||
        channel.networkId !== networkId ||
        channel.transportStreamId !== streamId
      )
        return channel;
      return {
        ...channel,
        services: channel.services.map((service) => {
          const name = names.get(service.serviceId);
          if (
            name === undefined ||
            service.name !== unnamedService(service.serviceId)
          )
            return service;
          changed++;
          return { ...service, name };
        }),
      };
    });
    if (changed === 0 || scanState().state === "running") continue;
    await putChannels(
      next.filter((channel) => channel.type === "CATV"),
      ["CATV"],
      agent,
    );
    renamed += changed;
  }
  return renamed;
}

/** そのチャンネルに仮の名前の局があるか。番組表の取得が、受信した MH-SDT[actual] か SDT[actual] で局名を書き換えるかを決める */
export function hasUnnamed(channel: {
  services: readonly { serviceId: number; name: string }[];
}): boolean {
  return channel.services.some(
    (service) => service.name === unnamedService(service.serviceId),
  );
}
