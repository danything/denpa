import { describe, expect, test } from "bun:test";

import { homeAddress, parseUnc, uncRefusal } from "./storage-unc";

/** `/` を `\` にして書く (テストの文字列を読みやすくするため) */
const w = (text: string) => text.replaceAll("/", "\\");

describe("UNC の形式", () => {
  test("//<名前>/<共有>/… を読む", () => {
    expect(parseUnc(w("//nas/share/denpa"))).toEqual({
      host: "nas",
      share: "share",
      path: w("//nas/share/denpa"),
    });
    expect(parseUnc(` ${w("//nas.local/録画/")} `)).toMatchObject({
      path: w("//nas.local/録画"),
    });
  });

  test("形式の違うもの・WebDAV・管理共有・階層をさかのぼるものを断る", () => {
    for (const text of [
      w("nas/share"),
      w("//nas"),
      w("//?/C:/denpa"),
      w("//./C:/denpa"),
      w("//nas@SSL/share"),
      w("//nas@8080/share"),
      w("//nas/share/../other"),
      w("//nas/share/."),
      w("//nas/share/a:b"),
      w("//nas/C$"),
      w("//nas/C$."),
      w("//nas/share /denpa"),
    ])
      expect("error" in parseUnc(text)).toBe(true);
    // 区切りに `/` を混ぜたものも断る
    expect("error" in parseUnc(`${w("//nas")}/share`)).toBe(true);
  });
});

describe("UNC の宛先", () => {
  test("LAN の中のアドレス", () => {
    for (const address of [
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.1.1",
      "fd00::1",
      "fe80::1",
    ])
      expect(homeAddress(address)).toBe(true);
    for (const address of ["8.8.8.8", "127.0.0.1", "::1", "100.64.0.1"])
      expect(homeAddress(address)).toBe(false);
  });

  test("引いたアドレスがすべて家の中で、この PC でないときだけ受ける", async () => {
    const own = () => new Set(["192.168.1.2"]);
    const table: Record<string, string[]> = {
      nas: ["192.168.1.10"],
      mixed: ["192.168.1.10", "203.0.113.5"],
      self: ["192.168.1.2"],
      loop: ["127.0.0.1"],
    };
    const resolve = async (name: string) => {
      const found = table[name];
      if (found === undefined) throw new Error("ENOTFOUND");
      return found;
    };
    expect(await uncRefusal("nas", resolve, own)).toBeNull();
    expect(await uncRefusal("mixed", resolve, own)).toBe(
      "mixed (203.0.113.5) は LAN の中 (プライベート) のアドレスではないため使えません",
    );
    expect(await uncRefusal("self", resolve, own)).toBe(
      "この PC 自身の共有は使えません",
    );
    expect(await uncRefusal("loop", resolve, own)).not.toBeNull();
    expect(await uncRefusal("none", resolve, own)).toBe(
      "none が見つかりません",
    );
  });
});
