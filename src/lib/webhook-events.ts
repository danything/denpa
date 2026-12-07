/** 通知の種類。画面でも使うのでサーバ専用モジュールには置かない */
export const EVENTS = [
  "recording.started",
  "recording.finished",
  "recording.failed",
  "encode.finished",
  "encode.failed",
  // 録画の外側で起きる、黙っていると録画が失敗して初めて気付くもの
  "disk.low",
  "agent.down",
  "agent.up",
  // 選んだ保存先に 2 回続けて繋がらなかった・繋がり直した (storage-watch.ts)
  "storage.down",
  "storage.up",
  // 放送の一覧が変わり、受信できるチャンネルを書き換えた (BS・CS の再編。lineup-follow.ts)
  "channels.changed",
] as const;

export type WebhookEvent = (typeof EVENTS)[number];

/** 通知の種類の名前 (画面に出す)。全部の種類に付ける。保存した行の文字列でも引けるよう、キーは文字列で受ける */
export const EVENT_LABEL: Record<string, string> = {
  "recording.started": "録画開始",
  "recording.finished": "録画完了",
  "recording.failed": "録画失敗",
  "encode.finished": "エンコード完了",
  "encode.failed": "エンコード失敗",
  "disk.low": "ディスク残量わずか",
  "agent.down": "チューナーエージェント切断",
  "agent.up": "チューナーエージェント復帰",
  "storage.down": "保存先切断",
  "storage.up": "保存先復帰",
  "channels.changed": "チャンネルの変更",
} satisfies Record<WebhookEvent, string>;

/** 通知の種類か。画面から来た値を保存する前に確かめる */
export function webhookEvent(value: string): value is WebhookEvent {
  return (EVENTS as readonly string[]).includes(value);
}
