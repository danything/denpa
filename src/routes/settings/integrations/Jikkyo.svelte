<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { onMount } from "svelte";

  import { arming } from "#lib/arming.svelte.js";
  import { autosave, SaveState } from "#lib/autosave.svelte.js";
  import ArmedDelete from "#lib/components/ArmedDelete.svelte";
  import Lead from "#lib/components/Lead.svelte";
  import SaveNote from "#lib/components/SaveNote.svelte";
  import { dateTime } from "#lib/format.js";
  import { NG_LENGTH, NG_MAX } from "#lib/jikkyo/ng.js";
  import { homeHost } from "#lib/niconico.js";

  import type { PageData } from "./$types";
  import { fromAction } from "svelte/attachments";

  let { data }: { data: PageData } = $props();
  const save = new SaveState();
  /** 連携を始めるリンク (サーバが hub へ送る。`niconico/link`) */
  const linkHref = resolve("settings/integrations/niconico/link");

  /** 連携を始められなかったとき (リンクの移動なので、理由は URL に載って戻ってくる) */
  const linkError = $derived(page.url.searchParams.get("niconico_error"));
  /**
   * 名前で開いている (`tv.example.com` など) か。hub はそこへ結果を返さないので、LAN のアドレスで開き直すよう案内する。
   * 止めはしない (hub を置く人が名前を足していれば通る)。サーバで描くときは分からないので、開いてから見る
   */
  let named = $state(false);
  onMount(() => {
    named = !homeHost(location.hostname);
  });
  /**
   * 連携の解除は 2 回押させる (削除と同じ `arming`)。解除すると手元のトークンを消すので、戻すにはニコニコでもう一度許可する。
   * 押す場所は 1 つなので、`armKey` は 0 で足りる
   */
  const unlinking = arming('[data-testid^="niconico-unlink"]');
</script>

<svelte:window onclick={unlinking.stand} />

<!--
  **実況のコメント (世帯の設定。既定はオフ)。** オンにすると、端末の ⚙ に「実況」の行が出る
  (端末ごとのオン・オフはそちら)。コメントは denpa のサーバが denpa-hub から受けて端末に渡す (端末は外へ繋がない)。
  書き込みは denpa-hub へ。ニコニコと連携していれば、denpa のサーバが公式のニコニコ実況へ書き込みを送り、denpa-hub にも保存する。公式のコメントは、連携していなくてもサーバが受けて渡す。
  録り終えた録画のコメントは、hub から取ったものだけをサーバが保存する (`server/jikkyo-save.ts`)。
  相手に何が見えるかと、書き込んだものが公開されて消せないことは説明の冒頭に出す (隠さない。docs/architecture.md)
-->
<div class="sections readable">
  <section class="section">
    <div class="section-head">
      <h2>実況</h2>
      <SaveNote status={save} />
    </div>
    <form
      method="POST"
      action="?/saveJikkyo"
      {@attach fromAction(autosave, () => save)}
      class="fields setting-rows"
    >
      <div class="check-item">
        <label class="check-row">
          <input
            type="checkbox"
            role="switch"
            name="jikkyo"
            checked={data.jikkyo}
            data-testid="jikkyo-setting"
          />
          <span>ニコニコ実況のコメントを流せるようにする</span>
        </label>
        <Lead class="indent">
          オンにすると、denpa のサーバが Doa の denpa-hub
          とニコニコからコメントを受けます。<strong
            >hub とニコニコには、どの局をいつ観ているかが届きます</strong
          >。ライブでは実況に書き込めます。<strong
            >書いたものは公開され、消せません</strong
          >
          {#snippet more()}
            <p>
              ライブと録画に、ニコニコ実況のコメントを流せるようにします。流すかどうかは、端末ごとに再生の設定
              (⚙) の「実況」で決めます。
            </p>
            <p>
              コメントは、denpa のサーバが denpa-hub (Doa が動かすサーバ)
              から受けて端末に渡します。hub が NX-Jikkyo (tsukumijima
              さんが運営する非公式のサービス) とニコニコ実況 過去ログ API
              から受けた NX-Jikkyo の利用者のコメントと、hub
              に書かれたものです。端末は外のサービスに繋ぎません。
            </p>
            <p>
              hub には、denpa のサーバの IP
              と、どの局をいつ観ているか・どの時間の過去ログを取ったかが届きます
              (hub は保存せず、記録にも書きません)。NX-Jikkyo と過去ログ API
              に見えるのは hub の IP
              だけです。録画の一覧やログインの情報は出ません。
            </p>
            <p>
              録り終えた録画のコメントのうち hub から取ったものは、denpa
              のサーバが録画ごとに保存します。そのため、録画を観なくても、録画の時間の過去ログを
              hub から取ります。
            </p>
            <p>
              公式のニコニコ実況のコメントは、denpa
              のサーバがニコニコから直接受けて流します。録画では、その日の 4:00
              からのぶんだけを開いたときに読み、保存はしません。下の「ニコニコのアカウント」で連携していればそのアカウントで、していなければログインせずに受けます。ニコニコには、家の
              IP と、どの局をいつ観ているかが届きます。
            </p>
            <p>
              ライブの局一覧にある「実況」タブ (勢いの順) だけは、denpa
              のサーバが NX-Jikkyo から勢いを読んで渡します (端末の IP
              は見えません)。
            </p>
            <p>
              書き込みは、ライブで映像の右端にある「コメントの一覧」で開く一覧の下
              (全画面では同じボタンの「実況に書く」) からします。いつも匿名
              (184) です。
            </p>
            <p>
              下の「ニコニコのアカウント」で連携していれば、denpa
              のサーバがそのアカウントで公式のニコニコ実況へ送ります。世帯の全員が同じアカウントで書きます。匿名でも、ニコニコには書いたアカウントと家の
              IP が分かります。書いたものは denpa-hub
              にも保存し、ほかの家の録画でも流します。
            </p>
            <p>
              連携していなければ、denpa-hub に書きます。hub
              は書き込みを保存してほかの家に配り、NX-Jikkyo
              にも書きます。書き込みにはログインした人
              (ログインしていなければ端末) ごとに決まった ID
              が付くので、同じ人の書き込みは hub と NX-Jikkyo
              で結び付けられます。
            </p>
          {/snippet}
        </Lead>
      </div>
      <!-- NG ワード。1 行に 1 語。欄を離れたときに保存する (打っている途中では送らない) -->
      <label class="field">
        <span class="field-label">NG ワード</span>
        <textarea
          name="jikkyoNg"
          rows="4"
          spellcheck="false"
          value={data.jikkyoNg.join("\n")}
          data-testid="jikkyo-ng"></textarea>
        <span class="hint"
          >1 行に 1
          語。含むコメントは流しません。全角・半角、英字の大小、ひらがな・カタカナの違いは区別しません
          ({NG_MAX}
          語まで・1 語 {NG_LENGTH} 文字まで)</span
        >
      </label>
    </form>
    <!--
      ニコニコのアカウントとの連携 (世帯で 1 つ。`server/niconico.ts`)。トークンは denpa のサーバだけが持つ。
      連携は denpa-hub が中継し、結果は `niconico/return` に戻る。外すと手元のトークンを消し、公式の実況への接続を切る。
      ニコニコの側の許可はニコニコのアカウント設定から取り消す (ニコニコに失効のエンドポイントが無い)
    -->
    <div class="fields niconico" data-testid="niconico">
      <span class="field-label">ニコニコのアカウント</span>
      {#if data.niconico.state === "linked"}
        <div class="niconico-row">
          <span class="small grow" data-testid="niconico-state"
            >連携中・ユーザー ID {data.niconico.userId}・{dateTime(
              data.niconico.linkedAt,
            )} から</span
          >
          <ArmedDelete
            deleting={unlinking}
            armKey={0}
            action="?/unlinkNiconico"
            class="small"
            testid="niconico-unlink"
            label="連携を解除"
            confirmLabel="連携の解除を確定"
          />
        </div>
        <span class="hint"
          >ライブの書き込みは、denpa
          のサーバがこのアカウントで公式のニコニコ実況へ送ります。いつも匿名
          (184) です</span
        >
      {:else}
        {#if data.niconico.state === "lost"}
          <div class="notice error" data-testid="niconico-state">
            連携が切れました。ニコニコで許可が取り消されたか、更新できなくなったためです。もう一度連携してください
          </div>
        {/if}
        <div class="niconico-row">
          <a
            class="button small outline"
            href={linkHref}
            data-sveltekit-reload
            data-testid="niconico-link">ニコニコと連携</a
          >
        </div>
        <span class="hint"
          >連携すると、ライブの書き込みを公式のニコニコ実況へ送り、denpa-hub
          にも保存します。世帯の全員がこのアカウントで、いつも匿名
          (184) で書きます。トークンは denpa
          のサーバだけが持ち、端末には渡しません</span
        >
        {#if named}
          <span class="hint" data-testid="niconico-named"
            >いまの名前で開いていると、連携の結果が戻ってこないことがあります。LAN
            のアドレス (http://192.168.1.20:3000 など)
            で開いてから押してください</span
          >
        {/if}
      {/if}
      {#if linkError !== null}
        <div class="notice error" data-testid="niconico-error">
          {linkError}
        </div>
      {/if}
    </div>
  </section>
</div>

<style>
  .niconico {
    margin-top: var(--dp-space-3);
  }
  .niconico-row {
    display: flex;
    align-items: center;
    gap: var(--dp-space-3);
  }
</style>
