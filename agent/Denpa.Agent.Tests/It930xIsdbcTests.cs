namespace Denpa.Agent.Tests;

/*
 * IT930x の受信機の ISDB-C の選局 (It930xDevice.cs の It930xTuner)。ロックのあとに受信機の出口を付け、受け取った TS から TSMF の TS を選ぶ (CXD2856 の仕様書 8.4・8.7)。
 * 偽のブリッジ (It930xFakes.cs) の EP 0x84 に、流れ続ける TS を作って渡す。ロックの状態は偽の復調器 (Cxd2856Fakes.cs) の CableStatus で決める。
 *
 * **固まったら失敗にする。** 各テストは最初に `await Task.Yield()` する
 */
[TestClass]
public class It930xIsdbcTests
{
    private static readonly It930xModel Pe = It930x.Find(0x0511, 0x024E)!;

    /// <summary>PX-MLT5PE の受信機 0 の TS 入力の同期バイト (CXD2856 の仕様書 1.2、IT930x の仕様書 6.1)</summary>
    private static readonly byte Sync = It930xBridge.SyncBytes[Pe.Receivers.First(item => item.Index == 0).TsInput];

    private static readonly uint TsEnable = It930xBridge.TsEnable + (uint)Pe.Receivers.First(item => item.Index == 0).TsInput;

    private static (FakeIt930x Usb, FakeCxdBus Bus1, FakeCxdBus Bus3) Fake()
    {
        var usb = new FakeIt930x();
        var bus1 = new FakeCxdBus(0x6C, 0x64);
        var bus3 = new FakeCxdBus(0x65, 0x6C, 0x64);
        usb.I2c[1] = bus1;
        usb.I2c[3] = bus3;
        return (usb, bus1, bus3);
    }

    /// <summary>受信機 0 のチューナー。復調器のロックの待ちは偽の時計で進め、TSMF の判定の待ちだけが実際の時間</summary>
    private static It930xTuner Tuner(FakeIt930x usb, string port, int tsmfTimeoutMs = TsmfSelector.TimeoutMs)
    {
        var clock = new FakeClock();
        return new It930xTuner(
            "test", 0, () => It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code), () => It930xDevice.CloseIfIdle(port, TimeSpan.Zero))
        {
            TsmfTimeoutMs = tsmfTimeoutMs,
        };
    }

    /// <summary>TSMF の搬送波の TS (相対 TS 番号 2 と 3 が有効で、スロットを交互に使う)。1 回の読み出しで 4 フレーム</summary>
    private static Func<byte[]?> TsmfCarrier()
    {
        var slots = TsmfFake.Alternate();
        var frame = 0;
        return () =>
        {
            var chunk = new List<byte>();
            for (var i = 0; i < 4; i++, frame++)
            {
                chunk.AddRange(TsmfFake.Header(slots, TsmfFake.Valid2And3, sync: Sync));
                foreach (var packet in TsmfFake.Frame(slots, frame % 600, Sync)) chunk.AddRange(packet);
            }
            return [.. chunk];
        };
    }

    /// <summary>ヘッダーの無い搬送波の TS。1 回の読み出しで 200 パケット</summary>
    private static Func<byte[]?> PlainCarrier()
    {
        var number = 0;
        return () => [.. Enumerable.Range(0, 200).SelectMany(_ => TsmfFake.Packet(0x100, number++ & 0x7FFF, Sync))];
    }

    /// <summary>出口から <paramref name="count"/> パケットを読む (5 秒で打ち切る)</summary>
    private static List<byte[]> Read(Stream output, int count)
    {
        var buffer = new byte[count * 188];
        var used = 0;
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (used < buffer.Length && DateTime.UtcNow < deadline) used += output.Read(buffer, used, buffer.Length - used);
        return [.. Enumerable.Range(0, used / 188).Select(i => buffer.AsSpan(i * 188, 188).ToArray())];
    }

    /// <summary>チューナーに書いた周波数 (kHz。チューナーの 70〜72)</summary>
    private static int TunedKhz(FakeCxdReceiver demod) =>
        demod.Tuner.GetValueOrDefault((byte)0x70) | (demod.Tuner.GetValueOrDefault((byte)0x71) << 8) | ((demod.Tuner.GetValueOrDefault((byte)0x72) & 0x0F) << 16);

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task ISDB_C_はロックのあとに出口を付け_TSMF_の_k_本目の_TS_だけを流す()
    {
        await Task.Yield();
        var (usb, bus1, bus3) = Fake();
        usb.TsSource = TsmfCarrier();
        var tuner = Tuner(usb, "10-1");
        try
        {
            tuner.Tune(ChannelTable.Parse("QC51:1")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.IsTrue(tuner.IsdbcLocked);
            Assert.AreEqual(393_000_000u, tuner.CableFrequency);
            // 復調の方式は ISDB-C (CXD2856 の仕様書 8.3)。出口はロックのあとに付け、そのときにブリッジの入力を開ける
            Assert.Contains("65 X 17=09", bus3.Log);
            Assert.Contains($"W {TsEnable:X4}=01", usb.Log);
            // 有効な TS は相対 TS 番号 2 と 3。1 本目 (0 から数える) は 3
            Assert.AreEqual(TsmfDecision.Selected, tuner.Tsmf!.Decision);
            Assert.AreEqual(3, tuner.Tsmf!.Relative);
            var packets = Read(tuner.Output, 60);
            Assert.AreEqual(60, packets.Count);
            Assert.IsTrue(packets.All(packet => packet[0] == 0x47 && TsmfFake.Pid(packet) == 0x300));
            Assert.IsTrue(tuner.Signal()!.Locked);
            // 初めての ISDB-C の選局で、まだ使っていない受信機を整合を保つ設定で初期化して待機させる (CXD2856 の仕様書 4.8・10.1)
            Assert.Contains("64 U 67=02", bus1.Log);
            Assert.Contains("6C U 67=02", bus3.Log);

            // ほかの方式を選局したら TSMF の処理は通さない (CXD2856 の仕様書 10.1)
            usb.TsSource = PlainCarrier();
            // 前の搬送波の、読んでいる途中だったぶんが届き終わるのを待つ (地上波には、ロックのあとに捨てる処理が無い)
            Thread.Sleep(50);
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsNull(tuner.Tsmf);
            Assert.IsFalse(tuner.IsdbcLocked);
            Assert.IsNull(tuner.CableFrequency);
            Assert.IsTrue(Read(tuner.Output, 10).All(packet => TsmfFake.Pid(packet) == 0x100));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task ヘッダーの無い搬送波は_0_本目の指定でそのまま流す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = PlainCarrier();
        var tuner = Tuner(usb, "10-2");
        try
        {
            tuner.Tune(ChannelTable.Parse("QU20")!);
            Assert.AreEqual(TsmfDecision.Passthrough, tuner.Tsmf!.Decision);
            Assert.IsNull(tuner.Tsmf!.FirstHeader);
            var packets = Read(tuner.Output, 30);
            Assert.AreEqual(30, packets.Count);
            Assert.IsTrue(packets.All(packet => TsmfFake.Pid(packet) == 0x100));
            // 続きの番号で流れる (途中を落とさない)
            Assert.IsTrue(packets.Zip(packets.Skip(1)).All(pair => TsmfFake.Number(pair.Second) == ((TsmfFake.Number(pair.First) + 1) & 0x7FFF)));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 指定した_TS_が無ければ_ロックしないときとは別の失敗にして_TS_を止める()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = TsmfCarrier();
        var tuner = Tuner(usb, "10-3");
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC51:2")!));
            Assert.StartsWith(It930xTuner.TsmfMissing, error.Message);
            Assert.Contains("有効な TS は 2 本", error.Message);
            Assert.IsFalse(tuner.Tuned);
            // --tune が出すために、ロックしたことと TSMF の判定と信号品質は残す
            Assert.IsTrue(tuner.IsdbcLocked);
            Assert.AreEqual(TsmfDecision.Missing, tuner.Tsmf!.Decision);
            Assert.IsTrue(tuner.IsdbcFailedSignal!.Locked);
            // 出口を外し、ほかに流している受信機が無いので入力も閉じる (開いたときに TS の経路を設定する 1 回と、止めるときの 1 回)。EP 0x84 はリセットしない
            int closes;
            string last;
            lock (usb.Log)
            {
                closes = usb.Log.Count(line => line == $"W {TsEnable:X4}=00");
                last = usb.Log.Last(It930xDeviceTests.TsRouteWrite);
            }
            Assert.AreEqual(2, closes);
            // 最後に書いたのは入力 4 を閉じる書き込みで、そのあと 0xDA1D を書いていない
            Assert.AreEqual("W DA50=00", last);
            Assert.IsFalse(tuner.Device!.Faulted);

            // ヘッダーの無い搬送波で 1 本目を指定したときも同じ失敗
            usb.TsSource = PlainCarrier();
            error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QU20:1")!));
            Assert.StartsWith(It930xTuner.TsmfMissing, error.Message);
            Assert.Contains("TSMF を使わない搬送波", error.Message);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task ロックしても_TS_が来なければ_時間切れで_TS_が届かない文で失敗にする()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var tuner = Tuner(usb, "10-4", tsmfTimeoutMs: 100);
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC51")!));
            // 1 パケットも届かないのは、電波ではなくブリッジから先で止まっている (IT930x の仕様書 6.3)。同期しなかった文とは分ける
            Assert.AreEqual(It930xTuner.TsMissing, error.Message);
            Assert.IsFalse(tuner.Tuned);
            Assert.IsTrue(tuner.IsdbcLocked);
            Assert.AreEqual(TsmfDecision.Pending, tuner.Tsmf!.Decision);
            // 判定の時間切れは 3 秒 (CXD2856 の仕様書 8.7・11)
            Assert.AreEqual(3000, TsmfSelector.TimeoutMs);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task QC24_から_QC27_は表の周波数でロックしなければ_2_MHz_ずらした周波数を試す()
    {
        await Task.Yield();
        var (usb, _, bus3) = Fake();
        usb.TsSource = PlainCarrier();
        var demod = bus3[0x65];
        // どちらでもロックしない: 231000 kHz と 233000 kHz を試して、同期しなかった文で失敗にする (CXD2856 の仕様書 8.2 の推定の使い方)
        demod.CableStatus = _ => 0x00;
        var tuner = Tuner(usb, "10-5");
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC24")!));
            Assert.AreEqual(ITuneDevice.SyncFailed, error.Message);
            Assert.IsFalse(tuner.IsdbcLocked);
            Assert.IsNull(tuner.Tsmf);
            Assert.IsNull(tuner.CableFrequency);
            Assert.AreSequenceEqual(new[]
            {
                // 231000 kHz = 0x38658、233000 kHz = 0x38E28
                "65 U 68=0084000221001A1C588603FF01D90F2487", "65 U 68=0084000221001A1C288E03FF01D90F2487",
            }, bus3.Log.Where(line => line.StartsWith("65 U 68=", StringComparison.Ordinal)), SequenceOrder.InAnyOrder);
            // ロックしなかった周波数ごとに、試した順に状態を残す (常駐の記録と --tune が 1 行ずつ出す)。2 つ目の前の選局は 1 つ目
            Assert.AreSequenceEqual(new uint[] { 231000, 233000 }, tuner.IsdbcLockFailures.Select(failure => failure.Khz));
            Assert.AreEqual(231000u, tuner.IsdbcLockFailures[1].Previous!.Khz);
            Assert.IsFalse(tuner.IsdbcLockFailures[1].Previous!.Locked);
            Assert.IsTrue(tuner.IsdbcLockFailures[1].Retuned);

            // ずらした周波数でだけロックする
            demod.CableStatus = _ => TunedKhz(demod) == 233000 ? (byte)0x01 : (byte)0x00;
            tuner.Tune(ChannelTable.Parse("QC24")!);
            Assert.AreEqual(233_000_000u, tuner.CableFrequency);
            Assert.AreEqual(TsmfDecision.Passthrough, tuner.Tsmf!.Decision);
            // ずらした周波数でロックすれば、表の周波数がロックしなかったことは残さない (記録に出さない)
            Assert.IsEmpty(tuner.IsdbcLockFailures);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task ISDB_C_の種別_CATV_は受けられる種別に挙げ_最初からは選ばない()
    {
        await Task.Yield();
        // 並びは GR → BS → CS → CATV → SKY (サーバの種別の並び)
        Assert.AreSequenceEqual(new[] { "GR", "BS", "CS", ChannelTable.Catv, ChannelTable.Sky }, It930x.Types);
        Assert.AreSequenceEqual(new[] { "GR", "BS", "CS", "CATV", "SKY" }, DeviceProbe.Receivable("it930x:4-12.1:0"), SequenceOrder.InAnyOrder);
        // ケーブルテレビの回線でしか受けられず、選ぶとチャンネルスキャンが 113 チャンネル増えるので、見つけた受信機には付けない
        Assert.AreSequenceEqual(new[] { "GR", "BS", "CS" }, It930x.DetectedTypes);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task TSMF_の有効な_TS_の数を_利用者に渡す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = TsmfCarrier();
        var tuner = Tuner(usb, "10-6");
        try
        {
            tuner.Tune(ChannelTable.Parse("QC51")!);
            // 有効な TS は相対 TS 番号 2 と 3 の 2 本 (/denpa/stream の X-Denpa-Tsmf-Streams)
            Assert.AreEqual(2, tuner.Tsmf!.Streams);
            var sink = new Sink("live", 5, _ => { }) { Owner = new Lease(0, "tuner0", ChannelTable.Catv, "QC51") { TsmfStreams = tuner.Tsmf!.Streams } };
            Assert.AreEqual(2, sink.TsmfStreams);
            Assert.AreEqual("X-Denpa-Tsmf-Streams", Sink.TsmfStreamsHeader);

            // TSMF を使わない搬送波は数を渡さない (ヘッダーを付けない)
            usb.TsSource = PlainCarrier();
            Thread.Sleep(50);
            tuner.Tune(ChannelTable.Parse("QU20")!);
            Assert.AreEqual(TsmfDecision.Passthrough, tuner.Tsmf!.Decision);
            Assert.IsNull(tuner.Tsmf!.Streams);
            var plain = new Sink("live", 5, _ => { }) { Owner = new Lease(0, "tuner0", ChannelTable.Catv, "QU20") { TsmfStreams = tuner.Tsmf!.Streams } };
            Assert.IsNull(plain.TsmfStreams);
            // プールの外で作った利用者 (選局の無いもの) も null
            Assert.IsNull(new Sink("live", 5, _ => { }).TsmfStreams);
        }
        finally
        {
            tuner.Dispose();
        }
    }
}
