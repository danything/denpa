import { dirname, resolve } from "node:path";

import { config } from "./config";
import { overlaps, writeRefusal } from "./storage-check";
import { parseUnc, uncRefusal } from "./storage-unc";
import { listVolumes, type Volume } from "./storage-volumes";
import {
  type CheckResult,
  chooseStorage,
  storageRefusal,
  TransferError,
} from "./transfer";

/**
 * 別の機械へ移す画面から、録画をコピーせずに使う保存先 (古い機械から挿し替えた HDD か、Windows の NAS の共有) を選ぶ
 * (docs/migrate.md「HDD を挿して保存先に選ぶ」)。
 *
 * 当てる確認は、UNC の形式と宛先 (`storage-unc.ts`)、一覧で選べないボリューム (FAT32・読み取り専用) でないこと、
 * `RAW_DIR`・DB の置き場と重ならないこと、書き込めること。
 * **設定の「録画」から選ぶときの「空でない」「別の `id`」「半分以上」は当てない。**この流れは録画の入った `denpa` フォルダと、
 * 古い機械の目印ファイルを受け入れる前提のため。録画がそろっているかは、確かめ直した結果 (`transfer.inspect`) で決める。
 * ただし、ほかの denpa が今使っているフォルダ (目印ファイルはあるが、書き出した denpa のものも取り込む録画も無い) は断る (`transfer.chooseStorage`)
 */

/** 選ぶ場所。`volume` は一覧 (`GET /settings/recording/storage/volumes`) の値で、`default` は選ぶ前 (この機械の `ENCODED_DIR`) に戻す */
export interface TransferStorageChoice {
  volume?: unknown;
  unc?: unknown;
}

/** テストで差し替えるもの */
export interface TransferStorageDeps {
  platform?: string;
  volumes?: () => Promise<Volume[]>;
  /** UNC の名前を引く (`storage-unc.uncRefusal`) */
  resolve?: (host: string) => Promise<string[]>;
  /** 書き込めるかを見る (`storage-check.writeRefusal`) */
  writable?: (dir: string, unc: boolean) => string | null;
}

/** 選んだ場所を確かめて `transfer/storage.json` に書き、置き場を確かめ直した結果を返す。断るときは `TransferError` */
export async function chooseTransferStorage(
  choice: TransferStorageChoice,
  deps: TransferStorageDeps = {},
): Promise<CheckResult> {
  const platform = deps.platform ?? process.platform;
  const refused = storageRefusal(platform);
  if (refused !== null) throw refused;

  let to: string;
  let unc = false;
  if (typeof choice.unc === "string") {
    const text = choice.unc.trim();
    if (text === "")
      throw new TransferError(400, "ネットワークの共有のパスを入れてください");
    if (platform !== "win32")
      throw new TransferError(
        400,
        "ネットワークの共有は Windows だけで選べます",
      );
    const parsed = parseUnc(text);
    if ("error" in parsed) throw new TransferError(400, parsed.error);
    // ファイルシステムに触る前に、名前とアドレスを確かめる (先に SMB で繋ぐと、確かめる前に NTLM が外へ出るため)
    const denied = await uncRefusal(parsed.host, deps.resolve);
    if (denied !== null) throw new TransferError(409, denied);
    to = parsed.path;
    unc = true;
  } else if (choice.volume === "default") {
    return chooseStorage(null, platform);
  } else {
    const volumes = await (deps.volumes ?? (() => listVolumes(platform)))();
    const found = volumes.find((item) => item.volume === choice.volume);
    if (found === undefined)
      throw new TransferError(
        409,
        "選んだボリュームが見つかりません。「再読み込み」を押してください",
      );
    if (found.reason !== null) throw new TransferError(409, found.reason);
    to = found.root;
  }

  // 今の `ENCODED_DIR` そのものは選べる (最初の場所に録画を写してあるとき)。その中か外側だけを断る
  const encoded =
    resolve(to) === resolve(config.encodedDir) ? [] : [config.encodedDir];
  for (const other of [config.rawDir, dirname(config.dbPath), ...encoded])
    if (overlaps(to, other))
      throw new TransferError(409, `${other} と重なる場所には置けません`);
  const write = (deps.writable ?? writeRefusal)(to, unc);
  if (write !== null) throw new TransferError(409, write);
  return chooseStorage(to, platform);
}
