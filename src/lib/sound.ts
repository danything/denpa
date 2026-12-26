/**
 * **Web Audio で鳴らす音の出口** (3 画面共通)。canvas に描く経路 (`raw/engine.ts`) と、`<video>` の音を通す
 * 経路 (`components/player/volume.svelte.ts`) が同じものを使う。破棄するときは使う側が AudioContext も閉じる。
 *
 * 出口までは「音量 → リミッタ → 出口」の 1 本の経路 (`Outlet`)。決め方は `volume.ts`
 */

import {
  LIMITER,
  limiterTrim,
  MAX_LEVEL,
  throughAudio,
  volumeGain,
} from "./volume";

/** 「再生する音」だと言っている側 (`playbackSession`) */
const playing = new Set<object>();
/** `playbackSession` の `owner` を省いたときの持ち主 */
const VIDEO = {};

/**
 * **「再生する音」だと Safari に言う** (Audio Session API。Safari にしか無い)。
 *
 * Web Audio で鳴らす音を、言わずにおくと iOS は効果音と同じに扱い、**Safari を裏へ回すと止める**。
 * 小窓で観ていても音だけ消えた (iPhone 15 Pro Max、iOS 27.2)。消音スイッチで黙らないのも `<video>` と
 * 同じになる。
 *
 * 言っている側 (`owner`) を覚えておき、**誰も言わなくなったら**既定 (`auto`) に戻す。設定はページに 1 つなので、
 * 片方が破棄したときに戻すと、もう片方の音が裏で止まる。`owner` を省けば `<video>` の音量 (`volume.svelte.ts`)
 *
 * これが言える端末 (Safari) では `<audio>` を通さない (`Outlet.route`)
 */
export function playbackSession(on: boolean, owner: object = VIDEO): void {
  if (on) playing.add(owner);
  else playing.delete(owner);
  const session = audioSession();
  if (session === undefined) return;
  try {
    session.type = playing.size > 0 ? "playback" : "auto";
  } catch {
    // 受け付けない種類。言えなくても鳴らすことはできる
  }
}

export function audioSession(): { type: string } | undefined {
  return (navigator as Navigator & { audioSession?: { type: string } })
    .audioSession;
}

/** 警報の音の高さ (Hz)。高い音と低い音を交互に鳴らす */
const ALERT_TONES = [1320, 880, 1320, 880] as const;
/** 警報の音 1 つの長さと、次の音を始めるまで (秒)。4 つで 1 秒ほど */
const ALERT_TONE = 0.2;
const ALERT_STEP = 0.25;
/** 警報の音の大きさ (リミッタの前の gain)。放送の音より目立ち、リミッタで割れない大きさ */
const ALERT_LEVEL = 0.25;
/** 鳴らし終えるのを待つのは長くてもここまで (ms)。終わりの合図 (`ended`) が来なくても切り替える */
const ALERT_WAIT_MS = 1500;

/** いま使っている出口。作った順 (新しいものが後ろ)。警報はいちばん新しく作った鳴らせる出口で鳴らす (`playAlert`) */
const live: Outlet[] = [];

/**
 * **緊急地震速報の音を、プレイヤーがもう動かしている AudioContext で鳴らす** (`Outlet.alert`)。新しく作った AudioContext は、
 * Safari などで人の操作が無いと止まったまま始まるので作らない。鳴らせる出口が無ければ (画面を一度も押していない・
 * 音量を変えられない端末の `<video>`・WebKit の MSE) 鳴らさずに false を返す。
 * 鳴らしたら、鳴らし終えるか `ALERT_WAIT_MS` たったところで true を返す
 */
export async function playAlert(hidden: boolean): Promise<boolean> {
  const outlet = live.findLast((candidate) => candidate.alertable(hidden));
  if (outlet === undefined) return false;
  try {
    await Promise.race([
      outlet.alert(),
      new Promise((done) => setTimeout(done, ALERT_WAIT_MS)),
    ]);
  } catch {
    // 鳴らせなかった。文は出ているので、そのまま切り替える
  }
  return true;
}

/**
 * 鳴らす先を切り替えるときに音量を入れ替える速さ (秒。`setTargetAtTime` の時定数。30 ms ほどで入れ替わる)。
 * 繋ぎ替えると、その瞬間に音が欠けてプツッと鳴るので、両方を繋いだまま音量だけを入れ替える
 */
const SWITCH_FADE = 0.01;

/**
 * `<audio>` が鳴り始めてから、裏に回ったときにそちらへ音量を入れ替えてよくなるまで (ms)。
 * Chromium は鳴り始めの `<audio>` の側を、約 9 秒 +10% の早回しにし、約 5 秒は −2% まで下がり過ぎてから戻した
 * (Windows の Vivaldi・v2.77.0 のトレース。再読み込みの直後。#3721)。早回しの間に入れ替えると、高い音がそのまま聞こえた。
 * −2% の間に入れ替えると低く聞こえるはず (確かめていない)。報告では 15 秒待ってから入れ替えれば変わらなかったので、15 秒にする
 */
const SETTLE_MS = 15_000;

/**
 * `<audio>` から直に戻すとき、直の音を遅らせておく秒数 (`feed`)。`<audio>` の経路は直より遅れて鳴るので、
 * そのまま戻すと差のぶん音が先へ飛ぶ。差は 47〜78 ms (平均 54〜64 ms) だった (Windows の Vivaldi・出力 44.1 kHz・v2.78.0 のトレース。
 * #3721)。その真ん中あたりに置く。外れても十数 ms で、入れ替えのフェード (`SWITCH_FADE`) に紛れる
 */
const CATCH_UP_FROM = 0.06;

/**
 * 遅らせた直の音を、遅れ 0 まで戻す長さ (ms)。その間は音がわずかに速く進む。60 ms を 20 秒で詰めると +0.3% (約 5 セント) で、
 * 聞き分けられない幅に収まる
 */
const CATCH_UP_MS = 20_000;

/** `<audio>` を通す出口。**要るまで作らない** (`Outlet.route`) */
interface Through {
  audio: HTMLAudioElement;
  destination: MediaStreamAudioDestinationNode;
  /** ストリームへ流す音量。見えている間は 0 (`feed`) */
  gain: GainNode;
}

/**
 * 音量を掛け、リミッタを通して鳴らす。**鳴らす先は 2 つ**。ページから直に (`context.destination`) か、
 * ストリームにして `<audio>` から (`route`)。
 *
 * 音を消すのは使う側 (canvas はその前の GainNode、`<video>` は `muted`)。ここは触らない
 */
export class Outlet {
  /** ここへ繋ぐ。音量 (`level`) を掛ける */
  readonly input: GainNode;
  /** 緊急地震速報の音の入力 (`alert`)。音量を掛けずにリミッタへ繋ぐ (`input` は音量 0 で gain が 0 になる) */
  private readonly alertInput: GainNode;
  /** リミッタが足す大きさを打ち消す (`limiterTrim`)。鳴らす先を分けるのはここの後ろ */
  private readonly tail: GainNode;
  /** ページから直に鳴らす音量。ストリームへ流している間は 0 (`feed`) */
  private readonly directGain: GainNode;
  /** 直に鳴らす音の遅れ。ふだんは 0。`<audio>` から戻したときだけ遅らせてから 0 へ戻す (`CATCH_UP_FROM`) */
  private readonly catchUp: DelayNode;
  /** `<audio>` を通したいか (`want`)。通しているかは `through` */
  private wanted = false;
  /** 止めているか (`hold`)。`<audio>` も止めておく。外から見て「止まっている」と分かるように */
  private held = false;
  /** `<audio>` の出口。一度作ったら破棄するまで使い回す */
  private out: Through | null = null;
  /** `<audio>` でストリームを鳴らしているか。見えている間は、同じ音を音量 0 で流したストリームを鳴らす (`route`) */
  private using = false;
  /** 音をストリームへ流しているか (`through`) */
  private passing = false;
  /** `<audio>` が鳴り始めた時刻 (`performance.now()`)。止まっている間は null (`SETTLE_MS`) */
  private playingSince: number | null = null;
  /** 落ち着いたら出口を決め直す (`SETTLE_MS`) */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private gone = false;

  /**
   * @param place 作った `<audio>` を置く。操作 UI (`controls`) を出さないので、どこに置いても見えない
   * @param remote `<audio>` を外 (ロック画面・車のハンドルの再生ボタン・ブラウザの再生中の通知) から止められた・再開された
   * @param testid 作る `<audio>` の testid
   */
  constructor(
    private readonly context: AudioContext,
    private readonly place: (audio: HTMLAudioElement) => void,
    private readonly remote: (paused: boolean) => void,
    private readonly testid: string,
  ) {
    this.input = context.createGain();
    this.input.gain.value = volumeGain(MAX_LEVEL);
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = LIMITER.threshold;
    limiter.knee.value = LIMITER.knee;
    limiter.ratio.value = LIMITER.ratio;
    limiter.attack.value = LIMITER.attack;
    limiter.release.value = LIMITER.release;
    this.tail = context.createGain();
    this.tail.gain.value = limiterTrim(LIMITER);
    this.input.connect(limiter);
    this.alertInput = context.createGain();
    this.alertInput.connect(limiter);
    limiter.connect(this.tail);
    this.catchUp = context.createDelay(0.2);
    this.directGain = context.createGain();
    this.tail.connect(this.catchUp);
    this.catchUp.connect(this.directGain);
    this.directGain.connect(context.destination);
    document.addEventListener("visibilitychange", this.onVisibility);
    live.push(this);
  }

  /** 裏に回った・戻ってきた。音を流す先を決め直す (`route`) */
  private readonly onVisibility = (): void => {
    this.route();
  };

  /**
   * **緊急地震速報の音を鳴らせるか** (`playAlert`)。AudioContext が動いていて (`running`)、
   * 再生を止めていない (`held` でない) か、止めていても見えているタブ (`hidden` でなく、ストリームへも流していない) のとき。
   * 音をストリームへ流すのは裏に回っている間だけなので、`passing` も裏に回っていることを表す
   */
  alertable(hidden: boolean): boolean {
    if (this.gone || this.context.state !== "running") return false;
    return !this.held || (!this.passing && !hidden);
  }

  /**
   * **警報の短い音を鳴らす** (1 秒ほど。放送の警報の音は使わない)。音量 (`input`) の後ろ・リミッタの前に繋ぐので、
   * 音を消していても音量 0 でも鳴る。観ている人が音を切っていても、警報には気付かせたい。鳴らし終えたら解決する
   */
  alert(): Promise<void> {
    const context = this.context;
    const start = context.currentTime + 0.02;
    const gain = context.createGain();
    gain.gain.value = 0;
    gain.connect(this.alertInput);
    // 高さの違う 2 つの音を交互に 4 回。1 回は 0.2 秒で、間を 0.05 秒あける (`ALERT_TONES`)。端で音が跳ねないよう 10 ms で上げ下げする
    const tones = ALERT_TONES.map((frequency, index) => {
      const at = start + index * ALERT_STEP;
      const tone = context.createOscillator();
      tone.type = "square";
      tone.frequency.value = frequency;
      tone.connect(gain);
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(ALERT_LEVEL, at + 0.01);
      gain.gain.setValueAtTime(ALERT_LEVEL, at + ALERT_TONE - 0.01);
      gain.gain.linearRampToValueAtTime(0, at + ALERT_TONE);
      tone.start(at);
      tone.stop(at + ALERT_TONE);
      return tone;
    });
    const ending = tones.at(-1);
    return new Promise((done) => {
      ending?.addEventListener("ended", () => {
        gain.disconnect();
        done();
      });
    });
  }

  /** 音量 (%。`volume.ts` の `volumeGain`)。null は放送のまま */
  set level(level: number | null) {
    this.input.gain.value = volumeGain(level);
  }

  /** **いま音を `<audio>` へ流しているか。** canvas の時計の引き方が変わる (`RawEngine.clock`) */
  get through(): boolean {
    return this.passing;
  }

  /** **直に鳴らす音のいまの遅れ (秒)。** `<audio>` から戻した直後だけ 0 でない (`CATCH_UP_FROM`)。canvas の時計が引く (`RawEngine.clock`) */
  get lag(): number {
    return this.catchUp.delayTime.value;
  }

  /** `<audio>` を通したいか (バックグラウンド再生・小窓)。音を流すのは裏に回っている間だけ (`route`) */
  want(on: boolean): void {
    this.wanted = on;
    this.route();
  }

  /** 止めている・再開した。止めている間は `<audio>` も止める */
  hold(on: boolean): void {
    this.held = on;
    if (on) {
      if (this.using) this.out?.audio.pause();
      return;
    }
    this.route();
  }

  /**
   * **音の出口を決め直す。** 通したいとき (`wanted`) は、ストリーム (`createMediaStreamDestination`) を
   * `<audio>` で鳴らし、**裏に回っている間だけ** 音をそのストリームへ流す。
   *
   * Web Audio の音を、ブラウザによっては効果音と同じに扱い、**裏へ回すと止める**
   * (テスラの車載ブラウザ。Chromium 系)。`<audio>` が鳴らしていれば「メディアの再生」で、
   * `<video>` と同じ扱いになる。ロック画面・車の操作にも「再生中」と出て、そこで押された止める・再開は
   * `remote` で伝える。
   *
   * - **見えている間は、音はページから直に鳴らし、`<audio>` には同じ音を音量 0 で流しておく。**
   *   見えている間もロック画面・車の操作に出すため。聞こえる音を流すと、Chromium は `<audio>` の側に溜まった遅れを
   *   早回しで取り戻し、再生を始めた直後に 10 秒ほど音が高くなった (Windows の Vivaldi。#3721)。
   *   音量 0 で流しておけば、その取り戻しは聞こえない。
   *   裏に回ったときに初めて流し始めると、`<audio>` の側が空から溜め直すので、しばらく音が低くなり、
   *   繋ぎ替えた瞬間に途切れた (Vivaldi・Chrome 159。#3721)。両方を繋いだまま、音量だけを入れ替える (`feed`)。
   *   裏では映像をデコードしないので、音が詰まりにくい。
   *   音量 0 で流している `<audio>` でも、見えている間にロック画面・車の操作に出るかは確かめていない
   * - **`<audio>` が鳴り始めてから `SETTLE_MS` の間は、裏に回っても直に鳴らす。** 落ち着いてから入れ替える。
   *   オンにした直後・選局の直後は `<audio>` が鳴り始め、裏で止めて再開したとき (ロック画面・車の操作) は鳴り始め直すので、
   *   同じく待つ (オンにした直後・選局の直後も早回しが起きるはず。再開で早回しが起きるかは確かめていない)。
   *   Web Audio を裏で止めるブラウザ (テスラ) では、この間は音が止まるはず
   * - **`<audio>` から直に戻すときは、直の音を遅らせてから入れ替える** (`CATCH_UP_FROM`)。`<audio>` の経路は直より遅れて鳴るので、
   *   そのまま戻すと音が先へ飛んだ (約 0.1 秒。#3721)。遅れは 20 秒かけて無くす。直から `<audio>` へ回すときは、同じ差のぶん
   *   音が繰り返されるはず (確かめていない)。`<audio>` の遅れは縮められないので、こちらは直さない
   * - **Safari は通さない**。Audio Session を `playback` にすれば裏でも止まらない
   *   (`playbackSession`。iPhone で確かめてある)。iOS で MediaStream を鳴らすと、出口が
   *   通話の扱いに寄ることがあった
   * - ストリームを作れない端末は直に鳴らすまま
   * - **`play()` を断られたら (自動再生) 直に鳴らす。** 押されたら (`route` をまた呼んでもらう) また試す
   * - `<audio>` の `volume`/`muted` は触らない
   */
  route(): void {
    if (this.gone) return;
    const want = throughAudio({
      wanted: this.wanted,
      session: audioSession() !== undefined,
      streamable:
        typeof this.context.createMediaStreamDestination === "function",
    });
    if (!want) {
      this.direct();
      return;
    }
    let out = this.out;
    if (out === null) {
      try {
        out = this.out = this.makeOut();
      } catch {
        return;
      }
    }
    this.using = true;
    const since = this.playingSince;
    const settled = since !== null && performance.now() - since >= SETTLE_MS;
    this.feed(document.visibilityState === "hidden" && settled);
    if (this.held || !out.audio.paused) return;
    const { audio } = out;
    void audio.play().catch(() => {
      // 断られた。**黙らせない**。直に鳴らして、押されたらまた試す
      if (this.out?.audio === audio && audio.paused) this.direct();
    });
  }

  destroy(): void {
    if (this.gone) return;
    this.gone = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.unsettle();
    const at = live.indexOf(this);
    if (at >= 0) live.splice(at, 1);
    if (this.out !== null) {
      this.out.audio.pause();
      this.out.audio.srcObject = null;
      this.out.audio.remove();
    }
  }

  /** 直に鳴らし、`<audio>` を止める (`route`) */
  private direct(): void {
    this.feed(false);
    if (!this.using) return;
    this.using = false;
    this.out?.audio.pause();
  }

  /**
   * 音をストリームへ流す (true) か、ページから直に鳴らす (false)。**繋ぎ替えずに音量だけを入れ替える**
   * (`SWITCH_FADE`。ストリームは作ったときから繋いである)
   */
  private feed(stream: boolean): void {
    const out = this.out;
    if (stream === this.passing || (stream && out === null)) return;
    const at = this.context.currentTime;
    const fade = (gain: GainNode, to: number) => {
      gain.gain.cancelScheduledValues(at);
      gain.gain.setTargetAtTime(to, at, SWITCH_FADE);
    };
    /*
     * `<audio>` から戻すときは、直の音を遅らせてそろえてから入れ替え、ゆっくり遅れを無くす (`CATCH_UP_FROM`)。
     * 置き直すのは直の音量がほぼ 0 の今だけ。裏へ回すときは触らない (遅れが残っていても直の音量は 0 へ向かう。
     * 途中で取り消すと値が飛んでクリックになる)
     */
    if (!stream) {
      const delay = this.catchUp.delayTime;
      delay.cancelScheduledValues(at);
      delay.setValueAtTime(CATCH_UP_FROM, at);
      delay.linearRampToValueAtTime(0, at + CATCH_UP_MS / 1000);
    }
    fade(this.directGain, stream ? 0 : 1);
    if (out !== null) fade(out.gain, stream ? 1 : 0);
    this.passing = stream;
  }

  /** `<audio>` が止まった。鳴り始めの時刻を忘れる (`SETTLE_MS`) */
  private unsettle(): void {
    this.playingSince = null;
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  private makeOut(): Through {
    const destination = this.context.createMediaStreamDestination();
    const gain = this.context.createGain();
    gain.gain.value = 0;
    this.tail.connect(gain);
    gain.connect(destination);
    const audio = document.createElement("audio");
    audio.setAttribute("data-testid", this.testid);
    audio.srcObject = destination.stream;
    /*
     * **外から止められた・再開されたら伝える。** こちらが止めた・再開したもの
     * (`held` と合っている) と、`<audio>` を使っていない間のものには反応しない
     */
    const sync = () => {
      if (this.gone || !this.using || audio.paused === this.held) return;
      this.remote(audio.paused);
    };
    audio.addEventListener("pause", sync);
    audio.addEventListener("play", sync);
    /*
     * 止まっていたところから鳴り始めたら数え始める (`SETTLE_MS`)。鳴っている途中の 'playing' (待ちからの戻り) では
     * 数え直さない (裏でストリームへ流している間に直へ戻さない)。落ち着いたら、裏に回っていればストリームへ切り替える。
     * 止めた直後で 'pause' がまだ届いていなければ、決め直さない (`route` が `play()` を呼んで、止めた操作を取り消さない)
     */
    audio.addEventListener("playing", () => {
      if (this.gone || this.playingSince !== null) return;
      this.playingSince = performance.now();
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        if (!audio.paused) this.route();
      }, SETTLE_MS);
    });
    audio.addEventListener("pause", () => this.unsettle());
    this.place(audio);
    return { audio, destination, gain };
  }
}
