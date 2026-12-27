<script lang="ts" module>
  import { SvelteSet } from "svelte/reactivity";

  /**
   * 「まとめて表示」で開いている番組 (まとめるキー)。**その場かぎり覚える**。
   * モジュールに置くので、観る画面へ行って戻っても開いたまま。読み込み直すと閉じる
   */
  const openedGroups = new SvelteSet<string>();
</script>

<script lang="ts">
  import { tick, untrack } from "svelte";

  import { submitting } from "#lib/actions.js";
  import { arming } from "#lib/arming.svelte.js";
  import {
    type HomeControls,
    type Item,
    type Missed,
    type Rec,
    type Res,
    setHome,
  } from "#lib/components/home/context.js";
  import Menu from "#lib/components/Menu.svelte";
  import ProgramActions from "#lib/components/ProgramActions.svelte";
  import ProgramDetail from "#lib/components/ProgramDetail.svelte";
  import ProgramState from "#lib/components/ProgramState.svelte";
  import Toasts, {
    errorNotice,
    type Notice,
  } from "#lib/components/Toasts.svelte";
  import "#lib/components/home/home.css";
  import { resolve } from "$app/paths";

  import { backgroundDelete } from "#lib/background-delete.svelte.js";
  import { markDays } from "#lib/calendar.js";
  import HomeAside from "#lib/components/home/HomeAside.svelte";
  import {
    alignTop,
    holdPlace,
    placeTimeline,
    restoreRow,
    showDay,
    topDay,
    topRow,
  } from "#lib/components/home/placement.js";
  import TimelineBar from "#lib/components/home/TimelineBar.svelte";
  import TimelineEntry from "#lib/components/home/TimelineEntry.svelte";
  import { writeCookie } from "#lib/cookie.js";
  import { type DetailSeed, programDetail } from "#lib/detail.svelte.js";
  import { applyEncodeProgress } from "#lib/encode-live.svelte.js";
  import {
    cancelable as isCancelable,
    cmNoteWorthShowing,
    fullDate,
    logoUnusable,
    nowStatus,
    videoLossNote,
    dropSummary,
    clock as clockText,
  } from "#lib/format.js";
  import { GROUPED_COOKIE } from "#lib/grouping.js";
  import { keepPlace } from "#lib/keep-place.js";
  import { liveUpdates } from "#lib/live-updates.svelte.js";
  import { minuteClock } from "#lib/minute-clock.svelte.js";
  import {
    clearFailed,
    clearTaken,
    offline,
    removeLocal,
    saveOffline,
  } from "#lib/offline.svelte.js";
  import { Paged, sentinel } from "#lib/paging.svelte.js";
  import { cmRedo, reencodeState } from "#lib/source.js";
  import {
    blocks,
    catchUp,
    countFilters,
    dayName,
    dayStart,
    type Filter,
    lineIndex,
    mergeRecorded,
    pageEnd,
    pageStart,
    passes,
    REVERSED_COOKIE,
    sections,
    timelineLines,
    type Traits,
    type Zone,
  } from "#lib/timeline.js";
  import type { DetailNote } from "#lib/types.js";
  import { fromAction } from "svelte/attachments";

  let { data, form } = $props();

  // 予約・録画のどちらが動いてもサーバが知らせてくる。
  // エンコードの進み具合だけは中身ごと届き、読み直さず行の数字を書き換える
  liveUpdates(["recordings", "reservations"], { encode: applyEncodeProgress });

  /** 取り消せるか。サーバ・番組表・検索と同じ判定 (`format.cancelable`) */
  const cancelable = (res: { state: string; end_at: number }) =>
    isCancelable(res.state, res.end_at, minute.now);

  /** 端末への保存の結果。フォームではないので自前で持つ */
  let offlineNote = $state<Notice | null>(null);

  /**
   * 閉じた (自分で消えた) 通知は持ち主が捨てる。Toasts は返事 (`form`) が変わると
   * 閉じたことを忘れるので、持ったままだと別のボタンを押すたびに蘇る
   */
  function dropNote(key: string): void {
    if (offlineNote?.key === key) offlineNote = null;
    if (backgroundDelete.refused?.key === key) backgroundDelete.refused = null;
  }

  /** 裏で失敗した保存 (Background Fetch)。何も出さずに消えると「無かったことになった」ように見える */
  $effect(() => {
    if (offline.failed === null) return;
    offlineNote = {
      key: `offline-failed-${offline.failed}`,
      kind: "error",
      text: "端末への保存に失敗しました。詳細から再試行できます",
    };
    clearFailed();
  });

  /** ブラウザが受け取りを始めず、ページで受け取ることにした。閉じると止まるので知らせる */
  $effect(() => {
    if (offline.taken === null) return;
    const { id, name } = offline.taken;
    offlineNote = {
      key: `offline-taken-${id}`,
      kind: "info",
      text: `ブラウザが保存を始めないため、この画面で受け取ります: ${name}。別のアプリを開いている間は止まり、denpa に戻ると続きから保存します`,
    };
    clearTaken();
  });

  /** 押した結果。出す場所と消え方は Toasts が持っている */
  const notices = $derived.by(() => {
    const list: Notice[] = [];
    if (offlineNote !== null) list.push(offlineNote);
    // 観る画面から消して断られたとき (`background-delete.svelte.ts`)
    if (backgroundDelete.refused !== null) list.push(backgroundDelete.refused);
    list.push(...errorNotice(form, "dashboard-error"));
    if (form?.reconcile) {
      /*
       * **両方向ぶん出す。** 「実体が無く削除済み」だけ出していた頃は、
       * 逆向き (行の無いファイル) を見ていないことが画面から分からなかった。
       * 動画そのものには触らないので、その数だけは出しておく
       */
      const {
        checked,
        removed,
        emptied,
        restored,
        unreachable,
        skipped,
        swept,
        strays,
        pruned,
      } = form.reconcile;
      /*
       * 保存先に 1 本も見つからない回は、削除済みにしない (files.reconcile)。
       * 保存先に繋がっていないことを、件数の代わりに出す。選んだ保存先 (`library.json`) に繋がらない回は何もしない
       */
      const parts = skipped
        ? ["保存先に繋がらないため、照合していません"]
        : [
            `照合 ${checked} 件`,
            unreachable
              ? "保存先に録画が 1 本も見つからないため、削除済みにしていません。保存先に繋がっているか確かめてください"
              : `ファイルが無いため削除済みにした ${removed} 件`,
          ];
      if (emptied > 0)
        parts.push(
          `エンコードしたファイルが無いため、元の TS だけで残した ${emptied} 件`,
        );
      if (restored > 0)
        parts.push(`保存先で見つかった削除済みの録画を戻した ${restored} 件`);
      if (swept > 0) parts.push(`録画の無い付属ファイルを削除 ${swept} 件`);
      if (pruned > 0) parts.push(`空のフォルダを削除 ${pruned} 件`);
      if (strays > 0) parts.push(`DB に無い動画 ${strays} 件 (残してあります)`);
      list.push({
        key: "reconcile-result",
        kind: unreachable ? "error" : "info",
        text: parts.join(" / "),
      });
    }
    return list;
  });

  /**
   * 端末に保存する ([docs/offline.md](../../docs/offline.md))。保存するものは
   * `saveOffline` が決める (AV1 → H.265 → H.264 のうち、端末で観られる最初のもの)。
   * 始めたら返ってくる (ページで受け取るときも終わりは待たない) ので、押したら詳細は閉じる
   */
  async function saveToDevice(rec: Rec): Promise<void> {
    const close = closer();
    try {
      const how = await saveOffline(rec);
      offlineNote = {
        key: `offline-save-${rec.id}`,
        kind: "info",
        // ページで受け取るブラウザ (Safari など) は、裏に回ると止まる
        text:
          how === "page"
            ? `端末への保存を始めました: ${rec.name}。別のアプリを開いている間は止まり、denpa に戻ると続きから保存します`
            : `端末への保存を始めました: ${rec.name}`,
      };
    } catch (error) {
      offlineNote = {
        key: `offline-save-${rec.id}`,
        kind: "error",
        text:
          error instanceof Error ? error.message : "端末に保存できませんでした",
      };
    }
    close();
  }

  /** 行から開いた番組詳細。番組表と同じ見せ方をする (detail.svelte.ts) */
  const detail = programDetail();
  /** その行が失敗・削除された理由。詳細の中で見せる */
  let detailNotes = $state<DetailNote[]>([]);
  /**
   * 何で検出したか。ロゴが効いているかどうかがここで分かる。
   * うまくいったときは持たない (`cmNoteWorthShowing`)
   */
  let detailCmNote = $state<string | null>(null);
  /** 詳細を開いている録画。**予約から開いたときは null** (操作は recordingActions) */
  let detailRec = $state<Rec | null>(null);
  /**
   * 詳細を開いている予約。**録画・録り逃しから開いたときは null** (操作は reservationActions)。
   *
   * 行そのものではなく ID で持ち、いまの一覧から引き直す。通知で読み直すと
   * 状態が変わる (予約済み → 録画中) ので、覚えた行のままだと出す操作がずれる
   */
  let detailResId = $state<number | null>(null);
  const detailRes = $derived(
    detailResId === null
      ? null
      : (data.reservations.find((res) => res.id === detailResId) ?? null),
  );

  /**
   * いま開いている詳細を閉じる関数を返す。操作を送るときに作り、終わったら呼ぶ。
   * 返事を待つ間に別の行の詳細を開いていたら閉じない
   */
  function closer(): () => void {
    const recId = detailRec?.id;
    const resId = detailResId;
    return () => {
      if (detailRec?.id === recId && detailResId === resId) detail.close();
    };
  }

  /**
   * 行を押したら番組詳細を出す。中身の出し方は `detail` が持っている。
   * ここで決めるのは、その行に添える注記 (失敗の理由・CM の判定) だけ。
   */
  function openDetail(
    programId: number | null,
    row: DetailSeed,
    notes: DetailNote[] = [],
    cmNote: string | null = null,
  ): void {
    // 開いた行の操作だけ出す。録画は openRecording、予約は openReservation が入れ直す
    detailRec = null;
    detailResId = null;
    detailNotes = notes;
    detailCmNote = cmNoteWorthShowing(cmNote) ? cmNote : null;
    void detail.open(programId, row);
  }

  /** 予約の行から開く。取消を詳細の中にも出す (reservationActions) */
  function openReservation(res: Res): void {
    openDetail(res.program_id, res);
    detailResId = res.id;
  }

  /** 削除は 2 回押させる。挙動はほかの画面と共通 ([arming.svelte.ts](../lib/arming.svelte.ts)) */
  const deleting = arming(
    '[data-testid="delete-button"], [data-testid="delete-confirm"], [data-testid="row-menu-delete"], [data-testid="row-menu-delete-confirm"]',
  );

  /**
   * ファイルを持っているか。**観る画面へのリンク・端末に保存・「その他…」を出すかどうか。**
   * 消したものと、**録画そのものが失敗したもの**は外す。後者は途中まで書けたファイルが残っていることはあるが、
   * 先頭からスクランブルが掛かっていたり中身が空だったりで、押しても何も映らない。
   * エンコードの失敗はここに出てこない。失敗したのは再エンコードのほうで、元の TS は無事なので観られる
   */
  function hasFile(rec: Rec): boolean {
    if (rec.deleted_at !== null || rec.state === "failed") return false;
    return (rec.library_path ?? rec.ts_path) !== null;
  }

  /**
   * その録画を観る画面。**観られないもの (`hasFile`) には無い。**
   * **エンコードが終わる前でも観られる。** 録り終えて CM 検出やエンコードを待っている間 (失敗したときも) は
   * 観る画面がサーバに元の TS をその場で変換させて流す (`server/playback.ts`)。録っている最中の録画は
   * 予約の行に出る (追っかけはそちらから)
   */
  function watchLink(rec: Rec): string | null {
    return hasFile(rec) ? resolve(`watch/${rec.id}`) : null;
  }

  /**
   * **まだ観ていない** (一覧の点)。観終えた時刻 (`watched_at`) が無く、続きの位置も無いもの。
   * 途中まで観たものは進捗バーのほうで分かるので点は付けない。観られないものにも付けない
   */
  function unwatched(rec: Rec): boolean {
    return (
      rec.watched_at === null &&
      rec.resume_ms === null &&
      watchLink(rec) !== null
    );
  }

  /** 録画・番組からルールを作る入口。検索の画面の「ルールとして保存」へ直接行く (`search/+page.server.ts` の `?from=`) */
  function ruleFrom(kind: "recording" | "program", id: number): string {
    return resolve(`search?${new URLSearchParams({ from: `${kind}:${id}` })}`);
  }

  /**
   * 録画の詳細。
   *
   * 失敗の理由は**ここでしか出さない** (一覧の行の高さを揃えるため)。
   * 理由は 3 種類あって、それぞれ別物なので見出しを付けて分けて渡す
   */
  function openRecording(rec: Rec): void {
    const notes: DetailNote[] = [];
    // error 列に入るのは**録画そのものの失敗だけ** (消しても残る)。削除の理由は deleted_reason、エンコードの理由は encode_error。
    // 失敗してから消した録画は両方出す
    if (rec.error) {
      notes.push({ title: "録画に失敗しました", text: rec.error });
    }
    if (rec.deleted_at !== null && rec.deleted_reason) {
      notes.push({ title: "削除された理由", text: rec.deleted_reason });
    }
    if (rec.encode_error) {
      notes.push({ title: "エンコードに失敗しました", text: rec.encode_error });
    }
    const loss = videoLossNote(rec.video_loss);
    // 一覧と同じく、消した録画には出さない
    if (loss !== null && rec.deleted_at === null) {
      notes.push({
        tone: "warning",
        title: loss.label,
        text: `${loss.detail}の映像が残っています。元の TS に映像が無かった所は、エンコードしたものにもありません`,
      });
    }
    openDetail(rec.program_id, rec, notes, rec.cm_note);
    detailRec = rec;
  }

  /** 詳細に出すドロップ (`dropSummary`)。時刻は番組の始めからで、観られる録画なら、押すとその少し手前から観る (`?drop=`) */
  function dropsOf(rec: Rec) {
    const note = dropSummary(rec);
    if (note === null) return null;
    const watch = watchLink(rec);
    return {
      label: note.label,
      places: note.places.map((at) => {
        const seconds = (at - rec.start_at) / 1000;
        return {
          time: clockText(seconds),
          href:
            watch === null ? undefined : `${watch}?drop=${seconds.toFixed(1)}`,
        };
      }),
    };
  }

  /**
   * 録り逃しの詳細。**失敗した録画と同じ形**で、開いたときに理由を出す。
   * チューナー不足で落とされたものは予約が理由を持っている (conflict_reason)
   */
  function openMissed(res: Missed): void {
    const text =
      res.conflict_reason ??
      "denpa が止まっていたなどの理由で、録画を始められないまま放送が終わりました";
    openDetail(res.program_id, res, [{ title: "録り逃しました", text }]);
  }

  /*
   * ---- 1 本の時間軸 (`#lib/timeline.ts`) ----
   *
   * 予約・録画・録り逃しを 1 つの一覧に並べる。上が録れたものと録画中、「いま」の行、
   * 下がこれからの予約 (下へ行くほど時間が進む)。行の形 (`Item`) は部品と分け合う (`#lib/components/home/context.ts`)
   */

  /**
   * 予約をどの側に置くか。録画中は「いま」の行のすぐ上、放送が終わっていないものは「いま」の行の下 (これからの予約)。
   * 「完了した予約も表示」で出る終わった予約 (完了・失敗・取り消し) は録れたものの側
   */
  function zoneOf(res: Res, now: number): Zone {
    if (res.state === "recording") return "now";
    return res.end_at > now ? "future" : "past";
  }

  /** 描いた時刻 (`HomeContext.clock`)。読み直すたびに取り直す。並べ方はこれで決め、分ごとには並べ直さない */
  const clock = $derived.by(() => {
    void data;
    return Date.now();
  });
  /** 分ごとに進むいまの時刻 (`HomeContext.now`)。「いま」の時刻・あと何分か・進み具合のバーと、取り消せるか (`cancelable`) が使う */
  const minute = minuteClock();

  /** 終わった予約と、それで録れた録画を 1 本に (`mergeRecorded`)。録画の行が代わりに立つ */
  const merged = $derived(
    mergeRecorded(data.reservations, data.recordings, clock),
  );

  const items = $derived<Item[]>([
    ...merged.reservations.map((res): Item => ({
      kind: "res",
      key: `res-${res.id}`,
      at: res.start_at,
      zone: zoneOf(res, clock),
      group: res.group_key,
      groupName: res.group_name,
      res,
    })),
    ...data.recordings.map((rec): Item => ({
      kind: "rec",
      key: `rec-${rec.id}`,
      at: rec.start_at,
      zone: "past",
      group: rec.group_key,
      groupName: rec.group_name,
      // 予約にしか無かった副題は予約の名前で (`mergeRecorded` の `names`)
      rec: merged.names.has(rec.id)
        ? { ...rec, name: merged.names.get(rec.id) ?? rec.name }
        : rec,
    })),
    ...data.missed.map((res): Item => ({
      kind: "missed",
      key: `missed-${res.id}`,
      at: res.start_at,
      zone: "past",
      group: res.group_key,
      groupName: res.group_name,
      res,
    })),
  ]);

  /**
   * **観終えていない録画** (未視聴の点か、続きのバーが出ているもの)。「未視聴」の絞り込みと、
   * 開いたときに映す録画 (`catchUp`) に使う。観られないもの (消したものも) は入れない (`watchLink`)
   */
  function unfinished(item: Item): boolean {
    return (
      item.kind === "rec" &&
      item.rec.watched_at === null &&
      watchLink(item.rec) !== null
    );
  }

  function traitsOf(item: Item): Traits {
    return {
      unfinished: unfinished(item),
      failed:
        item.kind === "rec" &&
        (item.rec.state === "failed" || (item.rec.encode_error ?? "") !== ""),
      missed: item.kind === "missed",
      // 録れない予約と、それとチューナーを取り合っている予約・録画中の予約 (`+page.server.ts` の `contends`)
      conflict:
        item.kind === "res" &&
        (item.res.state === "conflict" || item.res.contends),
      cmlogo:
        item.kind === "rec" &&
        item.rec.deleted_at === null &&
        logoUnusable(item.rec.cm_note),
    };
  }

  /** 絞り込みのボタン (`Filter`)。その場かぎり */
  let filter = $state<Filter>("all");
  /** 件数はボタンごとに数える (押す前に、押すと何件になるかが分かる) */
  const counts = $derived(countFilters(items, traitsOf));
  const shownItems = $derived(
    items.filter((item) => passes(filter, item, traitsOf(item))),
  );
  /**
   * **新しい順で表示 (issue #1930)。** 上下を返し、上から予約 (遠い順)・「いま」・録画中・録れたもの (新しい順) に並べる。
   * まとめて表示と同じく端末ごとに cookie で覚え、**サーバが読む** (`+page.server.ts`)。逆にするのは並べる所
   * (`sections`・`timelineLines`) だけで、ここでは「いま」の行より上と下のどちらに描くかを替える
   */
  // svelte-ignore state_referenced_locally
  let reversed = $state(data.reversed);
  const parts = $derived(sections(shownItems, reversed));

  /** 「削除済みも表示」「完了した予約も表示」の行き先。入っていれば外した URL へ (ほかの指定は残す) */
  function toggleHref(name: "deleted" | "all", on: boolean): string {
    const params = new URLSearchParams();
    if (name === "all" ? !on : data.showFinished) params.set("all", "1");
    if (name === "deleted" ? !on : data.showDeleted) params.set("deleted", "1");
    const search = params.toString();
    return search === "" ? resolve("") : `${resolve("")}?${search}`;
  }
  const deletedHref = $derived(toggleHref("deleted", data.showDeleted));
  const finishedHref = $derived(toggleHref("all", data.showFinished));

  /**
   * **「まとめて表示」(issue #480)。** 端末ごとに cookie で覚え、**サーバが読む**
   * (`+page.server.ts`)。予約にも録画にも効き、同じ番組の録画と予約は 1 つの見出しになる (`#lib/grouping.ts`)
   */
  // svelte-ignore state_referenced_locally
  let grouped = $state(data.grouped);
  /**
   * 開いた番組 (まとめるキー)。1 つの番組に見出しは 1 つなので、側は付けない。
   * 予約だけの番組に録画が入って見出しが録画の側へ移っても、開いたまま
   */
  function isOpen(group: string): boolean {
    return openedGroups.has(group);
  }
  function toggleGroup(group: string): void {
    if (openedGroups.has(group)) openedGroups.delete(group);
    else openedGroups.add(group);
  }
  /** 端末に覚える (サーバが読む。`cookie.writeCookie`) */
  function remember(name: string, on: boolean): void {
    writeCookie(name, on ? "1" : "0", resolve(""));
  }
  function setGrouped(on: boolean): void {
    grouped = on;
    pastPage.reset();
    fillSoon();
    remember(GROUPED_COOKIE, on);
  }

  const lines = $derived(
    timelineLines(parts, { now: clock, grouped, reversed, isOpen }),
  );
  /** 開いた瞬間に作る行数 (「いま」の行の上と下それぞれ)。1 画面に収まるくらい。残りは表示したあとで足す (`fillSoon`) */
  const FIRST_ROWS = 15;
  /** 映したい行の上に余分に作る行数 (見出しの貼り付きと、上に少し送ったときのため) */
  const FIRST_MARGIN = 4;
  /*
   * **録れたものは少しずつ描く** (`#lib/paging.svelte.js`)。300 件を一度に描くと、
   * 開いた直後に一瞬止まって見えた。描くのは「いま」の行の側 (新しいほう) から `pastPage.shown` 行で、
   * 古いほうは一覧の端 (ふだんは先頭、新しい順のときは末尾) に近づいたら足す。上へ足しても読んでいる所は動かさない (`holdPlace`)。
   * 録画中は全部描く
   */
  const pastPage = new Paged(() => lines.past, 60, FIRST_ROWS);
  /**
   * 予約を「いま」の行の側から何行描くか。**開いた瞬間は「いま」の行に近い数行だけ**で、残りは表示したあとで足す (`fillSoon`)。
   * 予約が多いと、画面の外の行まで作るぶん開くのが一コマ重くなっていた
   */
  let futureShown = $state(FIRST_ROWS);
  /*
   * 「いま」の行より上の側 (ふだんは録れたもの、新しい順のときは予約) は末尾から描き、見出しの途中から描かないよう見出しまで戻す
   * (`pageStart`)。下の側は先頭から描き、開いた番組の途中で切らない (`pageEnd`)
   */
  const futureRows = $derived(
    reversed
      ? lines.future.slice(pageStart(lines.future, futureShown))
      : lines.future.slice(0, pageEnd(lines.future, futureShown)),
  );
  /** 描いている録れたものの範囲 (`lines.past` の [pastFrom, pastTo)) */
  const pastFrom = $derived(
    reversed ? 0 : pageStart(lines.past, pastPage.shown),
  );
  const pastTo = $derived(
    reversed ? pageEnd(lines.past, pastPage.shown) : lines.past.length,
  );
  const pastRows = $derived(lines.past.slice(pastFrom, pastTo));
  /** 録れたものを描き切ったか (300 件の頭打ちの案内を出す) */
  const pastDone = $derived(pastFrom === 0 && pastTo === lines.past.length);
  /** 描く行を見出しごとに包む (`blocks`)。今日の包みは「いま」の行と今日の予約 (新しい順のときは今日の録画) まで抱える */
  const shownBlocks = $derived(
    blocks(
      reversed
        ? [...futureRows, ...lines.now, ...pastRows]
        : [...pastRows, ...lines.now, ...futureRows],
    ),
  );
  /**
   * 「いま」の行の側から数えて、その行まで描く (開いたとき・絞り込みや向きを替えたときに映したい行)。**切り上げない。**
   * 映す行のまわりに何行か余分に作るだけで、残りは表示したあとで足す (`fillSoon`)。
   * 新しい順のときは、行の下にも 1 回に足すぶん (`step`) を作る (見ていた行を同じ高さに戻せるように)
   */
  function showPastUpTo(key: string): void {
    const index = lineIndex(lines.past, key);
    if (index < 0) return;
    if (reversed) {
      if (index >= pastTo) pastPage.showAtLeast(index + 1 + pastPage.step);
    } else if (index < pastFrom)
      pastPage.showAtLeast(lines.past.length - index + FIRST_MARGIN);
  }

  /**
   * 開いた瞬間に作らなかった行を足す。**表示した次のコマで**。開くのを一コマで済ませ、画面の外の行は後から作る。
   * 上に足すぶん読んでいる所は動かさない (`holdPlace`)
   */
  let filling = 0;
  // 画面を離れたら取り消す (下の、先頭に貼り付いている日を読み直す `pinFrame` も)。onDestroy はサーバで描くときにも呼ばれる (そこに cancelAnimationFrame は無い) ので、effect の後片付けで
  $effect(() => () => {
    cancelAnimationFrame(filling);
    cancelAnimationFrame(pinFrame);
  });
  function fillSoon(): void {
    if (filling !== 0) return;
    filling = requestAnimationFrame(() => {
      filling = 0;
      if (listBox === undefined) return;
      const restore = holdPlace(listBox);
      pastPage.fill();
      futureShown = Number.POSITIVE_INFINITY;
      void tick().then(restore);
    });
  }

  /**
   * まだ描いていない**録れたものの本数** (「残り N 件」)。閉じた見出し 1 つに何本も入っているので、
   * 描く行の数では数えない。録画の見出しに入っている予約 (まとめて表示) も数えない
   */
  const pastRest = $derived.by(() => {
    let shown = 0;
    for (const line of pastRows) {
      if (line.kind === "row" && line.item.zone !== "future") shown += 1;
      else if (line.kind === "head" && !line.open) shown += line.group.past;
    }
    return Math.max(0, parts.past.length - shown);
  });

  const encoding = $derived(
    data.recordings
      .filter((rec) => rec.job_id !== null && rec.deleted_at === null)
      .sort(
        (a, b) =>
          Number(b.job_state === "running") - Number(a.job_state === "running"),
      ),
  );
  /** 次の録画 (「いま」の行の一言)。絞り込みに関係なく、いまより後に始まる予約 (録れない競合は除く) のうちいちばん早いもの */
  const nextRes = $derived.by(() => {
    let next: Res | null = null;
    for (const item of items) {
      if (
        item.kind !== "res" ||
        item.zone !== "future" ||
        item.res.state !== "scheduled" ||
        item.res.start_at <= clock
      )
        continue;
      if (next === null || item.res.start_at < next.start_at) next = item.res;
    }
    return next;
  });
  /** 「いま」の行に添える一言。次の録画まで (絞り込みに関係なく。録画中のあと何分かは行の 3 段目) */
  const lineStatus = $derived(nowStatus(minute.now, nextRes));
  function dayLabel(at: number): string {
    return dayName(at, clock) ?? fullDate(at);
  }

  /*
   * ---- 開いたときの位置 ----
   *
   * **観終えていない録画があれば、いちばん古いものを映す** (`catchUp`)。無ければ「いま」の行。
   * まだ描いていない所にあれば、そこまで描いてから送る。
   * **新しい順のときは探さず、「いま」の行を上の端に映す** (予約は上に外れ、「いま」の行のすぐ下に新しい録画が並ぶ。古い未視聴へ送ると、
   * 新しいものがすべて上に残り、読む向きと逆になる)。
   * 並べ替えや絞り込みのたびには動かさない (開いたときの 1 回だけ)
   */
  let listBox: HTMLElement | undefined = $state();
  let placed = false;
  async function place(): Promise<void> {
    const target = reversed ? null : catchUp(parts.past, unfinished);
    if (target !== null && !returned) showPastUpTo(target.key);
    await tick();
    if (listBox === undefined) return;
    const list = listBox;
    if (!returned) placeTimeline(list, target?.key ?? null, reversed);
    // 字 (放送の字は後から届く) とポスターで行の高さが変わると、映した行がずれ、見出しの下で行が半分に切れる。
    // 届いてから、映した行 (無ければ「いま」の行) を元の高さに戻して合わせ直す。その間に自分で動かしていたら触らない (動かした所を奪わない)
    const before = window.scrollY;
    const restore = holdPlace(list, target?.key ?? null);
    await document.fonts.ready;
    requestAnimationFrame(() => {
      if (!returned && Math.abs(window.scrollY - before) < 1) {
        restore();
        alignTop(list);
      }
      ready = true;
      fillSoon();
    });
  }

  /*
   * **戻ってきたら、離れる前に見ていた行を同じ高さに映す** (`#lib/keep-place.ts`)。履歴で戻ったとき・読み込み直したときと、
   * 観る画面の「一覧へ戻る」で戻ってきたとき。開き直したとき (タブ・リンク) は上の開いたときの位置のまま。
   * 覚えるのは見えている所のいちばん上の行と絞り込み (どちらもその場かぎりで、URL に無い)。
   * 一覧は開いた瞬間に一部しか描かないので、ウィンドウのスクロール量だけでは戻せない (SvelteKit が戻す位置まで行が無く、先頭へ寄っていた)。
   * 行まで描いてから送り、字とポスターが届いたら合わせ直す (`place` と同じ。その間に自分で動かしていたら触らない)。
   * 開いたときの位置合わせ (`place`) は、これが来たらやめる
   */
  let returned = false;
  /**
   * 送るたびに読み直す、見えている所のいちばん上の行 (`trackPinned`)。**離れるときにはもう測れないことがある。**
   * 番組表へ移る途中は前の画面を隠す (`Shell.svelte` の `GuidePending`) ので、そのときは行の位置がどれも 0 になる
   */
  let seenRow: ReturnType<typeof topRow> = null;
  keepPlace<{ anchor: ReturnType<typeof topRow>; filter: Filter }>("home", {
    capture: () =>
      listBox === undefined
        ? null
        : { anchor: topRow(listBox) ?? seenRow, filter },
    restore: (kept) => void putBack(kept.anchor, kept.filter),
  });
  async function putBack(
    anchor: ReturnType<typeof topRow>,
    shown: Filter,
  ): Promise<void> {
    returned = true;
    filter = shown;
    if (anchor !== null) {
      showPastUpTo(anchor.key);
      // 予約も開いた瞬間は近いぶんしか描かない
      if (lineIndex(lines.future, anchor.key) >= 0)
        futureShown = Number.POSITIVE_INFINITY;
    }
    await tick();
    if (listBox === undefined) return;
    const list = listBox;
    restoreRow(list, anchor, reversed);
    const before = window.scrollY;
    await document.fonts.ready;
    requestAnimationFrame(() => {
      if (Math.abs(window.scrollY - before) < 1)
        restoreRow(list, anchor, reversed);
      fillSoon();
    });
  }

  /**
   * **絞り込みや並びの向きを替えても、見ていた行をその場に残す。** 替える前に見えている所のいちばん上の行を覚え、
   * 替えたあともその行があれば同じ高さに戻す (無くなっていれば「いま」)。
   * 絞り込みは画面の中だけで替える (URL も読み込みも動かさない)。広い画面はページの位置合わせを自分でする
   * (`overflow-anchor: none`) ので、何もしないと「すべて」に戻したとき先頭まで飛んでいた
   */
  let filtering: Promise<void> = Promise.resolve();
  /** 続けて押されたら順に替える (前の位置合わせが済んでから、次の「見ていた行」を覚える) */
  function setFilter(next: Filter): Promise<void> {
    filtering = filtering.then(() =>
      next === filter ? undefined : keepRow(() => (filter = next)),
    );
    return filtering;
  }
  function setReversed(on: boolean): Promise<void> {
    remember(REVERSED_COOKIE, on);
    filtering = filtering.then(() =>
      on === reversed ? undefined : keepRow(() => (reversed = on)),
    );
    return filtering;
  }
  /** 見えている所のいちばん上の行を覚えてから `change` で替え、その行を同じ高さに戻す */
  async function keepRow(change: () => void): Promise<void> {
    const anchor = listBox === undefined ? null : topRow(listBox);
    change();
    pastPage.reset();
    // 予約の行は戻さない (深く送っているときに、見ていた行が一度消えて位置が飛ぶ)
    if (anchor !== null) showPastUpTo(anchor.key);
    await tick();
    if (listBox !== undefined) restoreRow(listBox, anchor, reversed);
    fillSoon();
  }

  /**
   * 古い録画を足す (一覧の端の「残り N 件」が見えたとき。ふだんは先頭、新しい順のときは末尾)。**開いたときの位置に送り終えるまでは足さない。**
   * 送っている途中に足すと、送った先がずれる。待っている間も印が見えたかは確かめ続けるので、送り終えたら足す (`sentinel`)
   */
  let ready = false;
  let revealing = false;
  async function revealOlder(): Promise<void> {
    if (!ready || revealing || listBox === undefined) return;
    revealing = true;
    const restore = holdPlace(listBox);
    pastPage.reveal();
    await tick();
    restore();
    revealing = false;
  }
  $effect(() => {
    if (listBox === undefined || placed) return;
    placed = true;
    untrack(() => void place());
  });

  /*
   * ---- サイドバーのカレンダー (`HomeCalendar`・`#lib/calendar.ts`) ----
   *
   * 押せる日は**一覧に出ている行** (絞り込みの後) で決める。先頭に貼り付いている日 (`pinned`) は送るたびに読み直し、
   * カレンダーで下線を引く。日を押したらその日の見出しへ送る
   */
  const today = $derived(dayStart(clock));
  const dayMarks = $derived(markDays(shownItems, today));
  let pinned = $state<number | null>(null);
  let pinFrame = 0;
  /** 先頭に貼り付いている日を読み直す。送っている間は 1 コマに 1 回だけ */
  function trackPinned(): void {
    if (pinFrame !== 0) return;
    pinFrame = requestAnimationFrame(() => {
      pinFrame = 0;
      if (listBox === undefined) return;
      pinned = topDay(listBox);
      seenRow = topRow(listBox) ?? seenRow;
    });
  }
  // 描く行が替わったとき (足した・絞った・読み直した) も読み直す
  $effect(() => {
    void shownBlocks;
    if (listBox !== undefined) untrack(trackPinned);
  });

  /**
   * その日の見出しを先頭に送る。**まだ描いていない古い日なら、そこまで描いてから** (`showPastUpTo` と同じ数え方)。
   * 上へ足すときは、足す間は読んでいる所を動かさず (`holdPlace`)、描き終えてから送る。足したぶん飛んでから送り直す、
   * という 2 段の動きを見せない。新しい順のときは見出しの下にも 1 回に足すぶんを描く (見出しを先頭まで送れるように)
   */
  async function pickDay(day: number): Promise<void> {
    if (listBox === undefined) return;
    const index = lines.past.findIndex(
      (line) => line.kind === "day" && line.at === day,
    );
    const hidden = reversed ? index >= pastTo : index < pastFrom;
    if (index >= 0 && hidden) {
      const restore = holdPlace(listBox);
      pastPage.showUpTo(
        reversed ? index + 1 + pastPage.step : lines.past.length - index,
      );
      await tick();
      restore();
    }
    showDay(listBox, day);
  }
  const calendar = $derived({
    marks: dayMarks,
    today,
    pinned,
    onpick: (day: number) => void pickDay(day),
  });
  const controls = $derived<HomeControls>({
    filter,
    setFilter,
    counts,
    grouped,
    setGrouped,
    reversed,
    setReversed,
    finishedHref,
    deletedHref,
    showFinished: data.showFinished,
    showDeleted: data.showDeleted,
    capacity: data.capacity,
    storage: data.storage,
    encoding,
  });

  setHome({
    get grouped() {
      return grouped;
    },
    get clock() {
      return clock;
    },
    get now() {
      return minute.now;
    },
    get nowStatus() {
      return lineStatus;
    },
    get firstLiveKey() {
      // バー (と時刻) を出せる最初の行。長さの分からない予約はバーが無いので飛ばす (無ければ「いま」の行を見せる)
      return (
        parts.now.find(
          (item) => item.kind === "res" && item.res.end_at > item.res.start_at,
        )?.key ?? null
      );
    },
    get storageDown() {
      return data.storage !== null;
    },
    deleting,
    cancelable,
    watchLink,
    unwatched,
    ruleFrom,
    openReservation,
    openRecording,
    openMissed,
    toggleGroup,
    dayLabel,
  });
</script>

<!-- 「削除を確定」は、ほかの所を押したら元に戻す (`stand`)。スクロールしたら、先頭に貼り付いている日 (カレンダーの印) を読み直す (`trackPinned`) -->
<svelte:window onclick={deleting.stand} onscroll={trackPinned} />

<!--
  「その他…」の中の、送るだけの項目。**閉じるのは送り終わってから**。先に閉じると、
  断られたときの通知 (Toasts) が出る前に画面が変わってしまう
-->
{#snippet menuSubmit(
  action: string,
  label: string,
  testid: string,
  fields: Record<string, string | number>,
)}
  <form
    method="POST"
    {action}
    class="menu-form"
    {@attach fromAction(submitting, () => () => {
      const close = closer();
      return async (options) => {
        await options.update();
        close();
      };
    })}
  >
    {#each Object.entries(fields) as [name, value] (name)}
      <input type="hidden" {name} {value} />
    {/each}
    <button
      type="submit"
      role="menuitem"
      class="menu-item"
      data-keep-open
      data-testid={testid}>{label}</button
    >
  </form>
{/snippet}

<div class="board">
  <Toasts {notices} source={form} ondismiss={dropNote} />

  <TimelineBar {...controls} />

  <div class="t-main with-side">
    <section
      class="t-list"
      bind:this={listBox}
      aria-label="予約と録画"
      data-testid="timeline"
    >
      <!--
        **300 件で頭打ちなことを画面に出す。** 出さないと、300 件を超えた古いものが一覧から外れ、「消えた」ように見える。
        上限に当たっていたら、いちばん古い録画の隣 (一覧の端。新しい順のときは末尾) に検索へ誘う一行を出す (`+page.server.ts` の `.limit(300)`)。
        描き切っていなければ、代わりに残りの件数を出し、近づいたら古いほうを足す (`sentinel`・`revealOlder`)。残りが無くなれば消える
      -->
      {#snippet older()}
        {#if data.recordings.length >= 300 && pastDone}
          <div class="row-empty muted small">
            新しい順に 300 件まで表示しています。古いものは検索で探してください
          </div>
        {/if}
        {#if !pastDone}
          <div
            class="row-empty muted small num"
            {@attach fromAction(sentinel, () => () => void revealOlder())}
            data-testid="recording-more"
          >
            残り {pastRest} 件
          </div>
        {/if}
      {/snippet}
      {#if !reversed}{@render older()}{/if}
      <!--
        見出しごとに包む。見出しは包みの中だけで貼り付くので、前の日の見出しが次の日に残らない。
        今日の包みは「いま」の行と今日の予約 (新しい順のときは今日の録画) まで抱えるので、「いま」の行をまたいでも「今日」が先頭に残る
      -->
      <div class="t-rows">
        {#each shownBlocks as block (block.key)}
          <div class="t-block" data-block={block.key}>
            {#each block.lines as entry (entry.key)}
              <TimelineEntry {entry} />
            {/each}
          </div>
        {/each}
      </div>
      {#if reversed}{@render older()}{/if}
      {#if shownItems.length === 0}
        {#if items.length === 0}
          <!-- 空のときは次に何をすればよいかまで言う -->
          <div class="empty-state glow">
            <p class="bold">予約も録画もありません</p>
            <p class="small muted">
              番組表から予約するか、ルールを作ると自動で入ります
            </p>
            <div class="actions">
              <a class="button small" href={resolve("guide")}>番組表を開く</a>
              <a class="button secondary outline small" href={resolve("search")}
                >ルールを作る</a
              >
            </div>
          </div>
        {:else}
          <div class="empty-state">
            <p class="bold">当てはまるものはありません</p>
          </div>
        {/if}
      {/if}
      <!-- 絞った結果の件数は一覧の末尾に -->
      {#if filter !== "all"}
        <div class="row-empty muted small num" data-testid="timeline-matched">
          {items.length} 件中 {shownItems.length} 件
        </div>
      {/if}
    </section>

    <HomeAside {...controls} {calendar} />
  </div>
</div>

{#if detail.current}
  <ProgramDetail
    program={detail.current}
    notes={detailNotes}
    cmNote={detailCmNote}
    onclose={() => detail.close()}
    fps={detailRec?.fps ?? null}
    drops={detailRec === null ? null : dropsOf(detailRec)}
    status={detailRes !== null ? reservationState : undefined}
    actions={detailRec !== null
      ? recordingActions
      : detailRes !== null
        ? reservationActions
        : undefined}
  />
{/if}

<!-- 予約の状態。番組表・検索の詳細と同じ (`ProgramState`) -->
{#snippet reservationState()}
  {#if detailRes !== null}
    <ProgramState
      state={detailRes.state}
      ended={detailRes.end_at <= minute.now}
    />
  {/if}
{/snippet}

<!--
  予約の詳細から取り消す。**行の「取消」と同じアクション** (`?/cancel`) なので、
  ルールが立てた予約も、あとでルールを保存し直すまで作り直されない (戻すのは行の「戻す」から。後勝ちは `rules.applyRules`)。
  中身を確かめてから、閉じずに取り消せるように。**取り消せたら閉じる**。番組表の詳細と同じ。
  取り消した行は一覧から消える (完了した予約も出しているときは「戻す」に変わる)。
  並べるものとその順は番組表・検索の詳細と同じ (`ProgramActions`)。視聴と再生は行から押す (行の「追っかけ」・観る画面) ので出さない
-->
{#snippet reservationActions()}
  {#if detailRes !== null}
    <ProgramActions
      program={{
        id: detailRes.program_id,
        service_id: detailRes.service_id,
        start_at: detailRes.start_at,
        end_at: detailRes.end_at,
        reservation_state: detailRes.state,
        copy_never: false,
      }}
      cancel={{ id: detailRes.id }}
      watchable={false}
      clock={minute.now}
      onsubmit={() => {
        const close = closer();
        return async ({ result, update }) => {
          await update();
          if (result.type === "success") close();
        };
      }}
    />
  {/if}
{/snippet}

<!--
  その 1 本に対する操作。**一覧の行ではなくここに置く** (行に並べていた頃は狭い画面で枠から流れ出した)。
  行に残すのは入口 (詳細) と削除だけ
-->
{#snippet recordingActions()}
  {#if detailRec !== null}
    {const rec = $derived(detailRec)}
    {#if hasFile(rec)}
      <!--
        **並べるのはよく使うボタンだけ**。端末に保存・ルールを作る。
        条件が揃うと 10 個のボタンが同じ見た目で並び、狭い画面では文字の
        途中で折り返していた。めったに押さないもの (視聴済みの付け外し・
        再エンコード) は「その他…」にたたむ。
      -->
      {#if offline.usable && rec.library_path?.endsWith(".mkv") === true}
        <!--
          **端末に保存 (オフライン視聴)。** 保存するのはエンコードしたもの
          (docs/offline.md)。元の TS しか無い録画 (エンコードしない予約で
          保存先に置いた .m2ts も) はブラウザで再生できないので出さない。
          保存済みなら「端末から削除」に変わる。
          こちらはサーバの録画に触らない (行の削除ボタンとは別)
        -->
        {const held = $derived(offline.entries[rec.id])}
        {#if held === undefined || held.state === "failed"}
          <button
            type="button"
            class="secondary outline"
            onclick={() => saveToDevice(rec)}
          >
            {held?.state === "failed" ? "保存を再試行" : "端末に保存"}
          </button>
        {/if}
        {#if held !== undefined}
          <button
            type="button"
            class="secondary outline"
            onclick={async () => {
              const close = closer();
              await removeLocal(rec.id);
              close();
            }}
          >
            {held.state === "downloading"
              ? "保存を中断"
              : held.state === "failed"
                ? "失敗した保存データを削除"
                : "端末から削除"}
          </button>
        {/if}
      {/if}
    {/if}
    <!--
      **ルールを作る。** 検索の画面の「ルールとして保存」へ、シリーズ名を入れた下書きを
      持って行く (保存はあちらで確かめてから)。既にこの番組を録っているルールが
      あれば、あちらがそのルールを案内する
    -->
    <a
      class="button secondary outline"
      href={ruleFrom("recording", rec.id)}
      data-testid="detail-rule"
    >
      ルールを作る
    </a>
    {#if (data.clipCounts[rec.id] ?? 0) > 0}
      <!-- この録画で撮った切り抜き。録画で絞った切り抜きの画面へ -->
      <a
        class="button secondary outline"
        href={resolve(`clips?recording=${rec.id}`)}
        data-testid="detail-clips"
      >
        この録画の切り抜き <span class="num">({data.clipCounts[rec.id]})</span>
      </a>
    {/if}
    {#if hasFile(rec)}
      <!--
        **めったに押さないものの置き場。** 上に開く (フッターは画面の下端にある)。中身は上から
        視聴済みの付け外し、直すもの (再エンコード・CM 検出) の順。
        閉じている間も中身は DOM に置く (どの項目が出るかを e2e が開かずに数えている)
      -->
      <Menu side="top" align="end" class="more-menu" testid="detail-more-menu">
        {#snippet trigger(props)}
          <button
            {...props}
            type="button"
            class="secondary outline"
            data-testid="detail-more">その他…</button
          >
        {/snippet}
        <!--
          **未視聴の印を付け外しする** (`?/watched`)。末尾まで観れば自動で外れる
          ので、押すのは観直したいときか、よそで観たときくらい。どちらも続きの位置は消す
          (残すと進捗バーが残って、押した結果が一覧に出ない)。
          詳細は開いたときの行を持っているので、送ったら閉じる (`menuSubmit`)
        -->
        {@render menuSubmit(
          "?/watched",
          rec.watched_at === null ? "視聴済みにする" : "未視聴に戻す",
          "watched-button",
          { id: rec.id, watched: rec.watched_at === null ? "1" : "0" },
        )}
        {#if rec.job_id === null && reencodeState(rec).state !== "hidden"}
          {const reencode = $derived(reencodeState(rec))}
          <!--
            再エンコードの元になるのは元の TS。エンコード済みを元にしても
            画質は戻らないので、行に元の TS があるときだけ出す。ファイルが見つからなければ
            (手で消した・置き場が外れている) 理由を出して押せない
          -->
          {#if reencode.state === "disabled"}
            <div
              role="menuitem"
              class="menu-item"
              aria-disabled="true"
              data-disabled
              tabindex="-1"
              data-testid="reencode-button"
            >
              再エンコード
            </div>
            <div class="menu-note muted small" data-testid="reencode-note">
              {reencode.reason}
            </div>
          {:else}
            {@render menuSubmit(
              "?/reencode",
              "再エンコード",
              "reencode-button",
              { id: rec.id },
            )}
          {/if}
        {/if}
        {#if rec.job_id === null && cmRedo(rec).state !== "hidden"}
          {const redo = $derived(cmRedo(rec))}
          <!--
            **CM 検出だけやり直す** (再エンコードしない。encoder.runCmJob)。元の TS があれば元の TS から、
            無ければエンコードしたものから読み、チャプターを書き直す。CM を切ってエンコードしたものは戻せないので、
            元の TS があれば押したときに再エンコードを促し (サーバが断る)、無ければ理由を出して押せない。
            閉じるのは送り終わってから (再エンコードと同じ)
          -->
          {#if redo.state === "disabled"}
            <div
              role="menuitem"
              class="menu-item"
              aria-disabled="true"
              data-disabled
              tabindex="-1"
              data-testid="cm-redo-button"
            >
              CM の再検出
            </div>
            <div class="menu-note muted small">{redo.reason}</div>
          {:else}
            {@render menuSubmit(
              "?/redetectCm",
              "CM の再検出",
              "cm-redo-button",
              { id: rec.id },
            )}
          {/if}
        {/if}
      </Menu>
    {/if}
    {const watch = $derived(watchLink(rec))}
    {#if watch !== null}
      <!-- **主のボタンは再生だけ** (並びのいちばん右。狭い画面では下の段の右端) -->
      <a class="button" href={watch} data-testid="detail-play">再生</a>
    {/if}
  {/if}
{/snippet}

<style>
  /*
   * 一覧・行・操作の 1 行の見た目は部品と分け合うので `#lib/components/home/home.css` (`.board` の下だけに効く)。
   * ここに残すのは、一覧の外 (番組の詳細) に出るものだけ。送るだけの項目を包むフォーム (`.menu-form`) は `app.css`
   */
  /* 「その他…」の中身 (枠は `Menu` の中なので :global)。項目は左寄せで縦に積む (`app.css` の `.menu`) */
  :global(.more-menu) {
    width: 16rem;
    max-width: calc(100vw - 2rem);
  }
</style>
