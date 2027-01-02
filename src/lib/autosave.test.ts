import { afterAll, beforeEach, expect, mock, test } from "bun:test";

/** 欄とフォームの代わり。`autosave` が見るものだけを持つ */
class Field {
  type = "text";
  checked = false;
  constructor(public value: string) {}
  closest(): null {
    return null;
  }
}
class Other {}

const NAMES = [
  "Element",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
] as const;
const scope = globalThis as unknown as Record<string, unknown>;
const originals = new Map(NAMES.map((name) => [name, scope[name]]));
scope["Element"] = Field;
scope["HTMLInputElement"] = Field;
scope["HTMLSelectElement"] = Other;
scope["HTMLTextAreaElement"] = Other;
// `SaveState` のクラスは使わないが、モジュールの読み込みで `$state` に触れても落ちないようにする
scope["$state"] = <T>(value: T): T => value;
afterAll(() => {
  for (const [name, value] of originals) scope[name] = value;
  delete scope["$state"];
});

interface Reply {
  result: { type: string; data?: { message: string } };
  update: () => Promise<void>;
}
/** 送った回ごとの返事の受け取り先 */
let replies: ((reply: Reply) => Promise<void>)[] = [];
let submit: () => (reply: Reply) => Promise<void>;
void mock.module("#lib/actions.js", () => ({
  submitting: (_node: unknown, given: typeof submit) => {
    submit = given;
    return {};
  },
}));

const { autosave } = await import("./autosave.svelte");

function setup(...fields: Field[]) {
  let change: (event: unknown) => void = () => {};
  const form = {
    elements: fields,
    addEventListener: (_type: string, listener: typeof change) => {
      change = listener;
    },
    removeEventListener: () => {},
    checkValidity: () => true,
    reportValidity: () => true,
    requestSubmit: () => void replies.push(submit()),
  };
  const status = { state: "idle", message: "" };
  const saving = autosave(
    form as unknown as HTMLFormElement,
    status as Parameters<typeof autosave>[1],
  );
  return {
    status,
    saving,
    edit: (field: Field, value: string) => {
      field.value = value;
      change({ target: field });
    },
  };
}
const success = (update = async () => {}): Reply => ({
  result: { type: "success" },
  update,
});
const failure: Reply = {
  result: { type: "failure", data: { message: "形式が違います" } },
  update: async () => {},
};

beforeEach(() => {
  replies = [];
});

test("返事を待つ間に変えた欄が断られたら、その欄だけ前に保存できた値に戻す", async () => {
  const first = new Field("a");
  const second = new Field("x");
  const { edit, status, saving } = setup(first, second);
  edit(first, "b");
  edit(second, "y");
  expect(replies).toHaveLength(1);
  await replies[0]?.(success());
  expect(replies).toHaveLength(2);
  await replies[1]?.(failure);
  expect([first.value, second.value]).toEqual(["b", "x"]);
  expect(status).toEqual({ state: "error", message: "形式が違います" });
  saving.destroy();
});

test("読み直している間に変えた欄が断られても、その欄だけ前に保存できた値に戻す", async () => {
  const first = new Field("a");
  const second = new Field("x");
  const { edit, saving } = setup(first, second);
  edit(first, "b");
  // 読み直しは、値の変わらない欄を書き換えない
  await replies[0]?.(success(async () => edit(second, "y")));
  expect(second.value).toBe("y");
  expect(replies).toHaveLength(2);
  await replies[1]?.(failure);
  expect([first.value, second.value]).toEqual(["b", "x"]);
  saving.destroy();
});
