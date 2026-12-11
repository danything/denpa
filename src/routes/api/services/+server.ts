import { json } from "@sveltejs/kit";
import { and, gt, inArray, lte, sql } from "drizzle-orm";

import { audioTracks, parseAudios } from "#lib/arib.js";
import { jikkyoChannel } from "#lib/jikkyo/channels.js";
import { orm } from "#lib/server/db.js";
import {
  SERVICE_ORDER,
  SERVICE_TYPE_ORDER,
  shownServices,
  watchableServices,
} from "#lib/server/epg.js";
import { reservationStates, willRecord } from "#lib/server/reservations.js";
import { hasVideo, programs, services } from "#lib/server/schema.js";
import { settings } from "#lib/server/settings.js";

/**
 * **局の一覧** (画面の外のもの向けの API。docs/api.md)。世帯で隠した局 (`schema.hiddenService`) は入れない (`shownServices`)。並びはテレビと同じ
 * (種別 → リモコン番号 → サービス ID)。ライブは `live` の URL をそのまま開けばよい。
 * `now` はいま放送中の番組 (番組表に無ければ null)。テレビのアプリがライブの列に出す。
 * `now.audios` はその番組で選べる音声 (画面のライブと同じ一覧。`live?audio=<id>` で選ぶ)。
 * `now.reserved` / `now.recording` はその番組を録る予定か・録っている最中か (アプリの録画ボタンの印。
 * 押すのは `POST api/services/<id>/record`)。
 * `jikkyo` は実況のチャンネル (`jk1` など。`#lib/jikkyo/channels.ts`)。実況の無い局と、世帯の設定 (連携の「実況」) が
 * オフのときは null。
 * `airing` はブラウザのライブの一覧に出る局か (`watchableServices`)。本チャンネルと同じ番組を流している
 * サブチャンネルと、放送を終えた局 (局名が「-」) は false。番組がまだ無い本チャンネルは true。アプリの局の一覧も、これを見て同じ局を外す
 * `video` は映像のある局か (`types.hasVideo`)。ラジオとデータ放送の局は false で、ライブは音声だけになる (`live.AUDIO_FORM`)
 */
export function GET() {
  const rows = orm()
    .select({
      id: services.id,
      type: services.type,
      serviceId: services.service_id,
      networkId: services.network_id,
      name: services.name,
      remoteControlKey: services.remote_control_key,
      hasLogo: services.has_logo,
      serviceType: services.service_type,
    })
    .from(services)
    .where(shownServices())
    .orderBy(sql.raw(SERVICE_TYPE_ORDER), sql.raw(SERVICE_ORDER))
    .all();
  const at = Date.now();
  const airing = orm()
    .select({
      id: programs.id,
      serviceId: programs.service_id,
      name: programs.name,
      startAt: programs.start_at,
      endAt: programs.end_at,
      audio_type: programs.audio_type,
      audios: programs.audios,
    })
    .from(programs)
    .where(
      and(
        inArray(
          programs.service_id,
          rows.map((row) => row.id),
        ),
        lte(programs.start_at, at),
        gt(programs.end_at, at),
      ),
    )
    .all();
  // 番組表のマスと同じ物差し。競合で弾かれたもの・取り消したものは「録らない」
  const states = reservationStates(airing.map((p) => p.id));
  const nowOf = new Map(
    airing.map((p) => {
      const state = states.get(p.id);
      return [
        p.serviceId,
        {
          id: p.id,
          title: p.name,
          startAt: p.startAt,
          endAt: p.endAt,
          audios: audioTracks(parseAudios(p)),
          reserved: willRecord(state),
          recording: state === "recording",
        },
      ];
    }),
  );
  const jikkyo = settings().jikkyo;
  const watchable = new Set(watchableServices(at));
  return json(
    rows.map((row) => ({
      id: row.id,
      type: row.type,
      name: row.name,
      remoteControlKey: row.remoteControlKey,
      logo: row.hasLogo ? `api/services/${row.id}/logo` : null,
      live: `api/services/${row.id}/live`,
      now: nowOf.get(row.id) ?? null,
      airing: watchable.has(row.id),
      video: hasVideo(row.serviceType),
      jikkyo: jikkyo
        ? jikkyoChannel({
            type: row.type,
            service_id: row.serviceId,
            network_id: row.networkId,
          })
        : null,
    })),
  );
}
