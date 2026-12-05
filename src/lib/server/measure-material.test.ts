import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { config } from "./config";
import {
  materialPath,
  MEASURE_POINTS,
  MEASURE_SHORTEST,
  measureDir,
  wantsMaterial,
} from "./measure-material";

const root = mkdtempSync(join(tmpdir(), "denpa-measure-"));
const savedRaw = config.rawDir;
config.rawDir = root;

afterAll(() => {
  config.rawDir = savedRaw;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(measureDir(), { recursive: true, force: true });
});

describe("wantsMaterial", () => {
  test.each([
    ["11 分ちょうどの録画", MEASURE_SHORTEST, false, true],
    ["11 分より短い録画", MEASURE_SHORTEST - 1, false, false],
    ["長さを読めない録画", Number.NaN, false, false],
    ["4K の局の録画", 3600, true, false],
  ])("%s", (_name, duration, uhd, wanted) => {
    expect(wantsMaterial({ duration, uhd })).toBe(wanted);
  });

  test("素材が揃っていれば切り出さない", () => {
    mkdirSync(measureDir(), { recursive: true });
    for (const point of MEASURE_POINTS) writeFileSync(materialPath(point), "");
    expect(wantsMaterial({ duration: 3600, uhd: false })).toBe(false);
  });

  test("片方しか無ければ切り出す", () => {
    mkdirSync(measureDir(), { recursive: true });
    writeFileSync(materialPath(MEASURE_POINTS[0]), "");
    expect(wantsMaterial({ duration: 3600, uhd: false })).toBe(true);
  });
});
