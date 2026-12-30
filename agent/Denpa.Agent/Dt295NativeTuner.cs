using System.Diagnostics;
using System.IO.Pipelines;

namespace Denpa.Agent;

/// <summary>
/// bulk IN から来たバイト列を 188 バイトのパケットにする。機材のプログラムは 188 バイトずつを隙間なく送るので、先頭の 0x47 から切るだけ。
/// 先頭が 0x47 でなければ 1 バイト捨てる (捨てた数は <see cref="Discarded"/>)
/// </summary>
internal sealed class NativeTsFramer
{
    private byte[] _store = new byte[8192 * 8];
    private int _used;

    public long Discarded { get; private set; }

    /// <summary>
    /// <see cref="Push"/> と同じく 188 バイトのパケットを取り出すが、同期バイトが続く範囲を 1 回でまとめて渡す (パケットごとの呼び出しとコピーを省く)。
    /// 前の呼び出しの残り (188 バイト未満) があれば、それを 1 パケットに埋めるぶんだけ <see cref="Push"/> で読み、続きは <paramref name="data"/> を直接読む。
    /// 足りない端数だけ持ち越す
    /// </summary>
    public void PushRuns(ReadOnlySpan<byte> data, Action<ReadOnlySpan<byte>> sink)
    {
        // 埋めるたびに 1 パケット渡すか、同期のずれを捨てて data を 1 バイト以上読む
        while (_used > 0 && data.Length > 0)
        {
            var take = Math.Min(188 - _used, data.Length);
            Push(data[..take], sink);
            data = data[take..];
        }
        if (_used > 0) return;
        var at = 0;
        while (true)
        {
            var start = TsSync.FindSingle(data, at);
            Discarded += start - at;
            at = start;
            if (data.Length - at < TsSync.Packet) break;
            at = TsSync.RunEnd(data, start);
            sink(data[start..at]);
        }
        var rest = data[at..];
        if (rest.Length > _store.Length) Array.Resize(ref _store, rest.Length);
        rest.CopyTo(_store);
        _used = rest.Length;
    }

    public void Push(ReadOnlySpan<byte> data, Action<ReadOnlySpan<byte>> sink)
    {
        if (_used + data.Length > _store.Length) Array.Resize(ref _store, Math.Max(_store.Length * 2, _used + data.Length));
        data.CopyTo(_store.AsSpan(_used));
        _used += data.Length;
        var stored = _store.AsSpan(0, _used);
        var at = 0;
        while (true)
        {
            var start = TsSync.FindSingle(stored, at);
            Discarded += start - at;
            at = start;
            if (_used - at < TsSync.Packet) break;
            sink(stored.Slice(at, TsSync.Packet));
            at += TsSync.Packet;
        }
        _store.AsSpan(at, _used - at).CopyTo(_store);
        _used -= at;
    }
}

/// <summary>
/// TS を 1 回流すぶん。取り込みを設定して始め (<see cref="Dt295NativeBoard"/>)、EP 0x81 の転送要求を出しっぱなしにして 188 バイトのパケットを取り出し、
/// <see cref="Pipe"/> に詰める。流している間は、別のスレッドで機材のプログラムに要求を送り続ける (1 回の要求で <see cref="KickPackets"/> 個のパケットを bulk IN へ送らせる)。
/// 要求を送っている間は制御転送が機材の中の処理の終わりまで返らない。通常の要求は <see cref="KickPackets"/> 個 (256 KiB。30 Mbps で約 70 ms、地上波で約 125 ms) で、
/// 実機の試験では 30 Mbps を欠けなく送れ、ホストの CPU 時間も少なかった (32 個にすると CS22 の 6 秒で 313 ms から 797 ms に増えた)。
/// 取り込みを始めてから <see cref="InitialKickWindow"/> (600 ms) は、機材のプログラムでカードを送受信する形 (<see cref="Dt295NativeLink.CardProgram"/>) のときだけ <see cref="InitialKickPackets"/> 個 (32 KiB) にして最初の ECM の待ちを抑え、
/// その後は同じ機材のカードが読み書きしている間 (<see cref="Dt295NativeLink.CardBusy"/>) だけ <see cref="CardKickPackets"/> 個 (64 KiB) にする。
/// 実機 (PIX-DT295) では、地上波の切り替え直後の ECM の応答の中央値が 122 ms から 92 ms に縮み、CS18・CS22 (各 20 秒の復号付き) と地上波・BS15 の切り替えで連続性の飛びは 0 回だった
/// </summary>
internal sealed class Dt295NativeStream
{
    private const byte Endpoint = 0x81;

    /// <summary>1 本の転送要求の大きさと数 (8 KiB を 64 本)。以前の方式 (mAgicVISION のファームウェアを入れる方式) のときに実機で測って決めた値</summary>
    private const int TransferSize = 8192;

    private const int Depth = 64;

    private const int ReadTimeoutMs = 100;

    /// <summary>1 回の要求で送らせるパケット数 (512 バイトずつ)。カードが読み書きしていないとき</summary>
    internal const uint KickPackets = 512;

    /// <summary>取り込みを始めてから最初の ECM 応答を待たせないための 1 回の要求のパケット数 (32 KiB。地上波 16.8 Mbps で約 15 ms、BS/CS 30 Mbps で約 8 ms)。<see cref="Dt295NativeLink.CardProgram"/> のときだけ使う</summary>
    internal const uint InitialKickPackets = 64;

    /// <summary>取り込みを始めてから <see cref="InitialKickPackets"/> を使う時間。取り込みを始めてから 600 ms で通常の <see cref="KickPackets"/> / <see cref="CardKickPackets"/> へ戻す</summary>
    internal static readonly TimeSpan InitialKickWindow = TimeSpan.FromMilliseconds(600);

    internal static uint SelectKickPackets(bool cardBusy, bool cardProgram, TimeSpan sinceBegin) =>
        cardProgram && sinceBegin < InitialKickWindow ? InitialKickPackets
        : cardBusy ? CardKickPackets
        : KickPackets;

    /// <summary>
    /// カードが読み書きしている間の 1 回の要求のパケット数。
    ///
    /// <para>
    /// **小さくすると TS を取りこぼし、大きくするとカードの応答を読むのが遅れる。** カードの読み書きの制御転送が続く間は、
    /// TS の要求がロックを譲るので進まず、機材の取り込みのリング (192 KiB。37 Mbps で約 42 ms) が溢れる。
    /// 要求が大きいと、その間カードの受信 FIFO (32 バイト。19200 ボーで約 17 ms) を読めない。
    /// 128 個 (64 KiB) は、ホストがカードの UART を 1 バイトずつ読み書きしていたときに実機で測った値 (#2413)。
    /// CS18 (37 Mbps) の 40 秒で、32 個だと連続性の飛びが 8142 個、64 個だと 1593 個、128 個だと 0 個。BS15 (24 Mbps) の 90 秒、
    /// 地上波 (T28) のライブ 40 秒、全 108 局の 15〜20 秒ずつでも 0 個だった。
    /// いまはカードの送受信を機材のプログラムに実行させる (<see cref="Dt295NativeLink.CardProgram"/>) ので、1 ブロックの制御転送は数回になり、
    /// TS の要求が譲る時間は短い。この形では、実機の BS15・地上波 (T22) に加え (#2413)、CS18・CS22 (各 20 秒の復号付き) でも連続性の飛びが 0 個だった
    /// </para>
    /// </summary>
    internal const uint CardKickPackets = 128;

    /// <summary>B 階層のロックから取り込みを始めたとき、受信の確認が通ったあとも TEI=1 のパケットを捨てる時間。確認の直前に復調を出たパケットが、取り込みのリングと要求を通って届き終わるまでの余裕 (docs/agent.md)</summary>
    internal static readonly TimeSpan PostConfirmTeiDrop = TimeSpan.FromMilliseconds(250);

    private const int PumpTimeoutMs = 10_000;

    private readonly Pipe _pipe = TsBuffer.New();
    private readonly Dt295NativeDevice _device;
    private readonly IUsbInStream _in;
    private readonly Action _stalled;
    private readonly string _name;
    private readonly Thread _reader;
    private readonly Thread _kicker;
    private readonly ManualResetEventSlim _first = new();
    private readonly Lock _teardownGate = new();
    private Thread? _watcher;
    private Dt295NativeBoard.CaptureSaved? _capture;
    private Dt295NativeBoard.EndpointSaved? _endpoint;
    private bool _capturing;
    private bool _tornDown;

    /// <summary>取り込みの設定を書き始めた (<see cref="ArmCapture"/>)。機材に数えてもらい、戻し終えたら数から外す (<see cref="EndCapture"/>)</summary>
    private bool _armed;

    /// <summary>取り込みの設定・端点の開始・取り込みの開始が、制御転送の失敗で途中で止まった。どこまで書いたか分からないので、戻しても数から外さない</summary>
    private bool _armBroken;
    private long _beganAt;
    private readonly TaskCompletionSource _confirmed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private volatile bool _dropTei;
    private long _droppedBefore;
    private long _droppedAfter;
    private volatile bool _stopped;
    private volatile bool _ended;
    private volatile string? _reason;

    public DeviceStream Output { get; }

    public bool Ended => _ended;

    public string? Reason => _reason;

    /// <summary>受信の確認が通ると完了する (<see cref="ITuneDevice.Confirmed"/>)</summary>
    public Task Confirmed => _confirmed.Task;

    /// <summary>最初の TS を詰めた時刻 (Stopwatch)。まだなら 0</summary>
    public long FirstAt { get; private set; }

    private Dt295NativeStream(Dt295NativeDevice device, IUsbInStream input, string name, Action stalled)
    {
        _device = device;
        _in = input;
        _name = name;
        _stalled = stalled;
        Output = new DeviceStream(_pipe.Reader, () => _reason);
        // Linux のスレッド名は 15 文字まで。CPU 時間をスレッドごとに見分けるため、機材の名前は付けない (--dt295-probe)
        _reader = new Thread(Read) { IsBackground = true, Name = "dt295-ts" };
        _kicker = new Thread(Kick) { IsBackground = true, Name = "dt295-kick" };
    }

    /// <summary>
    /// 取り込みの設定と端点の開始までを済ませ、読み出し側を開く。**取り込みはまだ始めない** (TS は出ない)。選局のあとの受信の確認の間に呼んで、
    /// 取り込みを始められたら (受信の確認が通るか、地上波の B 階層のロック) すぐ <see cref="Begin"/> できるようにする。どちらも来なければ <see cref="Abort"/>
    /// </summary>
    public static Dt295NativeStream Prepare(Dt295NativeDevice device, string name, Action stalled)
    {
        var stream = new Dt295NativeStream(device, device.Usb.OpenInStream(Endpoint, TransferSize, Depth), name, stalled);
        try
        {
            stream.ArmCapture();
        }
        catch
        {
            stream.Abort();
            throw;
        }
        return stream;
    }

    /// <summary>
    /// 機材のプログラムの状態を戻し、取り込みを始めて、読み出しと要求を動かす。TS はここから出る (<see cref="Prepare"/> のあと)。
    /// <paramref name="deadline"/> (<see cref="Environment.TickCount64"/>) があれば、地上波の受信の確認をまだ待っている。確認を続けて、通ってから
    /// <paramref name="teiDrop"/> (ふだんは <see cref="PostConfirmTeiDrop"/>) まで TEI=1 のパケットを捨て、期限までに通らなければ <see cref="ITuneDevice.SyncFailed"/> で終える
    /// </summary>
    public void Begin(long? deadline, TimeSpan teiDrop)
    {
        // 失敗したら呼んだ側が Abort する (Dt295NativeTuner.Tune)
        _dropTei = deadline is not null;
        _device.Board.ResetPumpState();
        try
        {
            using (_device.Timeline.Step("取り込みの開始", "0x1902010 = 0x02000000")) _device.Board.StartCapture();
        }
        catch (IOException error) when (error is not Dt295NativeException)
        {
            // 開始の書き込みが機材に効いたかどうか分からない。取り込みが動いたままかもしれないので、戻しても数から外さない (EndCapture)
            _armBroken = true;
            throw;
        }
        _capturing = true;
        _beganAt = Stopwatch.GetTimestamp();
        _reader.Start();
        _kicker.Start();
        // 受信の確認を見るスレッドは、止めるときに読み出しと要求のスレッドを待つので、その 2 つのあとに動かす
        if (deadline is not { } until)
        {
            _confirmed.SetResult();
            return;
        }
        _watcher = new Thread(() => WatchLock(until, teiDrop)) { IsBackground = true, Name = "dt295-lock" };
        _watcher.Start();
    }

    /// <summary><see cref="Begin"/> の前に取りやめる。設定を戻して、読み出し側を閉じる</summary>
    public void Abort()
    {
        TeardownCapture();
        Output.Dispose();
    }

    private void TeardownCapture()
    {
        lock (_teardownGate)
        {
            if (_tornDown) return;
            _tornDown = true;
            EndCapture();
            _in.Dispose();
        }
    }

    private void ArmCapture()
    {
        var board = _device.Board;
        var timeline = _device.Timeline;
        _device.CaptureArmed();
        _armed = true;
        try
        {
            using (timeline.Step("取り込みの設定", "仕様書 8.1.3。28 項目を書いて読み戻す")) _capture = board.ConfigureCapture();
        }
        catch (IOException error) when (error is not Dt295NativeException)
        {
            // ConfigureCapture は、読み戻しが違ったとき (Dt295NativeException) だけ自分で戻す
            _armBroken = true;
            throw;
        }
        try
        {
            using (timeline.Step("端点の開始", "仕様書 8.3.1")) _endpoint = board.StartEndpoint();
        }
        catch (IOException)
        {
            // StartEndpoint は自分で戻さない。保護レジスタを書いたあとで失敗すると、どこまで書いたか分からない
            _armBroken = true;
            throw;
        }
    }

    /// <summary>
    /// 取り込みを止めて、端点と取り込みの設定を戻す。制御転送が一時的に失敗したあと (<see cref="Dt295NativeLink.Dead"/>) も試す。
    /// 機材が初期化されていた (<see cref="Dt295NativeLink.Lost"/>) ときは何も書かない。
    /// 戻しきれなければ機材に数えたまま残し、機材を閉じるときに hook を残させる (<see cref="Dt295NativeDevice.CaptureEnded"/>)
    /// </summary>
    private void EndCapture()
    {
        var board = _device.Board;
        if (!_armed) return;
        _armed = false;
        try
        {
            var stopped = true;
            if (!_device.Link.Lost)
            {
                if (_capturing) stopped = board.StopCapture();
                if (_endpoint is not null) board.StopEndpoint(_endpoint);
                if (_capture is not null) board.RestoreCapture(_capture);
            }
            if (_device.Link.Lost || (stopped && !_armBroken)) _device.CaptureEnded();
            else if (!stopped) Log.Write($"[{_name}] 取り込みを止められませんでした (0x1902010 が 1 秒たっても 0 に戻りません)");
        }
        catch (Exception error) when (error is IOException or TimeoutException or ObjectDisposedException)
        {
            Log.Write($"[{_name}] 取り込みを止められませんでした ({error.Message})");
        }
        _capturing = false;
        _endpoint = null;
        _capture = null;
    }

    /// <summary>最初の TS を待つ。来なければ false</summary>
    public bool WaitFirst(TimeSpan timeout)
    {
        _first.Wait(timeout);
        return FirstAt != 0;
    }

    private void Read()
    {
        var raw = new byte[TransferSize * Depth];
        var framer = new NativeTsFramer();
        var writer = _pipe.Writer;
        try
        {
            while (!_stopped)
            {
                var got = _in.Read(raw, ReadTimeoutMs);
                if (got == 0) continue;
                var wrote = false;
                // 同期が続く範囲ごとにまとめて詰める (パケットごとのコピーと呼び出しを省く)
                framer.PushRuns(raw.AsSpan(0, got), run =>
                {
                    if (!_dropTei)
                    {
                        run.CopyTo(writer.GetSpan(run.Length));
                        writer.Advance(run.Length);
                        wrote = true;
                        return;
                    }
                    var confirmed = _confirmed.Task.IsCompleted;
                    var span = writer.GetSpan(run.Length);
                    var written = 0;
                    for (var at = 0; at + TsSync.Packet <= run.Length; at += TsSync.Packet)
                    {
                        var pkt = run.Slice(at, TsSync.Packet);
                        if ((pkt[1] & 0x80) != 0)
                        {
                            if (confirmed) _droppedAfter++;
                            else _droppedBefore++;
                            continue;
                        }
                        pkt.CopyTo(span.Slice(written, TsSync.Packet));
                        written += TsSync.Packet;
                    }
                    if (written > 0)
                    {
                        writer.Advance(written);
                        wrote = true;
                    }
                });
                if (!wrote) continue;
                if (FirstAt == 0)
                {
                    FirstAt = Stopwatch.GetTimestamp();
                    _first.Set();
                }
                if (!Flush(writer)) return;
            }
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException)
        {
            if (error is UsbGoneException) _device.Fail(error);
            End(error is UsbGoneException ? $"{error.Message}。挿し直してください" : $"TS を読めません ({error.Message})");
        }
        finally
        {
            _ended = true;
            _first.Set();
            writer.Complete();
        }
    }

    private void Kick()
    {
        try
        {
            while (!_stopped && !_ended)
            {
                var packets = SelectKickPackets(_device.Link.CardBusy, _device.Link.CardProgram, Stopwatch.GetElapsedTime(_beganAt));
                var reply = _device.Link.Pump(packets, _device.IdlePolls, PumpTimeoutMs);
                if (reply.Result == Dt295NativePrograms.ResultBadWrite)
                {
                    Break($"リングの書き込み位置 0x{reply.WritePosition:X} が長さ以上です (取り込みの異常)");
                    return;
                }
                if (reply.Result == Dt295NativePrograms.ResultIdle) Thread.Sleep(1);
            }
        }
        catch (Exception error) when (error is IOException or TimeoutException or InvalidOperationException)
        {
            if (error is UsbGoneException) _device.Fail(error);
            Break($"受信を続けられません ({error.Message})");
        }
    }

    /// <summary>要求のスレッドから流すのを終える。最初の TS を待っている選局 (<see cref="WaitFirst"/>) にも、上限まで待たせずに理由を返す</summary>
    private void Break(string reason)
    {
        End(reason);
        _ended = true;
        _first.Set();
        Output.Stop();
    }

    /// <summary>書いたぶんを渡す (<see cref="TsBuffer.Flush(PipeWriter, Func{bool}, Action)"/>)。読む側がいないと判定したら終わる</summary>
    private bool Flush(PipeWriter writer) => TsBuffer.Flush(writer, () => _stopped, () =>
    {
        _ended = true;
        _stalled();
    });

    private void End(string reason)
    {
        if (_stopped) return;
        _reason ??= reason;
        Log.Write($"[{_name}] {reason}");
    }

    /// <summary>地上波の受信の確認を <paramref name="deadline"/> まで続ける (<see cref="Begin"/>)。通れば <paramref name="teiDrop"/> のあと TEI=1 を捨てるのをやめる</summary>
    private void WatchLock(long deadline, TimeSpan teiDrop)
    {
        try
        {
            while (!_stopped && !_ended)
            {
                if (_device.Frontend.IsTerrestrialLocked())
                {
                    _confirmed.SetResult();
                    var confirmedAt = Stopwatch.GetTimestamp();
                    while (!_stopped && !_ended && Stopwatch.GetElapsedTime(confirmedAt) < teiDrop) Thread.Sleep(10);
                    _dropTei = false;
                    return;
                }
                if (Environment.TickCount64 > deadline)
                {
                    Halt(ITuneDevice.SyncFailed);
                    return;
                }
                Thread.Sleep(Dt295NativeFrontend.TerrestrialPollMs);
            }
        }
        catch (Exception error) when (error is IOException or TimeoutException or ObjectDisposedException or InvalidOperationException)
        {
            if (error is UsbGoneException) _device.Fail(error);
            Halt($"受信の確認を続けられませんでした ({error.Message})");
        }
    }

    /// <summary>
    /// 受信の確認のスレッドから流すのを終える。理由は <see cref="_stopped"/> を立てる前に残し (<see cref="End"/>)、<see cref="Output"/> は止めずに
    /// 読み出しのスレッドの <see cref="PipeWriter.Complete"/> で読む側へ理由を返す
    /// </summary>
    private void Halt(string reason)
    {
        End(reason);
        _ended = true;
        _stopped = true;
        JoinAndTeardown();
    }

    /// <summary>要求と読み出しのスレッドが終わるのを待ち、取り込みを止めて設定を戻す</summary>
    private void JoinAndTeardown()
    {
        if (_kicker.IsAlive) _kicker.Join(TimeSpan.FromSeconds(3));
        _reader.Join(TimeSpan.FromSeconds(2));
        TeardownCapture();
    }

    /// <summary>止める。要求と読み出しを止め、取り込みを止めて設定を戻し、読んでいる途中の呼び出しが戻ってからバッファを閉じる</summary>
    public void Stop()
    {
        _stopped = true;
        ChildTs.Close(Output, () =>
        {
            _watcher?.Join(TimeSpan.FromSeconds(5));
            JoinAndTeardown();
            if (_droppedBefore + _droppedAfter > 0)
            {
                Log.Write($"[{_name}] 受信の確認の前後に TEI=1 のパケットを捨てました (確認前 {_droppedBefore} 個、確認後 {_droppedAfter} 個)");
            }
        });
        _ended = true;
    }
}

/// <summary>
/// PIX-DT295 のチューナー (地上波・BS・CS。復調は地上波と衛星の 2 つだが、TS を出すのは 1 つずつ)。
/// 機材は復号しないので、TS はスクランブルのまま出す (B25 はエージェントが復号する)。機材は最初の選局で取り、捨てる (<see cref="Dispose"/>) まで持つ。
/// 読む側が詰まって止めたときと、機材が使えなくなった (USB が抜けたなど) ときは返す
/// </summary>
public sealed class Dt295NativeTuner : ITuneDevice
{
    /// <summary>受信の確認を待つ上限 (地上波を B 階層のロックから始めたときも、確認が通るまでの期限)。地上波は約 0.56 秒、衛星は約 0.1 秒で確認が通った (実機)</summary>
    internal static readonly TimeSpan LockWait = TimeSpan.FromSeconds(10);

    /// <summary>取り込み開始から最初の TS を待つ上限。取り込みを始めて約 3 ms で出た (実機)</summary>
    internal static readonly TimeSpan FirstTs = TimeSpan.FromSeconds(5);

    /// <summary><see cref="LockWait"/>。テストだけが短くする</summary>
    internal TimeSpan LockTimeout { get; set; } = LockWait;

    /// <summary><see cref="FirstTs"/>。テストだけが短くする</summary>
    internal TimeSpan FirstTsTimeout { get; set; } = FirstTs;

    /// <summary><see cref="Dt295NativeStream.PostConfirmTeiDrop"/>。テストだけが変える</summary>
    internal TimeSpan TeiDropAfterConfirm { get; set; } = Dt295NativeStream.PostConfirmTeiDrop;

    private readonly string _name;
    private readonly Func<Dt295NativeDevice> _acquire;
    private readonly Action? _closeIdle;
    private readonly Lock _gate = new();
    private Dt295NativeDevice? _device;
    private Dt295NativeStream? _stream;
    private bool _satellite;

    /// <summary>最後に合わせて取り込みを始めたもの (どの機材で、どのチャンネルか)。選局が途中で失敗したか、最初の TS が来なければ null。理由を残して終わったストリームのあとは、次の <see cref="Tune"/> で null にする。取り込みを始めたあとで受信の確認が通らなかったときも同じ</summary>
    private (Dt295NativeDevice Device, ChannelTable.Tuning Tuning, uint StreamId)? _last;

    /// <summary>同じチャンネルのまま受信が続いているかを確かめる時間の上限 (受かっていれば地上波は 1 周、衛星は数周で済む)</summary>
    internal static readonly TimeSpan StillLockedWait = TimeSpan.FromMilliseconds(30);

    /// <summary>設定の device (画面に出す理由の持ち主のキー)</summary>
    private readonly string _key;

    public Dt295NativeTuner(string port, string? name = null)
        : this(name ?? $"{Dt295.Model} {port}", () => Dt295NativeDevice.Acquire(port), () => Dt295NativeDevice.CloseIfIdle(port), Dt295.Device(port))
    {
    }

    internal Dt295NativeTuner(string name, Func<Dt295NativeDevice> acquire, Action? closeIdle = null, string? key = null)
    {
        _name = name;
        _acquire = acquire;
        _closeIdle = closeIdle;
        _key = key ?? name;
    }

    public Stream Output => _stream?.Output ?? throw new InvalidOperationException($"{_name} はまだ選局していません");

    public bool Tuned
    {
        get
        {
            lock (_gate) return _stream is { Ended: false };
        }
    }

    public Task Confirmed
    {
        get
        {
            lock (_gate) return _stream?.Confirmed ?? Task.CompletedTask;
        }
    }

    internal Dt295NativeDevice? Device => _device;

    public void Tune(ChannelTable.Tuning tuning)
    {
        // 開いたままの機材 (カードリーダーが開いたものも) が、OS のスリープからの復帰などで初期化されていたか、USB がつながり直して前のハンドルが
        // 使えなくなっていたら、開き直して 1 回だけ選局し直す。失敗した選局が機材を返す (Dead で Faulted) ので、2 回目は Acquire が開き直す
        try
        {
            TuneOnce(tuning);
        }
        catch (Exception error) when (error is Dt295NativeLostException or UsbGoneException)
        {
            TuneOnce(tuning);
        }
    }

    private void TuneOnce(ChannelTable.Tuning tuning)
    {
        var streamId = tuning.StreamId;
        lock (_gate)
        {
            // 前の受信の途中で使えなくなった (USB が抜けた) 機材は返して、開き直す
            if (_stream is { Reason: not null }) _last = null;
            Stop(release: _device is { Faulted: true });
            try
            {
                _device ??= _acquire();
            }
            catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException or TimeoutException)
            {
                // 開けない、設定を書けない。空いているときも画面に出す
                TunerNotice.Set(_key, this, error.Message);
                throw new IOException(error.Message, error);
            }
            TunerNotice.Clear(_key, this);
            var device = _device;
            var timeline = device.Timeline;
            // 同じ機材のカードの準備を、選局と並べて始める (選局と受信の確認を待つ間に、カードの電源投入から T=1 の取り決めまでを進める)
            device.WarmCard();
            using var whole = timeline.Step("選局から最初の TS まで");
            Dt295NativeStream? prepared = null;
            // 受信の確認の期限 (Environment.TickCount64)。地上波を B 階層のロックから始め、確認をまだ待っているときだけ
            long? deadline = null;
            var before = _last;
            _last = null;
            try
            {
                var frontend = device.Frontend;
                _satellite = tuning.Satellite;
                var tsid = streamId == ChannelTable.NoStreamId ? null : (int?)streamId;
                // 同じ機材が同じチャンネルに合ったまま (機材は開いたまま) なら、選局を省いて、受信が続いているかだけ確かめる
                var reuse = false;
                if (before is { } was && ReferenceEquals(was.Device, device) && was.Tuning == tuning && was.StreamId == streamId
                    && frontend.IsTuned(tuning.Satellite, tuning.Satellite ? tuning.Frequency : ChannelTable.Khz(tuning.Frequency)))
                {
                    using (timeline.Step("同じチャンネル: 受信が続いているかを確かめる", "選局を省く"))
                    {
                        reuse = tuning.Satellite
                            ? frontend.WaitSatelliteLock(StillLockedWait, tsid)
                            : frontend.WaitTerrestrialLock(StillLockedWait);
                    }
                }
                if (!reuse)
                {
                    if (tuning.Satellite)
                    {
                        using (timeline.Step("選局 (衛星の周波数の設定)", "仕様書 7.3.2")) frontend.TuneSatellite(tuning.Frequency);
                    }
                    else
                    {
                        using (timeline.Step("選局 (地上波の周波数の設定)", "仕様書 7.2.2")) frontend.TuneTerrestrial(ChannelTable.Khz(tuning.Frequency));
                    }
                }
                // 取り込みの設定は、受信の確認を待つ間に済ませておく (TS はまだ出ない)
                prepared = Dt295NativeStream.Prepare(device, _name, () => Task.Run(Stall));
                // 取り込みを始めるのは、衛星は受信の確認 (7.3.4) が済んでから、地上波は B 階層のロックから 15 ms 待ってから (B 階層が無い局は受信の確認から)
                if (!reuse)
                {
                    if (tuning.Satellite)
                    {
                        if (!frontend.WaitSatelliteLock(LockTimeout, tsid)) throw new IOException(ITuneDevice.SyncFailed);
                    }
                    else
                    {
                        var until = Environment.TickCount64 + (long)LockTimeout.TotalMilliseconds;
                        var start = frontend.WaitTerrestrialStart(LockTimeout);
                        if (start == Dt295NativeFrontend.TerrestrialStart.None) throw new IOException(ITuneDevice.SyncFailed);
                        if (start == Dt295NativeFrontend.TerrestrialStart.LayerB) deadline = until;
                    }
                }
                prepared.Begin(deadline, TeiDropAfterConfirm);
                _stream = prepared;
                prepared = null;
                _last = (device, tuning, streamId);
            }
            catch (Exception error) when (error is IOException or InvalidOperationException or TimeoutException)
            {
                prepared?.Abort();
                if (error is UsbGoneException) device.Fail(error);
                Stop(release: device.Faulted);
                if (error is IOException) throw;
                throw new IOException(error.Message, error);
            }
            // TEI=1 を捨てている間は、受信の確認の期限まで待つ (確認が通るまで、全部のパケットに TEI=1 が付いていることがある)。
            // 期限の間際に B 階層がロックしても FirstTs は待つ (確認が通らなければ、期限で受信の確認のスレッドが止める)
            var firstWait = deadline is { } end ? TimeSpan.FromMilliseconds(Math.Max(FirstTsTimeout.TotalMilliseconds, end - Environment.TickCount64)) : FirstTsTimeout;
            bool arrived;
            using (timeline.Step("最初の TS を待つ", "取り込みを始めてから、読み取り側が最初のパケットを詰めるまで")) arrived = _stream.WaitFirst(firstWait);
            if (!arrived)
            {
                // 受信の確認が通ったのに TS が来ないのは、電波ではなく取り込みが止まっている
                var reason = _stream.Reason ?? (deadline is null || _stream.Confirmed.IsCompleted ? $"選局から {firstWait.TotalSeconds:0} 秒、TS が来ません" : ITuneDevice.SyncFailed);
                Stop(release: false);
                // 次に同じチャンネルを選局するとき、選局を省かずにやり直す
                _last = null;
                throw new IOException(reason);
            }
        }
    }

    /// <summary>
    /// いま受けているチャンネルの受信の状態と C/N の生の値 (<see cref="Dt295NativeFrontend.Signal"/>。dB にするのは <see cref="TunerSignal.Tc90522Db"/>)。
    /// 受けていなければ null。I2C を読むだけで、受信中の TS には影響しない
    /// </summary>
    public Dt295Signal? Signal()
    {
        lock (_gate) return _stream is { Ended: false } && _device is { } device ? device.Frontend.Signal(_satellite) : null;
    }

    TunerSignal? ITuneDevice.Signal() => Signal() is { } signal ? TunerSignal.From(signal) : null;

    /// <summary>いま受けている側の復調のレジスタ 0x00〜0xFF の読み値 (診断用)。受けていなければ null</summary>
    public byte[]? DumpDemod()
    {
        lock (_gate) return _stream is { Ended: false } && _device is { } device ? device.Frontend.DumpDemod(_satellite) : null;
    }

    private void Stall()
    {
        lock (_gate)
        {
            if (_stream is { Ended: true }) Stop(release: true);
        }
    }

    /// <summary>流すのをやめる (取り込みを止める)。<paramref name="release"/> なら機材も返す</summary>
    private void Stop(bool release)
    {
        var stream = _stream;
        _stream = null;
        stream?.Stop();
        var device = _device;
        if (!release || device is null) return;
        _device = null;
        device.Release();
    }

    /// <summary>捨てる (定義が変わった・止める)。機材はカードが使っていなければ閉じる</summary>
    public void Dispose()
    {
        lock (_gate) Stop(release: true);
        _closeIdle?.Invoke();
        // 開けなかった理由を、捨てたあとまで画面に残さない (XboxOneTuner・AsicenTuner と同じ)
        TunerNotice.Clear(_key, this);
    }
}
