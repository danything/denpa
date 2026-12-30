using System.Buffers;
using System.Diagnostics;
using System.IO.Pipelines;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Denpa.Agent;

/// <summary>
/// デバイスを**確保したまま**選局する。
///
/// <para>
/// 選局のたびに外のコマンド (<c>recisdb</c>) を起動していた頃は、チャンネルを
/// 変えるたびにデバイスが宙に浮き、取り直す隙間ができた (docs/agent.md)。
/// </para>
///
/// <para>
/// 方式は 7 つある。どれも「開く → 選局 → 流し始める → 読む → 選局し直す」で、
/// 違うのは誰がデバイスを持っているか。
/// </para>
///
/// <list type="bullet">
/// <item><see cref="DvbTuner"/> … 標準の Linux DVB v5。PT2/PT3、PX-S1UD、PX-BCUD。カーネルが持つ</item>
/// <item><see cref="It930xTuner"/> … IT930x の機材 (PX-MLT5・PX-Q3・PX-W3 系など)。エージェントが USB を直に持ち、機材を初めての選局で開いたまま受信機ごとに選局し直す (It930xDevice.cs)</item>
/// <item><see cref="AsicenTuner"/> … asicen-userland の機材 (PX-W3U3 など。試験的)。子プロセス (denpa-asicen) が持ち、選局のたびに受信機を取り直す (AsicenTuner.cs・AsicenChild.cs)</item>
/// <item><see cref="SianoTuner"/> … Siano の機材 (PX-S1UD などをカーネルに使わせていないとき)。エージェントが USB を直に持ち、機材を開いたまま選局のメッセージを送り直す (Siano.cs)</item>
/// <item><see cref="Zd1jTuner"/> … Sony CECH-ZD1 J。エージェントが USB を直に持ち、ボードを開いたまま周波数まわりだけ書き換える (Zd1j.cs)</item>
/// <item><see cref="Dt295NativeTuner"/> … PIXELA PIX-DT295。エージェントが USB を直に持ち、機材を初めての選局で開いたまま選局し直す (Dt295NativeTuner.cs)</item>
/// <item><see cref="XboxOneTuner"/> … Microsoft Xbox One Digital TV Tuner (ケーブル (ISDB-C) だけ)。エージェントが USB を直に持ち、機材を初めての選局で開いたまま選局し直す (XboxOne.cs)</item>
/// </list>
/// </summary>
public interface ITuneDevice : IDisposable
{
    /// <summary>
    /// 選局する。**開いたまま何度でも呼べる。**
    /// 同期しなければ例外 (電波が来ていない、その周波数に放送が無い)。
    /// </summary>
    void Tune(ChannelTable.Tuning tuning);

    /// <summary>TS の読み出し側。<see cref="Tune"/> のあとで取る (選局し直したら取り直す)</summary>
    Stream Output { get; }

    /// <summary>
    /// 前の選局がまだ続いているか。
    ///
    /// <para>
    /// DVB は一度合わせたら合ったまま。asicen-userland は読む側がいなくなると
    /// TS のストリームを閉じる (受信機は取ったまま) ので、**同じチャンネルでも選局し直しが要る**ことがある。
    /// TunerPool は「同じチャンネルならそのまま」の前にここを見る。
    /// </para>
    /// </summary>
    bool Tuned { get; }

    /// <summary>
    /// **開いたままの機材が抜かれていて、挿し直しても開き直すまで使えないか。** TunerPool が選局の前に見て、立っていれば閉じて開き直す。
    /// 自分で開き直す機材 (Siano・CECH-ZD1 J など) と、抜かれない機材は false のまま
    /// </summary>
    bool Gone => false;

    /// <summary>
    /// **選局したまま、TS を止める。** TunerPool が、読み出しが止まりきったあとに呼ぶ (利用者がいなくなった・選局を終えた)。
    /// 合っている印 (<see cref="Tuned"/>) は残し、同じチャンネルの次の選局は選局し直さずに <see cref="Resume"/> で流し直す。
    /// 例外を送出しない (失敗は機材の側で記録に出す)。既定は何もしない。
    /// IT930x の機材は、TS を流している受信機が無くなるとブリッジの入力を閉じる (<see cref="It930xDevice.Pause"/>)
    /// </summary>
    void Pause()
    {
    }

    /// <summary>
    /// <see cref="Pause"/> で止めた TS を流し直す。TunerPool が、選局し直さずに使い回すときに、読み出しを始める前に呼ぶ。
    /// 流し直せなければ <see cref="IOException"/> (TunerPool は選局の失敗として扱い、次は選局し直す)。既定は何もしない
    /// </summary>
    void Resume()
    {
    }

    /// <summary>
    /// **選局し直さずに使い回すとき、前の利用者が読まなかった TS を捨てる。** TunerPool が、<see cref="Resume"/> の前に呼ぶ。
    /// Pipe で受ける機材 (<see cref="TsBuffer"/>) は、読む側が止まってから溜まったぶん (最大 <see cref="TsBuffer.Depth"/>) をそのまま持っている。
    /// 捨てずに次の利用者に読ませると、前の利用者のころの TS から流し始め、溢れていた間のぶんが抜けて連続性が飛ぶ。
    /// 選局し直したときは呼ばない (新しい選局の TS しか無い)。既定は、読み出し側が Pipe のときに捨てる (<see cref="DeviceStream.DiscardBuffered"/>)
    /// </summary>
    void DiscardBuffered()
    {
        if (Output is DeviceStream stream) stream.DiscardBuffered(DiscardWait);
    }

    /// <summary>
    /// <see cref="DiscardBuffered"/> が、前の利用者の読み出しが抜けるのを待つ上限。TunerPool が読み出しの止まるのを待つ上限 (2 秒) にそろえる
    /// </summary>
    private static TimeSpan DiscardWait => TimeSpan.FromSeconds(2);

    /// <summary>
    /// 最後の選局で受信の確認が通ると完了する。<see cref="Tune"/> の中で確認を済ませる機材は、戻った時点で完了している。
    /// PIX-DT295 の地上波は確認の前に TS を出し始めるので、<see cref="Tune"/> のあとで完了し、通らなければ完了しない
    /// </summary>
    Task Confirmed => Task.CompletedTask;

    /// <summary>
    /// いま受けているチャンネルの受信の状態と C/N。受けていない・測れない機材は null。
    /// **読むだけで、受信中の TS を乱さないこと** (TunerPool が使用中のチューナーを <see cref="TunerSignal.Every"/> ごとに呼ぶ。選局し直している最中は呼ばない)
    /// </summary>
    TunerSignal? Signal() => null;

    /// <summary>
    /// <see cref="Output"/> が流すバイト列の形式。<see cref="Tune"/> が戻ったあとに読む。
    /// ISDB-C で TSMF から選んだ TS が分割 TLV なら <see cref="StreamFormat.Tlv"/> (<see cref="TsmfSelector.Format"/>)。ほかの方式はどれも TS
    /// </summary>
    StreamFormat Format => StreamFormat.Ts;

    /// <summary>
    /// 最後に ISDB-C を選局したときの TSMF の判定 (<c>/denpa/stream</c> の <c>X-Denpa-Tsmf-Streams</c> と <c>--tune</c> が読む)。
    /// ISDB-C を選局しない機材と、ISDB-C でない選局では null
    /// </summary>
    TsmfSelector? Tsmf => null;

    /// <summary>
    /// この方式の選局を受け付けるか。**受け付けない方式は <see cref="Tune"/> に渡さない** (<see cref="TunerPool"/> と <c>--tune</c> が先に断る)。
    /// J.83B と ISDB-C を選局できない機材に渡すと、地上波の選局として扱ってしまうため。既定は地上波と衛星だけ
    /// </summary>
    bool Accepts(ChannelTable.Tuning tuning) => !tuning.Cable && !tuning.IsdbC;

    /// <summary>同期しなかったときの文言 (どの方式でも同じにする)</summary>
    const string SyncFailed = "同期しませんでした (電波が来ていないか、その周波数に放送がありません)";
}

/// <summary>
/// **どのチャンネルを選局しても受信できないと分かっているときの失敗。** IT930x のブリッジの溢れ (<see cref="It930xDevice.Jammed"/>。機材の電源を入れ直すまで TS が届かない) と、
/// 受信機を初期化できなかったとき (<see cref="It930xDevice.Frontend"/>)。
/// <see cref="TunerPool"/> は、このチューナーをどのチャンネルでも組の後ろに回し、同じ組の空いているチューナーで選局し直す
/// </summary>
public sealed class TunerUnusableException(string message, Exception? inner = null) : IOException(message, inner);

/// <summary>
/// **ロックしたのに、この受信機だけ TS が届かなかったときの失敗** (IT930x のブリッジの全体の溢れが立ったままで、並べて選局したほかの受信機には TS が届いている。<see cref="It930xTuner.TsMissing"/>)。
/// 機材は使い続ける。<see cref="TunerPool"/> は、このチューナーをそのチャンネルで組の後ろに回し、同じ組の空いているチューナーで選局し直す
/// </summary>
public sealed class TunerStalledException(string message) : IOException(message);

/// <summary>チューナーが流すバイト列の形式 (<see cref="ITuneDevice.Format"/>。<c>/denpa/stream</c> の Content-Type)</summary>
public enum StreamFormat
{
    /// <summary>MPEG-2 TS (188 バイトのパケット)</summary>
    Ts,

    /// <summary>ARIB STD-B32 の TLV パケットの並び (4K の MMT/TLV。ケーブルの分割 TLV から組み立てたもの。SplitTlv.cs)</summary>
    Tlv,
}

/// <summary>
/// libc の関数 (open・ioctl・poll など。kill だけは Interop.cs)。
///
/// <para>
/// **macOS でも同じ関数で動く。** "libc" は
/// macOS でも <c>/usr/lib/libc.dylib</c> (libSystem の別名) で引ける。ただし**数値が
/// OS ごとに違うもの** (<c>O_NONBLOCK</c>、errno) は決め打ちにできないので、ここと
/// <see cref="DeviceStream"/> で OS を見て選ぶ。
/// </para>
/// </summary>
internal static unsafe partial class Sys
{
    /// <summary><c>O_NONBLOCK</c>。Linux は 0x800、macOS (BSD) は 0x4</summary>
    public static readonly int NonBlocking = OperatingSystem.IsMacOS() ? 0x4 : 0x800;
    public const int ReadOnly = 0;
    public const int ReadWrite = 2;

    /// <summary>
    /// <c>O_CLOEXEC</c>。Linux は 0x80000、macOS は 0x1000000。.NET の Process.Start は付いていない fd を閉じないので、
    /// 付けずに開くと、あとから起動した子プロセスがデバイスを開いたまま持ち続け、閉じたあとに開き直すと Device or resource busy になる
    /// </summary>
    public static readonly int CloseOnExec = OperatingSystem.IsMacOS() ? 0x1000000 : 0x80000;

    [LibraryImport("libc", EntryPoint = "open", StringMarshalling = StringMarshalling.Utf8, SetLastError = true)]
    public static partial int Open(string path, int flags);

    [LibraryImport("libc", EntryPoint = "ioctl", SetLastError = true)]
    public static partial int Ioctl(int fd, nuint request, nint argument);

    [LibraryImport("libc", EntryPoint = "read", SetLastError = true)]
    public static partial nint ReadFd(int fd, byte* buffer, nuint count);

    /// <summary>位置を動かさずに <paramref name="offset"/> から読む (64bit の off_t)</summary>
    [LibraryImport("libc", EntryPoint = "pread", SetLastError = true)]
    public static partial nint PRead(int fd, byte* buffer, nuint count, long offset);

    [LibraryImport("libc", EntryPoint = "fcntl", SetLastError = true)]
    private static partial int Fcntl(int fd, int command, int argument);

    /// <summary>F_DUPFD_CLOEXEC (Linux)</summary>
    private const int DupFdCloseOnExec = 1030;

    /// <summary>close-on-exec を付けた複製 (<c>fcntl(F_DUPFD_CLOEXEC)</c>)。失敗は負</summary>
    public static int DupCloseOnExec(int fd) => Fcntl(fd, DupFdCloseOnExec, 0);

    /// <summary>F_DUPFD (Linux)</summary>
    private const int DupFd = 0;

    /// <summary>
    /// close-on-exec を付けない複製 (<c>fcntl(F_DUPFD)</c>。標準入出力の 0〜2 は避ける)。子プロセスに継がせる fd に使う
    /// (<see cref="InheritedFds"/>)。失敗は負
    /// </summary>
    public static int DupInheritable(int fd) => Fcntl(fd, DupFd, 3);

    [LibraryImport("libc", EntryPoint = "poll", SetLastError = true)]
    public static partial int Poll(byte* fds, nuint count, int timeout);

    [LibraryImport("libc", EntryPoint = "close")]
    public static partial int Close(int fd);

    /// <summary>開けなければ errno を添えて例外を送出する。デバイスが無い・使用中の区別が要る</summary>
    public static SafeFileHandle Must(string path, int flags)
    {
        var fd = Open(path, flags);
        if (fd < 0) throw new IOException($"{path} を開けません ({Marshal.GetLastPInvokeErrorMessage()})");
        return new SafeFileHandle(fd, ownsHandle: true);
    }

    public static void Call(SafeFileHandle handle, nuint request, nint argument, string what)
    {
        if (Ioctl((int)handle.DangerousGetHandle(), request, argument) < 0) throw Failed(what);
    }

    /// <summary>
    /// 失敗した ioctl の errno を添えた例外。ioctl の直後に作る。
    /// <c>ENODEV</c> (カーネルの uAPI の文書では、デバイスが見つからないか取り外された) なら <see cref="UsbGoneException"/>
    /// </summary>
    public static IOException Failed(string what)
    {
        var errno = Marshal.GetLastPInvokeError();
        var reason = $"{what} に失敗しました ({Marshal.GetPInvokeErrorMessage(errno)})";
        return errno == UsbFs.Enodev
            ? new UsbGoneException($"{reason}。機材が抜かれました。挿し直してください")
            : new IOException(reason);
    }
}

/// <summary>
/// 機材から読んだ TS を読む側 (<see cref="TunerPool"/>) へ渡すバッファ。asicen-userland (<see cref="AsicenStream"/>)、CECH-ZD1 J (<c>Zd1jStream</c>)、
/// PIX-DT295 (<see cref="Dt295NativeStream"/>)、Siano (<see cref="SianoStream"/>)、IT930x (<see cref="It930xTsOutput"/>) の TS のストリームが使う。OS の pipe は使わない (Windows に poll が無く、深さも OS ごとに違った)
/// </summary>
internal static class TsBuffer
{
    /// <summary>深さ。地上波で 3.5 秒ぶん。これを超えたら書く側が待つ</summary>
    internal const int Depth = 8 * 1024 * 1024;

    /// <summary>
    /// 読む側がいないまま、バッファが空かずに待つ上限。TunerPool が誰も読まなくなってから選局を終えるまでの間
    /// (<see cref="TunerPool.Linger"/>) と同じ 5 秒にそろえる (それより早く打ち切ると、TunerPool が選局を終える前に TS が途切れる)
    /// </summary>
    internal static TimeSpan StallLimit => TunerPool.Linger;

    /// <summary><see cref="Flush(PipeWriter, Func{bool}, TimeSpan, Action, Action)"/> を <see cref="StallLimit"/> で。CECH-ZD1 J・PIX-DT295・Siano の機材から受けた TS を渡すときに使う</summary>
    public static bool Flush(PipeWriter writer, Func<bool> stopped, Action stalled) => Flush(writer, stopped, StallLimit, stalled);

    /// <summary>
    /// 待ちの続きは Inline で呼ぶ (スレッドプールに回さない。書く側は専用のスレッドで、読む側も 200 ms ごとに自分で確かめる)
    /// </summary>
    public static Pipe New() => new(new PipeOptions(
        pauseWriterThreshold: Depth,
        resumeWriterThreshold: Depth * 3 / 4,
        minimumSegmentSize: 64 * 1024,
        readerScheduler: PipeScheduler.Inline,
        writerScheduler: PipeScheduler.Inline,
        useSynchronizationContext: false));

    /// <summary>
    /// 書いたぶんを渡す。続けて書けるなら true。<paramref name="stopped"/> になったら (50 ms ごとに見る)、
    /// またはバッファが空かないまま <paramref name="limit"/> 経ったら渡すのをやめて false (後者は読む側がいないとみて <paramref name="stalled"/> を呼ぶ)。
    /// 読み出し側が閉じていたら <paramref name="closed"/> を呼んで false
    /// </summary>
    public static bool Flush(PipeWriter writer, Func<bool> stopped, TimeSpan limit, Action stalled, Action? closed = null)
    {
        var flushing = writer.FlushAsync();
        FlushResult result;
        if (flushing.IsCompleted)
        {
            result = flushing.GetAwaiter().GetResult();
        }
        else
        {
            var waiting = flushing.AsTask();
            var elapsed = Stopwatch.StartNew();
            while (!waiting.Wait(50))
            {
                if (stopped())
                {
                    writer.CancelPendingFlush();
                    return false;
                }
                if (elapsed.Elapsed >= limit)
                {
                    writer.CancelPendingFlush();
                    stalled();
                    return false;
                }
            }
            result = waiting.GetAwaiter().GetResult();
        }
        if (result.IsCompleted)
        {
            closed?.Invoke();
            return false;
        }
        return !result.IsCanceled;
    }
}

/// <summary>
/// デバイスからの読み出し側。**待っている最中でも止められる。**
///
/// <para>
/// 素直に開いて読むと、<c>read</c> で待っている間は誰にも止められない。
/// TS が来なくなったチューナーを確保したまま、止めようとしても止められない、という
/// 止まり方をする。<c>poll</c> で待って**時々印を確かめる**ようにしてある。
/// </para>
///
/// <para>
/// fd で読むのは DVB の dvr だけ。asicen-userland・CECH-ZD1 J・PIX-DT295・Siano・IT930x の機材から受けた TS は、
/// どの OS でも fd を使わずに Pipe で受ける (<see cref="Piped"/>。Windows には poll が無い)。
/// </para>
/// </summary>
/// <param name="handle">読む fd (DVB の dvr)</param>
/// <param name="ended">
/// **尽きたときの理由。** 書く側が終わって尽きたときに理由を付けずに 0 を返すと、
/// 読む側には「選局が終了しました」としか伝わらない。理由があればそれを例外として送出する。null なら普通の終わり
/// </param>
internal sealed unsafe class DeviceStream(SafeFileHandle handle, Func<string?>? ended = null) : Stream
{
    /// <summary>読み出し側そのもの。**リングバッファの大きさはここに設定する** (<c>DvbTuner.StartFilter</c>)</summary>
    public SafeFileHandle Handle => handle;

    /// <summary>この間隔で、止める印が立っていないか確かめる</summary>
    private const int WakeMs = 200;

    /// <summary>Pipe に詰めた TS の読み出し側 (<see cref="Piped"/>)。あれば fd は使わない</summary>
    private readonly Piped? _piped;

    /// <summary>Pipe に詰めた TS (AsicenStream・Zd1jStream・Dt295NativeStream・SianoStream・It930xTsOutput) を読む部分。fd は無いので、空の (無効な) ハンドルを持たせておく</summary>
    public DeviceStream(PipeReader reader, Func<string?>? ended = null)
        : this(new SafeFileHandle(), ended) => _piped = new Piped(reader, WakeMs);

    /// <summary>
    /// 読み出しを待つ間に印を確かめる間隔を変える (テスト用)。<see cref="Stop"/> が待ちを終わらせるかを、
    /// 200 ms ごとの確認に紛れさせずに確かめる (間隔を十分長くすると、戻るのは止めたときだけになる)。
    /// 間隔は int の ms に収まる長さ (24 日まで) にする
    /// </summary>
    internal DeviceStream(PipeReader reader, TimeSpan recheck)
        : this(new SafeFileHandle()) => _piped = new Piped(reader, (int)recheck.TotalMilliseconds);

    /// <summary>
    /// **<see cref="PipeReader"/> から読む。待つのは 200 ms ずつ** (fd の poll と同じく、時々印を確かめる)。
    ///
    /// <para>
    /// 読みかけの間に読む側が抜けても、待っている読み出し (<c>ReadAsync</c>) は捨てずに次の読む側が引き継ぐ。
    /// PipeReader は同時に 1 つしか読めないので、読む側はロックで 1 つずつ通す。
    /// バッファにあるぶんは <c>TryRead</c> で待たずに取り、無いときだけ待つ (待たない読み出しは確保をしない)
    /// </para>
    /// </summary>
    private sealed class Piped
    {
        private readonly PipeReader _reader;
        private readonly Lock _gate = new();

        /// <summary>
        /// 待っている読み。**Task にしない。** 待つたびに Task と待ち合わせの入れ物を作ると、
        /// 8 本ぶん流したときに秒あたり数千回の確保になる。読み出しが済むと PipeReader が <see cref="_ready"/> を立てるので、
        /// それを 200 ms ずつ待つ (どちらも使い回す)
        /// </summary>
        private ValueTask<ReadResult> _pending;
        private bool _waiting;
        private readonly ManualResetEventSlim _ready = new(false);
        private readonly Action _signal;

        /// <summary>待っている読み出しが済むのを待つ長さ (ms)。ふだんは <see cref="WakeMs"/></summary>
        private readonly int _recheck;

        public Piped(PipeReader reader, int recheck)
        {
            _reader = reader;
            _recheck = recheck;
            _signal = _ready.Set;
        }

        /// <summary>
        /// 待っている読み出しが済むのを、長くても <see cref="_recheck"/> (ふだんは <see cref="WakeMs"/>) 待つ。
        ///
        /// <para>
        /// **済んだかは <see cref="_pending"/> で見る。<see cref="_ready"/> だけで決めない。**
        /// PipeReader は済んだ印を立ててから、ロックの外で合図を呼ぶ。読む側はその間に印を見て先に読み進め、
        /// 次の読み出しを待ちはじめることがあるので、**前の読み出しの合図が遅れて届く**。それを次の読み出しが済んだと
        /// 取ると、まだ済んでいない読み出しの結果を取得しようとして例外になる (CI でときどき落ちていた)
        /// </para>
        /// <para>
        /// <see cref="Wake"/> で待ちが終わったときは <paramref name="giveUp"/> を確かめ、抜けるならすぐ戻る
        /// </para>
        /// </summary>
        private bool WaitPending(Func<bool>? giveUp = null)
        {
            var since = Environment.TickCount64;
            while (!_pending.IsCompleted)
            {
                var left = _recheck - (int)(Environment.TickCount64 - since);
                if (left <= 0 || !_ready.Wait(left)) return _pending.IsCompleted;
                if (_pending.IsCompleted) break;
                // 前の読み出しの合図か、Wake で待ちが終わっただけ。下ろして待ち直す (下ろす前にこの読み出しが済んでいても、上の印で分かる)
                _ready.Reset();
                if (giveUp?.Invoke() == true) return false;
            }
            return true;
        }

        /// <summary>
        /// **待っている読む側の待ちを今すぐ終わらせる** (止めたとき)。待ちが終わった側は抜ける合図を確かめて戻る。
        /// 合図を立てる前に抜ける合図を立てておくこと (待ちが終わった側が見落とさないように)
        /// </summary>
        public void Wake() => _ready.Set();

        /// <summary>読む側が、待っている読み出しが済むのを待ちはじめたか (テストが「待ちに入った」を見る)</summary>
        public bool Waiting => Volatile.Read(ref _waiting);

        /// <summary>読めたバイト数。0 は尽きた、null は抜けた</summary>
        public int? Read(Span<byte> target, Func<bool> giveUp)
        {
            while (!_gate.TryEnter(WakeMs))
            {
                if (giveUp()) return null;
            }
            try
            {
                while (true)
                {
                    if (giveUp()) return null;
                    ReadResult result;
                    if (_waiting)
                    {
                        if (!WaitPending(giveUp)) continue;
                        _waiting = false;
                        result = _pending.GetAwaiter().GetResult();
                    }
                    else if (!_reader.TryRead(out result))
                    {
                        var reading = _reader.ReadAsync();
                        if (!reading.IsCompleted)
                        {
                            _ready.Reset();
                            _pending = reading;
                            _waiting = true;
                            reading.GetAwaiter().UnsafeOnCompleted(_signal);
                            continue;
                        }
                        result = reading.GetAwaiter().GetResult();
                    }

                    var buffer = result.Buffer;
                    if (buffer.IsEmpty)
                    {
                        _reader.AdvanceTo(buffer.Start);
                        if (result.IsCompleted) return 0;
                        continue;
                    }
                    var count = (int)Math.Min(target.Length, buffer.Length);
                    buffer.Slice(0, count).CopyTo(target);
                    _reader.AdvanceTo(buffer.GetPosition(count));
                    return count;
                }
            }
            finally
            {
                _gate.Exit();
            }
        }

        /// <summary>
        /// **いま溜まっているぶんを捨てる。待たない。** 前の読む側がまだ中にいれば、抜けるまで長くても <paramref name="most"/> 待ち、
        /// 抜けなければ何もしない (同時に触ると PipeReader が例外を送出する)。
        /// 前の読む側が待っていた読み出しが済んでいれば、その中身も捨てる。済んでいなければ、そのときバッファは空なので次の読む側に引き継ぐ
        /// </summary>
        /// <returns>捨てたバイト数。触れなかったときは null</returns>
        public long? Discard(TimeSpan most)
        {
            if (!_gate.TryEnter(most)) return null;
            try
            {
                long dropped = 0;
                if (_waiting)
                {
                    if (!_pending.IsCompleted) return 0;
                    _waiting = false;
                    var pending = _pending.GetAwaiter().GetResult().Buffer;
                    dropped += pending.Length;
                    _reader.AdvanceTo(pending.End);
                }
                if (_reader.TryRead(out var result))
                {
                    dropped += result.Buffer.Length;
                    _reader.AdvanceTo(result.Buffer.End);
                }
                return dropped;
            }
            finally
            {
                _gate.Exit();
            }
        }

        /// <summary>
        /// 読むのをやめる。書く側はもう終わっている (AsicenStream などが先に閉じる) ので、待っている読み出しも戻っている。
        /// **読む側がまだ中にいれば触らない** (同時に触ると PipeReader が例外を送出する。バッファは GC が回収する)
        /// </summary>
        public void Complete()
        {
            if (!_gate.TryEnter(WakeMs)) return;
            try
            {
                _reader.CancelPendingRead();
                if (_waiting && WaitPending())
                {
                    // 受けた読み出しは返してから閉じる (返さないまま閉じると、読んでいる最中として例外になる)
                    _reader.AdvanceTo(_pending.GetAwaiter().GetResult().Buffer.End);
                }
                _waiting = false;
                _reader.Complete();
            }
            catch (Exception error) when (error is InvalidOperationException or AggregateException)
            {
                // 読みかけが残っていた
            }
            finally
            {
                _gate.Exit();
            }
        }
    }

    private const short PollIn = 1;

    /// <summary>まだ来ていないだけ。Linux は 11、macOS は 35</summary>
    private static readonly int EAgain = OperatingSystem.IsMacOS() ? 35 : 11;

    /// <summary>割り込まれただけ</summary>
    private const int EIntr = 4;

    /// <summary>
    /// **読むのが追いつかず、ドライバのリングバッファが溢れた。** 選局はそのまま続いているので終えない
    /// (docs/agent.md「リングバッファが溢れても選局を続ける」)
    /// </summary>
    private static readonly int EOverflow = OperatingSystem.IsMacOS() ? 84 : 75;

    private volatile bool _closed;

    private volatile bool _gone;

    /// <summary>読み出しが <c>ENODEV</c> で失敗したか (機材が抜かれた)</summary>
    public bool Gone => _gone;

    /// <summary>止める指示が出たか (<see cref="Piped"/> に渡す。使い回す)</summary>
    private Func<bool>? _stopped;

    private int _overflows;

    /// <summary>
    /// **最後に中身を返した時刻。** 溢れたときに「どれだけ空いたか」を記録に出すために持つ
    /// </summary>
    private long _handedAt = Stopwatch.GetTimestamp();

    /// <summary>いちばん長く空いた時間 (ms)。<see cref="TakeOverflows"/> で 0 に戻る</summary>
    private int _worstGap;

    /// <summary>
    /// この選局で一度でも中身を受け取ったか (<see cref="Begin"/> で false に戻る)。**受け取る前の溢れは、
    /// 局を変えている間に埋まった印**で、この選局が原因ではない
    /// </summary>
    private bool _handed;

    /// <summary>選局の前に溢れていた回数。**読む側が原因ではない**ので分けて数える</summary>
    private int _stale;

    /// <summary>
    /// 前回呼ばれてからリングバッファが溢れた回数と、**そのとき読む側がどれだけ空いていたか** (バッファが浅いのか
    /// 読む側が止まっているのかを分ける。docs/agent.md「リングバッファが溢れても選局を続ける」)。
    /// **呼んだら 0 に戻る** (デバイスは選局を跨いで開きっぱなしなので、どの選局のぶんか分からなくなる)
    /// </summary>
    public (int Count, int WorstGapMs, int Stale) TakeOverflows()
    {
        var taken = (_overflows, _worstGap, _stale);
        _overflows = 0;
        _worstGap = 0;
        _stale = 0;
        return taken;
    }

    /// <summary>
    /// **いま溜まっているぶんを読んで捨てる。待たない** (<c>DvbTuner.Tune</c>。demux を止めてから呼ぶ)。
    /// 溢れの印 (<c>EOVERFLOW</c>) はカーネルが読んだときに空にするので、そのまま読み続ける。
    /// fd を持たない読み出し側 (Pipe に詰めた TS) では何もしない
    /// </summary>
    /// <returns>捨てたバイト数</returns>
    public long Discard()
    {
        if (_piped is not null) return 0;
        var fd = (int)handle.DangerousGetHandle();
        var buffer = new byte[188 * 1024];
        var descriptor = stackalloc byte[8];
        long dropped = 0;
        while (true)
        {
            *(int*)descriptor = fd;
            *(short*)(descriptor + 4) = PollIn;
            *(short*)(descriptor + 6) = 0;
            var ready = Sys.Poll(descriptor, 1, 0);
            if (ready < 0 && Marshal.GetLastPInvokeError() == EIntr) continue;
            if (ready <= 0) return dropped;

            nint read;
            fixed (byte* target = buffer) read = Sys.ReadFd(fd, target, (nuint)buffer.Length);
            if (read > 0)
            {
                dropped += read;
                continue;
            }
            if (read == 0) return dropped;
            var failure = Marshal.GetLastPInvokeError();
            if (failure == UsbFs.Enodev) _gone = true;
            if (failure != EIntr && failure != EOverflow) return dropped;
        }
    }

    /// <summary>
    /// **Pipe に詰めた TS のうち、まだ読まれていないぶんを捨てる** (<see cref="ITuneDevice.DiscardBuffered"/>)。
    /// 前の読む側が抜けるまで長くても <paramref name="most"/> 待つ。fd から読む読み出し側 (DVB の dvr) では何もしない
    /// </summary>
    /// <returns>捨てたバイト数。前の読む側が抜けず触れなかったときは null</returns>
    public long? DiscardBuffered(TimeSpan most) => _piped is { } piped ? piped.Discard(most) : 0;

    /// <summary>
    /// **その選局のぶんだけ数えはじめる** (読み始めるところで。<c>Lease.StartNative</c>)。持ち越すと、
    /// 局を変えている間の時間が「読む側が空いていた時間」として出る (実機で 4.1 秒・4.3 秒)
    /// </summary>
    public void Begin()
    {
        TakeOverflows();
        _handed = false;
        _handedAt = Stopwatch.GetTimestamp();
    }

    /// <summary>
    /// 止める。Pipe に詰めた TS を待っている読む側の待ちは**すぐ終わらせる** (200 ms ごとの確認を待たない。
    /// 混んだ CI では 500 ms を超えていた)。印を立ててから待ちを終わらせる (待ちが終わった側がその印を確かめて戻る)
    /// </summary>
    public void Stop()
    {
        _closed = true;
        _piped?.Wake();
    }

    /// <summary>いま <see cref="Read(byte[], int, int, Func{bool}?)"/> の中にいる読む側の数</summary>
    private int _reading;

    /// <summary>中にいる読む側の数 (テストが「読む側が入った」「戻った」を見る)</summary>
    internal int Readers => Volatile.Read(ref _reading);

    /// <summary>Pipe に詰めた TS を読む側が、読み出しが済むのを待っているか (テストが「待ちに入った」を見る)</summary>
    internal bool Waiting => _piped?.Waiting ?? false;

    /// <summary>
    /// <see cref="Stop"/> のあと、**読みかけの読む側が戻るまで待つ** (長くても <paramref name="most"/>)。
    /// 止めたあとに始まった Read は fd に触らずに戻るので、見るのは中にいる数だけでよい。
    /// 読む側が先に抜けていれば待たない (局替えのたびに固定で待っていた 300 ms がこれで消える)
    /// </summary>
    public void WaitReaders(TimeSpan most)
    {
        var since = Stopwatch.StartNew();
        while (Volatile.Read(ref _reading) > 0 && since.Elapsed < most) Thread.Sleep(2);
    }

    /// <summary>
    /// **理由の分かる終わり方をする。** 戻らない失敗は 0 (= 終わり) にせず例外を送出する。0 にしていた頃は、
    /// 選局が落ちた記録に理由が残らなかった
    /// </summary>
    public override int Read(byte[] buffer, int offset, int count) => Read(buffer, offset, count, null);

    /**
     * <param name="giveUp">
     * **読むのをやめる合図。** デバイスは選局を跨いで開いたままなので <see cref="Stop"/> は使えない
     * (次の選局が同じものを読む)。渡さないと、電波が来ていない間は永久に戻らず、取り上げられた読む側が
     * 次の選局と同じ読み出し側を取り合う (docs/agent.md「前の利用者が抜けるまで、次の選局を始めない」)
     * </param>
     */
    public int Read(byte[] buffer, int offset, int count, Func<bool>? giveUp)
    {
        Interlocked.Increment(ref _reading);
        try
        {
            return ReadCore(buffer, offset, count, giveUp);
        }
        finally
        {
            Interlocked.Decrement(ref _reading);
        }
    }

    /// <summary>最後に渡された抜ける合図と、それに止める指示を足したもの (<see cref="Stopper"/>)</summary>
    private (Func<bool> GiveUp, Func<bool> Combined)? _stopper;

    /// <summary>
    /// 止める指示が出たか、<paramref name="giveUp"/> が立ったら抜ける合図。**使い回す。** 読むたびに作ると確保が積もる
    /// (読む側は同じ合図を渡し続ける。TunerPool の Lease)
    /// </summary>
    private Func<bool> Stopper(Func<bool>? giveUp)
    {
        if (giveUp is null) return _stopped ??= () => _closed;
        if (_stopper is { } cached && cached.GiveUp == giveUp) return cached.Combined;
        Func<bool> combined = () => _closed || giveUp();
        _stopper = (giveUp, combined);
        return combined;
    }

    private int ReadCore(byte[] buffer, int offset, int count, Func<bool>? giveUp)
    {
        if (_piped is not null)
        {
            // 抜ける合図を渡されなければ、止める指示が出たかだけを確かめる
            var read = _piped.Read(buffer.AsSpan(offset, count), Stopper(giveUp));
            if (read is null) return 0;
            if (read > 0) return read.Value;
            if (ended?.Invoke() is { } reason) throw new IOException(reason);
            return 0;
        }

        var fd = (int)handle.DangerousGetHandle();
        // struct pollfd { int fd; short events; short revents; }
        var descriptor = stackalloc byte[8];
        while (!_closed)
        {
            if (giveUp?.Invoke() == true) return 0;
            *(int*)descriptor = fd;
            *(short*)(descriptor + 4) = PollIn;
            *(short*)(descriptor + 6) = 0;

            var ready = Sys.Poll(descriptor, 1, WakeMs);
            if (ready < 0)
            {
                var failure = Marshal.GetLastPInvokeError();
                if (failure == EIntr || failure == EAgain) continue;
                throw new IOException($"待てません ({Marshal.GetLastPInvokeErrorMessage()})");
            }
            if (ready == 0) continue;

            fixed (byte* target = &buffer[offset])
            {
                var read = Sys.ReadFd(fd, target, (nuint)count);
                if (read > 0)
                {
                    _handed = true;
                    _handedAt = Stopwatch.GetTimestamp();
                    return (int)read;
                }
                // 尽きた。理由が分かるなら添えて例外を送出する
                if (read == 0)
                {
                    if (ended?.Invoke() is { } reason) throw new IOException(reason);
                    return 0;
                }

                var failure = Marshal.GetLastPInvokeError();
                if (failure == EAgain || failure == EIntr) continue;
                if (failure == EOverflow)
                {
                    // まだ 1 バイトも受け取っていないなら、局替えの間に埋まった印 (`_handed`)
                    if (!_handed)
                    {
                        _stale++;
                        _handedAt = Stopwatch.GetTimestamp();
                        continue;
                    }
                    _overflows++;
                    // 空いた時間も採る。リングバッファの深さ (3.5 秒ぶん) と突き合わせる (`TakeOverflows`)
                    var gap = (int)Stopwatch.GetElapsedTime(_handedAt).TotalMilliseconds;
                    if (gap > _worstGap) _worstGap = gap;
                    // 溢れたぶんは捨てられている。空いた時間はここから測り直す
                    _handedAt = Stopwatch.GetTimestamp();
                    continue;
                }
                if (failure == UsbFs.Enodev)
                {
                    _gone = true;
                    throw new UsbGoneException("機材が抜かれました。挿し直してください");
                }
                throw new IOException($"読めません ({Marshal.GetLastPInvokeErrorMessage()})");
            }
        }
        return 0;
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        _closed = true;
        handle.Dispose();
        _piped?.Complete();
        base.Dispose(disposing);
    }
}

/// <summary>
/// 標準の Linux DVB (v5) で使う。**実機の PT3 はこちら** (<c>earth_pt3</c>)。
///
/// <para>
/// 開くものが 3 つある。<c>frontend</c> が選局、<c>demux</c> が「何を流すか」、
/// <c>dvr</c> が読み出し側。選局し直すのに閉じる必要があるのは 1 つも無い。
/// </para>
///
/// <para>
/// 手順は <c>recisdb</c> の DVB 側 (<c>dvbv5.rs</c>) と同じ並びにしてある。
/// あちらが libdvbv5 越しにやっていることを、ここでは ioctl で直に指定するだけ。
/// </para>
/// </summary>
public sealed unsafe class DvbTuner : ITuneDevice
{
    // linux/dvb/frontend.h
    private const uint FeSetProperty = 0x40106f52;   // _IOW('o', 82, struct dtv_properties)
    internal const uint FeGetProperty = 0x80106f53;  // _IOR('o', 83, struct dtv_properties)
    private const uint FeReadStatus = 0x80046f45;    // _IOR('o', 69, fe_status_t)
    private const uint FeSetVoltage = 0x6f43;        // _IO('o', 67)。電圧は引数にそのまま渡す
    private const uint FeHasSignal = 0x01;
    private const uint FeHasLock = 0x10;

    // ドライバが電圧を変えられないときの errno。カーネルの中の ENOTSUPP (524) がそのまま返る。
    // EOPNOTSUPP (95) を返すドライバもあり得るので、どちらも同じに扱う
    private const int Enotsupp = 524;
    private const int Eopnotsupp = 95;

    private const uint DtvTune = 1;
    private const uint DtvFrequency = 3;
    private const uint DtvModulation = 4;
    private const uint DtvBandwidthHz = 5;
    private const uint DtvInversion = 6;
    private const uint DtvSymbolRate = 8;
    private const uint DtvDeliverySystem = 17;
    private const uint DtvIsdbtPartialReception = 18;
    private const uint DtvIsdbtSoundBroadcasting = 19;
    private const uint DtvIsdbtLayerEnabled = 41;
    private const uint DtvStreamId = 42;
    private const uint DtvStatSignalStrength = 62;
    private const uint DtvStatCnr = 63;

    // enum fe_modulation の QAM_64・QAM_256・QAM_AUTO と、enum fe_spectral_inversion の INVERSION_AUTO (linux/dvb/frontend.h)
    internal const uint Qam64 = 3;
    internal const uint Qam256 = 5;
    internal const uint QamAuto = 6;
    private const uint InversionAuto = 2;

    /// <summary>enum fe_caps の FE_CAN_QAM_AUTO (linux/dvb/frontend.h)。復調器が変調を自分で見分ける</summary>
    internal const uint CanQamAuto = 0x10000;

    /// <summary>
    /// ISDB-C で試す変調の順。**ケーブルの搬送波は 64QAM と 256QAM が混ざる** (J:COM の回線で QC26 が 256QAM だった。2026-11-11)。
    /// 復調器が変調を見分けられれば (<see cref="CanQamAuto"/>) QAM_AUTO を 1 回、見分けられなければ 64QAM、256QAM の順に試す
    /// </summary>
    internal static uint[] CableModulations(uint caps) => (caps & CanQamAuto) != 0 ? [QamAuto] : [Qam64, Qam256];

    /// <summary>ISDB-C のシンボルレート (5.274 Mbaud。ITU-T J.83 Annex C)。DVB-C の機材にはボー単位で渡す</summary>
    internal const uint CableSymbolRate = 5_274_000;

    // struct dtv_stats の scale (linux/dvb/frontend.h の enum fecap_scale_params)
    private const byte FeScaleDecibel = 1;
    private const byte FeScaleRelative = 2;

    internal const int PropertySize = 76;            // packed。DeviceProbe の冒頭のコメントに実測値
    internal const int PropertyDataAt = 16;

    // linux/dvb/dmx.h
    private const uint DmxStart = 0x6f29;            // _IO('o', 41)
    private const uint DmxStop = 0x6f2a;             // _IO('o', 42)
    private const uint DmxSetPesFilter = 0x40146f2c; // _IOW('o', 44, struct dmx_pes_filter_params)
    private const uint DmxSetBufferSize = 0x6f2d;    // _IO('o', 45)

    private const int DmxInFrontend = 0;
    private const int DmxOutTsTap = 2;
    private const int DmxPesOther = 20;
    private const int DmxImmediateStart = 4;
    private const ushort AllPids = 0x2000;

    /// <summary>
    /// **dvr のリングバッファの大きさ。** 全 PID を <c>DMX_OUT_TS_TAP</c> で流すので、溜まるのは demux のフィルタではなく dvr。
    /// 既定 (≒1.8 MB) は地上波で 0.8 秒ぶんしかなく、8 MB で 3.5 秒ぶん (docs/agent.md「リングバッファが溢れても選局を続ける」)
    /// </summary>
    private const int DvrBuffer = 8 * 1024 * 1024;

    /// <summary>同期を待つ上限 (ms)。過ぎたら「電波が来ていない」。ISDB-C では 1 つの周波数・変調につき、この時間だけ待つ</summary>
    internal const int LockTimeoutMs = 5000;

    private static readonly TimeSpan LockTimeout = TimeSpan.FromMilliseconds(LockTimeoutMs);

    private readonly SafeFileHandle _frontend;
    private readonly SafeFileHandle _demux;
    private readonly DeviceStream _dvr;
    /// <summary>設定のチューナーの名前。記録の先頭に付けるためだけに持つ</summary>
    private readonly string _name;
    private readonly int? _voltage;
    /// <summary>電圧を断られた。以後は送らない (記録も 1 回だけ)</summary>
    private bool _noVoltage;
    private bool _streaming;
    /// <summary>ioctl が <c>ENODEV</c> で失敗した (<see cref="Gone"/>)</summary>
    private volatile bool _gone;
    /// <summary>ISDB-C を選局するときに渡す方式 (<see cref="DeviceProbe.CableSystem"/>)。DVB-C に対応していなければ null</summary>
    private readonly int? _cableSystem;
    /// <summary>フロントエンドの <c>caps</c> (<see cref="DeviceProbe.Caps"/>)。ISDB-C の変調の渡し方を決める (<see cref="CableModulations"/>)</summary>
    private readonly uint _caps;
    /// <summary>ISDB-C で前にロックした変調 (選局表の周波数ごと)</summary>
    private readonly Dictionary<uint, uint> _lockedModulation = [];
    /// <summary>このフロントエンドが <c>FE_HAS_SIGNAL</c> を立てると分かったか (ロックしたときに立っていた)。分かるまでは変調を全部試す (<see cref="TriesOtherModulations"/>)</summary>
    private bool _reportsSignal;
    /// <summary>直前の <see cref="WaitForLock"/> の間に読んだ status を全部 OR したもの</summary>
    private uint _seenStatus;
    /// <summary>ISDB-C を受けている間の、dvr から TSMF の TS を選んで流す処理。ほかの方式では null</summary>
    private DvbCable? _cable;

    /// <summary>ISDB-C でロックしたのに、TSMF の判定の時間切れまで dvr から TS が 1 パケットも届かなかったときの失敗の文</summary>
    public const string TsMissing = "ロックしましたが、TS が 1 パケットも届きません (dvr から TS が出てきません)";

    /// <param name="frontend">`/dev/dvb/adapter0/frontend0`。demux と dvr は同じ番号から組み立てる</param>
    /// <param name="lnb">衛星の給電 (`15v` / `11v`)。要らない構成では null</param>
    /// <param name="name">設定のチューナーの名前。無ければアダプタの名前 (`adapter0`。検出したときの名前と同じ)</param>
    public DvbTuner(string frontend, string? lnb, string? name = null)
    {
        var (adapter, number) = Split(frontend);
        _name = name ?? Path.GetFileName(adapter);
        _frontend = Sys.Must(frontend, Sys.ReadWrite | Sys.CloseOnExec);
        try
        {
            _demux = Sys.Must($"{adapter}/demux{number}", Sys.ReadWrite | Sys.CloseOnExec);
            _dvr = new DeviceStream(Sys.Must($"{adapter}/dvr{number}", Sys.ReadOnly | Sys.NonBlocking | Sys.CloseOnExec));
        }
        catch
        {
            _frontend.Dispose();
            _demux?.Dispose();
            throw;
        }

        // recisdb と同じ対応。11v→13V / 15v→18V (SEC_VOLTAGE_13 = 0, SEC_VOLTAGE_18 = 1)
        _voltage = lnb switch { "15v" => 1, "11v" => 0, _ => null };
        _cableSystem = DeviceProbe.CableSystem(DeviceProbe.Delivery((int)_frontend.DangerousGetHandle()));
        if (_cableSystem is not null) _caps = DeviceProbe.Caps((int)_frontend.DangerousGetHandle());
    }

    /// <summary>TS の読み出し側。ISDB-C では TSMF から選んだ TS (<see cref="DvbCable"/>)、ほかの方式は dvr そのもの</summary>
    public Stream Output => _cable?.Output ?? (Stream)_dvr;

    /// <summary>カーネルが持っているので、一度合わせたら合ったまま。ISDB-C は、TSMF から選んだ TS の出口が閉じたら (読む側が閉じた・形式が変わった) 選局し直す</summary>
    public bool Tuned => _streaming && _cable is not { Closed: true };

    /// <summary>
    /// frontend・demux・dvr のどれかが <c>ENODEV</c> を返したか (USB の機材が抜かれた)。
    /// 挿し直しても、抜かれる前に開いた fd は使えないままなので、TunerPool が次の選局で全部を閉じて開き直す
    /// </summary>
    public bool Gone => _gone || _dvr.Gone;

    /// <summary>J.83B は受け付けない。ISDB-C は DVB-C (Annex C か Annex A) に対応しているときだけ受け付ける</summary>
    public bool Accepts(ChannelTable.Tuning tuning) => !tuning.Cable && (!tuning.IsdbC || _cableSystem is not null);

    /// <summary>最後に ISDB-C を選局したときの TSMF の判定。選局に失敗したあとも残す。ISDB-C でないか、ロックしなかったなら null</summary>
    public TsmfSelector? Tsmf { get; private set; }

    /// <summary>最後の ISDB-C の選局で、分割 TLV を組み立てる処理 (<c>--tune</c> が数を出す)。ISDB-C でなければ null</summary>
    public SplitTlv? Tlv { get; private set; }

    /// <summary>流しているバイト列の形式。TSMF から選んだ TS が分割 TLV なら <see cref="StreamFormat.Tlv"/></summary>
    public StreamFormat Format => Tsmf?.Format ?? StreamFormat.Ts;

    /// <summary>最後の ISDB-C の選局でロックした周波数 (Hz。<c>--tune</c> が出す)。ISDB-C でないか、ロックしなかったなら null</summary>
    public uint? CableFrequency { get; private set; }

    /// <summary>最後の ISDB-C の選局でロックしたときに渡した変調 (<see cref="Qam64"/>・<see cref="Qam256"/>・<see cref="QamAuto"/>。<c>--tune</c> が出す)。ISDB-C でないか、ロックしなかったなら null</summary>
    public uint? CableModulation { get; private set; }

    /// <summary>最後の ISDB-C の選局で渡した変調 (渡した順。同じ変調は 1 つにまとめる)。<c>--tune</c> がロックしなかったときに出す</summary>
    public IReadOnlyList<uint> TriedModulations => _triedModulations;

    private readonly List<uint> _triedModulations = [];

    /// <summary>ISDB-C を選局するときの方式の名前 (<c>--tune</c> が出す)。DVB-C に対応していなければ null</summary>
    public string? CableSystemName => _cableSystem switch
    {
        ChannelTable.SysDvbcAnnexC => "DVB-C Annex C",
        ChannelTable.SysDvbcAnnexA => "DVB-C Annex A",
        _ => null,
    };

    /// <summary>
    /// ISDB-C の選局で渡す property。5.274 Mbaud で、周波数は選局表の中心周波数 (Hz)、変調は <see cref="CableModulations"/> の 1 つ。
    /// 方式は <c>SYS_DVBC_ANNEX_C</c> か <c>SYS_DVBC_ANNEX_A</c> (<see cref="DeviceProbe.CableSystem"/>)。ロールオフは方式で決まるので渡さない
    /// </summary>
    internal static List<(uint Command, uint Value)> CableProperties(int system, uint hertz, uint modulation = Qam64) =>
    [
        (DtvDeliverySystem, (uint)system),
        (DtvFrequency, hertz),
        (DtvModulation, modulation),
        (DtvSymbolRate, CableSymbolRate),
        (DtvInversion, InversionAuto),
        // これを最後に置いて初めて選局が始まる
        (DtvTune, 0),
    ];

    public void Tune(ChannelTable.Tuning tuning)
    {
        try
        {
            TuneOpened(tuning);
        }
        catch (UsbGoneException)
        {
            _gone = true;
            throw;
        }
    }

    private void TuneOpened(ChannelTable.Tuning tuning)
    {
        if (!Accepts(tuning)) throw new IOException(TunerPool.Unaccepted(null, tuning));
        var streamId = tuning.StreamId;
        // ISDB-C の TS を流す処理は、demux を止める前に止める (dvr を読んでいる間に捨てない)
        StopCable();
        Tsmf = null;
        Tlv = null;
        CableFrequency = null;
        CableModulation = null;
        _triedModulations.Clear();
        // 選局し直す間は止める。前のチャンネルの残りが混ざったまま流れると、
        // 読む側 (denpa) には途中で中身が変わったようにしか見えない
        if (_streaming)
        {
            // 選局し直しに失敗したら流していないままにする (Tuned と Signal が前のチャンネルのまま答えないように)。止められなくても同じ
            _streaming = false;
            Sys.Call(_demux, DmxStop, 0, "demux の停止");
            /*
             * **止めたうえで、dvr に残っている前のチャンネルのぶんを捨てる。** dvr のリングバッファは
             * DMX_START でも空にならず (カーネルが空にするのは開いたときと溢れを読んだときだけ)、
             * 前の利用者が抜けてから溢れるまでの数秒の間に次の選局が来ると、前のチャンネルの PAT が
             * 新しい選局の先頭に入る。衛星の局ロゴはそれを見て、当たりの中継 (BS15:16625) を「外れ」と
             * 1 週間控えていた (docs/logo.md)
             */
            _dvr.Discard();
        }

        if (tuning.IsdbC)
        {
            LockCable(tuning);
        }
        else
        {
            var properties = new List<(uint Command, uint Value)>
            {
                (DtvDeliverySystem, (uint)tuning.Delivery),
                (DtvFrequency, tuning.Frequency),
            };

            if (tuning.Satellite)
            {
                properties.Add((DtvStreamId, streamId));
                if (_voltage is { } voltage && !_noVoltage) _noVoltage = !PowerLnb(_name, voltage, SetVoltage);
            }
            else
            {
                properties.Add((DtvBandwidthHz, 6_000_000));
                // 地上波は階層が 3 つある。全部受ける (部分受信=ワンセグだけ、ではない)
                properties.Add((DtvIsdbtPartialReception, 0));
                properties.Add((DtvIsdbtSoundBroadcasting, 0));
                properties.Add((DtvIsdbtLayerEnabled, 0x07));
            }

            // これを最後に置いて初めて選局が始まる
            properties.Add((DtvTune, 0));

            SetProperties(properties);
            if (!WaitForLock()) throw new IOException(ITuneDevice.SyncFailed);
        }

        // 全 PID (0x2000) をそのまま dvr へ。選り分けるのは denpa の仕事
        StartFilter();
        _streaming = true;
        if (tuning.IsdbC) StartCable(tuning);
    }

    /// <summary>
    /// ISDB-C を DVB-C として選局し、ロックを待つ。ずらして送られることがあるチャンネル (<see cref="ChannelTable.Tuning.ShiftedFrequency"/>) は、
    /// 中心周波数でロックしなければ、ずらした周波数も試す。変調は <see cref="CableModulations"/> の順に試し、前にロックした変調を先にする
    /// (64QAM と 256QAM を試す機材で、256QAM の搬送波を選局するたびに 64QAM の時間切れを待たないため)
    /// </summary>
    private void LockCable(ChannelTable.Tuning tuning)
    {
        var system = _cableSystem ?? throw new IOException(TunerPool.Unaccepted(null, tuning));
        uint[] frequencies = tuning.ShiftedFrequency is { } shifted ? [tuning.Frequency, shifted] : [tuning.Frequency];
        var modulations = CableModulations(_caps);
        if (_lockedModulation.TryGetValue(tuning.Frequency, out var last))
            modulations = [last, .. modulations.Where(modulation => modulation != last)];
        foreach (var hertz in frequencies)
        {
            foreach (var modulation in modulations)
            {
                if (!_triedModulations.Contains(modulation)) _triedModulations.Add(modulation);
                SetProperties(CableProperties(system, hertz, modulation));
                if (!WaitForLock())
                {
                    // 電波が無ければ、ほかの変調でもロックしない。待つのを 1 回で済ませ、次の周波数へ
                    if (!TriesOtherModulations(_reportsSignal, _seenStatus)) break;
                    continue;
                }
                CableFrequency = hertz;
                CableModulation = modulation;
                _lockedModulation[tuning.Frequency] = modulation;
                return;
            }
        }
        throw new IOException(ITuneDevice.SyncFailed);
    }

    /// <summary>
    /// ドライバが報告する変調 (<c>FE_GET_PROPERTY</c> の <c>DTV_MODULATION</c>)。<c>--tune</c> が QAM_AUTO でロックしたときに読み、常駐の選局では読まない。
    /// カーネルは、ドライバに <c>get_frontend</c> があれば受けている値を読み直してから返し、無ければ渡した値 (QAM_AUTO) をそのまま返す。読めなければ null
    /// </summary>
    public uint? ReportedModulation()
    {
        if (_frontend.IsClosed) return null;
        var property = new byte[PropertySize];
        BitConverter.TryWriteBytes(property.AsSpan(0), DtvModulation);
        if (PropertiesIoctl((int)_frontend.DangerousGetHandle(), FeGetProperty, property, 1) < 0) return null;
        return BitConverter.ToUInt32(property.AsSpan(PropertyDataAt));
    }

    /// <summary>enum fe_modulation の値の名前 (linux/dvb/frontend.h の QAM_16 = 1〜QAM_AUTO = 6)。<c>--tune</c> が出す</summary>
    internal static string ModulationName(uint modulation) => modulation switch
    {
        1 => "16QAM",
        2 => "32QAM",
        Qam64 => "64QAM",
        4 => "128QAM",
        Qam256 => "256QAM",
        QamAuto => "QAM_AUTO",
        _ => $"変調の値 {modulation}",
    };

    /// <summary>
    /// <c>--tune</c> が ISDB-C で出す変調。ロックしたら渡した変調を出し、QAM_AUTO でロックしたらドライバが報告した値 (<see cref="ReportedModulation"/>) を出す。
    /// 報告が読めないか QAM_AUTO のままなら、自動と出す。ロックしなかったら試した変調を並べる
    /// </summary>
    internal static string CableModulationLabel(uint? locked, uint? reported, IReadOnlyList<uint> tried)
    {
        if (locked is not { } modulation)
            return tried.Count == 0 ? "変調 -" : $"試した変調 {string.Join("・", tried.Select(ModulationName))}";
        if (modulation != QamAuto) return ModulationName(modulation);
        return reported is { } value && value != QamAuto
            ? $"{ModulationName(value)} (QAM_AUTO でロックし、ドライバが報告した変調)"
            : "変調は自動 (QAM_AUTO。ドライバが変調を報告しなかった)";
    }

    /// <summary>
    /// ISDB-C でロックしなかった変調のあとに、同じ周波数でほかの変調を試すか。
    /// QAM_AUTO の無い復調器は 64QAM と 256QAM を順に試すので、放送の無いチャンネルでは時間切れを 2 回待つことになる。
    /// 待つ間に <c>FE_HAS_SIGNAL</c> を一度も読まなければ、その周波数に電波は来ていないとみて試さない。<c>FE_HAS_CARRIER</c> は、変調が違うと立たない復調器があるので見ない。
    /// <c>FE_HAS_SIGNAL</c> を立てないドライバもあるので、立てると分かる (一度ロックして立っていた) までは全部試す
    /// </summary>
    internal static bool TriesOtherModulations(bool reportsSignal, uint seenStatus) =>
        !reportsSignal || (seenStatus & FeHasSignal) != 0;

    /// <summary>
    /// ISDB-C で、dvr から読んだ TS を TSMF の処理に通して流し始め (<see cref="DvbCable"/>)、判定を待つ。
    /// 判定の扱いは IT930x の受信機と同じ (<see cref="It930xTuner.TsmfFailure"/>)。失敗したら TS を止めて、例外を送出する
    /// </summary>
    private void StartCable(ChannelTable.Tuning tuning)
    {
        var tsmf = new TsmfSelector(tuning.TsmfIndex);
        var tlv = new SplitTlv();
        Tsmf = tsmf;
        Tlv = tlv;
        _dvr.Begin();
        _cable = new DvbCable(_dvr.Read, tsmf, tlv, _name);
        var decision = tsmf.Wait(TsmfSelector.TimeoutMs);
        if (decision is TsmfDecision.Selected or TsmfDecision.Passthrough) return;
        StopCable();
        _streaming = false;
        var failure = It930xTuner.TsmfFailure(tsmf, decision, TsMissing);
        try
        {
            Sys.Call(_demux, DmxStop, 0, "demux の停止");
            _dvr.Discard();
        }
        catch (IOException e)
        {
            // 伝えるのは TSMF の判定の失敗のほう。止められなかったことは記録に残す
            if (e is UsbGoneException) _gone = true;
            Log.Write($"[{_name}] {e.Message}");
        }
        throw new IOException(failure);
    }

    /// <summary>ISDB-C の TS を流す処理を止める。dvr の溢れと、読む側が詰まって捨てたパケットがあれば記録に残す</summary>
    private void StopCable()
    {
        if (_cable is not { } cable) return;
        _cable = null;
        cable.Stop();
        var (overflows, worst, _) = _dvr.TakeOverflows();
        if (overflows > 0) Log.Write($"[{_name}] dvr のリングバッファが {overflows} 回溢れました (読む側がいちばん長く空いたのは {worst} ms)");
        if (cable.Dropped > 0) Log.Write($"[{_name}] 読む側が詰まって、TSMF から選んだ TS を {cable.Dropped} パケット捨てました");
    }

    /// <summary>
    /// LNB の電源を出す。**選局の property (<c>DTV_VOLTAGE</c>) には入れず、先に別の呼び出しで送る。**
    ///
    /// <para>
    /// カーネルは <c>FE_SET_PROPERTY</c> の property を前から順に当て、1 つでも失敗すると
    /// そこで全体を失敗にする (<c>dvb_frontend.c</c> の <c>dvb_frontend_handle_ioctl</c>)。
    /// <c>DTV_VOLTAGE</c> は中で <c>FE_SET_VOLTAGE</c> を呼ぶだけで、ドライバに
    /// <c>set_voltage</c> が無いと <c>-ENOTSUPP</c> になる。PLEX PX-BCUD (em28xx + tc90522) が
    /// そうで、一緒に入れると選局ごと落ちる。別の呼び出しにしておけば、断られても選局は進められる。
    /// </para>
    ///
    /// <para>
    /// 出せない機材 (<c>ENOTSUPP</c> / <c>EOPNOTSUPP</c>) なら記録に残して false を返す。
    /// 呼ぶ側は以後送らないので、記録は 1 回で済む。それ以外の失敗は例外を送出する。
    /// </para>
    /// </summary>
    /// <param name="setVoltage"><c>FE_SET_VOLTAGE</c> を呼び、成功なら 0、失敗なら errno を返す</param>
    internal static bool PowerLnb(string name, int voltage, Func<int, int> setVoltage)
    {
        var errno = setVoltage(voltage);
        if (errno == 0) return true;
        if (errno == UsbFs.Enodev) throw new UsbGoneException("機材が抜かれました。挿し直してください");
        if (errno is not (Enotsupp or Eopnotsupp))
        {
            throw new IOException($"LNB の電源の切り替えに失敗しました ({Marshal.GetPInvokeErrorMessage(errno)})");
        }
        Log.Write($"[{name}] この機材は LNB の電源を出せません。電源を出さずに選局します");
        return false;
    }

    private int SetVoltage(int voltage) =>
        Sys.Ioctl((int)_frontend.DangerousGetHandle(), FeSetVoltage, voltage) < 0 ? Marshal.GetLastPInvokeError() : 0;

    /// <summary>
    /// 受信の状態 (<c>FE_READ_STATUS</c>) と、C/N と強度 (1 回の <c>FE_GET_PROPERTY</c> で <c>DTV_STAT_CNR</c> と <c>DTV_STAT_SIGNAL_STRENGTH</c>)。
    /// **dB や dBm に直すのはドライバ。** カーネルの DVB の API (uAPI) は C/N を 0.001 dB 刻み (<c>FE_SCALE_DECIBEL</c>) か、ドライバが決めた 0〜65535 の相対値
    /// (<c>FE_SCALE_RELATIVE</c>) で返す。どちらでもないドライバ (測れない) は C/N を null にする。ioctl を 2 つ呼ぶだけで、dvr の読み出しには触らない
    /// </summary>
    public TunerSignal? Signal()
    {
        if (!_streaming || _frontend.IsClosed) return null;
        // 読んでいる間に閉じられても、番号を使い回した別のファイルに ioctl を送らないように
        var added = false;
        _frontend.DangerousAddRef(ref added);
        try
        {
            return Read((int)_frontend.DangerousGetHandle());
        }
        finally
        {
            if (added) _frontend.DangerousRelease();
        }
    }

    private TunerSignal? Read(int fd)
    {
        uint status = 0;
        if (Sys.Ioctl(fd, FeReadStatus, (nint)(&status)) < 0)
        {
            if (Marshal.GetLastPInvokeError() == UsbFs.Enodev) _gone = true;
            return null;
        }
        var locked = (status & FeHasLock) != 0;
        var properties = new byte[PropertySize * 2];
        BitConverter.TryWriteBytes(properties.AsSpan(0), DtvStatCnr);
        BitConverter.TryWriteBytes(properties.AsSpan(PropertySize), DtvStatSignalStrength);
        if (PropertiesIoctl(fd, FeGetProperty, properties, 2) < 0) return new TunerSignal(locked, null, TunerSignal.Db);
        return Stats(locked, properties);
    }

    /// <summary>
    /// <c>DTV_STAT_CNR</c> と <c>DTV_STAT_SIGNAL_STRENGTH</c> の結果 (struct dtv_property。packed) を、この順に 2 つ並べたものを読む。
    /// **強度は dBm (<c>FE_SCALE_DECIBEL</c>。0.001 dBm 刻み) で返すドライバのものだけ使う。** 相対値はドライバごとの尺度で dBm に直せないので出さない
    /// </summary>
    internal static TunerSignal Stats(bool locked, ReadOnlySpan<byte> properties)
    {
        var cnr = Cnr(locked, properties[..PropertySize]);
        var (scale, value) = Stat(properties[PropertySize..]);
        return scale == FeScaleDecibel ? cnr with { StrengthDbm = value / 1000.0 } : cnr;
    }

    /// <summary><c>DTV_STAT_CNR</c> の結果 (struct dtv_property。packed) を読む</summary>
    internal static TunerSignal Cnr(bool locked, ReadOnlySpan<byte> property)
    {
        var (scale, value) = Stat(property);
        return scale switch
        {
            FeScaleDecibel => new TunerSignal(locked, value / 1000.0, TunerSignal.Db),
            FeScaleRelative => new TunerSignal(locked, (ulong)value, TunerSignal.Raw),
            _ => new TunerSignal(locked, null, TunerSignal.Db),
        };
    }

    /// <summary>
    /// struct dtv_property の <c>u.st</c> を読む。<see cref="PropertyDataAt"/> から <c>u8 len</c> と
    /// <c>struct dtv_stats { u8 scale; s64 svalue; }</c> の並び。使うのは先頭 (全体の値) だけ。
    /// 値が 1 つも無ければ scale を 0 (<c>FE_SCALE_NOT_AVAILABLE</c>) にする
    /// </summary>
    private static (byte Scale, long Value) Stat(ReadOnlySpan<byte> property) =>
        property[PropertyDataAt] == 0
            ? ((byte)0, 0L)
            : (property[PropertyDataAt + 1], BitConverter.ToInt64(property[(PropertyDataAt + 2)..]));

    private void SetProperties(List<(uint Command, uint Value)> properties)
    {
        var payload = new byte[PropertySize * properties.Count];
        for (var index = 0; index < properties.Count; index++)
        {
            var at = index * PropertySize;
            BitConverter.TryWriteBytes(payload.AsSpan(at), properties[index].Command);
            BitConverter.TryWriteBytes(payload.AsSpan(at + PropertyDataAt), properties[index].Value);
        }
        if (PropertiesIoctl((int)_frontend.DangerousGetHandle(), FeSetProperty, payload, (uint)properties.Count) < 0) throw Sys.Failed("選局");
    }

    /// <summary>
    /// <c>struct dtv_properties { u32 num; struct dtv_property *props; }</c> を組んで、<c>FE_SET_PROPERTY</c> か <c>FE_GET_PROPERTY</c> の ioctl を呼ぶ。
    /// <paramref name="properties"/> は struct dtv_property (packed) を <paramref name="count"/> 個並べたもの。ioctl の戻り値を返す
    /// </summary>
    internal static int PropertiesIoctl(int fd, uint request, byte[] properties, uint count)
    {
        var header = new byte[16];
        BitConverter.TryWriteBytes(header.AsSpan(0), count);
        fixed (byte* props = properties)
        fixed (byte* headerAt = header)
        {
            BitConverter.TryWriteBytes(header.AsSpan(8), (long)props);
            return Sys.Ioctl(fd, request, (nint)headerAt);
        }
    }

    /// <summary>
    /// 同期するまで待つ。
    ///
    /// <para>
    /// **待たずに読み始めてはいけない。** 同期前の dvr からは何も出ないか、
    /// 崩れたものが出る。総当たりのスキャンはここで待つのをやめる時間がそのまま
    /// 一周の長さになるので、短めにしてある。同期したら true、上限を過ぎたら false
    /// </para>
    /// </summary>
    private bool WaitForLock()
    {
        uint status = 0;
        _seenStatus = 0;
        // 時刻ではなく経過時間で測る (待っている間に NTP が時刻を戻しても、待ちが延びない)
        var waited = Stopwatch.StartNew();
        while (waited.Elapsed < LockTimeout)
        {
            // 細かく見る。同期は 200 ms ほどで来るので、100 ms 刻みだと
            // その半分が待つだけの時間になる (カーネルは選局のたびに
            // status を 0 に戻すので、前のチャンネルの同期を読み取ることはない)
            Thread.Sleep(10);
            if (Sys.Ioctl((int)_frontend.DangerousGetHandle(), FeReadStatus, (nint)(&status)) >= 0)
            {
                _seenStatus |= status;
                if ((status & FeHasLock) == 0) continue;
                if ((status & FeHasSignal) != 0) _reportsSignal = true;
                return true;
            }
            // 抜かれたら、上限まで待っても同期しない
            if (Marshal.GetLastPInvokeError() == UsbFs.Enodev) throw Sys.Failed("受信の状態の読み取り");
        }
        return false;
    }

    private void StartFilter()
    {
        /*
         * **断られても続ける。** 大きくできなくても選局は通るので、
         * 例外にすると「溢れにくくする」ために選局を落とすことになる (古いカーネルや別のドライバが断ることもある)
         */
        if (Sys.Ioctl((int)_dvr.Handle.DangerousGetHandle(), DmxSetBufferSize, DvrBuffer) < 0)
        {
            Log.Write($"[{_name}] dvr のバッファを広げられませんでした ({Marshal.GetLastPInvokeErrorMessage()})");
        }

        // struct dmx_pes_filter_params { __u16 pid; enum input; enum output; enum pes_type; __u32 flags; }
        var filter = new byte[20];
        BitConverter.TryWriteBytes(filter.AsSpan(0), AllPids);
        BitConverter.TryWriteBytes(filter.AsSpan(4), DmxInFrontend);
        BitConverter.TryWriteBytes(filter.AsSpan(8), DmxOutTsTap);
        BitConverter.TryWriteBytes(filter.AsSpan(12), DmxPesOther);
        BitConverter.TryWriteBytes(filter.AsSpan(16), DmxImmediateStart);

        fixed (byte* filterAt = filter) Sys.Call(_demux, DmxSetPesFilter, (nint)filterAt, "demux の指定");
        Sys.Call(_demux, DmxStart, 0, "demux の開始");
    }

    /// <summary>`/dev/dvb/adapter0/frontend0` を「どの adapter の何番目か」に割る</summary>
    internal static (string Adapter, string Number) Split(string frontend)
    {
        var name = Path.GetFileName(frontend);
        if (!name.StartsWith("frontend", StringComparison.Ordinal))
        {
            throw new ArgumentException($"DVB のデバイスではありません: {frontend}");
        }
        return (Path.GetDirectoryName(frontend) ?? "/dev/dvb/adapter0", name["frontend".Length..]);
    }

    public void Dispose()
    {
        // ISDB-C の TS を流す処理は、dvr を閉じる前に止める (閉じた fd を読ませない)
        StopCable();
        // 先に読み出し側を閉じる。demux を止めてから閉じると、dvr で待っている
        // 読む側の待ちが終わらないまま残る
        _dvr.Dispose();
        _demux.Dispose();
        _frontend.Dispose();
    }
}
