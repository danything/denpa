import { expect, mock, test } from "bun:test";

import type { CardStatus } from "./scramble";

/**
 * **振り分けのカードの控え** (`agent-cards.cardIdOf`)。エージェントにカードを訊いている間に控えを捨てたら
 * (カードの通知・繋がり直し)、あとから届いた前の答えを控えない。エージェントの一覧と問い合わせだけ差し替える
 */
const pending: ((status: CardStatus) => void)[] = [];
const agents = await import("./agents");
mock.module("./agents", () => ({ ...agents, listAgents: () => [{ id: 1 }] }));
const scramble = await import("./scramble");
mock.module("./scramble", () => ({
  ...scramble,
  cardStatus: () =>
    new Promise<CardStatus>((resolve) => {
      pending.push(resolve);
    }),
}));
const { cardIdOf, forgetAgentCard } = await import("./agent-cards");

/** 使用中のカードが 1 枚ある答え */
function holding(id: string): CardStatus {
  return {
    ok: true,
    message: "",
    source: "local",
    ids: [],
    tuners: [],
    readers: [{ name: "リーダー", state: "active", ids: [id], tuners: [] }],
  };
}

test("訊いている間に控えを捨てたら、前のカードの答えを控えず、次に訊き直す", async () => {
  const first = cardIdOf(1);
  forgetAgentCard(1);
  pending.shift()?.(holding("前のカード"));
  expect(await first).toBe("前のカード");

  const second = cardIdOf(1);
  expect(pending).toHaveLength(1);
  pending.shift()?.(holding("今のカード"));
  expect(await second).toBe("今のカード");

  // 捨てられずに届いた答えは控えて、次は訊かない
  expect(await cardIdOf(1)).toBe("今のカード");
  expect(pending).toHaveLength(0);
});
