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
[TestClass]
public class TunerPoolTests
{
    public TestContext TestContext { get; set; } = null!;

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

        /// <summary>機材が抜かれた。選局は失敗し、挿し直しても開き直すまで戻らない (USB の DVB の機材)</summary>
        public volatile bool Unplugged;

        public bool Gone => Unplugged;

        /// <summary>null でなければ、TS の読み出しがこの文で例外を送出する (TS を出したあとに受信が切れた)</summary>
        public volatile string? ReadError;

        /// <summary>選局の受信の確認 (<see cref="ITuneDevice.Confirmed"/>)。null なら <see cref="Tune"/> の中で済んでいる</summary>
        public TaskCompletionSource? Confirm;

        public Task Confirmed => Confirm?.Task ?? Task.CompletedTask;

        public FakeTuner(string path, TimeSpan tune, TimeSpan read, StreamFormat format = StreamFormat.Ts, byte[]? content = null)
        {
            Path = path;
            _tune = tune;
            Format = format;
            _output = new Ts(this, read);
            Content = content;
        }

        public string Path { get; }

        /// <summary>開いたときの設定の LNB</summary>
        public string? Lnb { get; init; }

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
                if (Unplugged) throw new UsbGoneException("機材が抜かれました。挿し直してください");
                if (Unusable) throw new TunerUnusableException("電源を抜いて入れ直してください");
                if (Stalled) throw new TunerStalledException(It930xTuner.TsMissing);
                Tuning.Set();
                Thread.Sleep(_tune);
                if (Deaf) throw new IOException(ITuneDevice.SyncFailed);
                // 選局すると流し始める (IT930x の機材は、選局で出口を付け直す)
                _paused = false;
            }
            finally
            {
                Exit();
            }
        }

        public Stream Output => _output;

        public bool Tuned => true;

        /// <summary>止めた回数 (<see cref="ITuneDevice.Pause"/>)</summary>
        public int Pauses;

        /// <summary>流し直した回数 (<see cref="ITuneDevice.Resume"/>)</summary>
        public int Resumes;

        /// <summary>止めている間に TS を読んだ回数 (読み出しが止まりきる前に止めたか、流し直さずに読み始めた)</summary>
        public int ReadWhilePaused;

        /// <summary>流し直すと <see cref="IOException"/> を送出する</summary>
        public volatile bool ResumeFails;

        private volatile bool _paused;

        public bool Paused => _paused;

        public void Pause()
        {
            Interlocked.Increment(ref Pauses);
            _paused = true;
        }

        /// <summary>前の利用者が読まなかった TS を捨てた回数 (<see cref="ITuneDevice.DiscardBuffered"/>)</summary>
        public int Discards;

        /// <summary>流し直したあとに捨てた回数 (捨てるのは流し直す前)</summary>
        public int DiscardsAfterResume;

        public void DiscardBuffered()
        {
            Interlocked.Increment(ref Discards);
            if (!_paused) Interlocked.Increment(ref DiscardsAfterResume);
        }

        public void Resume()
        {
            Interlocked.Increment(ref Resumes);
            if (ResumeFails) throw new IOException("流し直せません");
            _paused = false;
        }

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
                    if (owner._paused) Interlocked.Increment(ref owner.ReadWhilePaused);
                    Thread.Sleep(read);
                    if (owner.ReadError is { } error) throw new IOException(error);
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
        /// <param name="silent">同期しても TS がなかなか届かない (1 回の読み出しに 1 秒掛かる) デバイス</param>
        /// <param name="firstTs">最初の TS を待つ上限 (<see cref="TunerPool.FirstTsLimit"/>)。省くと本物と同じ</param>
        public Rig(IReadOnlyList<TunerSpec> specs, TimeSpan tune, TimeSpan read, StreamFormat format = StreamFormat.Ts, byte[]? content = null, IReadOnlySet<string>? deaf = null, TimeSpan? firstTs = null, IReadOnlySet<string>? unusable = null, IReadOnlySet<string>? stalled = null, IReadOnlySet<string>? silent = null)
        {
            Pool = new TunerPool(specs, () => { }, new TuneOptions(), spec =>
            {
                var tuner = new FakeTuner(spec.Device!, tune, silent?.Contains(spec.Device!) == true ? TimeSpan.FromSeconds(1) : read, format, content)
                {
                    Lnb = spec.Lnb,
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

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 読み出し中に定義を書き換えると_読み出しが止まってから閉じる()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(100));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);

            rig.Pool.Replace([Spec("A", "fake:b")]);

            var a = rig.Opened("fake:a").Single();
            Assert.IsTrue(a.Closed);
            Assert.AreEqual(0, a.ClosedWhileBusy);
            Assert.AreEqual(0, a.UsedAfterClose);
            var reason = await Drain(sink, cancel);
            Assert.AreEqual("チューナーの設定が変わりました", reason);
            // 送る前にこれで終えたら 409 で返す (Program.cs)
            Assert.IsTrue(TunerPool.Withdrawn(reason!));
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 選局中に定義を書き換えると_選局が終わってから閉じ_その間も取り合いのロックを塞がない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        // 遅い機械でも、選局が終わる前に下の確認が済む長さにする
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.FromSeconds(3), TimeSpan.FromMilliseconds(10));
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
            Assert.IsTrue(a.Tuning.Wait(TimeSpan.FromSeconds(5), cancel));

            var replacing = Background(() =>
            {
                rig.Pool.Replace([Spec("A", "fake:b")]);
                return true;
            });
            await Task.Delay(100, cancel);
            // 閉じるのを待っている間も、チューナーの一覧はすぐ返る
            var clock = System.Diagnostics.Stopwatch.StartNew();
            rig.Pool.Status();
            Assert.IsFalse(replacing.IsCompleted, message: "選局が終わるまで閉じずに待つ");
            Assert.IsTrue(clock.ElapsedMilliseconds < 700, message: $"{clock.ElapsedMilliseconds} ms 掛かった");

            await replacing.WaitAsync(TimeSpan.FromSeconds(10), cancel);
            var sink = await opening.WaitAsync(TimeSpan.FromSeconds(10), cancel);

            Assert.IsTrue(a.Closed);
            Assert.AreEqual(0, a.ClosedWhileBusy);
            Assert.AreEqual(0, a.UsedAfterClose);
            Assert.AreEqual("チューナーの設定が変わりました", await Drain(sink, cancel));
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **LNB だけを変えたら、次の選局で開き直す。** 給電は開くときに決まるので、開いたままのデバイスを使い回すと、
    /// エージェントを再起動するまで設定が効かなかった
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task LNBだけを変えると_走っている選局は続き_次の選局で開き直す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var running = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(running, cancel);

            rig.Pool.Replace([Spec("A", "fake:a") with { Lnb = "15v" }]);

            var first = rig.Opened("fake:a").Single();
            Assert.IsFalse(first.Closed);
            Assert.IsNull(running.FailedWith);
            await FirstChunk(running, cancel);

            var next = rig.Pool.Open("GR", "T28", 10, "epg T28");
            await FirstChunk(next, cancel);
            Assert.HasCount(2, rig.Opened("fake:a"));
            Assert.AreEqual("15v", rig.Opened("fake:a")[1].Lnb);
            Assert.IsTrue(first.Closed);
            Assert.AreEqual(0, first.ClosedWhileBusy);
            Assert.AreEqual(0, first.UsedAfterClose);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>抜かれる前に開いたデバイスは挿し直しても使えない。開いたまま使い回すと、エージェントを再起動するまで選局が失敗し続けていた</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 機材が抜かれると_次の選局で閉じて開き直す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var running = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(running, cancel);
            var first = rig.Opened("fake:a").Single();

            first.Unplugged = true;
            first.ReadError = "機材が抜かれました。挿し直してください";
            Assert.Contains("機材が抜かれました", await Drain(running, cancel) ?? "");

            // 同じチャンネルでも、抜かれたデバイスは使い回さない
            var next = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(next, cancel);
            Assert.HasCount(2, rig.Opened("fake:a"));
            Assert.IsTrue(first.Closed);
            Assert.AreEqual(0, first.ClosedWhileBusy);
            Assert.AreEqual(0, first.UsedAfterClose);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 選局していないチューナーのLNBを変えると_すぐ閉じる()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a") with { Lnb = "15v" }], TimeSpan.Zero, TimeSpan.FromMilliseconds(10), deaf: new HashSet<string> { "fake:a" });
        try
        {
            // 同期しなければ選局は残らず、デバイスは開いたまま
            Assert.ThrowsExactly<IOException>(() => rig.Pool.Open("GR", "T27", 3, "epg T27"));
            var opened = rig.Opened("fake:a").Single();

            // 同じ LNB なら開いたまま
            rig.Pool.Replace([Spec("A", "fake:a") with { Lnb = "15v" }]);
            Assert.IsFalse(opened.Closed);
            rig.Pool.Replace([Spec("A", "fake:a")]);
            Assert.IsTrue(opened.Closed);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **選局の間に定義が変わり、その選局が同期しなければ、新しい定義のチューナーに印を付けず、選局し直さない。**
    /// 同じ番号の別のチューナーを、同期しなかったものとして後ろに回していた
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 選局中に定義が変わって同期しなければ_新しい定義のチューナーを後ろに回さない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.FromSeconds(1), TimeSpan.FromMilliseconds(10), deaf: new HashSet<string> { "fake:a" });
        try
        {
            var opening = Background(() => rig.Pool.Open("GR", "T27", 3, "epg T27"));
            Assert.IsTrue(await Until(() => rig.Opened("fake:a").SingleOrDefault()?.Tuning.IsSet == true, cancel));
            // 選局が終わる (1 秒) まで待って返る
            await Background(() =>
            {
                rig.Pool.Replace([Spec("C", "fake:c"), Spec("B", "fake:b")]);
                return true;
            }).WaitAsync(TimeSpan.FromSeconds(10), cancel);

            var sink = await opening.WaitAsync(TimeSpan.FromSeconds(10), cancel);
            Assert.AreEqual("チューナーの設定が変わりました", await Drain(sink, cancel));
            Assert.IsEmpty(rig.Opened("fake:b"));

            var next = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(next, cancel);
            Assert.HasCount(1, rig.Opened("fake:c"));
            Assert.IsEmpty(rig.Opened("fake:b"));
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 取り上げを待つ間に定義が並べ替わっても_古い定義のデバイスを開かない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(300));
        try
        {
            var low = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(low, cancel);

            var high = Background(() => rig.Pool.Open("GR", "T28", 10, "rec 1"));
            // 取り上げられたら、取り上げた側は前の読み出し (1 回 300 ms) が止まるのを待っている
            Assert.AreEqual(TunerPool.PreemptedBy("rec 1"), await Drain(low, cancel));
            rig.Pool.Replace([Spec("B", "fake:b"), Spec("A", "fake:a")]);

            var stale = await high.WaitAsync(TimeSpan.FromSeconds(10), cancel);
            Assert.AreEqual("チューナーの設定が変わりました", await Drain(stale, cancel));

            // 0 番を名指しすると、新しい定義のデバイス (fake:b) で選局する
            var again = rig.Pool.Open("GR", "T27", 3, "epg T27", pin: "fake:b");
            await FirstChunk(again, cancel);
            Assert.AreEqual(1, rig.Opened("fake:a").Count);
            Assert.AreEqual(1, rig.Opened("fake:b").Single().Tunes);

            var a = rig.Opened("fake:a").Single();
            Assert.AreEqual(0, a.ClosedWhileBusy);
            Assert.AreEqual(0, a.UsedAfterClose);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 止めるときは_読み出しと選局が終わってから閉じる()
    {
        var cancel = TestContext.CancellationToken;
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
        Assert.IsTrue(b.Tuning.Wait(TimeSpan.FromSeconds(5), cancel));

        rig.Pool.CloseAll();
        await opening.WaitAsync(TimeSpan.FromSeconds(10), cancel);

        foreach (var tuner in rig.Opened("fake:a").Concat(rig.Opened("fake:b")))
        {
            Assert.IsTrue(tuner.Closed);
            Assert.AreEqual(0, tuner.ClosedWhileBusy, message: tuner.Path);
            Assert.AreEqual(0, tuner.UsedAfterClose, message: tuner.Path);
        }
    }

    /// <summary>**止めるために機材を閉じて選局が失敗したら、409 になる理由で返す。** 500 で返すと、denpa が受信できないチャンネルに数える</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 止め始めたあとに選局が失敗したら_停止を理由に断り_ほかのチューナーで選局し直さない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.FromSeconds(2), TimeSpan.FromMilliseconds(10), deaf: new HashSet<string> { "fake:a", "fake:b" });
        try
        {
            var opening = Background(() => rig.Pool.Open("GR", "T27", 3, "epg T27"));
            Assert.IsTrue(await Until(() => rig.Opened("fake:a").SingleOrDefault()?.Tuning.IsSet == true, cancel));
            // 選局の途中で共有に入った利用者
            var shared = rig.Pool.Open("GR", "T27", 3, "live");

            rig.Pool.BeginStop();

            var error = await Assert.ThrowsAsync<TunerPool.TunerBusyException>(() => opening.WaitAsync(TimeSpan.FromSeconds(10), cancel));
            Assert.IsTrue(TunerPool.Withdrawn(error.Message), message: error.Message);
            Assert.IsTrue(TunerPool.Withdrawn((await Drain(shared, cancel))!));
            // 新しい選局は機材を開かずに断る
            Assert.Throws<TunerPool.TunerBusyException>(() => rig.Pool.Open("GR", "T28", 3, "epg T28"));
            Assert.IsEmpty(rig.Opened("fake:b"));
            Assert.AreEqual(1, rig.Opened("fake:a").Single().Tunes);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**止めるために機材を閉じて読み出しが終わったときも、409 になる理由で終える**</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 止め始めたあとに読み出しが失敗したら_停止を理由に終える()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);

            rig.Pool.BeginStop();
            rig.Opened("fake:a").Single().ReadError = "機材を閉じました";

            Assert.IsTrue(TunerPool.Withdrawn((await Drain(sink, cancel))!));
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task TLV_はデスクランブラに通さずにそのまま配り_共有に入った利用者にも同じ形式を返す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10), StreamFormat.Tlv);
        try
        {
            var first = rig.Pool.Open("GR", "T27", 3, "rec 1");
            var chunk = await first.Reader.ReadAsync(cancel);
            // デスクランブラは 188 バイトのパケットに区切るので、96 バイトのまま届けば通していない
            Assert.IsTrue(chunk.AsSpan(0, FakeTuner.NullTlv.Length).SequenceEqual(FakeTuner.NullTlv));
            Assert.AreEqual(0, chunk.Length % FakeTuner.NullTlv.Length);
            Assert.AreEqual(StreamFormat.Tlv, first.Format);
            Assert.AreEqual("application/x-arib-tlv", first.ContentType);

            // 同じチャンネルは選局し直さずに共有する。形式は選局したときのまま
            var second = rig.Pool.Open("GR", "T27", 3, "live 1");
            await FirstChunk(second, cancel);
            Assert.AreEqual("application/x-arib-tlv", second.ContentType);
            Assert.AreEqual(1, rig.Opened("fake:a").Single().Tunes);
            first.Leave();
            second.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task TS_の_Content_Type_は今までの_video_MP2T()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            Assert.AreEqual(StreamFormat.Ts, sink.Format);
            Assert.AreEqual("video/MP2T", sink.ContentType);
            sink.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task J83B_は_IT930x_の機材のほかでは選局せずに断る()
    {
        await Task.Yield();
        // 種別に SKY を入れても、IT930x の機材でなければ ISDB の選局として渡さない
        var rig = new Rig([new TunerSpec("A", ["SKY"], false, "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var error = Assert.Throws<IOException>(() => rig.Pool.Open(ChannelTable.Sky, "H40", 3, "scan H40"));
            Assert.Contains("it930x: の受信機だけ", error.Message);
            Assert.AreEqual(0, rig.Opened("fake:a").Single().Tunes);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task ISDB_C_は_受け付けない機材では選局せずに断る()
    {
        await Task.Yield();
        // 種別に CATV を入れても、IT930x の機材でなければ ISDB-T の選局として渡さない
        var rig = new Rig([new TunerSpec("A", [ChannelTable.Catv], false, "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var error = Assert.Throws<IOException>(() => rig.Pool.Open(ChannelTable.Catv, "QC30:1", 3, "scan QC30:1"));
            Assert.Contains("QC30:1 (ISDB-C) を選局できるのは it930x: の受信機と、DVB-C に対応した DVB の機材だけ", error.Message);
            Assert.AreEqual(0, rig.Opened("fake:a").Single().Tunes);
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 選局表に無い名前は_チューナーを取らずに断る()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([new TunerSpec("A", ["GR", "BS"], false, "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var low = rig.Pool.Open("GR", "T27", 1, "epg T27");
            await FirstChunk(low, cancel);

            var error = Assert.Throws<IOException>(() => rig.Pool.Open("BS", "BS15_0", 10, "live BS/BS15_0"));
            Assert.AreEqual(ChannelTable.NotInTable("BS15_0"), error.Message);
            // 番組表の取得は取り上げられずに続き、機材は開き直さない
            Assert.IsNull(low.FailedWith);
            await FirstChunk(low, cancel);
            var a = rig.Opened("fake:a").Single();
            Assert.AreEqual(1, a.Tunes);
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 最初の_TS_が上限までに届かなければ選局を終えて理由を返し_次は選局し直す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        // 1 回の読み出しが上限より長く掛かる (TS が届かない受信機)
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromSeconds(2), firstTs: TimeSpan.FromMilliseconds(300));
        try
        {
            var live = rig.Pool.Open("GR", "T27", 4, "live GR/T27", pin: "fake:a");
            var drained = (await Drain(live, cancel))!;
            Assert.Contains("A: ", drained);
            Assert.Contains("TS が届きませんでした", drained);
            Assert.IsNull(rig.Pool.Status()[0]!["channel"]);

            // 共有せずに、選局し直す (合っている印が残っていれば、選局し直さずに同じ読み出しを始めていた)
            var again = rig.Pool.Open("GR", "T27", 4, "live GR/T27", pin: "fake:a");
            Assert.AreEqual(2, Tunes(rig, "fake:a"));
            again.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **最初の TS が届かなかったチューナーは、ほかのチャンネルでも後ろに回す。** 受信機ごとに TS が出なくなった機材で、チャンネルを変えるたびに待たせない (#3939)。
    /// ほかに空きが無ければ使う
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 最初の_TS_が届かなかったチューナーは_ほかのチャンネルでも後ろに回す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.Zero, TimeSpan.FromMilliseconds(1), firstTs: TimeSpan.FromMilliseconds(300), silent: new HashSet<string> { "fake:a" });
        try
        {
            var first = rig.Pool.Open("GR", "T20", 3, "scan T20");
            Assert.Contains("TS が届きませんでした", (await Drain(first, cancel))!);
            Assert.AreEqual(1, Tunes(rig, "fake:a"));

            var other = rig.Pool.Open("GR", "T22", 3, "scan T22");
            await FirstChunk(other, cancel);
            Assert.AreEqual(1, Tunes(rig, "fake:a"));
            Assert.AreEqual(1, Tunes(rig, "fake:b"));

            // B が使用中なら A を使う。同期しただけで離れても、A の印は外れない
            var last = rig.Pool.Open("GR", "T23", 3, "scan T23");
            Assert.AreEqual(2, Tunes(rig, "fake:a"));
            last.Leave();
            other.Leave();

            var next = rig.Pool.Open("GR", "T24", 3, "scan T24");
            await FirstChunk(next, cancel);
            Assert.AreEqual(2, Tunes(rig, "fake:a"));
            Assert.AreEqual(2, Tunes(rig, "fake:b"));
            next.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**TS が届いた選局は、上限を過ぎても終えない**</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task TS_が届いた選局は上限を過ぎても終えない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10), firstTs: TimeSpan.FromMilliseconds(300));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            await Task.Delay(600, cancel);
            Assert.IsNull(sink.FailedWith);
            Assert.AreEqual("T27", rig.Pool.Status()[0]!["channel"]!["channel"]!.GetValue<string>());
            sink.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**同期しなければ、同じ組の空いているチューナーで選局し直してから答える**</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 同期しなければ同じ組の空いているチューナーで選局し直す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = Deaf([Spec("A", "fake:a"), Spec("B", "fake:b")], "fake:a");
        try
        {
            var sink = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(sink, cancel);

            Assert.AreEqual(1, Tunes(rig, "fake:a"));
            Assert.AreEqual(1, Tunes(rig, "fake:b"));
            Assert.AreEqual("T26", rig.Pool.Status()[1]!["channel"]!["channel"]!.GetValue<string>());
            Assert.IsNull(rig.Pool.Status()[0]!["channel"]);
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task どれでも同期しなければ試したチューナーを並べて返し_上限より多くは試さない()
    {
        await Task.Yield();
        var rig = Deaf([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], "fake:a", "fake:b", "fake:c");
        try
        {
            var error = Assert.Throws<IOException>(() => rig.Pool.Open("GR", "T26", 3, "epg T26"));

            Assert.AreEqual($"A・B: {ITuneDevice.SyncFailed}", error.Message);
            Assert.AreEqual(0, Tunes(rig, "fake:c"));
            Assert.IsTrue(rig.Pool.Status().All(tuner => tuner!["channel"] is null));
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    [DataRow("other group")]
    [DataRow("in use")]
    [DataRow("pin")]
    [DataRow("scan")]
    public async Task 別の組_使用中_名指し_スキャンでは選局し直さない(string scene)
    {
        var cancel = TestContext.CancellationToken;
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

            Assert.AreEqual($"A: {ITuneDevice.SyncFailed}", error.Message);
            Assert.AreEqual(scene == "in use" ? 1 : 0, Tunes(rig, "fake:b"));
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 同期しなかったチューナーは同じチャンネルでは後ろに回す()
    {
        var cancel = TestContext.CancellationToken;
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
            Assert.AreEqual(1, Tunes(rig, "fake:a"));
            Assert.AreEqual(2, Tunes(rig, "fake:b"));
            rig.Pool.CloseAll();

            // ほかのチャンネルは元の順で A から試す
            var other = rig.Pool.Open("GR", "T28", 3, "epg T28");
            await FirstChunk(other, cancel);
            Assert.AreEqual(2, Tunes(rig, "fake:a"));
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 使えないと答えたチューナーは数えずに選局し直し_どのチャンネルでも後ろに回す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = Unusable([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], null, "fake:a", "fake:b");
        try
        {
            var first = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(first, cancel);
            Assert.AreEqual(1, Tunes(rig, "fake:a"));
            Assert.AreEqual(1, Tunes(rig, "fake:b"));
            Assert.AreEqual("T26", rig.Pool.Status()[2]!["channel"]!["channel"]!.GetValue<string>());
            first.Leave();
            rig.Pool.CloseAll();

            // ほかのチャンネルでも、使えないと答えたチューナーは試さない
            var other = rig.Pool.Open("GR", "T28", 3, "epg T28");
            await FirstChunk(other, cancel);
            Assert.AreEqual(1, Tunes(rig, "fake:a"));
            Assert.AreEqual(1, Tunes(rig, "fake:b"));
            Assert.AreEqual(2, Tunes(rig, "fake:c"));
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task その受信機だけ_TS_が届かなければ別のチューナーで選局し直し_使えないことにはしない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = Stalled([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], null, "fake:a", "fake:b");
        try
        {
            var first = rig.Pool.Open("GR", "T26", 3, "epg T26");
            await FirstChunk(first, cancel);
            Assert.AreEqual(1, Tunes(rig, "fake:a"));
            Assert.AreEqual(1, Tunes(rig, "fake:b"));
            Assert.AreEqual("T26", rig.Pool.Status()[2]!["channel"]!["channel"]!.GetValue<string>());
            first.Leave();
            rig.Pool.CloseAll();

            // ほかのチャンネルは元の順で A から試す (機材を使えないことにしていない)
            Assert.Throws<IOException>(() => rig.Pool.Open("GR", "T28", 1, "scan T28"));
            Assert.AreEqual(2, Tunes(rig, "fake:a"));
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task その受信機だけ_TS_が届かなかったチューナーは同期しなかった文に並べない()
    {
        await Task.Yield();
        var mixed = Stalled([Spec("A", "fake:a"), Spec("B", "fake:b"), Spec("C", "fake:c")], new HashSet<string> { "fake:b", "fake:c" }, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => mixed.Pool.Open("GR", "T26", 3, "epg T26"));
            Assert.AreEqual($"B・C: {ITuneDevice.SyncFailed}", error.Message);
        }
        finally
        {
            mixed.Pool.CloseAll();
        }

        var only = Stalled([Spec("A", "fake:a")], null, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => only.Pool.Open("GR", "T26", 3, "epg T26"));
            Assert.AreEqual($"A: {It930xTuner.TsMissing}", error.Message);
            Assert.IsFalse(error is TunerUnusableException);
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
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public void 使えるチューナーが残っていなければ最後の理由を返す()
    {
        var mixed = Unusable([Spec("A", "fake:a"), Spec("B", "fake:b")], new HashSet<string> { "fake:b" }, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => mixed.Pool.Open("GR", "T26", 3, "epg T26"));
            Assert.AreEqual($"B: {ITuneDevice.SyncFailed}", error.Message);
            // 最後に同期しなかったのは使えるチューナーなので、使えないチューナーの型 (HTTP の 503) にはしない
            Assert.IsFalse(error is TunerUnusableException);
            Assert.AreEqual(1, Tunes(mixed, "fake:a"));
        }
        finally
        {
            mixed.Pool.CloseAll();
        }

        var only = Unusable([Spec("A", "fake:a")], null, "fake:a");
        try
        {
            var error = Assert.Throws<IOException>(() => only.Pool.Open("GR", "T26", 3, "epg T26"));
            Assert.AreEqual("A: 電源を抜いて入れ直してください", error.Message);
            // 使えないチューナーで終わったことは型で返す (HTTP の 503。スキャンはそのチューナーを外す)
            Assert.IsTrue(error is TunerUnusableException);
            Assert.IsTrue(Assert.Throws<IOException>(() => only.Pool.Open("GR", "T28", 3, "scan T28")) is TunerUnusableException);
            Assert.Throws<IOException>(() => only.Pool.Open("GR", "T27", 3, "epg T27"));
            Assert.AreEqual(3, Tunes(only, "fake:a"));
        }
        finally
        {
            only.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **設定に <c>px4:</c> が残っていれば、開かずに断る。** px4d は外した (#2559)。Windows では、Windows で使えるデバイスではないと断る
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public void 設定に_px4_が残っていれば対応していないデバイスとして断る()
    {
        var error = Assert.Throws<IOException>(() => TunerPool.OpenDevice("px4:0:1", null));

        Assert.StartsWith(OperatingSystem.IsWindows() ? "px4:0:1 は Windows では使えません" : "px4:0:1 は対応していないデバイスです", error.Message);
    }

    /// <summary>**asicen-userland の機材は Windows でも開く** (子プロセスの denpa-asicen.exe が持つ)。開くだけで、子プロセスは選局まで起動しない</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public void asicen_の受信機はどの_OS_でも開く()
    {
        using var tuner = TunerPool.OpenDevice("asicen:99-9:1", null);

        Assert.IsExactInstanceOfType<AsicenTuner>(tuner);
    }

    /*
     * 覚えた PAT・PMT (PsiMemory)。偽のチューナーは、スクランブルされていない 2 局の TS (映像が先、PAT・PMT があと) をくり返し返す。
     * 流し始めるのは本物の PMT まで溜めてからなので、ライブの最初の塊は映像から始まり、受けたパケットのほかは入らない
     */
    private const int Service = 0x0400, OtherService = 0x0401, OtherPmt = 0x0102, OtherVideo = 0x0121;

    /// <summary>2 局の TS の 1 周</summary>
    private static byte[] TwoServices()
    {
        var ts = new B25Tests.Ts().Videos(5, null)
            .Pat((Service, B25Tests.PmtPid), (OtherService, OtherPmt))
            .Pmt(B25Tests.PmtPid, Service, [], (B25Tests.VideoPid, []))
            .Pmt(OtherPmt, OtherService, [], (OtherVideo, []));
        return [.. ts.Videos(5, null).Wire];
    }

    private static int[] Pids(byte[] ts) => [.. ts.Chunk(188).Select(packet => ((packet[1] & 0x1F) << 8) | packet[2])];

    /// <summary><paramref name="bytes"/> バイト読むまで待つ</summary>
    private static async Task ReadBytes(Sink sink, int bytes, CancellationToken cancel)
    {
        var read = 0;
        while (read < bytes) read += (await sink.Reader.ReadAsync(cancel)).Length;
    }

    /// <summary>**番組表の選局で読んだ PAT・PMT を機材をまたいで覚え、同じチャンネルのライブの出力には本物だけを流す**</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 番組表の選局で_PMT_を覚え_同じチャンネルのライブには本物だけを流す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var content = TwoServices();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.Zero, TimeSpan.FromMilliseconds(1), content: content);
        try
        {
            var epg = rig.Pool.Open("GR", "T27", 1, "epg T27", pin: "fake:a");
            await ReadBytes(epg, content.Length, cancel);

            var live = rig.Pool.Open("GR", "T27", 5, "live 1", pin: "fake:b", service: Service);
            var first = await live.Reader.ReadAsync(cancel);

            Assert.IsNotNull(rig.Pool.Psi.For("GR", "T27").Recall(new HashSet<int> { Service }));
            Assert.AreSequenceEqual([.. Enumerable.Repeat(B25Tests.VideoPid, 5), 0, B25Tests.PmtPid], Pids(first)[..7]);
            epg.Leave();
            live.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /*
     * TS を出したあとに同期しなかった (PIX-DT295 の地上波で、受信の確認が期限までに通らなかった) チューナーは、そのチャンネルで後回しにする。
     * 同じチューナーで選局し直しても、受信の確認が通るまでは後回しの印を消さない
     */
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task TS_を出したあとに同期しなかったチューナーは_受信の確認が通るまで後回しにする()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a"), Spec("B", "fake:b")], TimeSpan.Zero, TimeSpan.FromMilliseconds(1));
        // 選局して TS が届いたら、読み出しを reason で失敗させて選局を終える
        async Task<string?> Once(string channel, string? pin = null, string reason = "受信が切れました")
        {
            var sink = rig.Pool.Open("GR", channel, 3, $"epg {channel}", pin: pin);
            await FirstChunk(sink, cancel);
            List<FakeTuner> tuners = [.. rig.Opened("fake:a"), .. rig.Opened("fake:b")];
            foreach (var tuner in tuners) tuner.ReadError = reason;
            var failed = await Drain(sink, cancel);
            foreach (var tuner in tuners) tuner.ReadError = null;
            return failed;
        }
        try
        {
            Assert.Contains(ITuneDevice.SyncFailed, (await Once("T27", reason: ITuneDevice.SyncFailed))!);
            var a = rig.Opened("fake:a").Single();
            Assert.IsFalse(a.Closed);

            // 名指しで A を選局し直す。受信の確認はまだ通っていない。
            // A を別のチャンネルに合わせておく (合っているチューナーは、後回しの印より先に選ばれる)
            var confirm = new TaskCompletionSource();
            a.Confirm = confirm;
            await Once("T27", pin: "fake:a");
            a.Confirm = new TaskCompletionSource();
            await Once("T20", pin: "fake:a");

            // 印は残っているので、次の選局は B を選ぶ
            await Once("T27");
            var b = rig.Opened("fake:b").Single();
            Assert.AreEqual(1, b.Tunes);
            await Once("T20", pin: "fake:b");

            // 受信の確認が通ったら印を消して、元の順 (A が先) に戻す
            confirm.SetResult();
            await Once("T27");
            Assert.AreEqual(4, a.Tunes);
            Assert.AreEqual(2, b.Tunes);
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary><paramref name="done"/> が真になるまで待つ (10 秒で諦める)。真になれば true</summary>
    private static async Task<bool> Until(Func<bool> done, CancellationToken cancel)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
        while (!done())
        {
            if (DateTime.UtcNow > deadline) return false;
            await Task.Delay(10, cancel);
        }
        return true;
    }

    /// <summary>
    /// **誰も読まなくなって選局を終えたら、読み出しが止まりきってから TS を止める。** 同じチャンネルの次の選局は、選局し直さずに読み出しの前に流し直す (#3522)。
    /// 流し直す前に、前の利用者が読まなかった TS を捨てる
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 余韻のあとに選局を終えたら_読み出しが止まってから_TS_を止め_使い回すときは流し直す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(100));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            var a = rig.Opened("fake:a").Single();
            sink.Leave();
            // 余韻 (5 秒) のあいだは止めない
            await Task.Delay(TimeSpan.FromSeconds(1), cancel);
            Assert.AreEqual(0, a.Pauses);
            Assert.IsTrue(await Until(() => a.Paused, cancel));
            Assert.AreEqual(1, a.Pauses);

            // 選局したときは、前の利用者の TS が無いので捨てない
            Assert.AreEqual(0, a.Discards);

            var again = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(again, cancel);
            Assert.AreEqual(1, a.Tunes);
            Assert.AreEqual(1, a.Resumes);
            Assert.IsFalse(a.Paused);
            // 使い回すときは、流し直す前に前の利用者が読まなかった TS を捨てる
            Assert.AreEqual(1, a.Discards);
            Assert.AreEqual(0, a.DiscardsAfterResume);
            // 止めたのは読み出しが止まりきったあとで、止めている間に読んだことは無い
            Assert.AreEqual(0, a.ReadWhilePaused);
            again.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **余韻が終わって止めるのを待つ間に、同じチャンネルの次の選局が読み始めたら、古い選局のぶんでは止めない。**
    /// 読み出しが止まるのを待つ間 (1 回の読み出しは 1 秒) に、次の選局が使い回して流し直す
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 止めるのを待つ間に次の選局が使い回したら止めない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromSeconds(1));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            var a = rig.Opened("fake:a").Single();
            sink.Leave();
            // 余韻が終わって選局を終えたら (チューナーの一覧から消えたら)、すぐ同じチャンネルを選局する。古い読み出しは 1 秒の読み出しの途中
            Assert.IsTrue(await Until(() => rig.Pool.Status()[0]!["channel"] is null, cancel));
            var again = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(again, cancel);
            // 古い選局の読み出しが止まりきるまで待ってから確かめる
            await Task.Delay(TimeSpan.FromSeconds(2), cancel);
            Assert.AreEqual(1, a.Tunes);
            Assert.IsFalse(a.Paused);
            Assert.AreEqual(0, a.ReadWhilePaused);
            again.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**取り上げたときは止めない。** 取り上げた側が、同じチューナーですぐ選局し直す</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 取り上げたときは_TS_を止めない()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(100));
        try
        {
            var low = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(low, cancel);
            var high = rig.Pool.Open("GR", "T28", 10, "epg T28");
            await FirstChunk(high, cancel);
            Assert.AreEqual(TunerPool.PreemptedBy("epg T28"), await Drain(low, cancel));
            // 取り上げられた側の読み出しが止まりきるまで待ってから確かめる
            await Task.Delay(TimeSpan.FromMilliseconds(500), cancel);
            var a = rig.Opened("fake:a").Single();
            Assert.AreEqual(0, a.Pauses);
            Assert.AreEqual(2, a.Tunes);
            high.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>
    /// **最初の TS を待つ上限を過ぎて選局を終えたら、TS を止める。** 読み始めたあとなら読み出しが止まりきってから、選局の途中なら選局した側が止める
    /// </summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task TS_を待つ上限を過ぎて選局を終えたら_TS_を止める()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        // 読み始めたあと: 1 回の読み出しが上限より長い
        var reading = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromSeconds(1), firstTs: TimeSpan.FromMilliseconds(200));
        try
        {
            var sink = reading.Pool.Open("GR", "T27", 3, "epg T27");
            Assert.Contains("TS が届きませんでした", (await Drain(sink, cancel))!);
            var a = reading.Opened("fake:a").Single();
            Assert.IsTrue(await Until(() => a.Paused, cancel));
            Assert.AreEqual(0, a.ReadWhilePaused);
        }
        finally
        {
            reading.Pool.CloseAll();
        }

        // 選局の途中: 選局が上限より長い
        var tuning = new Rig([Spec("A", "fake:a")], TimeSpan.FromSeconds(1), TimeSpan.FromMilliseconds(10), firstTs: TimeSpan.FromMilliseconds(200));
        try
        {
            var sink = tuning.Pool.Open("GR", "T27", 3, "epg T27");
            Assert.Contains("TS が届きませんでした", (await Drain(sink, cancel))!);
            var a = tuning.Opened("fake:a").Single();
            // 選局が終わってから止める
            Assert.IsTrue(await Until(() => a.Paused, cancel));
            await Task.Delay(TimeSpan.FromMilliseconds(300), cancel);
            Assert.AreEqual(1, a.Pauses);
        }
        finally
        {
            tuning.Pool.CloseAll();
        }
    }

    /// <summary>**読み出しが失敗して選局が終わったら、TS を止める**</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 読み出しが失敗して選局が終わったら_TS_を止める()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            var a = rig.Opened("fake:a").Single();
            a.ReadError = "受信が切れました";
            Assert.Contains("受信が切れました", (await Drain(sink, cancel))!);
            Assert.IsTrue(await Until(() => a.Paused, cancel));
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }

    /// <summary>**使い回すときに流し直せなければ、選局の失敗として返し、次の選局では選局し直す**</summary>
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task 流し直せなければ失敗にして_次の選局で選局し直す()
    {
        var cancel = TestContext.CancellationToken;
        await Task.Yield();
        var rig = new Rig([Spec("A", "fake:a")], TimeSpan.Zero, TimeSpan.FromMilliseconds(10));
        try
        {
            var sink = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(sink, cancel);
            var a = rig.Opened("fake:a").Single();
            sink.Leave();
            Assert.IsTrue(await Until(() => a.Paused, cancel));

            a.ResumeFails = true;
            var error = Assert.Throws<IOException>(() => rig.Pool.Open("GR", "T27", 3, "epg T27"));
            Assert.AreEqual("A: 流し直せません", error.Message);
            a.ResumeFails = false;

            var again = rig.Pool.Open("GR", "T27", 3, "epg T27");
            await FirstChunk(again, cancel);
            Assert.AreEqual(2, a.Tunes);
            Assert.AreEqual(0, a.ReadWhilePaused);
            again.Leave();
        }
        finally
        {
            rig.Pool.CloseAll();
        }
    }
}

[TestClass]
public class UnacceptedTests
{
    /// <summary>
    /// **受け付けない方式を断る文は、チャンネルの名前を受け取ったときだけ名前で書き、受け取らないとき (DvbTuner) は種別で書く**。
    /// 種別をチャンネルの名前として渡すと「CATV (ISDB-C) を選局できるのは…」になっていた
    /// </summary>
    [TestMethod]
    public void 名前を渡さなければ種別で書く()
    {
        var isdbc = ChannelTable.Parse("QF246500")!;
        var j83b = ChannelTable.Parse("H01")!;
        var gr = ChannelTable.Parse("T27")!;
        Assert.StartsWith("QF246500 (ISDB-C) を選局できるのは", TunerPool.Unaccepted("QF246500", isdbc));
        Assert.StartsWith("ケーブルのチャンネル (ISDB-C) を選局できるのは", TunerPool.Unaccepted(null, isdbc));
        Assert.StartsWith("スカパー！プレミアムのチャンネル (J.83B) を選局できるのは", TunerPool.Unaccepted(null, j83b));
        Assert.AreEqual("このチャンネル (GR) はこの機材では選局できません", TunerPool.Unaccepted(null, gr));
    }
}
