import { describe, expect, test } from "bun:test";

import { holdAwake } from "./awake.js";

const CONTINUOUS = 0x80000000;
const SYSTEM_REQUIRED = 0x00000001;

describe("holdAwake (Windows)", () => {
  test("スリープさせない間は呼ぶたびに SetThreadExecutionState を伝え直し、ログは変わったときだけ出す (#3579)", async () => {
    const flags: number[] = [];
    const set = (f: number) => {
      flags.push(f);
      return 1;
    };
    const getSet = () => Promise.resolve(set);
    const logs: string[] = [];
    const log = console.log;
    console.log = (line: string) => void logs.push(line);
    try {
      expect(await holdAwake(true, "win32", getSet)).toBe(true);
      expect(await holdAwake(true, "win32", getSet)).toBe(true);
      expect(await holdAwake(true, "win32", getSet)).toBe(true);
      expect(await holdAwake(false, "win32", getSet)).toBe(true);
      // スリープの抑止をやめたあとは伝え直さない
      expect(await holdAwake(false, "win32", getSet)).toBe(true);
    } finally {
      console.log = log;
    }
    const busy = (CONTINUOUS | SYSTEM_REQUIRED) >>> 0;
    expect(flags).toEqual([busy, busy, busy, CONTINUOUS >>> 0]);
    expect(logs).toHaveLength(2);
  });

  test("伝えられなければ false を返し、次の呼び出しで伝え直す (ログは伝えられたときに 1 回)", async () => {
    let result = 0;
    const getSet = () => Promise.resolve(() => result);
    const logs: string[] = [];
    const log = console.log;
    const warn = console.warn;
    console.log = (line: string) => void logs.push(line);
    console.warn = () => {};
    try {
      expect(await holdAwake(true, "win32", getSet)).toBe(false);
      expect(logs).toEqual([]);
      result = 1;
      expect(await holdAwake(true, "win32", getSet)).toBe(true);
      expect(await holdAwake(true, "win32", getSet)).toBe(true);
      expect(logs).toHaveLength(1);
      expect(await holdAwake(false, "win32", getSet)).toBe(true);
    } finally {
      console.log = log;
      console.warn = warn;
    }
  });
});
