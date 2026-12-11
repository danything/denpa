namespace Denpa.Agent.Tests;

/*
 * ブリッジで NULL パケット (PID 0x1FFF) を PID の表で落とす設定 (It930xBridge.DropNull・It930xDevice・It930xNullCheck)。
 * 期待値は仕様書 (denpa-spec の it930x/spec.md) の 6.2 の手順から決めた。偽のブリッジ (It930xFakes.cs) は表で落とさないので、
 * 落ちたかどうかは、EP 0x84 に渡す TS (NULL パケットを混ぜるか) で決める。
 *
 * **固まったら失敗にする。** 各テストは最初に `await Task.Yield()` する
 */
[Timeout(60_000)]
public class It930xNullDropTests
{
    private static readonly It930xModel Pe = It930x.Find(0x0511, 0x024E)!;

    private static (FakeIt930x Usb, FakeCxdBus Bus1, FakeCxdBus Bus3) Fake()
    {
        var usb = new FakeIt930x();
        var bus1 = new FakeCxdBus(0x6C, 0x64);
        var bus3 = new FakeCxdBus(0x65, 0x6C, 0x64);
        usb.I2c[1] = bus1;
        usb.I2c[3] = bus3;
        return (usb, bus1, bus3);
    }

    private static It930xDevice Open(FakeIt930x usb, string port, FakeClock clock, It930xModel? model = null) =>
        It930xDevice.Acquire(port, () => (usb, model ?? Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code);

    private static void Close(It930xDevice device, string port)
    {
        device.Release();
        It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
    }

    /// <summary>落とす手順の 3 (仕様書 6.2)。モード ← 0、まとめる設定 ← 0x03、PID のオフセットの bit12〜8 ← 0、bit7〜0 ← 0</summary>
    private static string[] ResumeWrites(int input) =>
    [
        $"W {It930xBridge.PidMode[input]:X4}=00", $"W {It930xBridge.TsAggregateMode + (uint)input:X4}=03",
        $"W {It930xBridge.PidOffsetHigh[input]:X4}=00", $"W {It930xBridge.PidOffsetLow[input]:X4}=00",
    ];

    /// <summary>落とす手順の 1〜3 (仕様書 6.2)。表を空にする 64 回は欄の番号をそのまま、0x1FFF を入れる欄は「番号 + 1」</summary>
    private static string[] DropWrites(int input)
    {
        var index = It930xBridge.PidIndex[input];
        return
        [
            "W DA14=00", "W DA17=1F", "W DA16=FF",
            .. Enumerable.Range(0, 64).Select(entry => $"W {index:X4}={entry:X2}"),
            "W DA17=1F", "W DA16=FF", "W DA14=01", $"W {index:X4}=01",
            .. ResumeWrites(input),
        ];
    }

    /// <summary>元に戻す手順 (仕様書 6.2)。モード ← 0、まとめる設定を読み、bit0 だけを残して書く。表は消さない</summary>
    private static string[] KeepWrites(int input) =>
    [
        $"W {It930xBridge.PidMode[input]:X4}=00", $"R {It930xBridge.TsAggregateMode + (uint)input:X4} 1", $"W {It930xBridge.TsAggregateMode + (uint)input:X4}=01",
    ];

    private static readonly HashSet<uint> PidAddresses =
    [
        It930xBridge.PidEntryEnable, It930xBridge.PidEntryLow, It930xBridge.PidEntryHigh,
        .. It930xBridge.PidIndex, .. It930xBridge.PidMode, .. It930xBridge.PidOffsetLow, .. It930xBridge.PidOffsetHigh,
        .. Enumerable.Range(0, It930xBridge.TsInputs).Select(input => It930xBridge.TsAggregateMode + (uint)input),
    ];

    /// <summary>PID の表とまとめる設定の読み書き (<paramref name="from"/> 行目から)</summary>
    private static List<string> PidLines(FakeIt930x usb, int from = 0)
    {
        lock (usb.Log)
        {
            return
            [
                .. usb.Log.Skip(from).Where(line => line.Length >= 6 && line[0] is 'W' or 'R' && uint.TryParse(line.AsSpan(2, 4), System.Globalization.NumberStyles.HexNumber, null, out var address)
                    && PidAddresses.Contains(address)),
            ];
        }
    }

    private static int Lines(FakeIt930x usb)
    {
        lock (usb.Log) return usb.Log.Count;
    }

    private static List<string> Logged(string port) => [.. Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains(port))];

    /// <summary>入力 0 (同期バイト 0x17) のパケットを流し続ける。<paramref name="nulls"/> なら 2 つに 1 つを NULL パケットにする</summary>
    private static Func<byte[]?> Input0(bool nulls)
    {
        var number = 0;
        return () => [.. Enumerable.Range(0, 100).SelectMany(i => TsmfFake.Packet(nulls && i % 2 == 1 ? 0x1FFF : 0x100, number++ & 0x7FFF, 0x17))];
    }

    /// <summary>
    /// 数え始めてから (流し始めてから) 判定するまで、偽の時計を進める。EP 0x84 を読むスレッドが、数え始める時刻を読むのを挟む
    /// </summary>
    private static void Elapse(FakeClock clock)
    {
        clock.Sleep(It930xNullCheck.GraceMs + 100);
        Thread.Sleep(100);
        clock.Sleep(It930xNullCheck.SpanMs + 100);
    }

    /// <summary>EP 0x84 を読むスレッドが判定し、戻す書き込みが終わるのを待つ (5 秒で打ち切る)</summary>
    private static List<string> WaitPidLines(FakeIt930x usb, int from, int count)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        List<string> lines;
        do
        {
            Thread.Sleep(10);
            lines = PidLines(usb, from);
        }
        while (lines.Count < count && DateTime.UtcNow < deadline);
        return lines;
    }

    [Test]
    public async Task 開くときに_TS_入力の設定のあと_受信を始める前に_使う入力ごとに_NULL_パケットを落とす表を書く()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var device = Open(usb, "41-1", new FakeClock());
        try
        {
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            var firstTable = log.IndexOf("W DA14=00");
            // まとめる設定 (0x01) と同期バイトを書いたあと (先に書くと bit1 が消えて表が使われない。仕様書 6.2)
            await Assert.That(firstTable).IsGreaterThan(log.IndexOf("W DA7C=67"));
            // 受信の始めにバッファを捨てる読み出しより前
            var lastOffset = $"W {It930xBridge.PidOffsetLow[4]:X4}=00";
            await Assert.That(log.LastIndexOf(lastOffset)).IsGreaterThan(firstTable);
            await Assert.That(log.LastIndexOf(lastOffset)).IsLessThan(log.IndexOf("TS R 512"));
            var expected = Enumerable.Range(0, It930xBridge.TsInputs).SelectMany(DropWrites).ToArray();
            await Assert.That(PidLines(usb, firstTable)).IsEquivalentTo(expected, TUnit.Assertions.Enums.CollectionOrdering.Matching);
        }
        finally
        {
            Close(device, "41-1");
        }
    }

    [Test]
    public async Task 使わない入力には書かない()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        // PX-MLT8PE の 3 受信機の側は、TS 入力 1・2 を使わない
        var model = It930x.Find(0x0511, 0x0252)!;
        var device = Open(usb, "41-2", new FakeClock(), model);
        try
        {
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            var expected = new[] { 0, 3, 4 }.SelectMany(DropWrites).ToArray();
            await Assert.That(PidLines(usb, log.IndexOf("W DA14=00"))).IsEquivalentTo(expected, TUnit.Assertions.Enums.CollectionOrdering.Matching);
        }
        finally
        {
            Close(device, "41-2");
        }
    }

    [Test]
    public async Task 元に戻す手順は_まとめる設定を読んで_bit0_だけを残して書く()
    {
        await Task.Yield();
        var usb = new FakeIt930x();
        var bridge = new It930xBridge(usb, _ => { });
        usb.Registers[0xDA75] = 0x03;
        bridge.KeepNull(2);
        await Assert.That(usb.Log).IsEquivalentTo(KeepWrites(2), TUnit.Assertions.Enums.CollectionOrdering.Matching);
        await Assert.That(usb.Registers[0xDA75]).IsEqualTo((byte)0x01);
        // 表の中身は消さない。もう一度落とすときは手順の 3 だけを書く
        usb.Log.Clear();
        bridge.ResumeDropNull(2);
        await Assert.That(usb.Log).IsEquivalentTo(ResumeWrites(2), TUnit.Assertions.Enums.CollectionOrdering.Matching);
    }

    [Test]
    public async Task NULL_パケットが届き続けたら_全部の入力で元に戻し_開き直しても使わない()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = Input0(nulls: true);
        var clock = new FakeClock();
        var device = Open(usb, "41-3", clock);
        try
        {
            It930xDeviceTests.Stream(device, 0);
            var from = Lines(usb);
            Elapse(clock);
            var expected = Enumerable.Range(0, It930xBridge.TsInputs).SelectMany(KeepWrites).ToArray();
            await Assert.That(WaitPidLines(usb, from, expected.Length)).IsEquivalentTo(expected, TUnit.Assertions.Enums.CollectionOrdering.Matching);
            await Assert.That(Logged("41-3").Count(line => line.Contains("PID 0x1FFF のパケットが届き続けたため、ブリッジで NULL パケットを落とす設定を元に戻しました"))).IsEqualTo(1);

            // 戻したあとは数えない (もう一度流し始めても書かない)
            device.Detach(0);
            It930xDeviceTests.Stream(device, 0);
            from = Lines(usb);
            Elapse(clock);
            Thread.Sleep(200);
            await Assert.That(PidLines(usb, from)).IsEmpty();
        }
        finally
        {
            Close(device, "41-3");
        }

        // このプロセスでは、開き直しても落とす表を書かない
        var (again, _, _) = Fake();
        var reopened = Open(again, "41-3", clock);
        try
        {
            await Assert.That(PidLines(again).Where(line => line.StartsWith("W DA14", StringComparison.Ordinal))).IsEmpty();
        }
        finally
        {
            Close(reopened, "41-3");
        }
    }

    [Test]
    [Arguments(false, "41-4")]
    [Arguments(null, "41-8")]
    public async Task ロックしていないか読めないときにパケットが_1_つも届かなければ判定せずに戻さず_次に流し始めたときに数え直す(bool? locked, string port)
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var device = Open(usb, port, clock);
        try
        {
            // 信号が途切れた・復調器が TS を出していないときと同じ形 (落とす設定と関係なく何も来ない)
            Stream(device, 0, () => locked);
            var from = Lines(usb);
            Elapse(clock);
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (!Logged(port).Any(line => line.Contains("判定できませんでした")) && DateTime.UtcNow < deadline) Thread.Sleep(10);
            var state = locked is null ? "ロックの状態を読めない" : "ロックしていない";
            await Assert.That(Logged(port).Count(line => line.Contains($"受信機が{state}ので、ブリッジで NULL パケットを落とせているかを判定できませんでした。次に流し始めたときに数え直します"))).IsEqualTo(1);
            Thread.Sleep(200);
            await Assert.That(PidLines(usb, from)).IsEmpty();
            await Assert.That(Logged(port).Any(line => line.Contains("元に戻しました"))).IsFalse();

            // 次に流し始めたときは数え直し、NULL パケットが来続ければ戻す (判定できなかったあとも使い続けている)
            usb.TsSource = Input0(nulls: true);
            device.Detach(0);
            Stream(device, 0, () => locked);
            from = Lines(usb);
            Elapse(clock);
            var expected = Enumerable.Range(0, It930xBridge.TsInputs).SelectMany(KeepWrites).ToArray();
            await Assert.That(WaitPidLines(usb, from, expected.Length)).IsEquivalentTo(expected, TUnit.Assertions.Enums.CollectionOrdering.Matching);
        }
        finally
        {
            Close(device, port);
        }
    }

    [Test]
    public async Task ロックしているのにパケットが_1_つも届かなければ_NULL_以外まで落としたとして全部の入力で戻す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var device = Open(usb, "41-7", clock);
        try
        {
            var reads = 0;
            Stream(device, 0, () =>
            {
                Interlocked.Increment(ref reads);
                return true;
            });
            var from = Lines(usb);
            Elapse(clock);
            var expected = Enumerable.Range(0, It930xBridge.TsInputs).SelectMany(KeepWrites).ToArray();
            await Assert.That(WaitPidLines(usb, from, expected.Length)).IsEquivalentTo(expected, TUnit.Assertions.Enums.CollectionOrdering.Matching);
            await Assert.That(reads).IsEqualTo(1);
            await Assert.That(Logged("41-7").Count(line => line.Contains("受信機 0 がロックしているのに、パケットが 1 つも届かなかったため、ブリッジで NULL パケットを落とす設定を元に戻しました"))).IsEqualTo(1);
            await Assert.That(Logged("41-7").Any(line => line.Contains("判定できませんでした"))).IsFalse();
        }
        finally
        {
            Close(device, "41-7");
        }
    }

    /// <summary>受信機を開いて出口を付ける (<see cref="It930xDeviceTests.Stream"/> と同じで、ロックを読む方法を渡す)</summary>
    private static It930xTsOutput Stream(It930xDevice device, int receiver, Func<bool?> locked)
    {
        device.Frontend(receiver);
        var output = new It930xTsOutput();
        device.Attach(receiver, output, locked);
        return output;
    }

    [Test]
    public async Task NULL_パケットが来ず_ほかのパケットが届けば_設定はそのままにする()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = Input0(nulls: false);
        var clock = new FakeClock();
        var device = Open(usb, "41-5", clock);
        try
        {
            It930xDeviceTests.Stream(device, 0);
            var from = Lines(usb);
            Elapse(clock);
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (!Logged("41-5").Any(line => line.Contains("落とせています")) && DateTime.UtcNow < deadline) Thread.Sleep(10);
            await Assert.That(Logged("41-5").Count(line => line.Contains("ブリッジで NULL パケットを落とせています"))).IsEqualTo(1);
            await Assert.That(PidLines(usb, from)).IsEmpty();
        }
        finally
        {
            Close(device, "41-5");
        }
    }

    [Test]
    public async Task 流し始めてから数え始めるまでの_NULL_パケットは数えない()
    {
        await Task.Yield();
        var check = new It930xNullCheck();
        long nulls = 0, packets = 0;
        check.Start(0, 0, 0, 0);
        // 数え始めるまでに届いたものは、ブリッジに残っていた分として数えない (仕様書 6.2 は、どのパケットから効くかを書かない)
        nulls = 10;
        packets = 100;
        await Assert.That(check.Tick(It930xNullCheck.GraceMs - 1, 0, _ => nulls, _ => packets)).IsNull();
        await Assert.That(check.Tick(It930xNullCheck.GraceMs, 0, _ => nulls, _ => packets)).IsNull();
        packets = 300;
        var verdict = check.Tick(It930xNullCheck.GraceMs + It930xNullCheck.SpanMs, 0, _ => nulls, _ => packets);
        await Assert.That(verdict!.Kind).IsEqualTo(It930xNullResult.Good);
        await Assert.That(verdict.Others).IsEqualTo(200);
        // 判定した入力は数えるのをやめる
        await Assert.That(check.Tick(10_000, 0, _ => nulls, _ => packets)).IsNull();
    }

    [Test]
    public async Task 数えている間に受信をやり直したら_その入力は数え直す()
    {
        await Task.Yield();
        var check = new It930xNullCheck();
        check.Start(3, 1, 0, 0);
        await Assert.That(check.Tick(It930xNullCheck.GraceMs, 0, _ => 0, _ => 0)).IsNull();
        // やり直しの間は TS が来ないので、そこまでの分では決めない。やり直しに気づいた時刻 (1000) から数え直す
        const long restarted = 1000;
        await Assert.That(check.Tick(restarted, 1, _ => 0, _ => 0)).IsNull();
        await Assert.That(check.Tick(It930xNullCheck.GraceMs + It930xNullCheck.SpanMs, 1, _ => 0, _ => 0)).IsNull();
        await Assert.That(check.Tick(restarted + It930xNullCheck.GraceMs + It930xNullCheck.SpanMs - 1, 1, _ => 0, _ => 0)).IsNull();
        var verdict = check.Tick(restarted + It930xNullCheck.GraceMs + It930xNullCheck.SpanMs, 1, _ => 0, _ => 0);
        // 何も来なければ判定できない (戻す判定ではない)
        await Assert.That(verdict!.Kind).IsEqualTo(It930xNullResult.Unknown);
        await Assert.That(verdict.Bad).IsFalse();
        await Assert.That(verdict.Receiver).IsEqualTo(1);
        await Assert.That(verdict.Input).IsEqualTo(3);
    }

    [Test]
    public async Task ISDB_C_の選局の前に元に戻し_ほかの方式の選局の前に手順の_3_だけを書く()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var number = 0;
        usb.TsSource = () => [.. Enumerable.Range(0, 200).SelectMany(_ => TsmfFake.Packet(0x100, number++ & 0x7FFF, 0x17))];
        var clock = new FakeClock();
        var tuner = new It930xTuner(
            "test", 0, () => It930xDevice.Acquire("41-6", () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code),
            () => It930xDevice.CloseIfIdle("41-6", TimeSpan.Zero));
        try
        {
            // ヘッダーの無い搬送波 (0 本目をそのまま流す)
            tuner.Tune(ChannelTable.Parse("QU20")!);
            var from = 0;
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            from = log.IndexOf("TS 65536 64");
            var keep = PidLines(usb, from);
            await Assert.That(keep).IsEquivalentTo(KeepWrites(0), TUnit.Assertions.Enums.CollectionOrdering.Matching);
            // 選局の前 (入力を開ける前) に書いた
            lock (usb.Log) log = [.. usb.Log];
            await Assert.That(log.LastIndexOf(KeepWrites(0)[^1])).IsLessThan(log.LastIndexOf("W DA4C=01"));

            from = Lines(usb);
            tuner.Tune(ChannelTable.Parse("T27")!);
            await Assert.That(PidLines(usb, from)).IsEquivalentTo(ResumeWrites(0), TUnit.Assertions.Enums.CollectionOrdering.Matching);
            lock (usb.Log) log = [.. usb.Log];
            await Assert.That(log.LastIndexOf(ResumeWrites(0)[^1])).IsLessThan(log.LastIndexOf("W DA4C=01"));

            // 入力の状態が変わらなければ書かない
            from = Lines(usb);
            tuner.Tune(ChannelTable.Parse("T22")!);
            await Assert.That(PidLines(usb, from)).IsEmpty();
        }
        finally
        {
            tuner.Dispose();
        }
    }
}
