<script lang="ts">
  import type { SubmitFunction } from "$app/forms";
  import { preloadData } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import Ellipsis from "~icons/lucide/ellipsis";
  import Layers from "~icons/lucide/layers";
  import Palette from "~icons/lucide/palette";

  import { dragScroll } from "#lib/actions.js";
  import { GENRE_TREE } from "#lib/arib.js";
  import {
    CHANNEL_NOTICE_ACTION,
    CHANNEL_NOTICE_SECTION,
  } from "#lib/channel-notice.js";
  import {
    guideNavigation,
    rememberGuideTabs,
  } from "#lib/components/GuidePending.svelte";
  import Menu from "#lib/components/Menu.svelte";
  import NowMark from "#lib/components/NowMark.svelte";
  import Icon from "#lib/components/player/Icon.svelte";
  import ProgramActions from "#lib/components/ProgramActions.svelte";
  import ProgramDetail from "#lib/components/ProgramDetail.svelte";
  import ProgramState from "#lib/components/ProgramState.svelte";
  import ServiceLogo from "#lib/components/ServiceLogo.svelte";
  import Toasts, { warningNotice } from "#lib/components/Toasts.svelte";
  import { writeCookie } from "#lib/cookie.js";
  import {
    beforeJapanese,
    channelNumber,
    date,
    playableRecordingId,
    SERVICE_TYPE_LABEL,
    stateLabel,
    time,
  } from "#lib/format.js";
  import { cellRows, placeRows } from "#lib/guide-cell.js";
  import { skeletonMask } from "#lib/guide-skeleton.js";
  import { keepPlace } from "#lib/keep-place.js";
  import { minuteClock } from "#lib/minute-clock.svelte.js";
  import { PHONE_FORM } from "#lib/phone-form.js";
  import { reload } from "#lib/reload.svelte.js";
  import {
    cellsOf,
    columnsOf,
    mainOf,
    splitOf,
    SUBCHANNELS_COOKIE,
  } from "#lib/subchannels.js";
  import {
    type GridProgram,
    type GuideSheet,
    type ProgramDetail as Facts,
  } from "#lib/types.js";
  import { fromAction } from "svelte/attachments";

  let { data, form } = $props();

  /**
   * 表のマス。**外枠より後から届く** (`+page.ts`。`/api/guide`)。
   * 局名の行と時刻の列は外枠と一緒に届くので本物を先に出し、マスのところだけ骨組みにしておく。
   *
   * **読み直したときに骨組みへ戻さない。** 番組表は予約・取消のあとや画面に
   * 戻ったときに読み直すので、そのたびマスが消えては現れるとちらつく。
   * 同じ日・同じ種別なら前のものを出したままにして、届いたら差し替える
   * (`live-updates.svelte.ts` の `held` と同じ考え方)。
   * **別の日・別の種別へ移ったときだけ**捨てる。選び直したのに前のマスが
   * 残っていると、タブと中身が食い違って見える
   */
  let sheet = $state<GuideSheet | null>(null);
  let shownKey = "";
  $effect(() => {
    const key = `${data.type}:${data.start}`;
    const coming = data.sheet;
    if (key !== shownKey) sheet = null;
    // サーバで描くときだけ null (取るのはブラウザ。`+page.ts`)
    if (coming === null) return;
    // 追い越しがあると古いほうで上書きしてしまう
    let stale = false;
    void coming.then((next) => {
      if (stale) return;
      /*
       * **一度きりの失敗で、見えている表を消さない。** 何度も
       * 読み直すので、そのうち 1 回失敗しただけで番組表が消えるのは割に
       * 合わない (`held` と同じ考え方)。まだ何も出していないときと、
       * 別の日・別の種別へ移ったあと (`sheet` は null に戻してある) は、
       * 出すものが無いので理由を出す
       */
      if (next.failed !== null && sheet !== null && sheet.failed === null)
        return;
      // 骨組みから表に変わる回か、見えている表の差し替えか
      const fresh = shownKey !== key;
      sheet = next;
      shownKey = key;
      if (fresh) drawGradually(cells.length);
      else drawAll();
    });
    return () => {
      stale = true;
    };
  });

  /**
   * **押した先の日・種別を待っている間も、マスは骨組みにする。**
   *
   * 外枠 (局の並び) が届くまでは前の表がそのまま残り、押しても何も起きていないように見えた。
   * 押したらすぐマスを骨組みに替え、種別が変わるなら局名の行も骨組みにする
   * (同じ種別の別の日なら局の並びはほぼ同じなので、そのまま残す)
   */
  const toGuide = guideNavigation();
  // ほかの画面から移る途中の姿も、同じタブを並べる (ケーブルとスカパー！プレミアムのタブは局があるときだけ。`GuidePending`)
  $effect(() => rememberGuideTabs(data.types));
  /** 押した先の種別。今と同じ日・同じ種別 (読み直し・同じリンク) なら null */
  const switching = $derived.by(() => {
    const to = toGuide.to;
    if (to === null) return null;
    const type = to.searchParams.get("type") ?? "GR";
    // start の無いリンク (狭い画面の「今日」) は今日へ行く (`+page.server.ts`)
    const start = Number(to.searchParams.get("start") ?? data.today);
    if (type === data.type && start === data.start) return null;
    return { type };
  });
  /** マスを出すか (届いていて、ほかの日・種別へ移る途中でもない) */
  const showCells = $derived(
    sheet !== null && sheet.failed === null && switching === null,
  );
  /** 局名の行を骨組みにするか (別の種別へ移る途中) */
  const headSkeleton = $derived(
    switching !== null && switching.type !== data.type,
  );

  const services = $derived(data.services);
  /** 文に入れる種別。英字 (BS・CS) のあとには半角の空白を入れる (docs/writing.md。`beforeJapanese`) */
  const typeWord = $derived(
    beforeJapanese(SERVICE_TYPE_LABEL[data.type] ?? data.type),
  );
  const programs = $derived<GridProgram[]>(sheet?.programs ?? []);

  /**
   * サブチャンネル (テレ東2・3、Eテレ2・3、BS朝日2・3 など) の列を出すか。**既定は出す**
   * (分割放送のあるサブだけ。`#lib/subchannels.ts`)。切ったら端末ごとに cookie で覚える
   */
  let subchannels = $state(untrack(() => data.subchannels));
  const main = $derived(mainOf(services));
  /** サブチャンネルの分割放送 (マスを組むのに使う)。ずっと本チャンネルと同じ番組のサブは入らない */
  const split = $derived(splitOf(programs, main));
  /**
   * 分割放送のあるサブ (外枠と一緒に届く。`+page.server.ts` の `split`)。**列はこちらで立てる**。
   * マスを待たずに局名の行を出すため
   */
  const splitColumns = $derived(new Map(data.split.map((id) => [id, []])));
  /**
   * 切り替えは、その日に分割放送があるときだけ出す。無ければ出しても列が増えない
   * (ずっと本チャンネルと同じ番組のサブは列を立てない。CS・SKY は束ねないので出ない)
   */
  const canSplit = $derived(data.split.length > 0);
  const columns = $derived(
    columnsOf(services, main, subchannels ? splitColumns : null),
  );
  /** 表のマス。本チャンネルと同じ番組を流しているサブの列には本チャンネルのマスが伸びてくる */
  const cells = $derived(cellsOf(columns, programs, main, split));

  function setSubchannels(on: boolean): void {
    subchannels = on;
    // 列が増減するだけなので、少しずつ描き直さない (`drawAll`)
    drawAll();
    // パスは接頭辞込み (`cookie.writeCookie`。録画一覧の「まとめて表示」と同じ)
    writeCookie(SUBCHANNELS_COOKIE, on ? "1" : "0", resolve(""));
  }

  /**
   * 一度に描くマスの数。BS/CS は 24 時間ぶんで数千個の `<button>` になり、一度に描くと表が届いた瞬間に止まって見えた。
   * 先頭から数百個ずつ描画の合間 (`requestAnimationFrame`) に足せば、描いている最中もスクロールやタブの切り替えができる。
   * 地上波 (500〜700 マス) なら 1〜2 コマで済む数。画面の外のマスは中身を組まない (`.cell` の `content-visibility`)
   */
  const CELL_CHUNK = 600;
  /** いま描いているマスの数。`Infinity` なら全部 */
  let shownCells = $state(Number.POSITIVE_INFINITY);
  let drawFrame = 0;

  /**
   * **骨組みから表に変わるときだけ**少しずつ描く。
   *
   * 位置は `grid-row` / `grid-column` で決めているので、途中まででも
   * マスの場所は崩れない。「いま」の時刻 (`nowMark`) はマスと独立に描くので、
   * 「いま」へのスクロールは最初のコマで済む
   */
  function drawGradually(total: number): void {
    cancelAnimationFrame(drawFrame);
    shownCells = Math.min(CELL_CHUNK, total);
    const step = (): void => {
      if (shownCells >= total) return;
      shownCells = Math.min(total, shownCells + CELL_CHUNK);
      drawFrame = requestAnimationFrame(step);
    };
    if (shownCells < total) drawFrame = requestAnimationFrame(step);
  }

  /**
   * **見えている表の差し替えは一度に。** 読み直すたびに少しずつ描き直すと、
   * マスが消えて現れてちらつく
   */
  function drawAll(): void {
    cancelAnimationFrame(drawFrame);
    shownCells = Number.POSITIVE_INFINITY;
  }

  $effect(() => () => cancelAnimationFrame(drawFrame));

  /** まだ描き終えていない。`data-drawing` で外から分かるようにする (表の箱。下のマークアップ) */
  const drawing = $derived(shownCells < cells.length);
  const visibleCells = $derived(drawing ? cells.slice(0, shownCells) : cells);
  /** マスの行。同じ列のマスどうしで重ならないよう、描く前に全部のマスで出す (`placeRows`) */
  const rowsOf = $derived.by(() => placeRows(cells, data.start, slots, SLOT));

  /**
   * **マスは局ごとの箱 (`.station`) に入れて置く。** 箱は本チャンネルとそのサブの列をまとめたもの
   * (サブの列へ横に伸びるマスがあるので、列ごとには分けられない)。
   *
   * 箱に `content-visibility: auto` を付けると、横に外れた局は箱ごと見た目の計算とレイアウトを飛ばせる
   * (マスにだけ付けていた頃は、地上波 658 マスで表が届いてからの 1 回の処理が 190ms ほどかかっていた)。
   * 縦に外れたマスは、マスごとの `content-visibility` で飛ばす。
   *
   * 箱の中は自前の grid。行は外の表と同じ 5 分 × `SLOT_HEIGHT`、列は箱の幅を等分する
   * (外の列はどれも同じ幅なので揃う)。`subgrid` は使えない。`content-visibility` が付けるレイアウトの
   * 封じ込め (layout containment) があると subgrid にならない決まり。
   * 位置と行数はここで先に出しておき、マークアップは書き写すだけにする
   */
  interface PlacedCell {
    key: string;
    program: GridProgram;
    /** 箱の中の位置 (`grid-column` / `grid-row`) と、入る字の行数 (`--lines`) */
    style: string;
  }
  const stations = $derived.by(() => {
    const groups: {
      key: number;
      first: number;
      width: number;
      cells: PlacedCell[];
    }[] = [];
    const groupOf: number[] = [];
    columns.forEach((service, i) => {
      const head = groups.at(-1);
      if (
        head !== undefined &&
        (main.get(service.id) ?? service.id) === head.key
      )
        head.width++;
      else groups.push({ key: service.id, first: i, width: 1, cells: [] });
      groupOf.push(groups.length - 1);
    });
    for (const cell of visibleCells) {
      const group = groups[groupOf[cell.column] ?? -1];
      if (group === undefined) continue;
      const row =
        rowsOf.get(cell.key) ??
        cellRows(cell.start_at, cell.end_at, data.start, slots, SLOT);
      const span = row.to - row.from;
      group.cells.push({
        key: cell.key,
        program: cell.program,
        // `--s` / `--e` はマスの上端と下端、`--end` は番組の実際の終わり (端数つき)。過ぎた所を暗くするのに使う (`.program` の背景の覆い)
        style: `grid-column: ${cell.column - group.first + 1} / span ${cell.span}; grid-row: ${row.from + 1} / span ${span}; --lines: ${lines(span)}; --s: ${row.from}; --e: ${row.to}; --end: ${row.end};`,
      });
    }
    return groups;
  });

  /** クリックした番組。詳細を出してから予約するかどうか決める */
  let selected = $state<GridProgram | null>(null);

  /**
   * 開いた番組の中身 (出演者・あらすじ・音声…)。**表は持っていない**
   * (`GridProgram`) ので、開くときに 1 件だけ取る。
   */
  let facts = $state<Facts | null>(null);
  /** 続けて別のマスを押したとき、遅れて届いた前の結果で上書きしない */
  let opening = 0;

  /**
   * **押したらすぐ出す。足りない分 (出演者・あらすじ・音声…) は届いてから足す。**
   *
   * 前は 1 件ぶんの取得が届くまで待ってから出していた。同じホストなら数十 ms でも、
   * 車のタブレットのように遠い回線では押してから一拍以上何も起きず、もたついて見えた。
   * 表が持っている分 (タイトル・時刻・概要) で先に出し、届いたら差し替える。
   * 取れなければ (番組表から消えた) 表の分のまま。
   *
   * **マスから広げる動き (View Transitions) はやめた。** 写しを撮る前後で `<html>` の印を
   * 付け外しするたびに文書ぜんぶの見た目を計算し直していて、番組の多い表では
   * 押してから箱が出るまでの大半がそれだった (箱はほかの画面と同じく、少し縮んだ姿から出る)
   */
  function open(program: GridProgram): void {
    const token = ++opening;
    const seed: Facts = {
      name: program.name,
      service_name: serviceName(program.service_id),
      start_at: program.start_at,
      end_at: program.end_at,
      description: program.description,
      extended: null,
      genre_detail: null,
      audios: null,
      video_type: null,
      video_resolution: null,
      is_free: true,
      copy_never: program.copy_never,
      series_episode: null,
      series_last_episode: null,
      series_repeat: null,
    };
    facts = seed;
    selected = program;
    void fetch(resolve(`api/programs/${program.id}`))
      .then(async (res) => (res.ok ? ((await res.json()) as Facts) : null))
      .catch(() => null)
      .then((detail) => {
        // 閉じた・別のマスを開いたあとに届いたものは捨てる
        if (detail === null || token !== opening) return;
        facts = { ...seed, ...detail };
      });
  }

  function close(): void {
    opening++;
    selected = null;
    facts = null;
    failedFor = null;
  }

  /**
   * 予約・取消に失敗した番組。理由はこの番組の詳細にだけ出す
   * (`form` は次に送るまで残るので、閉じて別のマスを開くと前の番組の理由が出ていた)
   */
  let failedFor = $state<number | null>(null);
  /**
   * 予約・取消を送ったあと。失敗したときは開いたままにして、中に理由を出す。
   * 返事を待つ間に別の番組を開いていたら、そちらは閉じない
   */
  const closeOnSuccess: SubmitFunction = () => {
    const sentFor = selected?.id ?? null;
    return async ({ result, update }) => {
      await update();
      if (result.type !== "success") failedFor = sentFor;
      else if (selected?.id === sentFor) close();
    };
  };

  const serviceName = (id: number) =>
    services.find((s) => s.id === id)?.name ?? "";

  /**
   * いまライブで選べる局。詳細の「視聴」を出すかどうかに使う。
   *
   * **決めているのはサーバ** (`+page.server.ts` の `watchable`)。ライブ画面と
   * 同じ決め方でないと、押した先で別の局が映る
   */
  const watchable = $derived(new Set(data.watchable));
  /**
   * 番組表に出すが観られない局 (番組表を読めるが復号できない局) と、そのわけ。**決めているのはサーバ** (`+page.server.ts` の `unwatchable`)。
   * 列の局名の下に「観られません」を出し、詳細では予約とライブのボタンの代わりにわけを出す
   */
  const unwatchable = $derived(
    new Map(
      Object.entries(data.unwatchable).map(([id, why]) => [Number(id), why]),
    ),
  );

  const HOUR = 60 * 60 * 1000;
  /** 5 分を 1 マスにする。細かすぎると行数が増えるだけ、粗いと短い番組が潰れる */
  const SLOT = 5 * 60 * 1000;
  /** 1 マスの高さ。表の行と「いま」の時刻の送り (`nowSlots`) の両方がこれを使う */
  const SLOT_HEIGHT = "0.75rem";

  const slots = $derived((data.hours * HOUR) / SLOT);

  /**
   * マスに入る字の行数。**行の途中で切らず、入りきらない行は「…」で止める** (`.clamp`)。
   * 字は 0.75rem・行の高さ 1.25 (1 行 0.9375rem)、上下の余白はマスと button で 0.5rem。
   * どれも rem なので、字の大きさを変えても行数は変わらない。1 マス (5 分) でも 1 行は出す
   */
  function lines(span: number): number {
    return Math.max(1, Math.floor((span * 0.75 - 0.5) / 0.9375));
  }

  /** いま何時か。時の列の「いま」の時刻と、過ぎた所を暗くする位置に使う。1 分ごとに進める */
  const minute = minuteClock();
  const clock = $derived(minute.now);

  /**
   * 表示中の日にいまが含まれていれば、表の先頭 (4:00) から何マスぶん下か (端数つき)。
   *
   * **時刻は 1 マス (5 分) ごとに飛ばさず、分の位置へ `translate` で送る。** 行 (`grid-row`) で
   * 置いていた頃は 5 分ごとに 1 マスずつ飛んでいた。1 分ごとに移るときは短い transition でなめらかに動かす
   * (`.now`。動きを減らす設定ではすぐ移る)
   */
  const nowSlots = $derived(
    clock >= data.start && clock < data.start + data.hours * HOUR
      ? (clock - data.start) / SLOT
      : null,
  );
  /**
   * **過ぎた所を暗くする位置** (表の先頭から何マスぶん。マスの `--s` / `--e` / `--end` と比べる。`.program` の背景の覆い)。
   * 先の日は何も暗くしないよう、表より前は先頭の外へ寄せる。表より後は切らない。
   * 表の末尾より後に終わる番組 (`--end` が表の外) も、実際に終わっていれば終わった番組の濃さにするため。
   * 2,000 を超えるマスを毎分書き直さないよう、表に 1 つだけ持つ
   */
  const elapsedSlots = $derived(Math.max((clock - data.start) / SLOT, -1));

  let grid = $state<HTMLElement | null>(null);
  let nowMark = $state<HTMLElement | null>(null);
  /**
   * 局名の行の高さ。時刻を下ろしてくるときの上端に使う。
   * 決め打ちの値だと、局ロゴが入ったり字の大きさが変わったりしたときに
   * 数字が見出しの裏へ潜る
   */
  let headHeight = $state(0);

  /**
   * 時刻の列の幅。**数字と「いま」のラベルが入るぶんだけ。**
   *
   * 出しているのは「13」のような時と、「いま」の分 (「41」) の 2 桁だけ。
   * 狭くしたぶんは番組の列に回る (横に並ぶ局が増える)
   */
  const TIME_COLUMN = "1.75rem";

  /*
   * 開いたときに「いま」が見えている状態にする。24 時間ぶん出るので、
   * 先頭 (4:00) のままだと毎回スクロールさせることになる。
   *
   * 位置は offsetTop では測れない (親が body になり、ナビや見出しの高さまで足し込まれる)。見えている位置の差から出す (`nowTop`)。
   *
   * **マスを待たずに動かす。** 局名の行と時刻の列は先に出ていて、行の高さも決まっているので、
   * 骨組みのうちに「いま」の位置まで送っておける (届いたときに動かない)。
   * 種別や日を選び直しても表の枠は作り直さないので、縦位置 (時刻) はそのまま残る
   */
  let scrolledBox: HTMLElement | null = null;
  /** 戻ってきたときに映す位置 (下の `keepPlace`)。開き直したときは null */
  let returned: { left: number; top: number } | null = null;
  $effect(() => {
    if (grid === null || nowMark === null || scrolledBox === grid) return;
    scrolledBox = grid;

    const target = grid;
    const mark = nowMark;
    // 開いたときは滑らせず、その場に置く (箱は `scroll-behavior: smooth`。`scrollGrid`)。戻ってきたときは離れる前の位置 (`returned`)
    const place = () => {
      target.scrollTo({
        ...(returned ?? { top: Math.max(0, nowTop(target, mark)) }),
        behavior: "instant",
      });
    };

    place();
    let frames = 0;
    const settle = () => {
      place();
      // 画像 (局ロゴ) が後から入って高さが変わることがあるので数回追う
      if (++frames < 5) requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
  });

  /*
   * **戻ってきたら、離れる前に見ていた所 (縦と横) を映す** (`#lib/keep-place.ts`)。履歴で戻ったときと、
   * 読み込み直したとき。同じ日・同じ種別の表のときだけで、開き直したとき (タブ・リンク) は上の「いま」のまま。
   * 戻すのは開いたときの「いま」への位置合わせより後に来ることがあるので、位置合わせが続いていればそれも戻す先に合わせる
   */
  keepPlace<{ type: string; start: number; left: number; top: number }>(
    "guide",
    {
      capture: () =>
        grid === null
          ? null
          : {
              type: data.type,
              start: data.start,
              left: grid.scrollLeft,
              top: grid.scrollTop,
            },
      restore: (kept) => {
        if (kept.type !== data.type || kept.start !== data.start) return;
        returned = { left: kept.left, top: kept.top };
        grid?.scrollTo({ ...returned, behavior: "instant" });
      },
    },
  );

  const hourMarks = $derived(
    Array.from({ length: data.hours }, (_, i) => ({
      at: data.start + i * HOUR,
      row: (i * HOUR) / SLOT + 2,
      span: HOUR / SLOT,
    })),
  );

  function href(params: Record<string, string>): string {
    const query = new URLSearchParams({ type: data.type, ...params });
    return resolve(`guide?${query}`);
  }

  /** 表の日付 (`10/18(日)`)。狭い画面の日付のボタンは日だけ (`18(日)`) */
  const shownDate = $derived(date(data.start));
  const day = $derived(dayLabel(data.start));

  const prevHref = $derived(
    href({ start: String(data.start - data.hours * HOUR) }),
  );
  const nextHref = $derived(
    href({ start: String(data.start + data.hours * HOUR) }),
  );

  /**
   * 日付の並び (広い画面)。**番組の残っている前の日 → 今日 → 番組表の届いている日** (`+page.server.ts` の `daysOf`)。
   * 前の日は字を控える (`past`)。番組の無い日も並べて押せなくする。並びの外の日を見ているときは、その日を端に足す
   * (選んでいる日が並びに無いと、どこを見ているのか分からない)
   */
  const days = $derived.by(() => {
    const entry = (day: { start: number; has: boolean }) => ({
      ...day,
      label: dayLabel(day.start),
      name: `${day.start === data.today ? "今日 " : ""}${date(day.start)}`,
      weekday: weekday(day.start),
      today: day.start === data.today,
      past: day.start < data.today,
    });
    const list = data.days.map(entry);
    const chosen = entry({ start: data.start, has: true });
    if (data.start < (list[0]?.start ?? data.start)) list.unshift(chosen);
    // 並びより先の日 (手で書いた URL・古いリンク) も末尾に足す
    else if (data.start > (list.at(-1)?.start ?? data.start)) list.push(chosen);
    return list;
  });

  /** 「18(日)」。今日はこの前に小さく「今日」を添える (マークアップの `.today-mark`) */
  function dayLabel(start: number): string {
    const text = date(start);
    return text.slice(text.indexOf("/") + 1);
  }

  /** 土日は字の色 (`.sat`・`.sun`) */
  function weekday(start: number): "sat" | "sun" | "" {
    const day = new Date(start).getDay();
    return day === 6 ? "sat" : day === 0 ? "sun" : "";
  }

  /**
   * **並びが入りきらないときだけ、両端に ← → を出す** (どちらも 1 日ずつ送る)。入るなら日を直接押せば済む。
   *
   * 測るのは並び (`strip`) の中身の幅と、出せる幅。矢印を出すと並びが狭くなるので、
   * 出しているときは矢印のぶんも出せる幅に足して比べる (出したり消したりを繰り返さない)
   */
  let strip = $state<HTMLElement | null>(null);
  let prevArrow = $state<HTMLElement | null>(null);
  let nextArrow = $state<HTMLElement | null>(null);
  let crowded = $state(false);
  $effect(() => {
    const box = strip;
    if (box === null) return;
    const measure = () => {
      if (box.clientWidth === 0) return;
      const arrows = crowded
        ? (prevArrow?.offsetWidth ?? 0) + (nextArrow?.offsetWidth ?? 0)
        : 0;
      crowded = box.scrollWidth > box.clientWidth + arrows + 1;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    measure();
    return () => observer.disconnect();
  });

  /*
   * **選んでいる日を並びの左のほうに見せる** (並びは横に流れる)。前の日を並べたぶん、今日が右へ押し出されて
   * 隠れないように。1 つ前の日だけは左に覗かせて、まだ戻れることが分かるようにする
   */
  $effect(() => {
    data.start;
    crowded;
    const box = strip;
    const chosen = box?.querySelector<HTMLElement>('[aria-current="date"]');
    if (box == null || chosen == null || box.clientWidth === 0) return;
    const left =
      chosen.getBoundingClientRect().left -
      box.getBoundingClientRect().left +
      box.scrollLeft;
    const peek =
      (chosen.previousElementSibling as HTMLElement | null)?.offsetWidth ?? 0;
    box.scrollLeft = Math.max(0, left - peek);
  });

  /**
   * 時刻へ送るボタン。**その日のその時刻を表の上端 (局名の行のすぐ下) に持ってくる。**
   * 「今」は開いたときの「いま」と同じ高さ (画面の 4 分の 1) に置く。今日を見ているときだけ押せる
   */
  const JUMPS = [
    { key: "6", label: "朝", hour: 6, title: "6:00 へ" },
    { key: "12", label: "昼", hour: 12, title: "12:00 へ" },
    { key: "19", label: "夜", hour: 19, title: "19:00 へ" },
    { key: "23", label: "深夜", hour: 23, title: "23:00 へ" },
  ] as const;

  /**
   * 表を縦に送る。**動きは CSS** (`.grid-box` の `scroll-behavior: smooth`)。ここは行き先を渡すだけ
   * (長さはブラウザが決める)。動きを減らす設定では `auto` になり、すぐ移る
   */
  function scrollGrid(top: number): void {
    grid?.scrollTo({ top: Math.max(0, top) });
  }

  function jumpTo(hour: number): void {
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    // 表の先頭は 4:00。5 分で 1 マス
    const slot = (((hour - 4 + 24) % 24) * HOUR) / SLOT;
    scrollGrid(slot * Number.parseFloat(SLOT_HEIGHT) * rem);
  }

  /**
   * 「いま」を表の 4 分の 1 あたりに置く縦位置。上端ちょうどに置くと直前の番組が見えず、
   * 放送中のものの始まりが切れて分かりにくい。
   *
   * 広い形では箱の上がヘッダーと操作の 1 行の裏に隠れている (`--guide-head`)。その下の見えている所で
   * 4 分の 1 に置く。隠れている高さは `scroll-padding-top` (表の先頭 + 局名の行) から局名の行を引いて出す
   */
  function nowTop(box: HTMLElement, mark: HTMLElement): number {
    const top =
      mark.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const hidden = Math.max(
      0,
      (Number.parseFloat(getComputedStyle(box).scrollPaddingTop) || 0) -
        headHeight,
    );
    return box.scrollTop + top - hidden - (box.clientHeight - hidden) / 4;
  }

  function jumpNow(): void {
    if (grid !== null && nowMark !== null) scrollGrid(nowTop(grid, nowMark));
  }

  /**
   * ジャンルの色の見本と、1 つだけ目立たせる切り替え。色の決め方は下の `.program[data-genre]` と同じ規則
   * (見本も同じセレクタで `--tint` を受ける)。色の付くのは 0〜11 だけ
   */
  const GENRES = GENRE_TREE.filter((genre) => Number(genre.value) <= 11).map(
    (genre) => ({
      id: Number(genre.value),
      label: genre.label,
    }),
  );
  /** 目立たせているジャンル。ほかのマスを淡くする。端末をまたいで覚えるほどのものではない */
  let highlight = $state<number | null>(null);

  /** 狭い画面ではサブ ch をジャンルのメニューに入れる (下の style の 768px 未満と同じ線) */
  const narrowQuery = new MediaQuery("max-width: 767.98px");
  const narrow = $derived(narrowQuery.current);
  /** スマホの形 (`#lib/phone-form.ts`) では操作の 1 行が下にあるので、メニューは上へ開く */
  const phoneForm = new MediaQuery(PHONE_FORM);
  const menuSide = $derived(phoneForm.current ? "top" : "bottom");

  /*
   * 種別を切り替えたら横位置を先頭へ戻す。
   *
   * 同じ画面のまま中身だけ入れ替わるので、DOM は使い回され、横スクロールの
   * 位置がそのまま残る。地上波で右のほうを見ていたあと BS を開くと、
   * 局の並びは別物なのに同じ位置から始まり、左端の局が隠れていた。
   * 縦 (時刻) はどの種別でも同じ意味なので、そのままにする。
   * **種別が変わったときだけ戻す。** 予約・取消のあとや画面に戻ったときの読み直しでも `data` は差し替わるので、
   * 種別を比べずに戻していた頃は、右のほうの局で予約すると左端へ戻っていた
   */
  let typeShown: string | null = null;
  $effect(() => {
    const type = data.type;
    if (typeShown !== null && typeShown !== type)
      untrack(() => grid)?.scrollTo({ left: 0, behavior: "instant" });
    typeShown = type;
  });

  /*
   * 翌日を先に取り寄せておく。`data-sveltekit-preload-data="hover"` は指を乗せてからなので、狙って押すと間に合わない。
   * SvelteKit が持っておく先読みは 1 つだけで、前日も続けて取得すると片方が捨てられる
   *
   * **マスを描き終わってから** (`drawing` が false になってから) 取得する。表が届いた時点で取得していた頃は、BS で 1 件 1 MB 超の
   * 応答のパースが描画と取り合っていた。描き終わった直後もレイアウトが走っているので、少し置いて (`PREFETCH_DELAY`)
   * 空いたとき (`requestIdleCallback`。Safari には無いので置くだけ) に取得する。
   * 同じ日・同じ種別の読み直しでは取り直さない (`prefetchedFor`)
   */
  const PREFETCH_DELAY = 1000;
  let prefetchedFor = "";
  $effect(() => {
    const next = nextHref;
    if (!showCells || drawing) return;
    const key = `${data.type}:${data.start}`;
    if (prefetchedFor === key) return;
    const prefetch = () => {
      prefetchedFor = key;
      void preloadData(next);
    };
    if (typeof requestIdleCallback !== "function") {
      const timer = setTimeout(prefetch, PREFETCH_DELAY);
      return () => clearTimeout(timer);
    }
    let handle = 0;
    const timer = setTimeout(() => {
      handle = requestIdleCallback(prefetch, { timeout: 3000 });
    }, PREFETCH_DELAY);
    return () => {
      clearTimeout(timer);
      cancelIdleCallback(handle);
    };
  });
</script>

<!-- 予約できたが、有料の番組がスクランブルのまま録れるかもしれない。詳細は閉じているので画面の通知に出す -->
<Toasts notices={warningNotice(form, "reserve-warning")} source={form} />

<!--
  **表は画面の残りをぜんぶ使う。** 枠 (カード) で囲まず、本文の余白も打ち消して
  端から端まで表にする (`app.css` の `.guide-frame`)。1 画面に入る局と時間を増やすため
-->
<div class="guide-frame">
  <!--
    **どこを見るかは表の外の細い 1 行にまとめる** (種別・日付・時刻・サブ ch・ジャンル)。縦は表に回す。

    表の中 (左上の角・局名の行) には入れない。角は時刻の列の幅 (1.75rem) しか無く、
    入れるならメニューにたたむことになり、種別や日を変えるたびに 1 回多く押す。
    局名の行に入れると、操作の幅のぶん局名が隠れる。表の外の 1 行なら、
    隠れるものも押す回数も増えない。

    **スマホの形では下のタブのすぐ上に浮かせる** (親指が届く。低い画面で表を読んでいる間は引っ込む。`app.css` の `.guide-bar`)。
    DOM の順 (種別 → 日付 → 時刻 → …) は読み上げの順なので変えない。
    入りきらない幅では、時刻のボタンを「⋯」に、さらに狭いと日付のメニューに移す
  -->
  <div class="toolbar guide-bar dock" data-testid="guide-toolbar">
    <div role="group" class="segmented" data-testid="type-tabs">
      {#each data.types as type (type)}
        <a
          class="button small {data.type === type ? '' : 'secondary outline'}"
          aria-current={data.type === type ? "page" : undefined}
          href={href({ type, start: String(data.start) })}
          data-testid="type-{type}"
        >
          {SERVICE_TYPE_LABEL[type]}
        </a>
      {/each}
    </div>

    <!--
      日付は種別のすぐ隣。どちらも「表のどこを見るか」の操作なので離さない。
      広い画面は日付を並べて直接押す (`.strip`。前の日は今日の左に控えた字で)。← → は入りきらないときだけ。
      狭い画面は ← 日付 → で、日付を押すと 1 週間ぶんと時刻のメニューが開く
    -->
    <div class={["days", { crowded }]}>
      <a
        class="button small secondary outline arrow prev"
        href={prevHref}
        aria-label="前日"
        data-testid="prev-day"
        bind:this={prevArrow}>←</a
      >
      <nav class="strip" aria-label="日付" bind:this={strip}>
        {#each days as day (day.start)}
          {const selected = $derived(day.start === data.start)}
          {#if day.has || selected}
            <a
              class={[
                `day-chip pick-line ${day.weekday}`,
                { selected, present: day.today, past: day.past },
              ]}
              href={href({ start: String(day.start) })}
              aria-current={selected ? "date" : undefined}
              aria-label={day.name}
              data-testid="guide-day"
              data-start={day.start}
              >{#if day.today}<span class="today-mark">今日</span
                >{/if}{day.label}</a
            >
          {:else}
            <!-- 番組がまだ届いていない日。並びの幅を保つために置いて、押せなくする -->
            <span
              class="day-chip disabled {day.weekday}"
              title="番組表がまだありません"
              data-testid="guide-day"
              data-start={day.start}
              >{day.label}<span class="visually-hidden">
                (番組表なし)</span
              ></span
            >
          {/if}
        {/each}
      </nav>
      <Menu side={menuSide} class="guide-menu" testid="guide-date-menu">
        {#snippet trigger(props)}
          <!-- 日本の番組表の慣習で、1 日は 4 時から翌 4 時まで (読み上げと title で) -->
          <button
            {...props}
            type="button"
            class="small secondary outline date-label"
            title="{shownDate} (4:00〜翌 4:00)"
            data-testid="guide-date">{day}</button
          >
        {/snippet}
        {#each days as day (day.start)}
          {const selected = $derived(day.start === data.start)}
          {#if day.has || selected}
            <a
              class={[`menu-item ${day.weekday}`, { past: day.past }]}
              role="menuitem"
              href={href({ start: String(day.start) })}
              aria-current={selected ? "date" : undefined}>{day.name}</a
            >
          {:else}
            <button
              type="button"
              class="menu-item {day.weekday}"
              role="menuitem"
              aria-disabled="true"
              data-disabled
              >{date(day.start)} <span class="muted">番組表なし</span></button
            >
          {/if}
        {/each}
        <hr />
        {@render jumpItems()}
      </Menu>
      <a
        class="button small secondary outline arrow next"
        href={nextHref}
        aria-label="翌日"
        data-testid="next-day"
        bind:this={nextArrow}>→</a
      >
      <!-- 狭い画面だけ。今日を見ているときは出さない (押しても同じ表のまま) -->
      {#if nowSlots === null}
        <a
          class="button small secondary outline today"
          href={href({})}
          data-testid="guide-today">今日</a
        >
      {/if}
    </div>

    <!-- 時刻へ送る (広い画面)。入りきらない幅では右の「⋯」に移す -->
    <div role="group" class="jumps" aria-label="時刻へ移動">
      <button
        type="button"
        class="small secondary outline"
        disabled={nowSlots === null || grid === null}
        title={nowSlots === null
          ? "今日を見ているときだけ使えます"
          : "いまの時刻へ"}
        onclick={jumpNow}
        data-testid="guide-jump-now">今</button
      >
      {#each JUMPS as jump (jump.key)}
        <button
          type="button"
          class="small secondary outline"
          disabled={grid === null}
          title={jump.title}
          onclick={() => jumpTo(jump.hour)}
          data-testid="guide-jump-{jump.key}">{jump.label}</button
        >
      {/each}
    </div>
    <div class="more">
      <Menu
        side={menuSide}
        align="end"
        class="guide-menu"
        testid="guide-more-menu"
      >
        {#snippet trigger(props)}
          <button
            {...props}
            type="button"
            class="small secondary outline icon"
            aria-label="時刻へ移動"
            data-testid="guide-more"
          >
            <Icon icon={Ellipsis} size="size-4" />
          </button>
        {/snippet}
        {@render jumpItems()}
      </Menu>
    </div>

    <div class="end">
      <!--
        **サブチャンネルを出すか** (issue #509)。テレビの番組表の「サブチャンネル表示」と同じ。
        見え方の好みなので設定画面ではなくここに置き、端末ごとに覚える。
        入っているかは aria-pressed とオンの短い下線で (`app.css` の「入っている切り替え」)。
        その日に分割放送が無ければ出さない (押しても列が増えない)
      -->
      {#if canSplit}
        <button
          type="button"
          class="small subch {subchannels ? '' : 'secondary outline'}"
          aria-pressed={subchannels}
          title={subchannels
            ? "サブチャンネルを表示中 (押すと隠します)"
            : "サブチャンネルも表示"}
          aria-label="サブチャンネル表示"
          onclick={() => setSubchannels(!subchannels)}
        >
          <!-- 狭い画面では印だけ (字のままだと 1 行に収まらない)。名前は aria-label で -->
          <span class="icon-only" aria-hidden="true"
            ><Icon icon={Layers} size="size-4" /></span
          >
          <span class="word">サブ ch</span>
        </button>
      {/if}

      <!--
        **ジャンルの色の見本。** 押すとそのジャンルだけ目立たせる (ほかのマスを淡く)。もう一度押すか
        「すべて」で戻す。中の設定が既定から変わっている間 (ジャンルを目立たせている・中に入れたサブ ch を切った) は、
        ボタンにほかのメニューと同じ短い下線 (`data-on`)。見本の色はマスと同じ規則 (`:is(.program, .swatch)[data-genre]`) から
      -->
      <Menu
        side={menuSide}
        align="end"
        class="guide-menu"
        testid="guide-genre-menu"
      >
        {#snippet trigger(props)}
          <button
            {...props}
            type="button"
            class="small secondary outline genre-button"
            aria-label={narrow && canSplit
              ? "サブチャンネルとジャンルの色"
              : "ジャンルの色"}
            data-on={highlight !== null || (narrow && canSplit && !subchannels)
              ? ""
              : undefined}
            data-testid="guide-genres"
          >
            {#if highlight !== null}
              <span class="swatch" data-genre={highlight} aria-hidden="true"
              ></span>
            {:else}
              <span class="icon-only" aria-hidden="true">
                <Icon
                  icon={narrow && canSplit ? Ellipsis : Palette}
                  size="size-4"
                />
              </span>
            {/if}
            <span class="word">ジャンル</span>
          </button>
        {/snippet}
        {#if narrow && canSplit}
          <!-- 狭い画面ではサブ ch もここに入れる (ボタン 2 つぶんの幅が 1 行に入らない) -->
          <button
            type="button"
            class="menu-item"
            role="menuitemcheckbox"
            aria-checked={subchannels}
            onclick={() => setSubchannels(!subchannels)}
            data-testid="subch-item"
          >
            <Icon icon={Layers} size="size-4" />サブチャンネルも表示<span
              class={["s-switch", { on: subchannels }]}
              aria-hidden="true"
            ></span>
          </button>
          <hr />
        {/if}
        <button
          type="button"
          class="menu-item"
          role="menuitemradio"
          aria-checked={highlight === null}
          onclick={() => (highlight = null)}
          data-testid="genre-all"
        >
          <span class="swatch" aria-hidden="true"></span>すべて
        </button>
        {#each GENRES as genre (genre.id)}
          <button
            type="button"
            class="menu-item"
            role="menuitemradio"
            aria-checked={highlight === genre.id}
            onclick={() =>
              (highlight = highlight === genre.id ? null : genre.id)}
            data-testid="genre-{genre.id}"
          >
            <span class="swatch" data-genre={genre.id} aria-hidden="true"
            ></span>{genre.label}
          </button>
        {/each}
      </Menu>
    </div>
  </div>

  {#if services.length === 0}
    <!-- まだ何も無いので見せる画面にする (`.glow`。docs/design.md 8 章)。読み込めなかったとき (下) は平らのまま -->
    <div class="empty-state glow" data-testid="empty-grid">
      {#if data.typeHidden}
        <!-- 局はあるが、全部隠している (`schema.hiddenService`)。スキャンし直しても戻らないので、戻す場所へ案内する -->
        <p class="bold">{typeWord}の局をすべて非表示にしています</p>
        <p class="small muted">設定の「チャンネル」で再表示できます</p>
        <div class="actions">
          <a
            class="button small"
            href={`${resolve("settings/reception")}#${CHANNEL_NOTICE_SECTION.all}`}
            >チャンネルへ</a
          >
        </div>
      {:else if data.typeEmpty}
        <!-- 局がまだ無い。上の案内と同じことを、ほかの空の状態と同じ並びで表の場所の真ん中に (上の案内はこのとき出さない) -->
        <p class="bold">{typeWord}の局がありません</p>
        <p class="small muted">チャンネルスキャンをしてください</p>
        <div class="actions">
          <a
            class="button small"
            href={`${resolve("settings/reception")}#${CHANNEL_NOTICE_SECTION.all}`}
            >{CHANNEL_NOTICE_ACTION.all}</a
          >
        </div>
      {:else}
        <!-- 局はあるが、いま流している番組が無い (番組表を集めている途中など) -->
        <p class="bold">{typeWord}の番組表はまだありません</p>
        <p class="small muted">集まるまでお待ちください</p>
      {/if}
    </div>
  {:else if sheet !== null && sheet.failed !== null && switching === null}
    <!--
      組めなかった。**骨組みのまま放っておかない**。読み込み中と区別が
      付かず、いつまでも待たせることになる。本当の理由はサーバのログに出る
    -->
    <div class="empty-state">
      <p class="bold">番組表を読み込めませんでした</p>
      <p class="small muted">{sheet.failed}</p>
      <div class="actions">
        <button type="button" class="small secondary outline" onclick={reload}
          >再読み込み</button
        >
      </div>
    </div>
  {:else}
    <!--
      **見出しの裏を「見えている」に数えない** (`scroll-padding`)。

      局名の行と時刻の列は `sticky` で表の上に重なっている。そのままだと、
      キーボードでマスへ移ったとき (`focus`) や `scrollIntoView` のスクロールが、
      見出しの裏に半分隠れたマスを見えているとみなして動かない (e2e では 3 時台に
      翌日の 4:00 のマスを押すと、真ん中が見出しに当たって詳細が開かなかった)

      **表の箱の縦のスクロールで、スマホの形の操作の 1 行を出し入れする** (下のタブは出したまま。`data-retract-scroll`。`Shell.svelte`)

      **`aria-busy` は骨組みの間だけ。描いている途中は `data-drawing` で示す。**
      Pico と `app.css` には `button[aria-busy="true"] > *` のような規則があり、`aria-busy` を付け外しすると
      その中の要素がぜんぶスタイルの計算し直しになる (`white-space: nowrap` も付くので、字の並べ直しまで起きる)。
      描き終わりで外していた頃は、マスを描いた直後にもう一度ほぼ全部の要素を計算し直していて、
      リロードすると骨組みのあと 0.2〜0.3 秒ほど画面が止まっていた。
      骨組みから表に変わるときは中身がほぼ入れ替わるので、そこで外すぶんには余計な計算が出ない
    -->
    <div
      class="grid-box"
      style="scroll-padding: calc(var(--guide-head, 0px) + {headHeight}px) 0 0
        {TIME_COLUMN};"
      {@attach fromAction(dragScroll)}
      data-retract-scroll
      bind:this={grid}
      data-testid="guide-grid"
      aria-busy={showCells ? undefined : "true"}
      data-drawing={!showCells || drawing ? "" : undefined}
    >
      <!--
        **横幅を列の合計にしておく。** 外側の枠が画面の幅のままだと、`sticky` の時刻の列は枠から出られず、
        「画面の幅 − 列の幅」ぶん送ったところで置いていかれた。局が少ないときは min-width で伸ばし、余りは 1fr が分け合う
      -->
      <div
        class="rows"
        style="grid-template-columns: {TIME_COLUMN} repeat({columns.length}, minmax(11rem, 1fr)); grid-template-rows: auto repeat({slots}, {SLOT_HEIGHT}); width: calc({TIME_COLUMN} + {columns.length} * 11rem); min-width: 100%; --now: {elapsedSlots};"
        data-testid="guide-rows"
        data-highlight={highlight}
      >
        <!-- 左上の角。時刻の列と局名の行の交点で、どちらにも追従させる -->
        <div
          class="corner"
          style="grid-column: 1; grid-row: 1;"
          bind:clientHeight={headHeight}
        ></div>
        {#each columns as service, i (service.id)}
          <div
            class="service"
            style="grid-column: {i + 2}; grid-row: 1;"
            title={headSkeleton ? undefined : service.name}
            data-testid={headSkeleton
              ? "guide-service-skeleton"
              : "guide-service"}
          >
            {#if headSkeleton}
              <!-- 別の種別へ移る途中。局の並びが届くまで名前は出さない (上の `switching`。形は `app.css` の `.guide-frame .skeleton-head`) -->
              <span class="skeleton-head" aria-hidden="true"></span>
            {:else if watchable.has(service.id)}
              <!--
                押すとその局でライブを開く (詳細の「視聴」と同じ行き先)。番組がまだ無い局もここから観られる。
                いまライブに出ない局 (分割放送をしていない時間のサブ) は、押した先で別の局が映るのでリンクにしない
              -->
              <a
                class="service-link"
                href={resolve(`live?service=${service.id}`)}
                aria-label="{service.name} をライブで観る"
                draggable="false"
                data-testid="guide-service-live"
              >
                {@render head(service)}
              </a>
            {:else}
              {@render head(service)}
            {/if}
          </div>
        {/each}

        <!--
          時刻の列。**横にも縦にも追従させる。** 横は列を `sticky` (`left: 0`) に。1 時間を 1 つのグリッド領域にしているので、
          数字は中でもう一段 `sticky` にして、時間の途中まで下ろしても領域の中で下りてくるようにする。
          上端は局名の行のぶんだけ空ける (高さは実測。決め打ちだと 1px ずれて数字が見出しの裏へ潜る)
        -->
        {#each hourMarks as mark (mark.at)}
          <div
            class="hour"
            style="grid-column: 1; grid-row: {mark.row} / span {mark.span};"
          >
            <span
              class="hour-label num"
              style="top: calc(var(--guide-head, 0px) + {headHeight}px);"
            >
              {new Date(mark.at).getHours()}
            </span>
          </div>
        {/each}

        {#if nowSlots !== null}
          <!--
            「いま」の時刻 (ホームと同じ `NowMark`。表に重ねる `overlay`)。ホームのような一言は添えない。
            **時刻は時刻の列の中に置く**。列の外へ出すと番組名に被る。同じ時の数字とは重なるが、
            時刻のカプセルの面で隠す。`sticky` (`left: 0`) で横に流しても左端に残る
            (`absolute` だと枠 `grid-column: 1 / -1` の左端に付いて流れていく)
          -->
          <NowMark
            layout="overlay"
            class="now"
            time={time(clock)}
            labelWidth={TIME_COLUMN}
            style="grid-column: 1 / -1; grid-row: 2; translate: 0 calc({nowSlots} * {SLOT_HEIGHT});"
            bind:element={nowMark}
            data-testid="now-mark"
          />
        {/if}

        <!--
          少しずつ足していく (`drawGradually`)。全部出るまで `data-drawing` が付いている。
          本チャンネルと同じ番組を流しているサブチャンネルの列へは本チャンネルのマスを横に伸ばす (`span`)。
          分割放送の前後で幅が変わると、同じ番組が上下 2 つのマスになる (`cell.key`)
        -->
        {#if !showCells}
          <!--
            **マスのところだけ骨組み。** 局名の行と時刻の列は本物で、骨組みは同じ列 (`subgrid`) に
            24 時間ぶん敷く。画面の下の端まで埋まり、どこまで送っても切れない。
            マスは 1 つずつ置かず、列ごとに 1 枚の面を `mask` で切り抜く (局が多いと数千個になる)
          -->
          <div
            class="skeleton cells-skeleton"
            style="grid-column: 2 / -1; grid-row: 2 / -1;"
            data-testid="guide-skeleton"
            role="status"
            aria-label="番組表を読み込んでいます"
          >
            {#each columns as service, i (service.id)}
              <div
                class="cells-skeleton-column"
                style:mask-image={skeletonMask(i)}
                aria-hidden="true"
              ></div>
            {/each}
          </div>
        {:else}
          {#each stations as station (station.key)}
            <div
              class="station"
              style="grid-column: {station.first +
                2} / span {station.width}; grid-row: 2 / -1; grid-template-columns: repeat({station.width}, minmax(0, 1fr)); grid-template-rows: repeat({slots}, {SLOT_HEIGHT});"
            >
              {#each station.cells as cell (cell.key)}
                {const program = $derived(cell.program)}
                <div
                  class="cell"
                  style={cell.style}
                  data-testid="grid-program"
                  data-program-id={program.id}
                  data-service-id={program.service_id}
                  data-start-at={program.start_at}
                >
                  <!--
                    マスは上ぞろえ。button は中身を縦中央に置くので、短い番組と
                    長い番組で開始時刻の高さが揃わず、横に目で追えなかった。
                    縦の flex にして上から積む (色の決め方は下の `.program`)。
                    淡くする (ジャンルを 1 つ目立たせる) のは CSS で決める (`.rows[data-highlight]`)
                  -->
                  <button
                    type="button"
                    class="program"
                    data-state={program.reservation_state}
                    data-genre={program.genres?.[0]}
                    onclick={() => open(program)}
                    data-testid="program-button"
                  >
                    <!-- 時刻と番組名は包まずに並べる (マスごとの要素を 1 つ減らす。`.clamp` が字の大きさを持つ) -->
                    <span class="clamp char-wrap">
                      <span class="num">{time(program.start_at)}</span>
                      <span class={program.name ? "broadcast" : "faint"}
                        >{program.name || "(番組情報なし)"}</span
                      >
                      {#if program.copy_never}
                        <!-- 録らない番組。控えめに添えるだけ (理由は詳細で) -->
                        <span class="copy-never" data-testid="grid-copy-never"
                          >コピー禁止</span
                        >
                      {/if}
                      <!-- 予約してあれば説明の代わりに状態。`{#if}` にしないのは、マスごとの描く手間を増やさないため (名前の有無も同じ) -->
                      <span
                        class={program.reservation_state
                          ? "state"
                          : "desc broadcast"}
                        >{program.reservation_state
                          ? stateLabel(program.reservation_state)
                          : program.description}</span
                      >
                    </span>
                  </button>
                </div>
              {/each}
            </div>
          {/each}
        {/if}
      </div>
    </div>
  {/if}
</div>

<!--
  列の見出しの中身。ロゴを持たない局もあるので、有るものだけ出す。場所は
  どちらでも空けておく。局名の始まりが列ごとにずれると、
  横に並べたときにどれがどの局か追いにくい
-->
{#snippet head(service: (typeof columns)[number])}
  <ServiceLogo
    id={service.id}
    has={service.has_logo}
    style="display: block; width: 2rem; height: 1.25rem"
    fallback=""
  />
  <!-- テレビに出ている番号 (`channelNumber`) -->
  {#if channelNumber(service) !== null}
    <span class="ch-number">{channelNumber(service)}</span>
  {/if}
  {#if unwatchable.has(service.id)}
    <!-- 番組表は読めるが復号できない局。局名の下に添える (わけは番組の詳細で) -->
    <span class="service-names">
      <span class="truncate broadcast">{service.name}</span>
      <span class="tiny muted" data-testid="guide-service-unwatchable"
        >観られません</span
      >
    </span>
  {:else}
    <span class="truncate broadcast">{service.name}</span>
  {/if}
{/snippet}

<!-- 時刻へ送るメニューの項目 (「⋯」と、狭い画面の日付のメニュー) -->
{#snippet jumpItems()}
  {const off = $derived(nowSlots === null || grid === null)}
  <button
    type="button"
    class="menu-item"
    role="menuitem"
    aria-disabled={off ? "true" : undefined}
    data-disabled={off ? "" : undefined}
    onclick={() => !off && jumpNow()}
    >今 <span class="muted">{off ? "(今日だけ)" : time(clock)}</span></button
  >
  {#each JUMPS as jump (jump.key)}
    <button
      type="button"
      class="menu-item"
      role="menuitem"
      aria-disabled={grid === null ? "true" : undefined}
      data-disabled={grid === null ? "" : undefined}
      onclick={() => grid !== null && jumpTo(jump.hour)}
      >{jump.label} <span class="muted">{jump.hour}:00</span></button
    >
  {/each}
{/snippet}

<!-- 番組の中身。**表の外に置く** (中に入れるとスクロールする箱の中で開くことになる) -->
{#if selected && facts}
  {const program = $derived(selected)}
  <ProgramDetail program={facts} onclose={close}>
    {#snippet status()}
      <ProgramState
        state={program.reservation_state ?? null}
        ended={program.end_at <= clock}
      />
    {/snippet}
    {#snippet actions()}
      <!--
        何を出すか・どれを主にするかは検索の詳細と同じ (`ProgramActions`)。
        失敗の理由も詳細の中に出す。番組表にインラインで足すと、その分だけグリッドが下にずれてスクロールバーが出る
      -->
      <ProgramActions
        {program}
        cancel={{ programId: program.id }}
        recordingId={playableRecordingId(program)}
        watchable={watchable.has(program.service_id)}
        refusal={unwatchable.get(program.service_id) ?? null}
        {clock}
        message={failedFor === program.id ? (form?.message ?? null) : null}
        onsubmit={closeOnSuccess}
      />
    {/snippet}
  </ProgramDetail>
{/if}

<style>
  /*
   * 外枠と操作の 1 行の形は `app.css` の `.guide-frame`・`.guide-bar`。
   * 入りきらないぶんは日付の並びが縮んで横に流れ、時刻は「⋯」へ (下の幅ごとの決まり)
   */
  .days {
    display: flex;
    flex: 0 1 auto;
    align-items: center;
    gap: var(--dp-space-1);
    min-width: 0;
  }
  .arrow {
    flex: none;
  }
  /*
   * 日付の並び。**中身の幅だけ取り、入りきらなければ縮んで横に流れる** (流す印は出さない。両端の ← → で送れる)
   */
  .strip {
    display: flex;
    flex: 0 1 auto;
    gap: 2px;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .strip::-webkit-scrollbar {
    display: none;
  }
  /*
   * 日付の 1 つ。ふだんは字だけ (押せることは字の濃さと、指を乗せたときの地で)。
   * **選んでいる日は主の色の下線と字・太字** (`app.css` の `.pick-line`。塗らない)。土日は土日の字の色のまま
   */
  .day-chip {
    --pick-inset: var(--dp-space-2);
    position: relative;
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    min-height: var(--dp-btn-h-sm);
    padding-inline: var(--dp-space-2);
    border-radius: var(--dp-btn-radius);
    color: var(--pico-secondary);
    font-size: var(--dp-text-sm);
    font-variant-numeric: tabular-nums;
    text-decoration: none;
    white-space: nowrap;
  }
  a.day-chip:hover {
    background: var(--dp-hover-soft);
    color: var(--pico-secondary-hover);
  }
  /*
   * **今日は日付の前に小さく「今日」** (主の色の字・太字)。選んでいる日の下線とは別の印なので、
   * 前の日を見ているときも今日がどれか分かる
   */
  .today-mark {
    margin-inline-end: var(--dp-space-1);
    color: var(--dp-primary-text);
    font-size: var(--dp-text-xs);
    font-weight: var(--dp-weight-bold);
  }
  /* 前の日は字を控える (土日は土日の色のまま) */
  .past {
    color: var(--dp-muted);
  }
  /*
   * **土日は字の色で。** 土曜は主の色の字、日曜は録画の赤の字 (どちらも淡い地の上で 4.5:1 以上になる段。`app.css`)。
   * 日付のメニューの中も同じ
   */
  .sat {
    color: var(--dp-primary-text);
  }
  .sun {
    color: var(--dp-rec-text);
  }
  a.day-chip.sat:hover {
    color: var(--dp-primary-text);
  }
  a.day-chip.sun:hover,
  .day-chip.selected.sun {
    color: var(--dp-rec-text);
  }
  /* 番組表がまだ届いていない日。並びに置くだけで押せない。控えた字 (カレンダーの押せない日と同じ。透かすと 4.5:1 を割る) */
  .day-chip.disabled {
    color: var(--dp-muted);
    cursor: not-allowed;
  }
  /*
   * 矢印は広い画面では「入りきらないとき」(`crowded`) だけ。
   * 日付のメニューと「今日」は狭い画面だけ
   */
  .days:not(.crowded) :is(.prev, .next),
  .days .date-label,
  .days .today {
    display: none;
  }
  .jumps {
    display: none;
    flex: none;
    width: auto;
  }
  .jumps > button {
    padding-inline: var(--dp-space-2);
  }
  .more {
    flex: none;
  }
  /* 右端に寄せる (サブ ch・ジャンル) */
  .end {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--dp-space-2);
    margin-inline-start: auto;
  }
  .icon-only {
    display: none;
  }
  /* 「サブ ch」の空白で折り返さない */
  .word {
    white-space: nowrap;
  }
  .genre-button {
    gap: var(--dp-space-2);
  }
  /* 時刻のボタンが入る幅。サブ ch が出ていても 1180px で 1 行に収まる (実測は PR に) */
  @media (min-width: 1180px) {
    .jumps {
      display: flex;
    }
    .more {
      display: none;
    }
  }
  /*
   * **768px より狭い画面では中を詰める。** 中身は ← 日付 → (日付を押すと 1 週間ぶんと時刻) と、
   * 印だけのボタン 1 つ (ジャンル。サブ ch があればそれも中に)。日付の並びと時刻のボタンは出さない (日付のメニューに入っている)。
   * それでも入りきらない幅 (360px で今日以外を見ているとき) は横に流す
   */
  @media (max-width: 767.98px) {
    .toolbar {
      gap: var(--dp-space-1);
      overflow-x: auto;
      scrollbar-width: none;
    }
    .days > a.button,
    .date-label {
      /* 段の間の 6px (docs/design.md の「作り方」)。`--dp-space-2` では 390px で 1 行に収まらなくなるおそれがあり、`--dp-space-1` では詰まりすぎる */
      padding-inline: 0.375rem;
    }
    /* サブ ch はジャンルのメニューに入れる (2 つ並べると、今日以外を見ているときに 390px で入りきらない) */
    .strip,
    .more,
    .word,
    .subch {
      display: none;
    }
    .toolbar .days .prev,
    .toolbar .days .next,
    .toolbar .days .date-label,
    .toolbar .days .today {
      display: inline-flex;
    }
    .icon-only {
      display: inline-flex;
    }
    .end {
      gap: var(--dp-space-1);
    }
    .end > button {
      width: var(--dp-btn-h-sm);
      padding-inline: 0;
    }
  }
  /* メニュー (枠は `Menu` の中なので :global)。日付・時刻・ジャンルで共通 */
  :global(.guide-menu) {
    width: max-content;
    min-width: 11rem;
    max-width: calc(100vw - 1rem);
  }
  /* 「ドキュメンタリー／教養」も 1 行で (狭い画面で幅を詰められて、名前が 3 行に割れていた) */
  :global(.guide-menu) .menu-item {
    white-space: nowrap;
  }
  .menu-item .muted {
    margin-inline-start: auto;
  }
  /*
   * ジャンルの見本。**マスの時刻の前の点と同じ** (色は下の `:is(.program, .swatch)[data-genre]` からマスと同じ値を受ける)。
   * 「すべて」は色の無い点
   */
  .swatch {
    --tint: var(--dp-line-strong);
    flex: none;
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--tint);
  }
  /* 空の状態の並びは共通の `.empty-state` (app.css)。表の場所なので本文と同じ余白だけ足す */
  .empty-state {
    margin: var(--dp-gutter);
  }

  /* 表は枠で囲まない。操作の 1 行の下から画面の端まで (上のコメント)。地はページの地のまま (マスだけが面) */
  .grid-box {
    flex: 1 1 0%;
    min-height: 0;
    overflow: auto;
    cursor: grab;
    background: var(--dp-bg);
    /* 中の貼り付くもの (`z-index`) を箱の中に閉じ込め、上に重ねる操作の 1 行より下にする */
    isolation: isolate;
    /*
     * スクロール量をヘッダーへ渡す (`Shell.svelte` の `.navbar` と `app.css` の `.guide-bar` がこれで浮く)。
     * 横のスクロール量 `--guide-x` は、時の列と左上の角が浮くのに使う (下の `.corner`・`.hour::before`)
     */
    scroll-timeline:
      --guide block,
      --guide-x inline;
    /* 時刻へ送るボタン (`scrollGrid`) の動き。つかんで動かす・開いたときの位置合わせは `instant` で止める */
    scroll-behavior: smooth;
  }
  @media (prefers-reduced-motion: reduce) {
    .grid-box {
      scroll-behavior: auto;
    }
  }
  /*
   * **広い形 (スマホの形でないとき。`#lib/phone-form.ts`) では表をヘッダーの裏まで伸ばす** (docs/design.md の「浮かせ方」)。箱は画面の上端から始め、
   * 中身は表の先頭 (`--guide-head`。`app.css`) の下から並べる。スクロールするとマスが操作の 1 行とヘッダーの裏を流れ、
   * ヘッダーは表のスクロール量で浮く。スクロールバーは出さない (ヘッダーの裏に透けて見える)。
   * つかんで動かす・ホイール・キー・指では今までどおり動く
   */
  :global(:where(html:not([data-phone]))) .grid-box {
    margin-top: calc(-1 * var(--guide-head));
    scrollbar-width: none;
  }
  :global(:where(html:not([data-phone]))) .grid-box::-webkit-scrollbar {
    display: none;
  }
  :global(:where(html:not([data-phone]))) .rows {
    margin-top: var(--guide-head);
  }
  /* 局名の面も操作の 1 行 (`app.css` の `.guide-bar::before`) と同じく、上端では見せず、マスが裏に入ると出る */
  @supports (animation-timeline: scroll()) {
    :global(:where(html:not([data-phone]))) .service::before {
      animation: dp-bar-float linear both;
      animation-timeline: --guide;
      animation-range: 0 1.5rem;
    }
  }
  /*
   * **Pico のスピナー (`[aria-busy]::before`) は出さない。** 表の先頭に 1 行ぶん差し込まれ、
   * マスを待つ間だけ表が下にずれて、届いた瞬間に跳ねていた。待っていることは骨組みで見せる
   */
  .grid-box[aria-busy="true"]::before {
    display: none;
  }
  .grid-box:active {
    cursor: grabbing;
  }
  /* スマホの形では下のタブと操作の 1 行が表の上に浮くので、表の最後がその裏に隠れないよう下を空ける (`app.css` の `--guide-float-h`) */
  .rows {
    display: grid;
    padding-bottom: var(--guide-float-h, 0px);
  }
  /*
   * **局名と時の列は操作の層。** 表をスクロールするとマスがその裏を流れるので、ヘッダーと同じ半透明の面 (`--dp-float`) で浮かせる
   * (docs/design.md の「浮かせ方」)。線は引かない。時の列と角の影はマスの側にだけ落とす (列は右。局名は下の `.service::before`)。
   * **面は、裏に何か来たときだけ出す。** 時の列の裏にマスが来るのは横に送ったときだけ (`--guide-x`)。
   * 角は地の色で平らに塗り (縦にスクロールすると裏に来る時の数字と「いま」の時刻を隠すだけ。面にすると局名の左に色の塊が見えた)、
   * 面は時の列と同じく横に送ったときだけ、上に重ねた一枚 (`::after`) で出す。面は透明度だけで出し入れする。
   * 対応していないブラウザと動きを減らす設定の端末 (Pico がアニメーションをすぐ終わらせる) は、いつも面が出ている
   */
  .corner::after,
  .hour::before {
    background: var(--dp-float);
  }
  /* 時の列は 1 本につながった面。マスの上に浮くので遠い影 (右だけ。下の `clip-path`) */
  .hour::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    box-shadow: var(--dp-shadow-pop);
    pointer-events: none;
  }
  /* 角の面は局名の行に詰めて並ぶので、局名と同じ近い影 */
  .corner::after {
    content: "";
    position: absolute;
    inset: 0;
    box-shadow: var(--dp-shadow-tight);
    pointer-events: none;
  }
  @keyframes guide-float {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @supports (animation-timeline: scroll()) {
    .hour::before,
    .corner::after {
      animation: guide-float linear both;
      animation-timeline: --guide-x;
      animation-range: 0 1.5rem;
    }
  }
  /*
   * 局名は局ごとの小さな角丸の面 (ヘッダー・操作の 1 行と同じ材質。局の列と一緒に横へ動くので、1 本につながった面にはしない)。
   * 広い形では、表を縦にスクロールしてマスが裏に入ったときだけ出す (上の `.service::before` の `@supports`)。
   * 操作の 1 行に詰めて並ぶので、影は近い影だけ (`--dp-shadow-tight`)。上は操作の 1 行との隙間 (0.25rem) をそのまま使う
   */
  .service::before {
    content: "";
    position: absolute;
    inset: 0 0.125rem 0.125rem;
    z-index: -1;
    border-radius: var(--dp-bar-radius);
    background: var(--dp-float);
    box-shadow: var(--dp-shadow-tight);
    pointer-events: none;
  }
  /*
   * **局名の行より上の時の列は、地の色で覆う。** 広い形では表がヘッダーと操作の 1 行の裏まで伸びていて、
   * 浮いた面の左の隙間から、裏へスクロールされた時の数字と「いま」の時刻のカプセルがはみ出して見えていた
   * (時の列は操作の層。別の操作の層の裏から覗かせない)
   */
  .corner::before {
    content: "";
    position: absolute;
    inset-inline: 0;
    bottom: 100%;
    height: var(--guide-head, 0px);
    background: var(--dp-bg);
    pointer-events: none;
  }
  @media (prefers-reduced-transparency: reduce) {
    .corner::after,
    .hour::before,
    .service::before {
      background: var(--dp-pop);
    }
  }
  .corner {
    position: sticky;
    top: var(--guide-head, 0px);
    left: 0;
    z-index: 30;
    background: var(--dp-bg);
    clip-path: inset(calc(-1 * var(--guide-head, 0px)) -1.5rem -1.5rem 0);
  }
  .service {
    position: sticky;
    top: var(--guide-head, 0px);
    z-index: 20;
    isolation: isolate;
    display: flex;
    align-items: center;
    gap: 0.375rem;
    overflow: hidden;
    white-space: nowrap;
    padding: var(--dp-space-2);
    font-size: var(--dp-text-sm);
    /* 行の高さ (= 時刻の数字が止まる位置 headHeight) は 36px */
    line-height: 1.25rem;
    font-weight: var(--dp-weight);
  }
  /*
   * 局名の見出しはその局のライブへのリンク。見出しの枠いっぱいを押せるようにし、字は見出しのまま。
   * 指を乗せたら地をごく薄く (日付と同じ `--dp-hover-soft`)。焦点の線は見出しが `overflow: hidden` なので内側に引く
   */
  .service-link {
    display: flex;
    flex: 1;
    align-items: center;
    gap: inherit;
    min-width: 0;
    margin: calc(-1 * var(--dp-space-2));
    padding: var(--dp-space-2);
    border-radius: var(--dp-bar-radius);
    color: inherit;
    text-decoration: none;
  }
  .service-link:hover {
    background: var(--dp-hover-soft);
  }
  .service-link:focus-visible {
    outline-offset: -2px;
  }
  /*
   * 観られない局 (番組表を読めるが復号できない局) の局名と、その下の「観られません」。2 行になるのはこの局の見出しだけで、
   * 行の高さ (`headHeight`) は測っているので、時刻の数字はそのぶん下で止まる
   */
  .service-names {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  /* 番号は事実なのでバッジにしない (docs/design.md の「印の意味」)。ライブの一覧の `.channel-number` と同じ字 */
  .ch-number {
    flex-shrink: 0;
    font-size: var(--dp-text-xs);
    font-variant-numeric: tabular-nums;
    color: var(--dp-muted);
  }
  .hour {
    position: sticky;
    left: 0;
    z-index: 10;
    clip-path: inset(0 -1.5rem 0 0);
    padding-inline: var(--dp-space-1);
    font-size: var(--dp-text-xs);
    /* 数字の行の高さは 1rem に揃える。高いと、前の時間の数字が枠の下に残って次の時間の数字と並んで見える */
    line-height: 1rem;
  }
  .hour-label {
    position: sticky;
    display: block;
  }
  /* 「いま」の時刻 (`NowMark`)。時の列 (`.hour` の 10) より 1 つ上に。1 分ごとに飛ばさずに移す (上の `nowSlots`)。場所が動くので `--dp-duration-move` (docs/design.md) */
  .rows :global(.now) {
    z-index: 11;
    transition: translate var(--dp-duration-move) var(--dp-ease);
  }
  /*
   * マスのところの骨組み。列は表と同じ (`subgrid`)。光の筋は `app.css` の `.skeleton`。
   * 時刻の列・局名の行・「いま」の時刻は `z-index` を持つので、この上に重なる。
   * **表の最後の下の空き (`.rows` の `padding-bottom`) にも敷く。** スマホの形で夜遅くに開くと、
   * 「いま」へ送った位置が表の最後に近く、その空きが画面の下に見えて骨組みが途中で切れていた
   */
  .cells-skeleton {
    display: grid;
    grid-template-columns: subgrid;
    margin-bottom: calc(-1 * var(--guide-float-h, 0px));
  }
  .cells-skeleton-column {
    margin-inline: 0.125rem;
    background: var(--dp-subtle);
  }
  /*
   * 局ごとの箱 (上の `stations`)。横に外れた局は箱ごと飛ばす。
   * 大きさは外の表の track で決まる (`contain-intrinsic-size` は中身を組まないときの仮の値)
   */
  .station {
    display: grid;
    content-visibility: auto;
    contain-intrinsic-size: auto 11rem auto 216rem;
  }
  /*
   * **画面の外のマスは中身を組まない** (`content-visibility: auto`)。BS 60 局・2,171 マスで、マスを足すたびの
   * Layout が 1 回 450ms × 7 回かかり、描き終わりまで 12 秒だった (付けて 3.4 秒)。
   * 大きさは grid の track で決まるので、中身を組まなくてもマスの場所は変わらない
   * (`contain-intrinsic-size` は中身が無いときの仮の大きさ)
   */
  .cell {
    overflow: hidden;
    padding: 0.125rem;
    content-visibility: auto;
    contain-intrinsic-size: auto 11rem auto 0.75rem;
  }
  /*
   * 色はジャンル (大分類) ごと。**色は時刻の前の小さな点で見せ、下地はごく淡く敷くだけ。**
   * 左の太い線は使わない (左の縦線は「選んでいる」の印。docs/design.md の「印の意味」)。
   * 下地を 15% 塗っていた頃は、明るいテーマでマスが桃色や水色のブロックになり、
   * 上に乗る小さい字が地に溶けて読みにくかった。下地は面の色 (--dp-surface) に
   * ジャンルの色を少しだけ混ぜる。暗いテーマは混ぜても沈みやすいので少し多めにする。
   * 字は本文と同じ濃さのまま。
   *
   * 予約の状態は枠や塗りではなく、説明の代わりに出す状態の言葉 (`.state`) と印で示す。
   * 塗るのはいま動いている録画中だけ (録画の赤をごく淡く)
   */
  .program {
    --tint: var(--dp-line);
    --wash: 10%;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    height: 100%;
    width: 100%;
    overflow: hidden;
    margin: 0;
    padding: 0.125rem var(--dp-space-1);
    border: 0;
    border-radius: var(--dp-radius-sm);
    background-color: var(--dp-subtle);
    color: inherit;
    text-align: left;
    font-weight: var(--dp-weight);
    line-height: normal;
  }
  /*
   * **放送が過ぎた所は、マスの上から暗くしていく** (赤い線を表に引く代わり)。終わった番組はマス全体、放送中の番組は始まりからいまの位置まで。
   * 割合は表の `--now` とマスの上端・下端 (`--s` / `--e`) から CSS だけで出す (毎分書き直すのは表の 1 つだけ)。
   * 番組の実際の始まりと終わりで割合を出すと、5 分に合わせて置いたマスの高さとずれ、境目がいまの位置から外れる (`#lib/guide-cell.ts`)。
   * 覆いは地の色の上に重ねる背景の 1 枚目 (`background-image`)。字は読めたまま、面だけが沈む。
   *
   * **マスに描く層を作らない** (`position`・`isolation`・`opacity` を持たせない。覆いを `::before` にしない)。
   * 層はマスの数だけ増え、ブラウザが画面上の一点を調べるたび (指の下の要素探し、
   * Chrome が描くついでに画面の真ん中を見る処理) に全部をたどる。番組表から別の画面へのリンクを押すと、
   * SvelteKit は 1 回描いてから移り始めるので、その 1 回が重いぶん移り始めが遅れていた
   * (作り物の 7,000 マスで、画面の一点を調べるのに 23ms → 1.5ms)。
   * 色・ボタンの transition は `app.css` の `:where(button, a.button)` と同じものに、覆いの伸びを足す
   */
  .program {
    /* マスは 1 マス以上の高さに置くので、分母は 0 にならない */
    --past: clamp(0, (var(--now) - var(--s)) / (var(--e) - var(--s)), 1);
    --shade: color-mix(in srgb, var(--dp-bg) 78%, transparent);
    /* ジャンルを 1 つ目立たせているときに、ほかのマスに重ねる地 (`--veil`)。字・印は `--dot`・`--state-ink` で透かす。下の `data-highlight` */
    --veil: color-mix(in srgb, var(--dp-bg) 70%, transparent);
    background-image: linear-gradient(var(--shade), var(--shade));
    background-repeat: no-repeat;
    background-size: 100% calc(var(--past) * 100%);
    transition:
      background-color var(--dp-duration) var(--dp-ease),
      color var(--dp-duration) var(--dp-ease),
      background-size var(--dp-duration-move) var(--dp-ease);
  }
  /*
   * **放送中の番組は、過ぎた所を浅く沈める** (終わった番組と同じ濃さだと、いま見られる番組まで終わって見えた)。
   * 実際の終わり (`--end`) に届いていないマスだけ 45% にする。マスの下端で決めると、20:54 に終わった番組が 20:55 まで放送中の濃さのままになる。
   * `--done` は終わっていれば 1、放送中と先の番組は 0。`round()` に対応していないブラウザはどちらも 78%
   */
  @supports (width: round(down, 1px, 1px)) {
    .program {
      --done: clamp(0, round(down, var(--now) - var(--end) + 1, 1), 1);
      --shade: color-mix(
        in srgb,
        var(--dp-bg) calc(45% + 33% * var(--done)),
        transparent
      );
    }
  }
  :global([data-theme="dark"]) .program {
    --wash: 14%;
  }
  .program:hover {
    background-color: var(--dp-hover);
  }
  .program[data-genre] {
    background-color: color-mix(
      in srgb,
      var(--tint) var(--wash),
      var(--dp-surface)
    );
  }
  .program[data-genre]:hover {
    background-color: color-mix(
      in srgb,
      var(--tint) calc(var(--wash) + 10%),
      var(--dp-surface)
    );
  }
  /*
   * ジャンルの色は **色みだけを変えて、濃さと鮮やかさは全部同じ** にする
   * (hsl の S と L を固定)。集めてきた色を 12 個並べていた頃は、黄色のマスだけが
   * 前に出て紺色のマスが沈み、番組表を眺めると明るいマスに目が吸われていた。
   * 濃さが揃っていれば、色は「種類が違う」ことだけを伝える。
   * ジャンルの見本 (`.swatch`) も同じ規則で受ける (値を 2 か所に書かない)
   */
  :is(.program, .swatch)[data-genre="0"] {
    --tint: hsl(210 62% 55%);
  } /* ニュース/報道 */
  :is(.program, .swatch)[data-genre="1"] {
    --tint: hsl(145 62% 55%);
  } /* スポーツ */
  :is(.program, .swatch)[data-genre="2"] {
    --tint: hsl(190 62% 55%);
  } /* 情報/ワイドショー */
  :is(.program, .swatch)[data-genre="3"] {
    --tint: hsl(350 62% 55%);
  } /* ドラマ */
  :is(.program, .swatch)[data-genre="4"] {
    --tint: hsl(280 62% 55%);
  } /* 音楽 */
  :is(.program, .swatch)[data-genre="5"] {
    --tint: hsl(25 62% 55%);
  } /* バラエティ */
  :is(.program, .swatch)[data-genre="6"] {
    --tint: hsl(250 62% 55%);
  } /* 映画 */
  :is(.program, .swatch)[data-genre="7"] {
    --tint: hsl(310 62% 55%);
  } /* アニメ/特撮 */
  :is(.program, .swatch)[data-genre="8"] {
    --tint: hsl(45 62% 55%);
  } /* ドキュメンタリー/教養 */
  :is(.program, .swatch)[data-genre="9"] {
    --tint: hsl(325 62% 55%);
  } /* 劇場/公演 */
  :is(.program, .swatch)[data-genre="10"] {
    --tint: hsl(95 62% 55%);
  } /* 趣味/教育 */
  :is(.program, .swatch)[data-genre="11"] {
    --tint: hsl(170 62% 55%);
  } /* 福祉 */
  /*
   * ジャンルを 1 つ目立たせているときの、ほかのマス (`highlight`)。押せるまま淡くするだけ。
   * **表の側の印 (`data-highlight`) と CSS で決める**。マスごとに持たせると、切り替えるたびに全部のマスを書き直す。
   * `opacity` は使わない (マスごとに描く層を作る。上の `.program`)。面に地の色を重ね、字と印の色を透かす
   */
  .rows[data-highlight="0"] .program:not([data-genre="0"]),
  .rows[data-highlight="1"] .program:not([data-genre="1"]),
  .rows[data-highlight="2"] .program:not([data-genre="2"]),
  .rows[data-highlight="3"] .program:not([data-genre="3"]),
  .rows[data-highlight="4"] .program:not([data-genre="4"]),
  .rows[data-highlight="5"] .program:not([data-genre="5"]),
  .rows[data-highlight="6"] .program:not([data-genre="6"]),
  .rows[data-highlight="7"] .program:not([data-genre="7"]),
  .rows[data-highlight="8"] .program:not([data-genre="8"]),
  .rows[data-highlight="9"] .program:not([data-genre="9"]),
  .rows[data-highlight="10"] .program:not([data-genre="10"]),
  .rows[data-highlight="11"] .program:not([data-genre="11"]) {
    --dot: color-mix(in srgb, var(--tint) 30%, transparent);
    --state-ink: color-mix(in srgb, var(--state) 30%, transparent);
    color: color-mix(in srgb, currentColor 30%, transparent);
    background-image:
      linear-gradient(var(--shade), var(--shade)),
      linear-gradient(var(--veil), var(--veil));
    background-size:
      100% calc(var(--past) * 100%),
      100%;
  }
  /*
   * **録画中だけ、地を録画の赤でごく淡く塗る** (いま動いているもの。docs/design.md の「番組表のマス」)。
   * 予約済み・競合は塗らず枠も引かず、状態の言葉 (`.state`) とその前の印で示す
   */
  .program[data-state="recording"] {
    background-color: color-mix(
      in srgb,
      var(--dp-rec) calc(var(--wash) + 6%),
      var(--dp-surface)
    );
  }
  .program[data-state="recording"]:hover {
    background-color: color-mix(
      in srgb,
      var(--dp-rec) calc(var(--wash) + 14%),
      var(--dp-surface)
    );
  }
  /* ジャンルの点。時刻の前に置く (色は上の `[data-genre]` の `--tint`) */
  .program[data-genre] .num::before {
    content: "";
    display: inline-block;
    width: 0.4375rem;
    height: 0.4375rem;
    margin-inline-end: var(--dp-space-1);
    border-radius: 50%;
    background: var(--dot, var(--tint));
    vertical-align: 0.0625rem;
  }
  /*
   * **字は行の切れ目で止める。** マスの高さで切ると、最後の行が上半分だけ見えていた。
   * 番組名と説明 (または予約の状態) をまとめて数え、入る行数 (`lines()`) の最後の行を「…」で終える
   */
  .clamp {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: var(--lines);
    line-clamp: var(--lines);
    overflow: hidden;
    font-size: var(--dp-text-xs);
    line-height: 1.25;
  }
  /* 説明 (または予約の状態) は番組名の次の行から */
  .state,
  .desc {
    display: block;
  }
  /*
   * 予約の状態。説明の代わりに太字で出す。印は時刻のすぐ後ろに添える (色だけに頼らない。説明の行が切れる短いマスでも見える)。
   * 予約済みは主の色の ✓、録画中は録画の赤の ●、競合は赤い ⚠ (一覧の競合と同じ印)。失敗は赤、録り逃しは注意の色の字 (ホームの一覧と同じ色)。
   * **競合は予約済みと同じ青にしない**。青だと「録れる」に見え、チューナーが足りずに落ちる番組を見落とす
   */
  .program {
    --state: var(--dp-primary-text);
  }
  .program:is(
    [data-state="recording"],
    [data-state="conflict"],
    [data-state="failed"]
  ) {
    --state: var(--dp-rec-text);
  }
  .program[data-state="missed"] {
    --state: var(--dp-warn-text);
  }
  .state,
  .program .num::after {
    font-weight: var(--dp-weight-bold);
    color: var(--state-ink, var(--state));
  }
  .program .num::after {
    margin-inline-start: var(--dp-space-1);
  }
  .program[data-state="scheduled"] .num::after {
    content: "✓";
  }
  .program[data-state="recording"] .num::after {
    content: "●";
  }
  .program[data-state="conflict"] .num::after {
    content: "⚠";
  }
  /*
   * **録らないと決めた予約 (コピー禁止) は予約済みの青にしない**。青だと「録れる」に見える。
   * 待っているだけで手を止めてほしいものでもないので、字を控えるだけにする (継いだ字の色を 80% に透かす)
   */
  .program[data-state="skipped"] .state {
    color: color-mix(in srgb, currentColor 80%, transparent);
  }
  .copy-never {
    font-size: var(--dp-text-2xs);
    font-weight: var(--dp-weight);
    color: color-mix(in srgb, currentColor 70%, transparent);
    white-space: nowrap;
  }
  /*
   * 説明は番組名より一段だけ控える。0.6 まで落とすと淡い下地の上で字が溶けた。
   * 控えるのは字の色の透けで (`opacity` はマスごとに描く層を作る。上の `.program`)
   */
  .desc {
    color: color-mix(in srgb, currentColor 80%, transparent);
  }
</style>
