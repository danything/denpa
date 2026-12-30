/**
 * **Windows と Mac をスリープさせないように OS へ伝える。** ほかの OS では何もしない。
 *
 * - Windows は `SetThreadExecutionState`。伝えるのは「システムが要る」(`ES_SYSTEM_REQUIRED`) だけで、画面は消えてよい。
 *   `ES_CONTINUOUS` を付けるので、取り消すまで (またはプロセスが終わるまで) 効くはずだが、タイマーで復帰したあとの無人のスリープは
 *   止めなかった (#3579) ため、スリープさせない間は定期チェックのたびに伝え直す (`holdAwake`)。効くのは**呼んだスレッドだけ**なので、
 *   JS のスレッドから呼ぶ (bun:ffi の呼び出しはそのスレッドで動く)。サービス (SYSTEM のタスク) からでも効く
 * - Mac は IOKit の `IOPMAssertionCreateWithName` で `PreventUserIdleSystemSleep` を取る。Windows と同じく、操作が無いことで
 *   眠るのだけを止め、画面は消えてよい (蓋を閉じる・メニューからスリープを選ぶのは止めない)。取り消すときは `IOPMAssertionRelease`。
 *   LaunchDaemon (root) からでも効く
 *
 * どちらもプロセスが落ちれば OS が外すので、伝えたまま残らない。
 *
 * 録画の前にスリープから起こす呼び出し (`power.ts` が使う) もここに置く。Windows は kernel32 の待機可能タイマー (`windowsWake`)、
 * Mac は IOKit と CoreFoundation の呼び出し (`macPower`)。
 *
 * 何も import しない (CI がこのファイルだけを配布物の bun で読み、Windows は `powercfg /requests`・`powercfg /waketimers`、Mac は
 * `pmset -g assertions`・`pmset -g sched` に出るかを見る。tests/native-smoke.ts)
 */

const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 0x00000001;

/** kernel32 の `SetThreadExecutionState`。読めなければ null (1 度だけ試す) */
let setState: ((flags: number) => number) | null | undefined;

async function executionState(): Promise<((flags: number) => number) | null> {
  if (setState !== undefined) return setState;
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      SetThreadExecutionState: { args: [FFIType.u32], returns: FFIType.u32 },
    });
    setState = (flags) =>
      Number(kernel32.symbols.SetThreadExecutionState(flags));
  } catch (error) {
    console.warn(
      `[power] SetThreadExecutionState を読めません。スリープを止められません: ${error}`,
    );
    setState = null;
  }
  return setState;
}

/** Windows の時刻 (`FILETIME`) は 1601-01-01 (UTC) からの 100 ns。1970 年からとの差 (ms) */
const FILETIME_FROM_1970 = 11_644_473_600_000n;
/** `SetWaitableTimer` が成功しても、この PC がタイマーでスリープから復帰できなければ、`GetLastError` がこれを返す */
const ERROR_NOT_SUPPORTED = 50;

/** JS の時刻 (ms) を Windows の時刻 (`FILETIME`。100 ns) に。正の値を `SetWaitableTimer` に渡すと、UTC の時刻と読む */
export function fileTime(ms: number): bigint {
  return (BigInt(Math.floor(ms)) + FILETIME_FROM_1970) * 10_000n;
}

/**
 * Windows で録画の前にスリープから起こすタイマー (kernel32 の待機可能タイマー)。
 * **タイマーはこのプロセスが持ち、プロセスが終われば OS が消す** (Mac の予約と違い、取り消し忘れが残らない)。
 * 特別な権限は要らないので、本体を SYSTEM で動かしてもユーザーで動かしても同じに設定できる
 */
export interface WindowsWake {
  /** `at` (ms) に起こすタイマーを設定する (前の設定は置き換わる)。設定できたら null、できなければ理由 */
  set(at: number): string | null;
  /** 設定したタイマーを取り消す */
  cancel(): void;
}

let win: WindowsWake | null | undefined;

/** Windows の起こすタイマー。Windows でないか、読めなければ null (1 度だけ試す) */
export async function windowsWake(): Promise<WindowsWake | null> {
  if (win !== undefined) return win;
  if (process.platform !== "win32") return (win = null);
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      CreateWaitableTimerW: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr],
        returns: FFIType.ptr,
      },
      SetWaitableTimer: {
        args: [
          FFIType.ptr,
          FFIType.ptr,
          FFIType.i32,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.i32,
        ],
        returns: FFIType.i32,
      },
      CancelWaitableTimer: { args: [FFIType.ptr], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
      SetLastError: { args: [FFIType.u32], returns: FFIType.void },
    });
    const k = kernel32.symbols;
    // 名前を付けない (ほかのプロセスから開かせない)。鳴ったあとに待つ処理は無いので、手で戻すタイマーのままにする
    const handle = k.CreateWaitableTimerW(null, 1, null);
    if (handle === null)
      throw new Error(
        `CreateWaitableTimerW が失敗しました (エラー ${k.GetLastError()})`,
      );
    win = {
      set: (at) => {
        const due = BigInt64Array.of(fileTime(at));
        // 成功しても復帰できないことは GetLastError でしか分からない。3 つは別々の FFI の呼び出しなので、間に bun が Win32 API を呼べば
        // 値が変わりうる (同じ JS のスレッドで続けて呼ぶので、まず起きない)。読み違えても変わるのは画面とログに出す理由だけで、タイマーはそのまま設定される
        k.SetLastError(0);
        // 繰り返さず、鳴ったときに呼ぶ関数も渡さない。最後の 1 がスリープから起こす指定 (fResume)
        const ok = k.SetWaitableTimer(handle, due, 0, null, null, 1);
        const code = k.GetLastError();
        if (ok === 0) return `SetWaitableTimer が失敗しました (エラー ${code})`;
        if (code === ERROR_NOT_SUPPORTED)
          return "この PC はタイマーでスリープから復帰できません (SetWaitableTimer が ERROR_NOT_SUPPORTED を返しました)";
        return null;
      },
      cancel: () => {
        k.CancelWaitableTimer(handle);
      },
    };
  } catch (error) {
    console.warn(
      `[power] kernel32 の待機可能タイマーを使えません。録画の前にスリープから起こせません: ${error}`,
    );
    win = null;
  }
  return win;
}

/** Mac の電源の呼び出し (IOKit・CoreFoundation)。返す数はどれも IOKit の `IOReturn` で、0 が成功 */
export interface MacPower {
  /** 名前を付けて `PreventUserIdleSystemSleep` を取る。取れたら番号 (`IOPMAssertionID`)、取れなければ null */
  hold(name: string): number | null;
  /** `hold` で取ったものを返す */
  release(id: number): number;
  /** `at` (ms) にスリープから起こす予約を `by` の名前で置く (`IOPMSchedulePowerEvent`。root が要る) */
  schedule(at: number, by: string): number;
  /** `schedule` で置いた予約を取り消す。時刻と名前が置いたときと同じものだけが消える */
  cancel(at: number, by: string): number;
}

const COREFOUNDATION =
  "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
const IOKIT = "/System/Library/Frameworks/IOKit.framework/IOKit";
const kCFStringEncodingUTF8 = 0x08000100;
/** CoreFoundation の時刻 (`CFAbsoluteTime`) は 2001-01-01 (UTC) からの秒。1970 年からとの差 */
const kCFAbsoluteTimeIntervalSince1970 = 978307200;
const kIOPMAssertionLevelOn = 255;
/** 操作が無いことで眠るのを止める (`kIOPMAssertionTypePreventUserIdleSystemSleep`) */
const PREVENT_IDLE_SLEEP = "PreventUserIdleSystemSleep";
/** スリープから起こす予約の種類 (`kIOPMAutoWake`)。電源が切れているときは入れない */
const AUTO_WAKE = "wake";

/** JS の時刻 (ms) を CoreFoundation の時刻 (秒) に */
export function cfAbsoluteTime(ms: number): number {
  return ms / 1000 - kCFAbsoluteTimeIntervalSince1970;
}

let mac: MacPower | null | undefined;

/** Mac の電源の呼び出し。Mac でないか、読めなければ null (1 度だけ試す) */
export async function macPower(): Promise<MacPower | null> {
  if (mac !== undefined) return mac;
  if (process.platform !== "darwin") return (mac = null);
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const cf = dlopen(COREFOUNDATION, {
      CFStringCreateWithCString: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
        returns: FFIType.ptr,
      },
      CFDateCreate: { args: [FFIType.ptr, FFIType.f64], returns: FFIType.ptr },
      CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
    });
    const io = dlopen(IOKIT, {
      IOPMAssertionCreateWithName: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      IOPMAssertionRelease: { args: [FFIType.u32], returns: FFIType.i32 },
      IOPMSchedulePowerEvent: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      IOPMCancelScheduledPowerEvent: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    });
    type Ptr = Parameters<typeof cf.symbols.CFRelease>[0];
    /** CFString を作って `use` に渡し、終わったら放す。作れなければ -1 */
    const withStrings = (
      texts: string[],
      use: (refs: Ptr[]) => number,
    ): number => {
      const refs = texts.map((text) =>
        cf.symbols.CFStringCreateWithCString(
          null,
          Buffer.from(`${text}\0`, "utf8"),
          kCFStringEncodingUTF8,
        ),
      );
      try {
        if (refs.some((ref) => ref === null)) return -1;
        return use(refs as Ptr[]);
      } finally {
        for (const ref of refs) if (ref !== null) cf.symbols.CFRelease(ref);
      }
    };
    /** `at` (ms) の CFDate と、予約の名前・種類の CFString で `call` を呼ぶ */
    const withEvent = (
      at: number,
      by: string,
      call: (date: Ptr, id: Ptr, type: Ptr) => number,
    ): number => {
      const date = cf.symbols.CFDateCreate(null, cfAbsoluteTime(at));
      if (date === null) return -1;
      try {
        return withStrings([by, AUTO_WAKE], ([id, type]) =>
          call(date, id!, type!),
        );
      } finally {
        cf.symbols.CFRelease(date);
      }
    };
    mac = {
      hold: (name) => {
        const out = new Uint32Array(1);
        const code = withStrings([PREVENT_IDLE_SLEEP, name], ([type, label]) =>
          io.symbols.IOPMAssertionCreateWithName(
            type!,
            kIOPMAssertionLevelOn,
            label!,
            out,
          ),
        );
        return code === 0 ? out[0]! : null;
      },
      release: (id) => io.symbols.IOPMAssertionRelease(id),
      schedule: (at, by) =>
        withEvent(at, by, (date, id, type) =>
          io.symbols.IOPMSchedulePowerEvent(date, id, type),
        ),
      cancel: (at, by) =>
        withEvent(at, by, (date, id, type) =>
          io.symbols.IOPMCancelScheduledPowerEvent(date, id, type),
        ),
    };
  } catch (error) {
    console.warn(
      `[power] IOKit を読めません。スリープを止められず、録画の前にスリープから起こせません: ${error}`,
    );
    mac = null;
  }
  return mac;
}

/** いま OS に「スリープさせない」と伝えているか */
let held = false;
/** Mac で取っている `PreventUserIdleSystemSleep` の番号 */
let assertion: number | null = null;

/** `pmset -g assertions` に出る名前 (Mac)。**ASCII だけで書く** (pmset は ASCII でない名前を空で出す。CI で見た) */
const AWAKE_NAME = "denpa: recording, live viewing or encoding";

/**
 * `busy` のあいだスリープさせない。ログは変わったときだけ出す。
 * 伝えられたら true (Windows と Mac 以外と、変わらないときも true)
 *
 * **Windows は、`busy` の間は呼ぶたびに伝え直す** (`power.ts` の定期チェックで 30 秒ごと)。スリープの前に伝えた
 * `ES_CONTINUOUS` は、タイマーでスリープから復帰したあとの無人のスリープを止めなかった (#3579 の実機)。人の操作が無いまま
 * 復帰した PC は、無人のスリープ解除のタイムアウト (既定 2 分) でスリープし直す。`ES_SYSTEM_REQUIRED` を付けて呼ぶと
 * システムのアイドルタイマーがリセットされる (Microsoft のドキュメント) ので、30 秒ごとに呼べばタイムアウトに届かない見込み (実機ではまだ確かめていない)。
 * Mac は伝え直さない (`PreventUserIdleSystemSleep` は返すまで OS が持ち続ける)。
 * `platform` と `getSet` は単体テストが差し替える
 */
export async function holdAwake(
  busy: boolean,
  platform: NodeJS.Platform = process.platform,
  getSet: () => Promise<((flags: number) => number) | null> = executionState,
): Promise<boolean> {
  if (busy === held && !(busy && platform === "win32")) return true;
  if (platform === "win32") {
    const set = await getSet();
    if (set === null) return false;
    const flags = busy
      ? (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0
      : ES_CONTINUOUS >>> 0;
    // 失敗すると 0 を返す
    if (set(flags) === 0) {
      console.warn("[power] SetThreadExecutionState が失敗しました");
      return false;
    }
    if (busy === held) return true;
  } else if (platform === "darwin") {
    const power = await macPower();
    if (power === null) return false;
    if (busy) {
      assertion = power.hold(AWAKE_NAME);
      if (assertion === null) {
        console.warn("[power] IOPMAssertionCreateWithName が失敗しました");
        return false;
      }
    } else if (assertion !== null) {
      power.release(assertion);
      assertion = null;
    }
  } else {
    return true;
  }
  held = busy;
  console.log(
    busy
      ? "[power] 録画・視聴・エンコード・保存先へのコピーの間、スリープさせません"
      : "[power] スリープの抑止を解除しました",
  );
  return true;
}
