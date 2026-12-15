namespace Denpa.Agent.Tests;

/*
 * 復調器 CXD2856ER とチューナー CXD2858ER の J.83B (スカパー！プレミアムサービス光) と、ほかの方式との切り替え、
 * 待機中の地上波の RF 入力の整合を保つ設定 (Cxd2856.cs・Cxd2858.cs)。
 * 偽のバス (Cxd2856Fakes.cs) の上で、書く順番と値を仕様書 (denpa-spec の cxd2856/spec.md) の表と照らす。添えた番号は仕様書の節。
 * 読んでから書く行 (マスクが FF でない行) は、読み出し (T C4?) のあとに書いた値が並ぶ。偽物のレジスタは書くまで 0
 */
[TestClass]
public class Cxd2856CableTests
{
    private const byte Demod = 0x65;

    /// <summary>H40 の中心周波数 (仕様書 7.1 の 93250 + 6500 × 39 = 346750 kHz = 0x54A7E)</summary>
    private const uint H40 = 346750;

    /// <summary>BS15 の IF (仕様書 6.1)</summary>
    private const uint Bs15 = 1318000;

    private static (Cxd2856Frontend Frontend, FakeCxdBus Bus, FakeClock Clock) Make(Action<FakeCxdReceiver>? setup = null)
    {
        var bus = new FakeCxdBus(Demod);
        setup?.Invoke(bus[Demod]);
        var clock = new FakeClock();
        var frontend = new Cxd2856Frontend(bus, new Lock(), Demod, clock.Sleep, () => clock.Now, new(null));
        frontend.Init();
        bus.Log.Clear();
        clock.Sleeps.Clear();
        return (frontend, bus, clock);
    }

    /// <summary>中継を開けてから閉じるまでの行 (<paramref name="nth"/> 番目の区切り)</summary>
    private static List<string> Relayed(List<string> log, int nth = 0)
    {
        var start = -1;
        for (var i = 0; i <= nth; i++) start = log.IndexOf("X 08=01", start + 1);
        var end = log.IndexOf("X 08=00", start);
        return log.GetRange(start + 1, end - start - 1);
    }

    /// <summary>J.83B の周波数の設定 (仕様書 4.5。H40)。67 は整合を保つ設定でなければ 00 のまま</summary>
    private static readonly string[] CableTunerLog =
    [
        "U 01=00", "U 74=02", "U 87=C440", "U 91=1626", "U 9C=0000", "U 5E=EE021E67101C78081C", "U 67?", "U 67=00",
        // 中心周波数 346750 kHz = 0x54A7E の下位 8 ビット、次の 8 ビット、上位 4 ビット
        "U 68=0084000221001B027E4A05FF01D90F2487", "U 88=00", "U 87=C0",
    ];

    /// <summary>H40 の最初の選局 (スリープから。仕様書 7.4)</summary>
    private static readonly string[] FirstTuneLog =
    [
        // 仕様書 3.3 (J.83B。D3 は隙間を入れる 00、33 は高い 00)。C4 は 3.2 で 80 にしてある
        "T 00=00", "T C4?", "T D3?", "T D3=00", "T DE?", "T DE=00", "T DA?", "T DA=00", "T C4?", "T C4=80", "T D1?", "T D1=02", "T D9=10",
        "T 32?", "T 32=00", "T 33?", "T 33=00", "T 32?", "T 32=01", "T 00=10", "T 66?", "T 66=01", "T 00=40", "T 66?", "T 66=01",
        // 仕様書 7.2 の手順 1〜26
        "X 00=00", "X 17=08", "T 00=00", "T A9=00", "T 2C=01", "T 4B=74", "T 49=00", "X 18=00", "T 00=11", "T 6A=48", "T 00=10", "T A5=01",
        "T 00=40", "T 21=04", "T B3=05", "T 1E=80", "T 8E=58", "T 00=41", "T CF=99", "T 00=11", "T A3=14", "T 33=00033B",
        "T 00=00", "T CE=0101", "T 00=10", "T A6=31A8299B279C289E29A429A229A8",
        // 仕様書 7.3 (帯域の設定)
        "T 00=10", "T B6=140000", "T 00=40", "T 14=10", "T 26=07770777",
        // 仕様書 7.2 の手順 28〜29
        "T 00=00", "T 80?", "T 80=08",
        // 仕様書 5.5 (出力にする)
        "T 00=00", "T C4?", "T 00=00", "T 81?", "T 81=00",
        // 仕様書 4.5 (中継の中で)
        "X 08=01", .. CableTunerLog, "X 08=00",
        // 仕様書 2.3
        "T 00=00", "T FE=01", "T C3=00",
        // 仕様書 7.5 のロックの判定 (バンク 40 の 88 と 10)
        "T 00=40", "T 88?", "T 10?",
    ];

    [TestMethod]
    public void J83B_の最初の選局は仕様書の表の順に書き周波数を埋める()
    {
        var (frontend, bus, clock) = Make();
        var tuning = ChannelTable.Parse("H40")!;
        Assert.IsTrue(frontend.TuneJ83b(ChannelTable.Khz(tuning.Frequency)));
        Assert.AreSequenceEqual(FirstTuneLog, bus.Log, SequenceOrder.InAnyOrder);
        // 仕様書 4.5 の手順 8 のあと 50 ms。J.83B はロックのあとに待ち足さない (仕様書 5.6 は ISDB-T だけ)
        Assert.AreSequenceEqual(new[] { 50 }, clock.Sleeps, SequenceOrder.InAnyOrder);
        Assert.AreEqual(0, frontend.LockMs);
    }

    [TestMethod]
    public void J83B_のまま選局し直すときは止めて帯域を書き直し_起動しない()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneJ83b(H40);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneJ83b(H40 + 6500));
        // 仕様書 7.4: T 00 ← 00、C3 ← 01、7.3 の帯域の設定 → チューナー (地上波側のままなので止めない。仕様書 10.2)
        Assert.AreSequenceEqual(new[]
        {
            "T 00=00", "T C3=01", "T 00=10", "T B6=140000", "T 00=40", "T 14=10", "T 26=07770777", "X 08=01",
        }, bus.Log.Take(8), SequenceOrder.InAnyOrder);
        Assert.DoesNotContain("X 17=08", bus.Log);
        Assert.AreEqual("U 01=00", Relayed(bus.Log)[0]);
        Assert.DoesNotContain("U 5E=150000", Relayed(bus.Log));
    }

    [TestMethod]
    public void ロックしなければ_1_秒で時間切れにする()
    {
        var (frontend, _, clock) = Make(demod => demod.CableStatus = _ => 0x00);
        Assert.IsFalse(frontend.TuneJ83b(H40));
        // 50 ms (仕様書 4.5) のあと、10 ms ごとに 1 秒まで (仕様書 7.5・11)
        Assert.IsTrue(clock.Sleeps.Skip(1).All(ms => ms == Cxd2856Frontend.LockPollMs));
        Assert.AreEqual(Cxd2856Frontend.J83bLockTimeoutMs, clock.Sleeps.Skip(1).Sum());
        Assert.AreEqual(-1, frontend.LockMs);
    }

    [TestMethod]
    public void 復調だけのロックでは_TS_がロックするまで待つ()
    {
        // 88 の bit0 (復調のロック) と 10 の bit5 (TS のロック) がどちらも立ってロック (仕様書 7.5)。bit1 (ロックしないと分かった) は使わない
        var (frontend, _, clock) = Make(demod =>
        {
            demod.CableStatus = _ => 0x03;
            demod.CableTs = 0x00;
        });
        Assert.IsFalse(frontend.TuneJ83b(H40));
        Assert.AreEqual(Cxd2856Frontend.J83bLockTimeoutMs, clock.Sleeps.Skip(1).Sum());
    }

    [TestMethod]
    public void 途中でロックしたらそこで返す()
    {
        var (frontend, _, _) = Make(demod => demod.CableStatus = read => read > 25 ? (byte)0x01 : (byte)0x00);
        Assert.IsTrue(frontend.TuneJ83b(H40));
        Assert.AreEqual(250, frontend.LockMs);
    }

    [TestMethod]
    public void 周波数が_20_ビットを超えたら何も書かずに断る()
    {
        var (frontend, bus, _) = Make();
        Assert.Throws<IOException>(() => frontend.TuneJ83b(Cxd2858.MaxTerrestrialKhz + 1));
        Assert.IsEmpty(bus.Log);
    }

    [TestMethod]
    public void 地上波から_J83B_へは_ISDB_T_のスリープから起動し_チューナーは止めずに書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbt(557143);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneJ83b(H40));
        var log = bus.Log;
        // ISDB-T のスリープ (仕様書 5.7。最後は 2.4 の X 17 ← 01) → J.83B の起動 (3.3・7.2) (仕様書 10.1)
        var sleep = log.IndexOf("T 38=0102");
        var sleptAt = log.IndexOf("X 17=01");
        var start = log.IndexOf("X 17=08");
        Assert.IsGreaterThan(0, sleep);
        Assert.IsGreaterThan(sleep, sleptAt);
        Assert.IsGreaterThan(sleptAt, start);
        Assert.Contains("T D3=00", log);
        // チューナーは地上波側のまま、J.83B の周波数を全部書き直す (仕様書 10.2)
        Assert.AreSequenceEqual(CableTunerLog, Relayed(log), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 衛星から_J83B_へはチューナーの衛星側を止めてから書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, new CxdStream(16625));
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneJ83b(H40));
        var log = bus.Log;
        // ISDB-S のスリープ (仕様書 6.5) → J.83B の起動 (仕様書 10.1)
        Assert.IsGreaterThan(log.IndexOf("X 28=13"), log.IndexOf("X 17=08"));
        // 衛星側の停止 (仕様書 4.7) → J.83B の周波数 (仕様書 4.5・10.2)
        Assert.AreSequenceEqual(new[] { "U 15=02", "U 43=07", "U 0C=140000", "U 01=00", "U 05=00", "U 04=C0" }.Concat(CableTunerLog), Relayed(log), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void J83B_から衛星へは_TS_を選び_J83B_のスリープから起動し直す()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneJ83b(H40);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbs(Bs15, new CxdStream(16625)));
        var log = bus.Log;
        // TS を選ぶ (仕様書 6.3) → J.83B のスリープ (仕様書 7.4 と 2.4) → ISDB-S の起動 (仕様書 10.1)
        Assert.AreSequenceEqual(new[] { "T 00=C0", "T E9=40F100" }, log.Take(2), SequenceOrder.InAnyOrder);
        var sleep = log.IndexOf("T 26=099A00EE");
        var common = log.IndexOf("T 49=33");
        var start = log.IndexOf("X 17=0C");
        Assert.IsGreaterThan(1, sleep);
        Assert.IsGreaterThan(sleep, common);
        Assert.IsGreaterThan(common, start);
        // チューナーは地上波側を止めてから衛星の周波数 (仕様書 4.7・10.2)
        Assert.AreSequenceEqual(new[] { "U 74=02", "U 67?", "U 67=00", "U 5E=150000", "U 88=00", "U 87=C0" }, Relayed(log).Take(6), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void J83B_のスリープはチューナーを止めてから仕様書の_7_4_の順に書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneJ83b(H40);
        bus.Log.Clear();
        frontend.Sleep();
        Assert.AreSequenceEqual(new[]
        {
            // 仕様書 4.7 の地上波側の停止 (中継の中で)
            "X 08=01", "U 74=02", "U 67?", "U 67=00", "U 5E=150000", "U 88=00", "U 87=C0", "X 08=00",
            // 仕様書 7.4 の手順 1〜3
            "T 00=00", "T C3=01", "T 80?", "T 80=1F",
            // 5.5 (高インピーダンス)
            "T 00=00", "T C4?", "T 00=00", "T 81?", "T 81=01",
            // 7.4 の手順 5〜17
            "T 00=11", "T A3=00", "T 00=40", "T 21=00", "T C3=00", "T B3=02", "T 1E=00", "T 8E=0E", "T 00=41", "T CF=77", "T 00=40", "T 14=1F", "T 26=099A00EE",
            // 2.4 の共通の後始末
            "X 00=00", "X 18=01", "T 00=00", "T 49=33", "T 4B=21", "T FE=01", "T 2C=00", "T A9=00", "X 17=01",
        }, bus.Log, SequenceOrder.InAnyOrder);
        // スリープからの選局は起動からやり直す
        bus.Log.Clear();
        frontend.TuneJ83b(H40);
        Assert.Contains("X 17=08", bus.Log);
    }

    [TestMethod]
    public void J83B_の起動が途中で終わったら次の選局は_J83B_のスリープからやり直す()
    {
        var (frontend, bus, _) = Make();
        string? failAt = "T 21=04";
        bus.OnWrite = () =>
        {
            if (failAt is not null && bus.Log[^1] == failAt) throw new IOException("I2C の失敗 (テスト)");
        };
        Assert.Throws<IOException>(() => frontend.TuneJ83b(H40));

        // スリープが途中で失敗したら、ほかの方式の起動を始めない (仕様書 7.4・10.1)
        failAt = "T CF=77";
        bus.Log.Clear();
        Assert.Throws<IOException>(() => frontend.TuneIsdbt(557143));
        Assert.DoesNotContain("X 10=01", bus.Log);
        Assert.DoesNotContain("X 17=06", bus.Log);

        // 次の選局も J.83B のスリープから。済んだら初期化して ISDB-T を起動する
        failAt = null;
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        var log = bus.Log;
        var sleep = log.IndexOf("T 26=099A00EE");
        var init = log.IndexOf("X 10=01");
        var start = log.IndexOf("X 17=06");
        Assert.IsGreaterThanOrEqualTo(0, sleep);
        Assert.IsGreaterThan(sleep, init);
        Assert.IsGreaterThan(init, start);
    }

    [TestMethod]
    public void J83B_の信号品質は値を固めて変調と_C_N_と_PER_を読み強度をチューナーから求める()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneJ83b(H40);
        var demod = bus[Demod];
        // 変調 4 (256QAM。上位 5 ビットは使わない)、r = 0x0408 = 1032 (b0 の上位 3 ビットは使わない)
        demod.T[(0x40, 0x19)] = 0xF4;
        demod.T[(0x40, 0x4C)] = 0xE4;
        demod.T[(0x40, 0x4D)] = 0x08;
        // PER: n = 10 (1024 パケット)、b1 の bit2 が 1 (値がある)、e = 2
        demod.T[(0x40, 0x5C)] = 0x0A;
        demod.T[(0x40, 0x5D)] = 0x04;
        demod.T[(0x40, 0x5E)] = 0x00;
        demod.T[(0x40, 0x5F)] = 0x02;
        bus.Log.Clear();
        var signal = frontend.Signal()!;
        Assert.AreSequenceEqual(new[]
        {
            // 仕様書 9.4 (固めて読む。仕様書 2.3)
            "T 01=01", "T 00=40", "T 88?", "T 10?", "T 19?", "T 4C?", "T 5C?", "T 01=00",
            // 仕様書 9.7 の地上波・J.83B (チューナーから読む)
            "X 08=01", "U 87=C441", "U 59=0501", "U 5B?", "U 59=0301", "U 5B?", "U 59=04", "U 88=00", "U 87=C0", "U 69?", "X 08=00",
        }, bus.Log, SequenceOrder.InAnyOrder);
        Assert.IsTrue(signal.Locked);
        Assert.AreEqual(-9.5 * Math.Log(1032) + 95.941, signal.Cn);
        Assert.AreEqual(TunerSignal.Db, signal.Unit);
        // 偽物の AGC は 0、IF の帯域通過フィルタの利得の番号は選局で書いた 84 の下位 4 ビット。J.83B の補正は -1.5 dB (仕様書 9.7)
        Assert.AreEqual(Cxd2858.InputLevel(0, 0, 4, H40, -150) / 100.0, signal.StrengthDbm);
        Assert.AreEqual("256QAM", frontend.CableModulation);
        Assert.AreEqual(2 / 1024.0, frontend.CablePer);

        // 自動の探索がロックしていなければ、変調と C/N と PER は読まない
        demod.CableStatus = _ => 0x00;
        bus.Log.Clear();
        signal = frontend.Signal()!;
        Assert.AreSequenceEqual(new[] { "T 01=01", "T 00=40", "T 88?", "T 10?", "T 01=00" }, bus.Log.Take(5), SequenceOrder.InAnyOrder);
        Assert.IsFalse(signal.Locked);
        Assert.IsNull(signal.Cn);
        Assert.IsNull(frontend.CableModulation);
        Assert.IsNull(frontend.CablePer);
    }

    [TestMethod]
    public void C_N_は変調ごとの式で_r_の下限をそろえて求める()
    {
        // 64QAM・256QAM は r を 126 以上に、32QAM・128QAM は 69 以上にする (仕様書 9.4 の手順 6・7)
        Assert.AreEqual(-9.5 * Math.Log(126) + 95.941, Cxd2856.J83bCnDb(4, 0));
        Assert.AreEqual(Cxd2856.J83bCnDb(2, 126), Cxd2856.J83bCnDb(2, 100));
        Assert.AreEqual(-9.5 * Math.Log(2000) + 95.941, Cxd2856.J83bCnDb(2, 2000));
        Assert.AreEqual(-8.8 * Math.Log(69) + 86.99, Cxd2856.J83bCnDb(3, 50));
        Assert.AreEqual(-8.8 * Math.Log(500) + 86.99, Cxd2856.J83bCnDb(1, 500));
        // 16QAM と表に無い値は、式が仕様書に無いので出さない
        Assert.IsNull(Cxd2856.J83bCnDb(0, 500));
        Assert.IsNull(Cxd2856.J83bCnDb(5, 500));
        Assert.AreEqual("64QAM", Cxd2856.J83bModulationName(2));
        Assert.IsNull(Cxd2856.J83bModulationName(7));
    }

    [TestMethod]
    public void PER_は値の印が無いか壊れていれば出さない()
    {
        // b1 の bit2 が 0 なら値は無い (仕様書 9.4)
        Assert.IsNull(Cxd2856.J83bPer([0x0A, 0x00, 0x00, 0x02]));
        // e = ((b1 & 0x03) << 16) | (b2 << 8) | b3。e > 2^n は壊れている
        Assert.IsNull(Cxd2856.J83bPer([0x02, 0x04, 0x00, 0x05]));
        Assert.AreEqual(1.0, Cxd2856.J83bPer([0x02, 0x04, 0x00, 0x04]));
        // n は b0 の下位 5 ビット (0xF4 → 20)、e は b1 の下位 2 ビットから 18 ビット
        Assert.AreEqual(((3 << 16) | 0x100) / 1048576.0, Cxd2856.J83bPer([0xF4, 0x07, 0x01, 0x00]));
        Assert.IsNull(Cxd2856.J83bPer(null));
    }

    [TestMethod]
    public void 整合を保つ設定は閉じている受信機を初期化し直し_待機にする書き込みで_67_の_bit1_を立てる()
    {
        var (frontend, bus, _) = Make();
        // 閉じている (スリープの) 受信機は、初期化し直して待機させる (仕様書 4.8)。初期化の手順 2 が 02 (仕様書 4.2)
        frontend.KeepMatching(standby: true);
        Assert.IsTrue(frontend.KeepsMatching);
        Assert.AreSequenceEqual(new[] { "X 00=00", "X 10=01" }, bus.Log.Take(2), SequenceOrder.InAnyOrder);
        // 中継を開けてすぐ、初期化の前に 62 を読む (仕様書 10.3)
        Assert.AreSequenceEqual(new[] { "U 62?", "U 01=00", "U 67=02" }, Relayed(bus.Log).Take(3), SequenceOrder.InAnyOrder);

        // 選局では bit1 を 0 にし (仕様書 4.5 の手順 7)、止めるときに 02 に戻す (仕様書 4.7 の手順 2)
        bus.Log.Clear();
        frontend.TuneJ83b(H40);
        Assert.Contains("U 67=00", Relayed(bus.Log));
        bus.Log.Clear();
        frontend.Sleep();
        Assert.AreSequenceEqual(new[] { "U 74=02", "U 67?", "U 67=02" }, Relayed(bus.Log).Take(3), SequenceOrder.InAnyOrder);

        // 衛星を受ける前に、手順 1A で 67 の bit1 を 0 にする (仕様書 4.4。推定の手順)。地上波側の停止 (仕様書 4.7) で立てた bit1 を戻す
        bus.Log.Clear();
        frontend.TuneIsdbs(Bs15, new CxdStream(16625));
        Assert.AreSequenceEqual(new[] { "U 15=02", "U 67?", "U 67=00" }, Relayed(bus.Log).Take(3), SequenceOrder.InAnyOrder);
        Assert.AreEqual("U 43=06", Relayed(bus.Log)[3]);

        // 衛星側の停止のあとにも 67 の bit1 を立てる (仕様書 4.7)
        bus.Log.Clear();
        frontend.Sleep();
        Assert.AreSequenceEqual(new[] { "U 15=02", "U 43=07", "U 0C=140000", "U 01=00", "U 05=00", "U 04=C0", "U 67?", "U 67=02" }, Relayed(bus.Log), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 動作中の受信機は整合を保つ設定を立てるだけで_止めるときに書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbt(557143);
        bus.Log.Clear();
        frontend.KeepMatching(standby: true);
        Assert.IsEmpty(bus.Log);
        frontend.Sleep();
        Assert.AreSequenceEqual(new[] { "U 74=02", "U 67?", "U 67=02" }, Relayed(bus.Log).Take(3), SequenceOrder.InAnyOrder);
        // 待機させない呼び方は、スリープでも書かない (これから選局する受信機)
        var (other, otherBus, _) = Make();
        other.KeepMatching(standby: false);
        Assert.IsEmpty(otherBus.Log);
        Assert.IsTrue(other.KeepsMatching);
    }
}
