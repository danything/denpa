import { expect, test } from "bun:test";

import { shim, type ShimInit } from "./shim";

const INIT: ShimInit = {
  url: "https://hc.example.jp/app/index.html",
  organisationId: 0x10,
  applicationId: 1,
  storage: {},
  state: { program: null, serviceName: "", captions: true },
  relay: {
    root: "https://denpa.example/api/bml/hc/0123/",
    origin: "https://hc.example.jp",
  },
  compat: {
    greg: [],
    nvram: {},
    receiver: { zipcode: "", prefecture: 255 },
    who: { originalNetworkId: null, serviceId: null },
  },
};

/** アプリから見える XMLHttpRequest のうち、ここで使うもの */
interface Xhr {
  readonly status: number;
  readonly responseText: string;
  readonly responseURL: string;
  timeout: number;
  onload: ((event: Event) => void) | null;
  onloadend: (() => void) | null;
  addEventListener(
    type: string,
    listener: (this: unknown, event: Event) => void,
  ): void;
  open(method: string, url: string): void;
  send(): void;
  getResponseHeader(name: string): string | null;
}

/**
 * 差し込みを、アプリの文書の代わりの小さな window で動かす。差し込みが読むグローバルの名前は、
 * 動かす間だけ置いて戻す (ほかのテストに残さない)。`reply` は最後の通信へのレスポンスを親から届ける
 */
function inject(): {
  xhr: Xhr;
  reply: (status: number, text: string) => void;
  restore: () => void;
} {
  class Element {}
  const posted: Record<string, unknown>[] = [];
  const parent = {
    postMessage: (message: Record<string, unknown>) => posted.push(message),
  };
  const listeners: ((event: unknown) => void)[] = [];
  const w: Record<string, unknown> = {
    parent,
    Request,
    Response,
    navigator: { userAgent: "test" },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === "message") listeners.push(listener);
    },
  };
  for (const kind of ["Script", "Image", "Link", "Media", "Source", "Object"])
    w[`HTML${kind}Element`] = class {};
  const fakes: Record<string, unknown> = {
    window: w,
    document: { baseURI: `${INIT.relay.root}app/index.html` },
    Element,
    ProgressEvent: Event,
    requestAnimationFrame: () => 0,
  };
  const before = Object.keys(fakes).map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(fakes))
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  shim(INIT);
  const Made = w["XMLHttpRequest"] as new () => Xhr;
  return {
    xhr: new Made(),
    reply: (status, text) => {
      const { id } = posted.findLast((message) => message["type"] === "fetch")!;
      const body = new TextEncoder().encode(text).slice().buffer;
      const data = {
        hc: 1,
        type: "response",
        id,
        status,
        contentType: "text/plain",
        body,
      };
      for (const listener of listeners) listener({ source: parent, data });
    },
    restore: () => {
      for (const [name, own] of before) {
        if (own === undefined) Reflect.deleteProperty(globalThis, name);
        else Object.defineProperty(globalThis, name, own);
      }
    },
  };
}

test("XMLHttpRequest を使い回して次が時間切れになったら、前のレスポンスを残さない", async () => {
  const { xhr, reply, restore } = inject();
  const ended = () =>
    new Promise<void>((resolve) => {
      xhr.onloadend = () => resolve();
    });
  try {
    xhr.open("GET", "data.txt");
    const first = ended();
    xhr.send();
    reply(200, "first");
    await first;
    expect([xhr.status, xhr.responseText]).toEqual([200, "first"]);

    xhr.open("GET", "data.txt");
    xhr.timeout = 1;
    const second = ended();
    xhr.send();
    // レスポンスは届けない
    await second;
    expect([xhr.status, xhr.responseText]).toEqual([0, ""]);
    expect(xhr.getResponseHeader("content-type")).toBeNull();
  } finally {
    restore();
  }
});

test("XMLHttpRequest のイベントの target と、リスナーの this は XHR そのもの。responseURL は配信元", async () => {
  const { xhr, reply, restore } = inject();
  const seen: unknown[] = [];
  try {
    xhr.onload = (event) => seen.push(event.target);
    xhr.addEventListener("load", function (event) {
      seen.push(this, event.target);
    });
    const ended = new Promise<void>((resolve) => {
      xhr.onloadend = () => resolve();
    });
    xhr.open("GET", "data.txt");
    xhr.send();
    reply(200, "text");
    await ended;
    expect(seen).toHaveLength(3);
    for (const it of seen) expect(it === xhr).toBe(true);
    // 中継の URL ではなく、配信元の URL
    expect(xhr.responseURL).toBe("https://hc.example.jp/app/data.txt");
  } finally {
    restore();
  }
});
