import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";

import { inNetwork, normalize } from "./address";

/**
 * Windows の保存先に入れる NAS の共有 (`\\<名前>\<共有>\…`) を確かめる。
 *
 * **家にある NAS だけを受ける。** 世帯の外のホストを入れて、録画をまとめて外へコピーしたり、本体を動かすユーザーの認証 (NTLM) を
 * 外へ送ったりできないようにする ([docs/library.md](../../../docs/library.md) の、持ち出す機能を持たない決まり)。
 * **名前とアドレスの確認は、ファイルシステムに触る前にする。** 先に SMB で繋ぐと、確かめる前に NTLM が外へ出るため
 */

/** 名前に使える字。`@SSL`・`@<ポート>` のような WebDAV の書き方を断る */
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
/** 共有とその下の 1 段。区切りの `\` と、Windows のパスに使えない字・代替データストリームの `:` を除く */
const SEGMENT = /^[^\\/:*?"<>|]+$/;
/** 制御文字を含むか */
const control = (text: string) =>
  [...text].some((char) => char.charCodeAt(0) < 0x20);

/** 形式を読む。形式が違えば理由を返す */
export function parseUnc(
  text: string,
): { host: string; share: string; path: string } | { error: string } {
  const value = text.trim();
  const refuse = { error: "\\\\<名前>\\<共有>\\… の形式で入れてください" };
  if (
    !value.startsWith("\\\\") ||
    value.startsWith("\\\\?\\") ||
    value.startsWith("\\\\.\\")
  )
    return refuse;
  if (value.includes("/")) return refuse;
  const parts = value.slice(2).replace(/\\+$/, "").split("\\");
  if (parts.length < 2) return refuse;
  const [host, share, ...rest] = parts as [string, string, ...string[]];
  if (!HOST.test(host))
    return { error: "NAS の名前に使える字は英数字と「.」「-」だけです" };
  for (const segment of [share, ...rest]) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      !SEGMENT.test(segment) ||
      control(segment) ||
      /[. ]$/.test(segment)
    )
      return refuse;
  }
  if (share.endsWith("$"))
    return { error: "管理共有 ($ で終わる共有) は使えません" };
  return { host, share, path: `\\\\${[host, share, ...rest].join("\\")}` };
}

/**
 * LAN の中のアドレスか。プライベート・リンクローカルで、ループバックでないもの。
 * `100.64.0.0/10` (CGNAT・Tailscale などの VPN) は家の外へ出る経路なので受けない
 */
export function homeAddress(address: string): boolean {
  return [
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "fc00::/7",
    "fe80::/10",
  ].some((cidr) => inNetwork(address, cidr));
}

/** この PC 自身のアドレス */
function ownAddresses(): Set<string> {
  return new Set(
    Object.values(networkInterfaces())
      .flat()
      .flatMap((info) =>
        info === undefined ? [] : [normalize(info.address) ?? info.address],
      ),
  );
}

/**
 * 名前を引き、得たアドレスがすべて LAN の中のアドレスで、この PC 自身でないときだけ null を返す。ほかは断る理由。
 * この PC 自身の共有を指すと、`RAW_DIR`・DB の置き場と重なるかの確認をすり抜けるため
 */
export async function uncRefusal(
  host: string,
  resolve: (host: string) => Promise<string[]> = async (name) =>
    (await lookup(name, { all: true })).map((entry) => entry.address),
  own: () => Set<string> = ownAddresses,
): Promise<string | null> {
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return `${host} が見つかりません`;
  }
  if (addresses.length === 0) return `${host} が見つかりません`;
  const mine = own();
  for (const address of addresses) {
    if (mine.has(normalize(address) ?? address))
      return "この PC 自身の共有は使えません";
    if (!homeAddress(address))
      return `${host} (${address}) は LAN の中 (プライベート) のアドレスではないため使えません`;
  }
  return null;
}
