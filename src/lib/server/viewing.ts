/**
 * **どの形式で観るかを決めるのに要る、世帯の設定とリクエストの名前** (docs/stream.md「どの形式で流すか」)。
 *
 * 家の中かは**開いたホスト名**で決める (`#lib/host.ts` の `indoorHost`)。相手の IP では決めない。VPN が
 * アドレスを書き換え、家の中だけの名前が外からも引けることがある。サーバが決めて画面に渡すので、
 * 画面と先回り (`live.warm`) が食い違わない
 */

import { indoorHost } from "../host";
import type { LiveCodec } from "../live";
import {
  autoCodec,
  type BroadcastCodec,
  broadcastFormat,
  hiddenCodecs,
  type LiveChoice,
  type LiveFormat,
  readChoice,
} from "../live-choice";
import { parseRung, type Rung } from "../rungs";
import {
  liveHevc,
  liveRealtime,
  liveRungCodec,
  parsePlayable,
  playableOr,
  type RungChoice,
  uhdRealtime,
} from "./live";
import { settings } from "./settings";

/** 観るときの決まり。画面の load と `GET /api/playback/options` が同じものを返す */
interface ViewingOptions {
  /** 開いた名前が家の中か */
  indoor: boolean;
  /**
   * ライブでその場でエンコードできるコーデック (`live.liveRealtime`。GPU に載るものが先で、それぞれの中は AV1 → H.265 → H.264 の順)。画面はこの先頭から
   * 端末で再生できるものを 1 つだけメニューに並べる (`#lib/live-choice.ts` の `shownCodec`)
   */
  liveCodecs: LiveCodec[];
  /**
   * テレビのアプリのメニューから外すもの。エンコードするコーデックのうち `liveCodecs` の先頭以外 (`hiddenCodecs`)。
   * アプリは端末で再生できるかを見ずにこれを外す
   */
  hidden: LiveCodec[];
  /**
   * ライブで H.265 を出せるか (`liveCodecs` に H.265 があるか。GPU に載るか、ソフトウェアの x265 で段 0 を流せるとき)。
   * 出せなければ「自動」で選ばない
   */
  hevc: boolean;
  /**
   * 4K の局でその場でエンコードできるコーデック (`live.uhdRealtime`。GPU に載る AV1・H.264 と、ソフトウェアの H.264)。
   * 4K の局の画面は `liveCodecs` の代わりにこれを使う (4K の局はソフトウェアの AV1 を使わず、H.265 にはエンコードしない)
   */
  uhdCodecs: LiveCodec[];
  /** テレビのアプリの 4K の局のメニューから外すもの (`hiddenCodecs(uhdCodecs)`) */
  uhdHidden: LiveCodec[];
}

/**
 * リクエストの URL (`event.url`。名前は `Host` か `HOST_HEADER` から) で決める。`live`・`uhd` はテストで差し替えるときだけ渡す
 */
export function viewingOptions(
  url: URL,
  live: LiveCodec[] = liveRealtime(),
  uhd: LiveCodec[] = uhdRealtime(),
): ViewingOptions {
  return {
    indoor: indoorOf(url),
    liveCodecs: live,
    hidden: hiddenCodecs(live),
    hevc: live.includes("hevc"),
    uhdCodecs: uhd,
    uhdHidden: hiddenCodecs(uhd),
  };
}

/** リクエストの URL の名前が家の中か (`#lib/host.ts` の `indoorHost`。世帯の設定の「家の中の名前」も見る) */
export function indoorOf(url: URL): boolean {
  return indoorHost(url.hostname, settings().indoorHosts);
}

/*
 * ---------------------------------------------------------------------------
 * **`codec=auto` (テレビのアプリ向け)。** 端末は再生できる形式 (`?playable=`) を送り、サーバが「自動」の順
 * (`autoOrder`) で選んで、応答ヘッダ `X-Denpa-Codec` で返す。順番を端末に持たせない (docs/api.md「形式をサーバに選ばせる」)
 * ---------------------------------------------------------------------------
 */

/**
 * `?playable=` (`,` 区切り。`raw` / `av1` / `hevc` / `h264`) を読む。**省けば H.264 だけ** (どの端末でも再生できる)。
 * 決まっていない値は捨て、重なりはまとめる。並びの順は使わない。何も残らなければ null (呼ぶ側が 406 にする)
 */
export function parseFormats(value: string | null): LiveFormat[] | null {
  if (value === null) return ["h264"];
  const known = value
    .split(",")
    .map((item) => item.trim())
    .filter(
      (item): item is LiveFormat =>
        item === "raw" || item === "av1" || item === "hevc" || item === "h264",
    );
  return known.length === 0 ? null : [...new Set(known)];
}

/** ライブと追っかけのどちらか。**追っかけは段 0 では H.265 を出さない** (段を下げるときは `rungCodec` が選ぶ。WebSocket の `chase` と同じ) */
type AutoScene = "live" | "chase";

/**
 * **`codec=auto` で流す形式。** 段 0 は `autoCodec` (家の中なら MPEG-2 → H.264 → AV1 → H.265、外なら AV1 → H.265 → H.264) で、
 * 端末が再生できて (`formats`)、その場面で出せる最初のもの。エンコードする形式は、その場でエンコードできる並び (`live`。`live.liveRealtime`) にあるものを先に選び
 * (外では `live` の順。GPU に載るものが先)、
 * どれも再生できなければほかの形式も選ぶ (`autoCodec`)。H.265 はライブで、その場でエンコードできるとき (`live` にあるとき) だけ。
 * 段を下げるなら、今までどおり `rungCodec` (`raw` は並びから外す)。選べなければ null。
 *
 * **4K の局 (`broadcast` が `hevc`。TLV と、TS で送る局) は、放送のままが HEVC の詰め替え** (`#lib/live-choice.ts` の `BroadcastCodec`)。家の中は HEVC → H.264 → AV1、
 * 外は AV1 → H.264。`hevc` は「放送の HEVC (2160p・10 ビット・HLG) を再生できる」の意味で、GPU は要らない。`raw` (MPEG-2 の TS を読める) は候補にしない。
 * 段を下げるときは H.265 を外して選ぶ (`live.liveRungCodec`)。4K の局の段 0 は、4K の局の並び (`live.uhdRealtime`) から選ぶ。
 * `shared` は同じ段のセッションがもう動いているか (`live.RungChoice`)。`live` と `pick` はテストで差し替えるときだけ渡す
 */
export function autoFormat(o: {
  scene: AutoScene;
  formats: readonly LiveFormat[];
  indoor: boolean;
  rung: Rung;
  broadcast?: BroadcastCodec;
  live?: readonly LiveCodec[];
  pick?: RungChoice["pick"];
  shared?: RungChoice["shared"];
}): LiveFormat | null {
  const uhd = o.broadcast === "hevc";
  if (o.rung !== 0) {
    const codecs = o.formats.filter(
      (format): format is LiveCodec =>
        format !== "raw" && !(uhd && format === "hevc"),
    );
    // `rungCodec` は何も合わなければ H.264 を返す。端末が H.264 を再生できないと言っていれば選ばない
    const codec = liveRungCodec(codecs, o.broadcast ?? "mpeg2", {
      rung: o.rung,
      ...(o.pick === undefined ? {} : { pick: o.pick }),
      ...(o.shared === undefined ? {} : { shared: o.shared }),
    });
    return codecs.includes(codec) ? codec : null;
  }
  const has = (format: LiveFormat) => o.formats.includes(format);
  const live = o.live ?? (uhd ? uhdRealtime() : liveRealtime());
  return autoCodec({
    indoor: o.indoor,
    rawOk: !uhd && has("raw"),
    av1: has("av1"),
    // 4K の局の H.265 は放送の HEVC の詰め替えなので、追っかけ (4K の局の録画) でも出す
    hevc: has("hevc") && (uhd || (o.scene === "live" && live.includes("hevc"))),
    h264: has("h264"),
    compat: false,
    live,
    broadcast: uhd ? "hevc" : "mpeg2",
  });
}

/**
 * **HTTP の `live`・`chase` が流す形式と段** (`?codec=`・`?rung=`・`?playable=`)。音声だけ (`?audio=only`) は呼ぶ側が先に見る。
 *
 * - `codec=auto` … `autoFormat`。選べなければ null (呼ぶ側が 406「再生できる形式がありません」にする)
 * - `codec=h264` (省いたとき・ほかの値も) / `av1` / `raw`、ライブなら `hevc` も … そのまま。H.265 を出せなければ H.264 にする
 *   (応答ヘッダで分かる。WebSocket の `tune` と同じ)。段を下げるならコーデックは `rungCodec` が `?playable=` から選ぶ
 * - `raw` は段を下げない
 * - 4K の局 (`broadcast` が `hevc`) の `hevc` は放送の HEVC の詰め替えで、GPU は要らない。`raw` は元の TS か、1 局に絞った TLV。
 *   追っかけでも同じ (4K の局の録画 `.mmts` を読む)
 *
 * `shared` は、その段とコーデックのセッションがもう動いているか (HTTP のライブ。`live.liveShared`)。段を下げるとき、共有すれば
 * 何も使わないので、残りが無くても選ぶ。`hevc`・`live`・`pick` はテストで差し替えるときだけ渡す
 */
export function askedFormat(
  url: URL,
  scene: AutoScene,
  test: {
    hevc?: boolean;
    live?: readonly LiveCodec[];
    pick?: RungChoice["pick"];
  } = {},
  broadcast: BroadcastCodec = "mpeg2",
  shared?: (codec: LiveCodec, rung: Rung) => boolean,
): { codec: LiveFormat; rung: Rung } | null {
  const query = url.searchParams;
  const asked = query.get("codec");
  if (asked === "auto") {
    const formats = parseFormats(query.get("playable"));
    if (formats === null) return null;
    const rung = parseRung(query.get("rung"));
    const codec = autoFormat({
      scene,
      formats,
      indoor: indoorOf(url),
      rung,
      broadcast,
      ...test,
      ...(shared === undefined ? {} : { shared: (c) => shared(c, rung) }),
    });
    return codec === null ? null : { codec, rung: codec === "raw" ? 0 : rung };
  }
  const hevc = asked === "hevc" && (scene === "live" || broadcast === "hevc");
  const plain: LiveFormat =
    asked === "av1" || asked === "raw"
      ? asked
      : hevc && (broadcast === "hevc" || (test.hevc ?? liveHevc()))
        ? "hevc"
        : "h264";
  if (plain === "raw") return { codec: "raw", rung: 0 };
  const rung = parseRung(query.get("rung"));
  // 省かれた `?playable=` は null のまま渡す (ソフトウェアの H.265 を選ばない。`live.softwareFor`)
  const stated = parsePlayable(query.get("playable"));
  return {
    codec:
      rung === 0
        ? plain
        : liveRungCodec(playableOr(stated, plain), broadcast, {
            rung,
            stated,
            ...(test.pick === undefined ? {} : { pick: test.pick }),
            ...(shared === undefined
              ? {}
              : { shared: (c: LiveCodec) => shared(c, rung) }),
          }),
    rung,
  };
}

/**
 * **HTTP のライブの音声だけ** (`?audio=only`)。音声だけでなければ null (`askedFormat` で読む)。
 * 段 (`?rung=`) はそのまま返す。画面の WebSocket の `codec: "audio"` と同じく、音声のビットレートだけを下げる (`live.audioArgs`)
 */
export function liveAudioOnly(url: URL): { codec: "audio"; rung: Rung } | null {
  const query = url.searchParams;
  if (query.get("audio") !== "only") return null;
  return { codec: "audio", rung: parseRung(query.get("rung")) };
}

/** 前回の局と選択の控え (`LAST_COOKIE`)。前の形式 (`codec`・`raw`) は読まない */
interface Kept {
  /** 前回の局。無い (前のバージョンの控え) か一覧から消えていれば、種別とチャンネルで探す */
  serviceId?: number;
  channelType?: string;
  channel?: string;
  audio?: string;
  choice: LiveChoice;
}

/**
 * cookie を読む。**壊れていても無視するだけ**で、覚えていないときと同じく、自動と一覧の先頭になる。
 * 選択 (`choice`) は局と別に読む (局が一覧から消えても、その端末で出るかの話は残る)。
 * エンコードするもので、いまその場でエンコードできない (`live` に無い。`viewingOptions` の `liveCodecs`) ものは自動として読む
 * (メニューに並ばないので。先回り `warmFormat` もそれで決める)。並んでいても端末が再生できなければ、画面が自動として扱う (`keptChoice`)
 */
export function readKept(
  raw: string | undefined,
  live: readonly LiveCodec[] = ["av1", "hevc", "h264"],
): Kept {
  if (raw === undefined) return { choice: "auto" };
  try {
    const saved = JSON.parse(raw) as Record<string, unknown>;
    const read = readChoice(saved["choice"]);
    const kept: Kept = {
      choice:
        read === "auto" || read === "raw" || live.includes(read)
          ? read
          : "auto",
    };
    for (const key of ["channelType", "channel", "audio"] as const) {
      const value = saved[key];
      if (typeof value === "string") kept[key] = value;
    }
    const id = saved["serviceId"];
    if (typeof id === "number" && Number.isInteger(id)) kept.serviceId = id;
    return kept;
  } catch {
    return { choice: "auto" };
  }
}

/**
 * **開いたときに先回りする形式** (`live.warm`)。選んだものがあればそれ、自動なら `autoCodec` を、
 * 端末が何でも受け取れるとみて、その場でエンコードできるもの (`live`) から決める。家の中なら MPEG-2、外なら `live` の先頭
 * (GPU に載るものが先。どれも GPU に載らなければ AV1 → H.265 → H.264)。ソフトウェアの AV1・H.265 になるときは CPU を取らないよう、
 * 先回りは H.264 にする (`live.liveCodec`)。外れたら画面は自分で決めた形式で
 * リクエストし、先回りしたものはそのリクエストがチューナーを使えた時点で閉じる (`live.ts` の `dropWarm`)。
 * 4K の局 (`broadcast` が `hevc`) の放送のままは HEVC の詰め替え (家の中の自動も)。4K の局では H.265 にエンコードしないので、
 * 選んでいた H.265 は自動として扱う (画面の `keptChoice` と同じ)
 */
export function warmFormat(
  choice: LiveChoice,
  indoor: boolean,
  broadcast: BroadcastCodec = "mpeg2",
  live: readonly LiveCodec[] = broadcast === "hevc"
    ? uhdRealtime()
    : liveRealtime(),
): LiveFormat {
  if (choice === "raw") return broadcastFormat(broadcast);
  if (choice !== "auto" && !(broadcast === "hevc" && choice === "hevc"))
    return choice;
  return (
    autoCodec({
      indoor,
      rawOk: true,
      // どれも受け取れるとみるので、家の中は放送のまま、外は `live` にあるもののうち順で先のものが当たる
      av1: true,
      hevc: true,
      h264: true,
      compat: false,
      live,
      broadcast,
    }) ?? "h264"
  );
}

/** 開く局と形式 (`live/+page.server.ts` の `start`)。`Tuned` の形で、`codec`・`raw` は先回りする形式 (`warmFormat`) */
interface LiveStart {
  channelType: string;
  channel: string;
  serviceId: number;
  audio?: string;
  codec?: LiveCodec;
  raw?: boolean;
  /** 放送のコーデック (`Tuned.broadcast`)。MPEG-2 の局は省く */
  broadcast?: BroadcastCodec;
}

/**
 * **どの局を、どの形式で開くか。** 番組表から名指しで来た局 (`asked`。無い番号は使わない) → 前回の局 (`kept`) →
 * 一覧の先頭。音声の控えは同じ局に戻ったときだけ活かす。形式は選択 (`kept.choice`) と家の中か (`indoor`) から
 * (`warmFormat`。`live` はその場でエンコードできるもの)。局が無ければ null
 */
export function liveStart(
  channels: readonly {
    id: number;
    type: string;
    channel: string;
    broadcast?: BroadcastCodec;
  }[],
  asked: number,
  kept: Kept,
  indoor: boolean,
  live: readonly LiveCodec[] = liveRealtime(),
  /** 4K の局でその場でエンコードできるコーデック (`ViewingOptions.uhdCodecs`)。4K の局で開くときは `live` の代わりに使う */
  uhd: readonly LiveCodec[] = uhdRealtime(),
): LiveStart | null {
  const named = channels.find((channel) => channel.id === asked);
  const saved =
    named === undefined
      ? (channels.find((channel) => channel.id === kept.serviceId) ??
        channels.find(
          (channel) =>
            channel.type === kept.channelType &&
            channel.channel === kept.channel,
        ))
      : undefined;
  const target = named ?? saved ?? channels[0];
  if (target === undefined) return null;
  const broadcast = target.broadcast ?? "mpeg2";
  const format = warmFormat(
    kept.choice,
    indoor,
    broadcast,
    broadcast === "hevc" ? uhd : live,
  );
  return {
    channelType: target.type,
    channel: target.channel,
    serviceId: target.id,
    ...(saved !== undefined && kept.audio !== undefined
      ? { audio: kept.audio }
      : {}),
    ...(format === "raw" ? { raw: true } : { codec: format }),
    ...(broadcast === "mpeg2" ? {} : { broadcast }),
  };
}
