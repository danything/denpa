import { afterEach, beforeEach, expect, mock, test } from "bun:test";

const remembered: unknown[][] = [];
void mock.module("$app/paths", () => ({
  resolve: (path: string) => `/${path}`,
}));
void mock.module("./offline.svelte", () => ({
  rememberResume: async (...args: unknown[]) => {
    remembered.push(args);
  },
  forgetResume: async () => {},
}));

const { keepResume } = await import("./resume");

const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
let beacons: string[] = [];

/** 繋がっているか (`onLine`) を決めた端末にする */
function device(onLine: boolean): void {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      onLine,
      sendBeacon: (url: string) => {
        beacons.push(url);
        return true;
      },
    },
  });
}

beforeEach(() => {
  beacons = [];
  remembered.length = 0;
});
afterEach(() => {
  if (before === undefined) Reflect.deleteProperty(globalThis, "navigator");
  else Object.defineProperty(globalThis, "navigator", before);
});

test("繋がっているときに出ていくと、位置を sendBeacon で送る", () => {
  device(true);
  keepResume(3, 100, 1800, "encoded", true);
  expect(beacons).toEqual(["/api/recordings/3/resume"]);
  expect(remembered).toEqual([]);
});

test("繋がっていないときに出ていくと、位置を端末に覚える", () => {
  device(false);
  keepResume(3, 100, 1800, "encoded", true);
  expect(beacons).toEqual([]);
  expect(remembered).toEqual([[3, 100, 1800, "encoded"]]);
});
