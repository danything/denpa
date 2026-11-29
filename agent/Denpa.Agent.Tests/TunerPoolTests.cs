using TUnit.Assertions.Enums;

namespace Denpa.Agent.Tests;

/*
 * 定義を書き換える (Replace)・止める (CloseAll) のと、選局・読み出しが重なったとき。
 *
 * 偽のチューナー (FakeTuner) は、選局と読み出しの最中に閉じられたか、閉じたあとに使われたかを数える。
 * 本物なら閉じた fd を読むところ。選局と 1 回の読み出しに掛かる時間はテストごとに決める。
 *
 * **固まったら失敗にする。** Timeout が効くのはテストが Task を返してからなので、
 * 各テストは最初に `await Task.Yield()` する。待つところには打ち切りの合図 (cancel) を渡す
 */
[Timeout(30_000)]
public class TunerPoolTests
{
    internal sealed class FakeTuner : ITuneDevice
    {
        private readonly TimeSpan _tune;
        private readonly Ts _output;
        private int _busy;
        private volatile bool _closed;

        /// <summary>選局すると同期せずに例外を送出する (電波が届いていないチューナー)</summary>
        public bool Deaf { get; init; }

        /// <summary>選局すると、電源を入れ直すまで使えないと答える (ブリッジの溢れが立ったままの IT930x の機材)</summary>
        public bool Unusable { get; init; }

        /// <summary>選局すると、ロックしたのにこの受信機だけ TS が届かないと答える (同じ機材のほかの受信機には TS が届いている IT930x の機材)</summary>
        public bool Stalled { get; init; }

        /// <summary>設定されていれば、その回数のパケットを返したあとに読み出しで <see cref="ITuneDevice.SyncFailed"/> を送出する</summary>
        public int? FailReadAfterPackets { get; set; }

        /// <summary>true のあいだ <see cref="RegisterSyncConfirmed"/> で確認を後回しにし、<see cref="ConfirmSync"/> で通知する</summary>
        public bool DeferConfirm { get; set; }

        private Action? _onConfirmed;

        public bool RegisterSyncConfirmed(Action onConfirmed)
        {
            lock (Tuning)
            {
                if (!DeferConfirm) return false;
                _onConfirmed += onConfirmed;
                return true;
            }
        }

        public void ConfirmSync()
        {
            Action? cb;
            lock (Tuning)
            {
                DeferConfirm = false;
                cb = _onConfirmed;
                _onConfirmed = null;
            }
            cb?.Invoke();
        }

        public FakeTuner(string path, TimeSpan tune, TimeSpan read, StreamFormat format = StreamFormat.Ts, byte[]? content = null)
        {
            Path = path;
            _tune = tune;
            Format = format;
            _output = new Ts(this, read);
            Content = content;
        }

        public string Path { get; }

        /// <summary>TLV なら、読み出しは TLV のヌルパケットを返す (<see cref="NullTlv"/>)</summary>
        public StreamFormat Format { get; }

        /// <summary>TLV のヌルパケット (長さ 96)。188 バイトの並びにならない長さにして、デスクランブラに通していないことを確かめる</summary>
        public static readonly byte[] NullTlv = [0x7F, 0xFF, 0x00, 0x60, .. new byte[0x60]];
        public int Tunes;
        /// <summary>選局か読み出しの最中に閉じられた回数</summary>
        public int ClosedWhileBusy;
        /// <summary>閉じたあとに選局・読み出しを始めた回数</summary>
        public int UsedAfterClose;
        public bool Closed => _closed;
        /// <summary>TS の読み出しが返すパケットの並び。くり返し 1 パケットずつ返す。null ならヌルパケット</summary>
        public byte[]? Content { get; }
        private int _at;
        private int _reads;
        public readonly ManualResetEventSlim Tuning = new();

        private void Enter()
        {
            if (_closed) Interlocked.Increment(ref UsedAfterClose);
            Interlocked.Increment(ref _busy);
        }

        private void Exit() => Interlocked.Decrement(ref _busy);

        public void Tune(ChannelTable.Tuning tuning)
        {
            Enter();
            try
            {
                Interlocked.Increment(ref Tunes);
                if (Unusable) throw new TunerUnusableException("電源を抜いて入れ直してください");
                if (Stalled) throw new TunerStalledException(It930xTuner.TsMissing);
                if (Deaf) throw new IOException(ITuneDevice.SyncFailed);
                Tuning.Set();
                Thread.Sleep(_tune);
            }
            finally
            {
                Exit();
            }
        }

        public Stream Output => _output;

        public bool Tuned => true;

        public void Dispose()
        {
            if (Volatile.Read(ref _busy) > 0) Interlocked.Increment(ref ClosedWhileBusy);
            _closed = true;
        }

        /// <summary>1 回の読み出しに <c>read</c> だけ掛けて、ヌルパケットを 1 つ返す</summary>
        private sealed class Ts(FakeTuner owner, TimeSpan read) : Stream
        {
            public override int Read(byte[] buffer, int offset, int count)
            {
                owner.Enter();
                try
                {
                    Thread.Sleep(read);
                    if (owner.FailReadAfterPackets is { } limit && Interlocked.Increment(ref owner._reads) > limit)
                    {
                        throw new IOException(ITuneDevice.SyncFailed);
                    }
                    if (owner.Format == StreamFormat.Tlv)
                    {
                        NullTlv.CopyTo(buffer.AsSpan(offset));
                        return NullTlv.Length;
                    }
                    var packet = buffer.AsSpan(offset, 188);
                    if (owner.Content is { } content)
                    {
                        content.AsSpan(owner._at, 188).CopyTo(packet);
                        owner._at = (owner._at + 188) % content.Length;
                        return 188;
                    }
                    packet.Clear();
                    packet[0] = 0x47;
                    packet[1] = 0x1F;
                    packet[2] = 0xFF;
                    packet[3] = 0x10;
                    return 188;
                }
                finally
                {
                    owner.Exit();
                }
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
        }
    }

    /// <summary>偽のチューナーを開くプール。開いたものはデバイスの名前ごとに残す</summary>
    private sealed class Rig
    {
        private readonly List<FakeTuner> _opened = [];

        /// <param name="deaf">選局しても同期しないデバイス</param>
        /// <param name="firstTs">最初の TS を待つ上限 (<see cref="TunerPool.FirstTsLimit"/>)。省くと本物と同じ</param>
        public Rig(IReadOnlyList<TunerSpec> specs, TimeSpan tune, TimeSpan read, StreamFormat format = StreamFormat.Ts, byte[]? content = null, IReadOnlySet<string>? deaf = null, TimeSpan? firstTs = null, IReadOnlySet<string>? unusable = null, IReadOnlySet<string>? stalled = null)
        {
            Pool = new TunerPool(specs, () => { }, new TuneOptions(), spec =>
            {
                var tuner = new FakeTuner(spec.Device!, tune, read, format, content)
                {
                    Deaf = deaf?.Contains(spec.Device!) == true,
                    Unusable = unusable?.Contains(spec.Device!) == true,
                    Stalled = stalled?.Contains(spec.Device!) == true,
                };
                lock (_opened) _opened.Add(tuner);
                return tuner;
            })
            {
                FirstTsLimit = firstTs ?? TunerPool.FirstTsWait,
            };
        }

        public TunerPool Pool { get; }

        public IReadOnlyList<FakeTuner> Opened(string path)
        {
            lock (_opened) return [.. _opened.Where(tuner => tuner.Path == path)];
        }
    }

    private static TunerSpec Spec(string name, string device) => new(name, ["GR"], false, device);

    /// <summary>最初の TS が届くまで待つ</summary>
    private static async Task FirstChunk(Sink sink, CancellationToken cancel) => await sink.Reader.ReadAsync(cancel);

    /// <summary>読み出しが終わるまで読み、理由を返す</summary>
    private static async Task<string?> Drain(Sink sink, CancellationToken cancel)
    {
        await foreach (var _ in sink.Reader.ReadAllAsync(cancel)) { }
        return sink.FailedWith;
    }

    private static Task<T> Background<T>(Func<T> work) =>
        Task.Factory.StartNew(work, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    [Test]
    public async Task 読み出し中に定義を書き換えると_読み出しが止まってから閉じる(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(100));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);

            rig.Pool.Replace([Spec("A", "fake:b")]);

            var a = rig.Opened("fake:a").Single();
            await Assert.That(a.Closed).IsTrue();
            await Assert.That(a.ClosedWhileBusy).IsEqualTo(0);
            await Assert.That(a.UsedAfterClose).IsEqualTo(0);
            await Assert.That(await Drain(sink, cancel)).IsEqualTo("チューナーの設定が変わりました");
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [Test]
    public async Task 選局中に定義を書き換えると_選局が終わってから閉じ_その間も取り合いのロックを塞がない(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.FromSeconds(1), TimeSpan.FromMilliseconds(10));
        try
        {
            var opening = Background(() => rig.Pool.Open("GR", "T27", 3, "epg T27"));
            // 偽のチューナーは選局の中で開かれるので、現れるまで待つ
            FakeTuner? a = null;
            while (a is null)
            {
                cancel.ThrowIfCancellationRequested();
                a = rig.Opened("fake:a").SingleOrDefault();
                await Task.Delay(10, cancel);
            }
            await Assert.That(a.Tuning.Wait(TimeSpan.FromSeconds(5), cancel)).IsTrue();

            var replacing = Background(() =>
            {
                rig.Pool.Replace([Spec("A", "fake:b")]);
                return true;
            });
            await Task.Delay(100, cancel);
            // 閉じるのを待っている間も、チューナーの一覧はすぐ返る
            var clock = System.Diagnostics.Stopwatch.StartNew();
            rig.Pool.Status();
            await Assert.That(replacing.IsCompleted).IsFalse().Because("選局が終わるまで閉じずに待つ");
            await Assert.That(clock.ElapsedMilliseconds < 300).IsTrue().Because($"{clock.ElapsedMilliseconds} ms 掛かった");

            await replacing.WaitAsync(TimeSpan.FromSeconds(10), cancel);
            var sink = await opening.WaitAsync(TimeSpan.FromSeconds(10), cancel);

            await Assert.That(a.Closed).IsTrue();
            await Assert.That(a.ClosedWhileBusy).IsEqualTo(0);
            await Assert.That(a.UsedAfterClose).IsEqualTo(0);
            await Assert.That(await Drain(sink, cancel)).IsEqualTo("チューナーの設定が変わりました");
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /*
     * 取り上げた側は、前の読み出しが止まるのをロックの外で待つ (Lease.Await)。その間に定義が並べ替わると、
     * 取り上げた側はロックの中で写した古い定義のデバイスを開き、新しい定義の 0 番に残していた
     */
    [Test]
    public async Task 取り上げを待つ間に定義が並べ替わっても_古い定義のデバイスを開かない(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(300));
        try
        {
            var low = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(low, cancel);

            var high = Background(() => rig.Pool.Open("GR", "T28", 10, "rec 1"));
            // 取り上げられたら、取り上げた側は前の読み出し (1 回 300 ms) が止まるのを待っている
            await Assert.That(await Drain(low, cancel)).IsEqualTo(TunerPool.PreemptedBy("rec 1"));
            rig.Pool.Replace([Spec("B", "fake:b"), Spec("A", "fake:a")]);

            var stale = await high.WaitAsync(TimeSpan.FromSeconds(10), cancel);
            await Assert.That(await Drain(stale, cancel)).IsEqualTo("チューナーの設定が変わりました");

            // 0 番を名指しすると、新しい定義のデバイス (fake:b) で選局する
            var again = rig.Pool.Open("GR", "T27", 3, "epg T27", pin: "fake:b");
            await FirstChunk(again, cancel);
            await Assert.That(rig.Opened("fake:a").Count).IsEqualTo(1);
            await Assert.That(rig.Opened("fake:b").Single().Tunes).IsEqualTo(1);

            var a = rig.Opened("fake:a").Single();
            await Assert.That(a.ClosedWhileBusy).IsEqualTo(0);
            await Assert.That(a.UsedAfterClose).IsEqualTo(0);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [Test]
    public async Task 止めるときは_読み出しと選局が終わってから閉じる(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.FromMilliseconds(500), TimeSpan.FromMilliseconds(100));
        var reading = rig.Pool.Open("GR", "T27", 3, "epg T27");
        await FirstChunk(reading, cancel);
        var opening = Background(() => rig.Pool.Open("GR", "T28", 3, "epg T28"));
        FakeTuner? b = null;
        while (b is null)
        {
            cancel.ThrowIfCancellationRequested();
            b = rig.Opened("fake:b").SingleOrDefault();
            await Task.Delay(10, cancel);
        }
        await Assert.That(b.Tuning.Wait(TimeSpan.FromSeconds(5), cancel)).IsTrue();

        rig.Pool.CloseAll();
        await opening.WaitAsync(TimeSpan.FromSeconds(10), cancel);

        foreach (var tuner in rig.Opened("fake:a").Concat(rig.Opened("fake:b")))
        {
            await Assert.That(tuner.Closed).IsTrue();
            await Assert.That(tuner.ClosedWhileBusy).IsEqualTo(0).Because(tuner.Path);
            await Assert.That(tuner.UsedAfterClose).IsEqualTo(0).Because(tuner.Path);
        }
    }

    [Test]
    public async Task TLV_はデスクランブラに通さずにそのまま配り_共有に入った利用者にも同じ形式を返す(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10), StreamFormat.Tlv);
        try
        {
            var first = rig.Pool.Open("GR", "T27", 3, "rec 1");
            var chunk = await first.Reader.ReadAsync(cancel);
            // デスクランブラは 188 バイトのパケットに区切るので、96 バイトのまま届けば通していない
            await Assert.That(chunk.AsSpan(0, FakeTuner.NullTlv.Length).SequenceEqual(FakeTuner.NullTlv)).IsTrue();
            await Assert.That(chunk.Length % FakeTuner.NullTlv.Length).IsEqualTo(0);
            await Assert.That(first.Format).IsEqualTo(StreamFormat.Tlv);
            await Assert.That(first.ContentType).IsEqualTo("application/x-arib-tlv");

            // 同じチャンネルは選局し直さずに共有する。形式は選局したときのまま
            var second = rig.Pool.Open("GR", "T27", 3, "live 1");
            await FirstChunk(second, cancel);
            await Assert.That(second.ContentType).IsEqualTo("application/x-arib-tlv");
            await Assert.That(rig.Opened("fake:a").Single().Tunes).IsEqualTo(1);
            first.Leave();
            second.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [Test]
    public async Task TS_の_Content_Type_は今までの_video_MP2T(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            await Assert.That(sink.Format).IsEqualTo(StreamFormat.Ts);
            await Assert.That(sink.ContentType).IsEqualTo("video/MP2T");
            sink.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [Test]
    public async Task J83B_は_IT930x_の機材のほかでは選局せずに断る()
    {
        await Task.Yield();
        // 種別に SKY を入れても、IT930x の機材でなければ ISDB の選局として渡さない
        var rig = new Rig([new TunerSpec("A", ["SKY"], false, "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var error = Assert.Throws<IOException>(() => rig.Pool.Open(ChannelTable.Sky, "H40", 3, "scan H40"));
            await Assert.That(error.Message).Contains("it930x: の受信機だけ");
            await Assert.That(rig.Opened("fake:a").Single().Tunes).IsEqualTo(0);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [Test]
    public async Task ISDB_C_は_受け付けない機材では選局せずに断る()
    {
        await Task.Yield();
        // 種別に CATV を入れても、IT930x の機材でなければ ISDB-T の選局として渡さない
        var rig = new Rig([new TunerSpec("A", [ChannelTable.Catv], false, "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var error = Assert.Throws<IOException>(() => rig.Pool.Open(ChannelTable.Catv, "QC30:1", 3, "scan QC30:1"));
            await Assert.That(error.Message).Contains("QC30:1 (ISDB-C) を選局できるのは it930x: の受信機と、DVB-C に対応した DVB の機材だけ");
            await Assert.That(rig.Opened("fake:a").Single().Tunes).IsEqualTo(0);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /*
     * 選局表に無い名前は、チューナーを取る前に断る (#1578)。前は取ってから断っていたので、前のバージョンの衛星の名前 (BS15_0) の
     * ライブが、番組表の取得からチューナーを取り上げてから「選局表にありません」で終わっていた
     */
    [Test]
    public async Task 選局表に無い名前は_チューナーを取らずに断る(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([new TunerSpec("A", ["GR", "BS"], false, "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var low = rig.Pool.Open("GR", "T27", 1, "epg T27");
            await FirstChunk(low, cancel);

            var error = Assert.Throws<IOException>(() => rig.Pool.Open("BS", "BS15_0", 10, "live BS/BS15_0"));
            await Assert.That(error.Message).IsEqualTo(ChannelTable.NotInTable("BS15_0"));
            // 番組表の取得は取り上げられずに続き、機材は開き直さない
            await Assert.That(low.FailedWith).IsNull();
            await FirstChunk(low, cancel);
            var a = rig.Opened("fake:a").Single();
            await Assert.That(a.Tunes).IsEqualTo(1);
            low.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /*
     * 同期しなかったら別のチューナーで選局し直す (Open の SyncTries・Pick の tried)。
     * 偽のチューナーの Deaf は、選局すると「同期しませんでした」の例外を送出する
     */
    private static Rig Deaf(IReadOnlyList<TunerSpec> specs, params string[] deaf) =>
        new(specs, TimeSpan.Zero, TimeSpan.FromMilliseconds(1), deaf: deaf.ToHashSet());

    private static int Tunes(Rig rig, string path) => rig.Opened(path).Sum(tuner => tuner.Tunes);

    /// <summary>
    /// **最初の TS が上限までに届かなければ、選局を終えて理由を返し、次の選局では選局し直す** (<see cref="TunerPool.FirstTsLimit"/>)。
    /// 本番で、名指しのライブが PX-MLT8PE の受信機に入ったまま答えを返さず、同じ名指しのリクエストし直しもその選局を共有して止まり続けた
    /// </summary>
    [Test]
    public async Task 最初の_TS_が上限までに届かなければ選局を終えて理由を返し_次は選局し直す(CancellationToken cancel)
    {
        await Task.Yield();
        // 1 回の読み出しが上限より長く掛かる (TS が届かない受信機)
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromSeconds(2), firstTs: TimeSpan.FromMilliseconds(300));
        try
        {
            var live = rig.Pool.Open("GR", "T27", 4, "live GR/T27", pin: "fake:a");
            await Assert.That(await Drain(live, cancel)).Contains("A: ").And.Contains("TS が届きませんでした");
            await Assert.That(rig.Pool.Status()[0]!["channel"]).IsNull();

            // 共有せずに、選局し直す (合っている印が残っていれば、選局し直さずに同じ読み出しを始めていた)
            var again = rig.Pool.Open("GR", "T27", 4, "live GR/T27", pin: "fake:a");
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(2);
            again.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**TS が届いた選局は、上限を過ぎても終えない**</summary>
    [Test]
    public async Task TS_が届いた選局は上限を過ぎても終えない(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10), firstTs: TimeSpan.FromMilliseconds(300));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            await Task.Delay(600, cancel);
            await Assert.That(sink.FailedWith).IsNull();
            await Assert.That(rig.Pool.Status()[0]!["channel"]!["channel"]!.GetValue<string>()).IsEqualTo("T27");
            sink.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**同期しなければ、同じ組の空いているチューナーで選局し直してから答える**</summary>
    [Test]
    public async Task 同期しなければ同じ組の空いているチューナーで選局し直す(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = Deaf([Spec("A", "fake:a"), Spec("B", "fake:b")], "fake:a");
        try
        {
            var sink = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(sink, cancel);

            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(1);
            await Assert.That(Tunes(rig, "fake:b")).IsEqualTo(1);
            await Assert.That(rig.Pool.Status()[1]!["channel"]!["channel"]!.GetValue<string>()).IsEqualTo("T26");
            await Assert.That(rig.Pool.Status()[0]!["channel"]).IsNull();
            sink.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **どのチューナーでも同期しなければ、試したチューナーの名前を並べて同じ文言で返す。** 試すのは <see cref="TunerPool.SyncTries"/> 台まで
    /// </summary>
    [Test]
    public async Task どれでも同期しなければ試したチューナーを並べて返し_上限より多くは試さない()
    {
        await Task.Yield();
        var rig = Deaf([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], "fake:a", "fake:b", "fake:c");
        try
        {
            var error = Assert.Throws<IOException>(() => rig.Pool.Open("GR", "T26", 3, "epg T26"));

            await Assert.That(error.Message).IsEqualTo($"A・B: {ITuneDevice.SyncFailed}");
            await Assert.That(Tunes(rig, "fake:c")).IsEqualTo(0);
            await Assert.That(rig.Pool.Status().All(tuner => tuner!["channel"] is null)).IsTrue();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **選局し直すのは、同じ組の空いているチューナーだけ。** 受けられる種別の違うチューナー (別の組) へは移らず、
    /// 取り合いで後に回る利用者がいるチューナーからも取り上げない。名指しとスキャンは選局し直さない。どれも最初の失敗をそのまま返す
    /// </summary>
    [Test]
    [Arguments("other group")]
    [Arguments("in use")]
    [Arguments("pin")]
    [Arguments("scan")]
    public async Task 別の組_使用中_名指し_スキャンでは選局し直さない(string scene, CancellationToken cancel)
    {
        await Task.Yield();
        TunerSpec b = scene == "other group" ? new("B", ["GR", "BS"], false, "fake:b") : Spec("B", "fake:b");
        var rig = Deaf([Spec("A", "fake:a"), b], "fake:a");
        try
        {
            Sink? logo = null;
            if (scene == "in use")
            {
                logo = rig.Pool.Open("GR", "T27", 1, "logo T27", pin: "fake:b");
                await FirstChunk(logo, cancel);
            }
            var use = scene == "scan" ? "scan T26" : "epg T26";
            string? pin = scene == "pin" ? "fake:a" : null;

            var error = Assert.Throws<IOException>(() => rig.Pool.Open("GR", "T26", 3, use, pin: pin));

            await Assert.That(error.Message).IsEqualTo($"A: {ITuneDevice.SyncFailed}");
            await Assert.That(Tunes(rig, "fake:b")).IsEqualTo(scene == "in use" ? 1 : 0);
            logo?.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **同期しなかったチューナーは、同じチャンネルでは組の後ろに回す。** 次の選局は、空いていても先に試さない。ほかのチャンネルの順は変えない
    /// </summary>
    [Test]
    public async Task 同期しなかったチューナーは同じチャンネルでは後ろに回す(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = Deaf([Spec("A", "fake:a"), Spec("B", "fake:b")], "fake:a");
        try
        {
            var first = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(first, cancel);
            // 選局を終え、デバイスも手放す (もう合っているチューナーを先に使う段を外す)
            rig.Pool.CloseAll();

            var again = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(again, cancel);
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(1);
            await Assert.That(Tunes(rig, "fake:b")).IsEqualTo(2);
            rig.Pool.CloseAll();

            // ほかのチャンネルは元の順で A から試す
            var other = rig.Pool.Open("GR", "T28", 3, "epg T28");
            await FirstChunk(other, cancel);
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(2);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    private static Rig Unusable(IReadOnlyList<TunerSpec> specs, IReadOnlySet<string>? deaf, params string[] unusable) =>
        new(specs, TimeSpan.Zero, TimeSpan.FromMilliseconds(1), deaf: deaf, unusable: unusable.ToHashSet());

    /// <summary>
    /// **電源を入れ直すまで使えないと答えたチューナーは、試した数に入れずに選局し直し、どのチャンネルでも後ろに回す** (ブリッジの溢れが立ったままの IT930x の機材。PX-MLT8PE)。
    /// 同期しなかったときの上限 (<see cref="TunerPool.SyncTries"/>) より多く並んでいても、使えるチューナーまで選局し直す
    /// </summary>
    [Test]
    public async Task 使えないと答えたチューナーは数えずに選局し直し_どのチャンネルでも後ろに回す(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = Unusable([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], null, "fake:a", "fake:b");
        try
        {
            var first = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(first, cancel);
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(1);
            await Assert.That(Tunes(rig, "fake:b")).IsEqualTo(1);
            await Assert.That(rig.Pool.Status()[2]!["channel"]!["channel"]!.GetValue<string>()).IsEqualTo("T26");
            first.Leave();
            rig.Pool.CloseAll();

            // ほかのチャンネルでも、使えないと答えたチューナーは試さない
            var other = rig.Pool.Open("GR", "T28", 3, "epg T28");
            await FirstChunk(other, cancel);
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(1);
            await Assert.That(Tunes(rig, "fake:b")).IsEqualTo(1);
            await Assert.That(Tunes(rig, "fake:c")).IsEqualTo(2);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    private static Rig Stalled(IReadOnlyList<TunerSpec> specs, IReadOnlySet<string>? deaf, params string[] stalled) =>
        new(specs, TimeSpan.Zero, TimeSpan.FromMilliseconds(1), deaf: deaf, stalled: stalled.ToHashSet());

    /// <summary>
    /// **その受信機だけ TS が届かなかったチューナーは、試した数に入れずに同じ組の空いているチューナーで選局し直す** (IT930x で、並べて選局したほかの受信機には TS が届いている)。
    /// そのチャンネルでは後ろに回すが、使えないことにはしない (ほかのチャンネルは元の順で試す)
    /// </summary>
    [Test]
    public async Task その受信機だけ_TS_が届かなければ別のチューナーで選局し直し_使えないことにはしない(CancellationToken cancel)
    {
        await Task.Yield();
        var rig = Stalled([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], null, "fake:a", "fake:b");
        try
        {
            var first = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(first, cancel);
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(1);
            await Assert.That(Tunes(rig, "fake:b")).IsEqualTo(1);
            await Assert.That(rig.Pool.Status()[2]!["channel"]!["channel"]!.GetValue<string>()).IsEqualTo("T26");
            first.Leave();
            rig.Pool.CloseAll();

            // ほかのチャンネルは元の順で A から試す (機材を使えないことにしていない)
            Assert.Throws<IOException>(() => rig.Pool.Open("GR", "T28", 1, "scan T28"));
            await Assert.That(Tunes(rig, "fake:a")).IsEqualTo(2);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **その受信機だけ TS が届かなかったあとで同期しなければ、同期しなかったチューナーだけを 1 台のときの文言で返す** (denpa はこの文言で放送休止を見分ける)。
    /// 選局し直す先が無ければ、TS が届かなかった理由を返す
    /// </summary>
    [Test]
    public async Task その受信機だけ_TS_が届かなかったチューナーは同期しなかった文に並べない()
    {
        await Task.Yield();
        var mixed = Stalled([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], new HashSet<string> { "fake:b", "fake:c" }, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => mixed.Pool.Open("GR", "T26", 3, "epg T26"));
            await Assert.That(error.Message).IsEqualTo($"B・C: {ITuneDevice.SyncFailed}");
        }
        finally
        {
            mixed.Pool.CloseAll();
        }

        var only = Stalled([Spec("A", "fake:a")], null, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => only.Pool.Open("GR", "T26", 3, "epg T26"));
            await Assert.That(error.Message).IsEqualTo($"A: {It930xTuner.TsMissing}");
            await Assert.That(error is TunerUnusableException).IsFalse();
        }
        finally
        {
            only.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **使えないチューナーのあとで同期しなければ、同期しなかったチューナーだけを 1 台のときの文言で返す** (denpa はこの文言で放送休止を見分ける)。
    /// 使えないチューナーしか無ければ、その理由を返し、次の選局でも機材に確かめ直す (電源を入れ直したあとなら選局できる)
    /// </summary>
    [Test]
    public async Task 使えるチューナーが残っていなければ最後の理由を返す()
    {
        var mixed = Unusable([Spec("A", "fake:a"), Spec("B", "fake:b")], new HashSet<string> { "fake:b" }, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => mixed.Pool.Open("GR", "T26", 3, "epg T26"));
            await Assert.That(error.Message).IsEqualTo($"B: {ITuneDevice.SyncFailed}");
            // 最後に同期しなかったのは使えるチューナーなので、使えないチューナーの型 (HTTP の 503) にはしない
            await Assert.That(error is TunerUnusableException).IsFalse();
            await Assert.That(Tunes(mixed, "fake:a")).IsEqualTo(1);
        }
        finally
        {
            mixed.Pool.CloseAll();
        }

        var only = Unusable([Spec("A", "fake:a")], null, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => only.Pool.Open("GR", "T26", 3, "epg T26"));
            await Assert.That(error.Message).IsEqualTo("A: 電源を抜いて入れ直してください");
            // 使えないチューナーで終わったことは型で返す (HTTP の 503。スキャンはそのチューナーを外す)
            await Assert.That(error is TunerUnusableException).IsTrue();
            await Assert.That(Assert.Throws<IOException>(() => only.Pool.Open("GR", "T28", 3, "scan T28")) is TunerUnusableException).IsTrue();
            Assert.Throws<IOException>(() => only.Pool.Open("GR", "T27", 3, "epg T27"));
            await Assert.That(Tunes(only, "fake:a")).IsEqualTo(3);
        }
        finally
        {
            only.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **設定に <c>px4:</c> が残っていれば、開かずに断る。** px4d は外した (#2559)。Windows では、Windows で使えるデバイスではないと断る
    /// </summary>
    [Test]
    public async Task 設定に_px4_が残っていれば対応していないデバイスとして断る()
    {
        var error = Assert.Throws<IOException>(() => TunerPool.OpenDevice("px4:0:1", null));

        await Assert.That(error.Message).StartsWith(OperatingSystem.IsWindows() ? "px4:0:1 は Windows では使えません" : "px4:0:1 は対応していないデバイスです");
    }

    /*
     * 覚えた PAT・PMT (PsiMemory)。偽のチューナーは、スクランブルされていない 2 局の TS (映像が先、PAT・PMT があと) をくり返し返す。
     * 覚えたものを使えば、ライブの最初の塊は差し込んだ PAT から始まる。使わなければ本物の PMT まで溜めるので、映像から始まる
     */
    private const int Service = 0x0400, OtherService = 0x0401, OtherPmt = 0x0102, OtherVideo = 0x0121;

    /// <summary>2 局の TS の 1 周。<paramref name="other"/> が false なら 2 局目の PMT を入れない</summary>
    private static byte[] TwoServices(bool other = true)
    {
        var ts = new B25Tests.Ts().Videos(5, null)
            .Pat((Service, B25Tests.PmtPid), (OtherService, OtherPmt))
            .Pmt(B25Tests.PmtPid, Service, [], (B25Tests.VideoPid, []));
        if (other) ts.Pmt(OtherPmt, OtherService, [], (OtherVideo, []));
        return [.. ts.Videos(5, null).Wire];
    }

    private static int[] Pids(byte[] ts) => [.. ts.Chunk(188).Select(packet => ((packet[1] & 0x1F) << 8) | packet[2])];

    /// <summary><paramref name="bytes"/> バイト読むまで待つ</summary>
    private static async Task ReadBytes(Sink sink, int bytes, CancellationToken cancel)
    {
        var read = 0;
        while (read < bytes) read += (await sink.Reader.ReadAsync(cancel)).Length;
    }

    /// <summary>**番組表の選局で覚えた PAT・PMT を、同じチャンネルのライブの選局がほかのチューナーで使う**</summary>
    [Test]
    public async Task 番組表の選局で覚えた_PMT_を同じチャンネルのライブがほかのチューナーで使う(CancellationToken cancel)
    {
        await Task.Yield();
        var content = TwoServices();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.Zero, TimeSpan.FromMilliseconds(1), content: content);
        try
        {
            var epg = rig.Pool.Open("GR", "T27", 1, "epg T27", pin: "fake:a");
            await ReadBytes(epg, content.Length, cancel);

            var live = rig.Pool.Open("GR", "T27", 5, "live 1", pin: "fake:b", service: Service);
            var first = await live.Reader.ReadAsync(cancel);

            // 最初の 1 パケットは並びを合わせるのに次を待つので、差し込みのあとに映像が 2 つ並ぶ
            await Assert.That(Pids(first)).IsEquivalentTo(new[] { 0, B25Tests.PmtPid, B25Tests.VideoPid, B25Tests.VideoPid }, CollectionOrdering.Matching);
            epg.Leave();
            live.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **2 局のライブが 1 つの選局を共有しているときは、両方の局の PMT を覚えていなければ使わない。** 片方だけなら本物の PAT・PMT を待つ
    /// </summary>
    [Test]
    [Arguments(true)]
    [Arguments(false)]
    public async Task 共有している_2_局のライブは両方の局を覚えているときだけ使う(bool both, CancellationToken cancel)
    {
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.FromMilliseconds(300), TimeSpan.FromMilliseconds(1), content: TwoServices());
        try
        {
            // 番組表の選局で読んだことにする (both が false なら 2 局目の PMT は流れてこなかった)
            var remembered = TwoServices(other: both);
            new Descrambler(new NoCard(), keysWanted: () => false, memory: rig.Pool.Psi.For("GR", "T27"))
                .DecodeAll(new MemoryStream(remembered), Stream.Null);

            // 1 局目のライブが選局している間に、2 局目のライブが共有に入る
            var opening = Background(() => rig.Pool.Open("GR", "T27", 5, "live 1", service: Service));
            while (rig.Opened("fake:a").Count == 0) await Task.Delay(10, cancel);
            await Assert.That(rig.Opened("fake:a").Single().Tuning.Wait(TimeSpan.FromSeconds(10), cancel)).IsTrue();
            var second = rig.Pool.Open("GR", "T27", 5, "live 2", service: OtherService);
            var first = await opening;
            var chunk = await first.Reader.ReadAsync(cancel);

            var pids = Pids(chunk);
            if (both) await Assert.That(pids[..3]).IsEquivalentTo(new[] { 0, B25Tests.PmtPid, OtherPmt }, CollectionOrdering.Matching);
            else await Assert.That(pids[0]).IsEqualTo(B25Tests.VideoPid);
            first.Leave();
            second.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>鍵の要らない選局だけで使うカード。問い合わせられたら失敗にする</summary>
    private sealed class NoCard : IKeySource
    {
        public CardInit Init() => throw new InvalidOperationException("カードに問い合わせました");
        public EcmAnswer Ecm(ReadOnlySpan<byte> ecm) => throw new InvalidOperationException("カードに問い合わせました");
        public int Emm(ReadOnlySpan<byte> payload) => throw new InvalidOperationException("カードに問い合わせました");
        public int Confirm(ReadOnlySpan<byte> verificationData, ushort dateMjd) => throw new InvalidOperationException("カードに問い合わせました");
    }

    /// <summary>
    /// **TS を出したあとに受信の確認が期限切れになったとき (<see cref="ITuneDevice.SyncFailed"/>)、
    /// デバイスは閉じずに開いたまま後回しにし (<c>_unsynced</c>)、次の選局では同じ組の別チューナーを選ぶ**</summary>
    [Test]
    public async Task TS_を出したあとに_SyncFailed_で終わったら後回しにして次の選局で別チューナーを選ぶ(CancellationToken cancel)
    {
        await Task.Yield();
        var content = Enumerable.Range(0, 8)
            .SelectMany(_ => new B25Tests.Ts().Videos(1, null).Wire)
            .ToArray();
        var opened = new List<FakeTuner>();
        var pool = new TunerPool([Spec("A", "fake:a"), Spec("B", "fake:b")], () => { }, new TuneOptions(), spec =>
        {
            var tuner = new FakeTuner(spec.Device!, TimeSpan.Zero, TimeSpan.FromMilliseconds(1), content: content)
            {
                FailReadAfterPackets = spec.Device == "fake:a" ? 4 : null,
            };
            lock (opened) opened.Add(tuner);
            return tuner;
        });
        try
        {
            var first = pool.Open("GR", "T27", 3, "epg T27");
            var chunks = 0;
            await foreach (var _ in first.Reader.ReadAllAsync(cancel)) chunks++;

            await Assert.That(chunks).IsGreaterThan(0);
            await Assert.That(first.FailedWith).Contains(ITuneDevice.SyncFailed);
            var a = opened.Single(t => t.Path == "fake:a");
            await Assert.That(a.Closed).IsFalse();
            await Assert.That(pool.Status()[0]!["channel"] is null).IsTrue();

            // 次の同じチャンネルへの選局では A を後回しにし、B を選ぶ
            var second = pool.Open("GR", "T27", 3, "epg T27");
            await Assert.That(opened.Count(t => t.Path == "fake:b")).IsEqualTo(1);
            await Assert.That(a.Tunes).IsEqualTo(1);
            second.Leave();
        }
        finally
        {
            pool.CloseAll();
        }
    }

    /// <summary>
    /// **受信の確認が通る前に選局から戻ったときは後回しの印 (<c>_unsynced</c>) を消さず、
    /// 裏で受信の確認が通ったときに消して元の順へ戻す**</summary>
    [Test]
    public async Task 裏の受信の確認が通る前に選局から戻ったときは後回しの印を残し_確認が通ったときに消す(CancellationToken cancel)
    {
        await Task.Yield();
        var content = Enumerable.Range(0, 8)
            .SelectMany(_ => new B25Tests.Ts().Videos(1, null).Wire)
            .ToArray();
        var opened = new List<FakeTuner>();
        var pool = new TunerPool([Spec("A", "fake:a"), Spec("B", "fake:b")], () => { }, new TuneOptions(), spec =>
        {
            var tuner = new FakeTuner(spec.Device!, TimeSpan.Zero, TimeSpan.FromMilliseconds(1), content: content)
            {
                FailReadAfterPackets = spec.Device == "fake:a" ? 4 : null,
            };
            lock (opened) opened.Add(tuner);
            return tuner;
        });
        try
        {
            // 1. A が TS 送出後に SyncFailed で終わり、T27 で後回しになる
            var failed = pool.Open("GR", "T27", 3, "epg T27");
            await foreach (var _ in failed.Reader.ReadAllAsync(cancel)) { }
            await Assert.That(failed.FailedWith).Contains(ITuneDevice.SyncFailed);
            var a = opened.Single(t => t.Path == "fake:a");

            // 2. B を他チャンネルで塞いで A を未確認のまま開き、戻ったあと T29 へ移して両方を T27 から外す
            a.FailReadAfterPackets = null;
            a.DeferConfirm = true;
            var holdB = pool.Open("GR", "T28", 5, "live T28", pin: "fake:b");
            var b = opened.Single(t => t.Path == "fake:b");
            var unconfirmed = pool.Open("GR", "T27", 3, "epg T27");
            await Assert.That(a.Tunes).IsEqualTo(2);
            unconfirmed.Leave();
            var moveA = pool.Open("GR", "T29", 6, "live T29");
            moveA.Leave();
            holdB.Leave();

            // 3. 両方とも T27 に合っていない状態で再び T27 を開くと、未確認の A は後回しのまま B が選ばれる
            var preferB = pool.Open("GR", "T27", 3, "epg T27");
            await Assert.That(a.Tunes).IsEqualTo(3);
            await Assert.That(b.Tunes).IsEqualTo(2);
            preferB.Leave();

            // 4. 再び A を未確認のまま開き、今度は受信の確認を通す → 後回しの印が消えて次は A が選ばれる
            var holdB2 = pool.Open("GR", "T28", 6, "live T28", pin: "fake:b");
            var confirming = pool.Open("GR", "T27", 3, "epg T27");
            await Assert.That(a.Tunes).IsEqualTo(4);
            a.ConfirmSync();
            confirming.Leave();
            var moveA2 = pool.Open("GR", "T29", 6, "live T29");
            moveA2.Leave();
            holdB2.Leave();

            var restoredA = pool.Open("GR", "T27", 3, "epg T27");
            await Assert.That(a.Tunes).IsEqualTo(6);
            await Assert.That(b.Tunes).IsEqualTo(3);
            restoredA.Leave();
        }
        finally
        {
            pool.CloseAll();
        }
    }
}

public class UnacceptedTests
{
    /// <summary>
    /// **受け付けない方式を断る文は、チャンネルの名前を受け取ったときだけ名前で書き、受け取らないとき (DvbTuner) は種別で書く**。
    /// 種別をチャンネルの名前として渡すと「CATV (ISDB-C) を選局できるのは…」になっていた
    /// </summary>
    [Test]
    public async Task 名前を渡さなければ種別で書く()
    {
        var isdbc = ChannelTable.Parse("QF246500")!;
        var j83b = ChannelTable.Parse("H01")!;
        var gr = ChannelTable.Parse("T27")!;
        await Assert.That(TunerPool.Unaccepted("QF246500", isdbc)).StartsWith("QF246500 (ISDB-C) を選局できるのは");
        await Assert.That(TunerPool.Unaccepted(null, isdbc)).StartsWith("ケーブルのチャンネル (ISDB-C) を選局できるのは");
        await Assert.That(TunerPool.Unaccepted(null, j83b)).StartsWith("スカパー！プレミアムのチャンネル (J.83B) を選局できるのは");
        await Assert.That(TunerPool.Unaccepted(null, gr)).IsEqualTo("このチャンネル (GR) はこの機材では選局できません");
    }
}
