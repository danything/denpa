import { fail } from "@sveltejs/kit";

import { parseIndoorHosts } from "#lib/host.js";
import {
  applyChoice,
  HW_CODECS,
  type HwChoice,
  type HwCodec,
  SOFTWARE_CODECS,
} from "#lib/hw.js";
import { LIVE_CODECS } from "#lib/live.js";
import { tokenRefusal } from "#lib/server/auth.js";
import { choiceView } from "#lib/server/encode-choice.js";
import { measureStatus, requestMeasure } from "#lib/server/encode-measure.js";
import { emit } from "#lib/server/events.js";
import {
  generatedStatus,
  switchGeneratedCaptions,
} from "#lib/server/generated-captions.js";
import {
  describeDevice,
  type HwEncode,
  hwEncode,
  probe,
} from "#lib/server/hwenc.js";
import { forgetLiveHwFailures } from "#lib/server/live.js";
import { saveSettings, settings } from "#lib/server/settings.js";
import { checkTarget, type Target } from "#lib/server/storage-check.js";
import {
  cancelCleanup,
  cancelMove,
  cancelPending,
  clearNotice,
  confirmPending,
  pendingRefusal,
  retryMove,
  startMove,
  storageView,
} from "#lib/server/storage-move.js";
import { listVolumes } from "#lib/server/storage-volumes.js";
import { choosable } from "#lib/server/storage.js";
import { concurrencyView } from "#lib/server/transcode.js";

import type { Actions } from "./$types";

/**
 * 画面に渡す形式。GPU ごとの一言 (`summary`) と、エンコーダの選び方 (`choice`。「自動 (…)」に出す自動で選んだものと注意。
 * `server/encode-choice.ts`) を添える
 */
function forScreen(hw: HwEncode) {
  const measure = measureStatus();
  return {
    ...hw,
    devices: hw.devices.map((device) => ({
      ...device,
      summary: describeDevice(device),
    })),
    choice: choiceView(measure.waiting, measure.software, measure.gpu),
    /** 同時に動かす本数 */
    concurrency: concurrencyView(),
    /** 測っているか (「再測定」の横に出す) */
    measure,
  };
}

/**
 * フォームの `volume` (一覧の値か `default`) か `unc` (Windows の NAS) を、確かめる場所にする。読めなければ理由
 */
async function storageTarget(form: FormData): Promise<Target | string> {
  const unc = form.get("unc");
  if (typeof unc === "string" && unc.trim() !== "") {
    if (process.platform !== "win32")
      return "ネットワークの共有は Windows だけで選べます";
    return { kind: "unc", text: unc };
  }
  const volume = form.get("volume");
  if (volume === "default") return { kind: "default" };
  const found = (await listVolumes()).find((item) => item.volume === volume);
  return found === undefined
    ? "選んだボリュームが見つかりません。「再読み込み」を押してください"
    : { kind: "volume", volume: found };
}

/**
 * 「保存先」のボタン 1 つぶんの action。アクセストークンでは 403 (`tokenRefusal`)。`run` が理由を返したら 409 で断り、
 * 済んだら開いている画面に読み直させる (`emit("storage")`)
 */
async function storageAction(
  locals: App.Locals,
  run: () => string | null | Promise<string | null>,
) {
  const refused = tokenRefusal(locals);
  if (refused !== null) return fail(403, { message: refused });
  if (!choosable())
    return fail(404, { message: "この denpa では保存先を選べません" });
  const reason = await run();
  if (reason !== null) return fail(409, { message: reason });
  emit("storage");
  return { success: true };
}

export function load() {
  const hw = hwEncode();
  return {
    recording: settings(),
    /** 音声から字幕を作る仕事の様子。動かせない機械では null (節ごと出さない) */
    captions: generatedStatus(),
    /** 「保存先」の節 (`storage-move.storageView`)。最後の 1 周の間は `hooks.server.ts` が 503 を返すので、ここまで届かない */
    storage: storageView(choosable()),
    /**
     * GPU でエンコードできるか (server/hwenc.ts)。起動直後の確認が終わっていなければ
     * promise のまま渡す。画面は「GPU を確かめています…」を出して待つ
     */
    hw: hw.probed ? forScreen(hw) : probe().then(forScreen),
  };
}

export const actions = {
  /**
   * 「保存先」の「変更」で選んだ場所を確かめる。ボリュームは、サーバが今並べられるものと同じでなければ断る
   * (保存先のパスはサーバが組み立て、画面からはパスを受けない。Windows の UNC を除く)。確かめるだけで、移し始めない
   */
  storageCheck: async ({ request, locals }) => {
    const refused = tokenRefusal(locals);
    if (refused !== null) return fail(403, { message: refused });
    if (!choosable())
      return fail(404, { message: "この denpa では保存先を選べません" });
    const target = await storageTarget(await request.formData());
    if (typeof target === "string") return fail(400, { message: target });
    // 切り替えを待つ間に確かめ直して通らなかった理由 (`notice`) は、次に確かめたところで消す
    clearNotice();
    return { storage: await checkTarget(target) };
  },

  /**
   * 「保存先」で選んだ場所に決める。確かめ直してから、移し始める (`kind` が `move`) か、移さずに切り替える (`detach`)・選び直す
   * (`relink`) と確定して切り替えを待つ (`pending`)。あとの 2 つは「切り替えを確定」の 2 回押し (`confirm`) が要る。
   * `pending` があれば、ほかの理由より先にその文言で断る
   */
  storageMove: async ({ request, locals }) => {
    const refused = tokenRefusal(locals);
    if (refused !== null) return fail(403, { message: refused });
    if (!choosable())
      return fail(404, { message: "この denpa では保存先を選べません" });
    const waiting = pendingRefusal();
    if (waiting !== null) return fail(409, { message: waiting });
    const form = await request.formData();
    const target = await storageTarget(form);
    if (typeof target === "string") return fail(400, { message: target });
    const check = await checkTarget(target);
    if (!check.ok) return fail(409, { message: check.message, storage: check });
    if (check.needsConfirm && form.get("confirm") !== "1")
      return fail(409, {
        message: "「切り替えを確定」を押してください",
        storage: check,
      });
    if (check.kind === "move") {
      const stopped = startMove(check);
      if (stopped !== null) return fail(409, { message: stopped });
    } else await confirmPending(check, target);
    emit("storage");
    return { success: true, storage: check };
  },

  /** 止まった移動の「再試行」。続きから進める */
  storageRetry: ({ locals }) => storageAction(locals, () => retryMove()),

  /** 移している途中か止まった移動の「中断」。コピーしたものを消して、選ぶ前に戻す */
  storageCancel: ({ locals }) => storageAction(locals, () => cancelMove()),

  /** どちらかの保存先が外れたままのときの「片付けを中断」。前の保存先のファイルは残す */
  storageCleanupCancel: ({ locals }) =>
    storageAction(locals, () => cancelCleanup()),

  /** 切り替えを待っている間の「取消」 */
  storagePendingCancel: ({ locals }) =>
    storageAction(locals, () => cancelPending()),

  /**
   * エンコード。番組ごとに変えたくなることが実際にはほとんど無いので全体で 1 つ。
   * コーデックごとのエンコーダ (GPU) と元の TS も同じ節で受ける。
   * **節ごとにフォームが分かれている** (視聴は別の action)。ここで受けない値には触らない
   */
  saveEncoding: async ({ request }) => {
    const form = await request.formData();
    // **コーデックは複数選べる** (`av1` / `hevc` / `h264`)。1 つも選ばなければ「エンコードしない」。カンマ区切りで持つ
    const picked = form.getAll("codecs").map(String);
    /*
     * H.265 の行は、H.265 をエンコードできる GPU を確かめ終えてからしか出ない (`codecsShown`)。
     * 出ていない画面から来たら、H.265 のチェックは前のまま (確かめている最中に別の欄を変えて外れないように)
     */
    const shown = form.getAll("codecsShown").map(String);
    const codecs = HW_CODECS.filter((codec) =>
      codec === "hevc" && !shown.includes("hevc")
        ? settings().codecs.includes("hevc")
        : picked.includes(codec),
    );
    /*
     * **コーデックごとのエンコーダ** (`hw.av1` / `hw.hevc` / `hw.h264`。自動 (`auto`)・ソフトウェア・デバイスの path・順番に使う。
     * 録画の H.265 にソフトウェアは無い)。自動はそのコーデックを消す (`applyChoice`)。欄が無いコーデック (GPU を
     * 確かめ終わる前に保存した・そのコーデックを使えるデバイスが無い) と、いま見えていないデバイスを
     * 選んできたもの (画面を開いたあとに確かめ直して GPU が変わった) は前のまま。
     * **ライブの列** (`liveHw.av1` / `liveHw.hevc` / `liveHw.h264`) も同じ読み方で `liveHwChoice` に書く。H.265 の欄の `software`
     * (画面の「使わない」) は、ライブで H.265 を出さない
     */
    const devices = hwEncode().devices;
    const choose = (
      prefix: string,
      codecs: readonly HwCodec[],
      from: HwChoice,
      software: (codec: HwCodec) => boolean,
    ): HwChoice => {
      let choice = from;
      for (const codec of codecs) {
        const value = form.get(`${prefix}.${codec}`);
        choice = applyChoice(
          choice,
          devices,
          codec,
          value === null ? null : String(value),
          software(codec),
        );
      }
      return choice;
    };
    const hwChoice = choose("hw", HW_CODECS, settings().hwChoice, (codec) =>
      SOFTWARE_CODECS.includes(codec),
    );
    const liveHwChoice = choose(
      "liveHw",
      LIVE_CODECS.map((codec) => codec.id),
      settings().liveHwChoice,
      () => true,
    );
    saveSettings({
      // 並びは HW_CODECS のまま (AV1 → H.265 → H.264)
      codecs,
      keepOriginal: form.get("keepOriginal") === "on",
      hwChoice,
      liveHwChoice,
    });
    return { success: true };
  },

  /** 字幕の自動作成。切り替わったときだけ、仕事を始めるか止める */
  saveCaptions: async ({ request }) => {
    const on = (await request.formData()).get("autoCaptions") === "on";
    if (on !== settings().autoCaptions) {
      saveSettings({ autoCaptions: on });
      switchGeneratedCaptions(on);
    }
    return { success: true };
  },

  /** 視聴 (世帯の設定)。家の中の名前 (1 行に 1 つ。ライブの「自動」で MPEG-2 を先に選ぶ。`#lib/host.ts`) */
  saveViewing: async ({ request }) => {
    const form = await request.formData();
    const parsed = parseIndoorHosts(String(form.get("indoorHosts") ?? ""));
    if ("error" in parsed) return fail(400, { message: parsed.error });
    saveSettings({ indoorHosts: parsed.hosts });
    return { success: true };
  },

  /** GPU を挿し直した・権限を直したあとに、再起動せずに確かめ直す */
  probeHw: async () => {
    await probe();
    forgetLiveHwFailures();
    return { success: true, probed: true };
  },

  /** エンコーダを測り直す (「再測定」)。ライブの変換と録画のエンコードが終わってから測る (`server/encode-measure.ts`) */
  measure: () => {
    requestMeasure();
    return { success: true };
  },
} satisfies Actions;
