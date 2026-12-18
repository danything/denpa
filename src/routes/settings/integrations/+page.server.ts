import type { Actions, PageServerLoad } from "./$types";
import * as eew from "./eew.server";
import * as jikkyo from "./jikkyo.server";
import * as migrate from "./migrate.server";
import * as notifications from "./notifications.server";
import * as ranking from "./ranking.server";
import * as transfer from "./transfer.server";
import * as tsImport from "./ts-import.server";
import * as tv from "./tv.server";

/**
 * 連携。通知 (Webhook)・緊急地震速報 (sonae から受ける URL)・テレビのアプリ・実況 (ニコニコのアカウントとの連携も)・番組ランキング・EPGStation と EDCB からの引き継ぎ・録画ファイルの取り込み・denpa を別の機械へ移すの節を 1 つの画面に積む。
 * 読み込みと保存 (actions) は節ごとのファイルが持ち、ここでまとめる。
 * 返す値の名前と action の名前は節どうしで重ならない
 */
export const load = (({ locals, request }) => {
  return {
    ...notifications.load(locals),
    ...eew.load(request),
    ...tv.load(),
    ...jikkyo.load(),
    ...ranking.load(),
    ...migrate.load(),
    ...tsImport.load(),
    ...transfer.load(),
  };
}) satisfies PageServerLoad;

export const actions = {
  ...notifications.actions,
  ...eew.actions,
  ...tv.actions,
  ...jikkyo.actions,
  ...ranking.actions,
  ...migrate.actions,
  ...tsImport.actions,
} satisfies Actions;
