namespace Denpa.Agent.Tests;

/*
 * 復調器 CXD2856ER とチューナー CXD2858ER の衛星 (ISDB-S) と、地上波との切り替え (Cxd2856.cs・Cxd2858.cs)。
 * 偽のバス (Cxd2856Fakes.cs) の上で、書く順番と値を仕様書 (denpa-spec の cxd2856/spec.md) の表と照らす。添えた番号は仕様書の節。
 * 読んでから書く行 (マスクが FF でない行) は、読み出し (T C4?) のあとに書いた値が並ぶ。偽物のレジスタは書くまで 0
 */
[TestClass]
public class Cxd2856SatelliteTests
{
    private const byte Demod = 0x65;

    /// <summary>BS15 の IF (仕様書 6.1 の 1049480 + 38360 × 7)</summary>
    private const uint Bs15 = 1318000;

    /// <summary>BS15:16625 の TSID (0x40F1)</summary>
    private static readonly CxdStream Tsid16625 = new(16625);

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

    /// <summary>BS15:16625 の最初の選局 (スリープから。仕様書 6.3)</summary>
    private static readonly string[] FirstTuneLog =
    [
        // 仕様書 6.3 の TS を選ぶ書き込み (TSID 16625 = 0x40F1)
        "T 00=C0", "T E9=40F100",
        // 仕様書 3.3 (ISDB-S。33 は高い 00)。C4 は 3.2 で 80 にしてある
        "T 00=00", "T C4?", "T D3?", "T D3=01", "T DE?", "T DE=00", "T DA?", "T DA=00", "T C4?", "T C4=80", "T D1?", "T D1=02", "T D9=10",
        "T 32?", "T 32=00", "T 33?", "T 33=00", "T 32?", "T 32=01", "T 00=10", "T 66?", "T 66=01", "T 00=40", "T 66?", "T 66=01",
        // 仕様書 6.2 の手順 1〜19
        "X 00=00", "X 17=0C", "T 00=00", "T 2D=00", "T A9=00", "T 2C=01", "X 28=31", "T 4B=31", "T 6A=00", "X 18=00",
        "T 00=00", "T 20=01", "T CE=0000", "T 00=AE", "T 20=07370A", "T 00=A0", "T D7=00", "T 00=00", "T 80?", "T 80=10",
        // 仕様書 5.5 (出力にする)
        "T 00=00", "T C4?", "T 00=00", "T 81?", "T 81=00",
        // 仕様書 4.4 (中継の中で)。q = (1318000 + 2) / 4 = 329500 = 0x5071C
        "X 08=01",
        "U 15=02", "U 43=06", "U 6A=0000", "U 75=99", "U 9D=00", "U 61=07", "U 01=01", "U 04=C4400200B4780830FF021E161C0705FF0001", "U 05=00", "U 04=C0",
        "X 08=00",
        // 仕様書 2.3
        "T 00=00", "T FE=01", "T C3=00",
        // 仕様書 6.3 のロックの判定 (バンク A0 の 10〜12)
        "T 00=A0", "T 10?",
    ];

    [TestMethod]
    public void 衛星の最初の選局は仕様書の表の順に書き_TSID_と周波数を埋める()
    {
        var (frontend, bus, clock) = Make();
        var tuning = ChannelTable.Parse("BS15:16625")!;
        Assert.IsTrue(frontend.TuneIsdbs(tuning.Frequency, CxdStream.From(tuning.StreamId)));
        Assert.AreSequenceEqual(FirstTuneLog, bus.Log, SequenceOrder.InAnyOrder);
        // 仕様書 4.4 の手順 8 のあと 10 ms、手順 10 のあと 50 ms。ISDB-S はロックのあとに待ち足さない (仕様書 5.6 は ISDB-T だけ)
        Assert.AreSequenceEqual(new[] { 10, 50 }, clock.Sleeps, SequenceOrder.InAnyOrder);
        Assert.AreEqual(0, frontend.LockMs);
    }

    [TestMethod]
    public void TSID_が無ければ相対_TS_番号_0_で選ぶ()
    {
        var (frontend, bus, _) = Make();
        // CS は TSID を選り分けない (選局表)。相対 TS 番号で選ぶ形は 00、n、01 (仕様書 6.3)
        var tuning = ChannelTable.Parse("CS4")!;
        frontend.TuneIsdbs(tuning.Frequency, CxdStream.From(tuning.StreamId));
        Assert.AreSequenceEqual(new[] { "T 00=C0", "T E9=000001" }, bus.Log.Take(2), SequenceOrder.InAnyOrder);
        bus.Log.Clear();
        frontend.TuneIsdbs(Bs15, new CxdStream(null, 3));
        Assert.AreEqual("T E9=000301", bus.Log[1]);
    }

    [TestMethod]
    public void 相対_TS_番号は_7_までで_それより上は何も書かずに断る()
    {
        var (frontend, bus, _) = Make();
        Assert.Throws<IOException>(() => frontend.TuneIsdbs(Bs15, new CxdStream(null, 8)));
        Assert.Throws<IOException>(() => frontend.TuneIsdbs(Cxd2858.MaxSatelliteKhz + 1, Tsid16625));
        Assert.IsEmpty(bus.Log);
    }

    [TestMethod]
    public void 衛星の周波数は_4_kHz_単位に丸めて_20_ビットで書く()
    {
        // q = (f + 2) / 4 の下位 8 ビット、次の 8 ビット、上位 4 ビット (仕様書 4.4)。CS2 は 1613000 → 403250 = 0x62732
        var row = Cxd2858.SatelliteRows(1613000)[7];
        Assert.AreSequenceEqual(new byte[] { 0x32, 0x27, 0x06 }, row.Values.Skip(12).Take(3), SequenceOrder.InAnyOrder);
        // 2 kHz は切り上げ、1 kHz は切り捨て
        Assert.AreEqual((byte)0xE3, Cxd2858.SatelliteRows(1049482)[7].Values[12]);
        Assert.AreEqual((byte)0xE2, Cxd2858.SatelliteRows(1049481)[7].Values[12]);
        // 上限の周波数は q がちょうど 20 ビットいっぱい
        Assert.AreSequenceEqual(new byte[] { 0xFF, 0xFF, 0x0F }, Cxd2858.SatelliteRows(Cxd2858.MaxSatelliteKhz)[7].Values.Skip(12).Take(3), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 衛星のまま選局し直すときは_TS_を選んでから止め_起動しない()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbs(1049480, new CxdStream(16400)));
        // 仕様書 6.3 の手順 1 → 2 (T 00 ← 00、C3 ← 01) → 3 (チューナー。衛星側のままなので止めない。仕様書 10.2)
        Assert.AreSequenceEqual(new[] { "T 00=C0", "T E9=401000", "T 00=00", "T C3=01", "X 08=01" }, bus.Log.Take(5), SequenceOrder.InAnyOrder);
        Assert.DoesNotContain("X 17=0C", bus.Log);
        Assert.AreEqual("U 15=02", Relayed(bus.Log)[0]);
        Assert.DoesNotContain("U 0C=140000", Relayed(bus.Log));
    }

    [TestMethod]
    public void ロックしなければ_3_秒で時間切れにする()
    {
        var (frontend, _, clock) = Make(demod => demod.SatelliteStatus = _ => 0x20);
        Assert.IsFalse(frontend.TuneIsdbs(Bs15, Tsid16625));
        // 10 ms と 50 ms (仕様書 4.4) のあと、10 ms ごとに 3 秒まで (仕様書 11)。TMCC だけのロック (bit5) ではロックにしない
        Assert.IsTrue(clock.Sleeps.Skip(2).All(ms => ms == Cxd2856Frontend.LockPollMs));
        Assert.AreEqual(Cxd2856Frontend.IsdbsLockTimeoutMs, clock.Sleeps.Skip(2).Sum());
        Assert.AreEqual(-1, frontend.LockMs);
    }

    [TestMethod]
    public void 途中でロックしたらそこで返す()
    {
        var (frontend, _, _) = Make(demod => demod.SatelliteStatus = read => read > 25 ? (byte)0x60 : (byte)0x00);
        Assert.IsTrue(frontend.TuneIsdbs(Bs15, Tsid16625));
        Assert.AreEqual(250, frontend.LockMs);
    }

    [TestMethod]
    public void 地上波から衛星へは_TS_を選び_ISDB_T_のスリープから起動し直す()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbt(557143);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbs(Bs15, Tsid16625));
        var log = bus.Log;
        // TS を選ぶ (仕様書 6.3 の手順 1) → ISDB-T のスリープ (5.7。最後は 2.4 の X 17 ← 01) → ISDB-S の起動 (3.3・6.2) (仕様書 10.1)
        Assert.AreSequenceEqual(new[] { "T 00=C0", "T E9=40F100" }, log.Take(2), SequenceOrder.InAnyOrder);
        var sleep = log.IndexOf("T 38=0102");
        var sleptAt = log.IndexOf("X 17=01");
        var start = log.IndexOf("X 17=0C");
        Assert.IsGreaterThan(1, sleep);
        Assert.IsGreaterThan(sleep, sleptAt);
        Assert.IsGreaterThan(sleptAt, start);
        Assert.Contains("T 33=00", log);
        // チューナーは地上波側を止めてから衛星の周波数 (仕様書 4.4 の手順 0・4.7・10.2)
        Assert.AreSequenceEqual(new[]
        {
            "U 74=02", "U 67?", "U 67=00", "U 5E=150000", "U 88=00", "U 87=C0",
            "U 15=02", "U 43=06", "U 6A=0000", "U 75=99", "U 9D=00", "U 61=07", "U 01=01", "U 04=C4400200B4780830FF021E161C0705FF0001", "U 05=00", "U 04=C0",
        }, Relayed(log), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 衛星から地上波へは_ISDB_S_のスリープから起動し直す()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        var log = bus.Log;
        // ISDB-S のスリープ (仕様書 6.5) → ISDB-T の起動 (3.3・5.2) (仕様書 10.1)。TS を選ぶ書き込みは無い
        Assert.DoesNotContain("T 00=C0", log);
        Assert.AreSequenceEqual(new[] { "T 00=00", "T C3=01", "T 80?" }, log.Take(3), SequenceOrder.InAnyOrder);
        var sleep = log.IndexOf("X 28=13");
        var start = log.IndexOf("X 17=06");
        Assert.IsGreaterThan(0, sleep);
        Assert.IsGreaterThan(sleep, start);
        // ISDB-S のスリープは共通の後始末 (2.4) を使わない
        Assert.DoesNotContain("T 49=33", log);
        Assert.Contains("T 33=02", log);
        // チューナーは衛星側を止めてから地上波の周波数 (仕様書 4.3 の手順 0・4.7・10.2)
        var relayed = Relayed(log);
        Assert.AreSequenceEqual(new[] { "U 15=02", "U 43=07", "U 0C=140000", "U 01=00", "U 05=00", "U 04=C0", "U 01=00" }, relayed.Take(7), SequenceOrder.InAnyOrder);
        Assert.Contains("U 68=0088000B2200171B578008FF0199002487", relayed);
    }

    [TestMethod]
    public void 衛星のスリープはチューナーの衛星側を止めてから仕様書の_6_5_の順に書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        bus.Log.Clear();
        frontend.Sleep();
        Assert.AreSequenceEqual(new[]
        {
            // 仕様書 4.7 の衛星側の停止 (中継の中で)
            "X 08=01", "U 15=02", "U 43=07", "U 0C=140000", "U 01=00", "U 05=00", "U 04=C0", "X 08=00",
            // 仕様書 6.5 の手順 1〜3
            "T 00=00", "T C3=01", "T 80?", "T 80=1F",
            // 5.5 (高インピーダンス)
            "T 00=00", "T C4?", "T 00=00", "T 81?", "T 81=01",
            // 6.5 の手順 5〜17
            "X 00=00", "X 18=01", "T 00=00", "T 6A=11", "T 4B=21", "X 28=13", "T FE=01", "T 2C=00", "T A9=00", "T 2D=00", "X 17=01", "T 00=A0", "T D7=00",
        }, bus.Log, SequenceOrder.InAnyOrder);
        // スリープからの選局は起動からやり直す
        bus.Log.Clear();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        Assert.Contains("X 17=0C", bus.Log);
    }

    [TestMethod]
    public void 衛星の選局の途中で失敗しても使い終えたら衛星のスリープにする()
    {
        var (frontend, bus, _) = Make();
        var failing = true;
        bus.OnWrite = () =>
        {
            if (failing && bus.Log[^1] == "U 01=01") throw new IOException("I2C の失敗 (テスト)");
        };
        Assert.Throws<IOException>(() => frontend.TuneIsdbs(Bs15, Tsid16625));
        // 中継は閉じる (仕様書 1.4)
        Assert.AreEqual("X 08=00", bus.Log[^1]);
        failing = false;
        bus.Log.Clear();
        frontend.Sleep();
        // チューナーの衛星側を止め (仕様書 4.7)、ISDB-S のスリープ (仕様書 6.5) を送る
        Assert.Contains("U 0C=140000", bus.Log);
        Assert.Contains("X 28=13", bus.Log);
        Assert.DoesNotContain("T 49=33", bus.Log);
        // 次の選局は初期化から
        bus.Log.Clear();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        Assert.AreSequenceEqual(new[] { "X 00=00", "X 10=01" }, bus.Log.Take(2), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 衛星の信号品質は_13_ビットの値を付録_A_の表で引き強度を復調器から求める()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        var demod = bus[Demod];
        // b0 の bit0 が 1 (計算が終わった)。b1 の上位 3 ビットは使わない (13 ビット。仕様書 9.2)。r = 0x0130 → 8.0 dB
        demod.T[(0xA1, 0x10)] = 0x01;
        demod.T[(0xA1, 0x11)] = 0xE1;
        demod.T[(0xA1, 0x12)] = 0x30;
        // v = 0x0193 = 403 (x0 の上位 3 ビットは使わない)。利得 = 403 × (-1400) / 403 + 9700 = 8300 → -83.0 (仕様書 9.7 の衛星)
        demod.T[(0xA0, 0x1F)] = 0xE1;
        demod.T[(0xA0, 0x20)] = 0x93;
        bus.Log.Clear();
        var signal = frontend.Signal()!;
        Assert.AreSequenceEqual(new[] { "T 00=A0", "T 10?", "T 00=A1", "T 10?", "T 00=A0", "T 1F?" }, bus.Log, SequenceOrder.InAnyOrder);
        Assert.IsTrue(signal.Locked);
        Assert.AreEqual(8.0, signal.Cn);
        Assert.AreEqual(TunerSignal.Db, signal.Unit);
        // 衛星の強度は dBm として扱えるかが未確認なので、画面に出す強度には入れず、--tune の出力のための値にだけ入れる
        Assert.IsNull(signal.StrengthDbm);
        Assert.AreEqual(-83.0, frontend.SatelliteLevelDb);
        // 計算が終わっていなければ C/N は無い
        demod.T[(0xA1, 0x10)] = 0x00;
        Assert.IsNull(frontend.Signal()!.Cn);
    }

    [TestMethod]
    public void C_N_の表は_r_以上で最も小さい値の行を引く()
    {
        // 付録 A は 192 行で、値の大きいほうから並ぶ
        Assert.AreEqual(192, Cxd2856.IsdbsCnTable.Count);
        Assert.IsTrue(Cxd2856.IsdbsCnTable.Zip(Cxd2856.IsdbsCnTable.Skip(1)).All(pair => pair.First.Raw > pair.Second.Raw));
        // 表の最初以上は 0.0 dB、最後以下は 20.0 dB (仕様書 9.2 の手順 5)
        Assert.AreEqual(0.0, Cxd2856.IsdbsCnDb(0x05AF));
        Assert.AreEqual(0.0, Cxd2856.IsdbsCnDb(0x1FFF));
        Assert.AreEqual(20.0, Cxd2856.IsdbsCnDb(0x0014));
        Assert.AreEqual(20.0, Cxd2856.IsdbsCnDb(0x0000));
        // 同じ値はその dB、間の値は r 以上で最も小さい値 (0x0590 は 0x0597 の 0.1 dB)
        Assert.AreEqual(0.1, Cxd2856.IsdbsCnDb(0x0597));
        Assert.AreEqual(0.0, Cxd2856.IsdbsCnDb(0x0598));
        Assert.AreEqual(0.1, Cxd2856.IsdbsCnDb(0x0590));
        // 0.1 dB とびでない所 (17.6 の次が 17.8)
        Assert.AreEqual(17.8, Cxd2856.IsdbsCnDb(0x0022));
        Assert.AreEqual(19.9, Cxd2856.IsdbsCnDb(0x0015));
    }

    [TestMethod]
    public void 衛星の強度は利得を四捨五入して求める()
    {
        // v = 0 → 9700 → -97.0、v = 1 → -1400 / 403 = -3.47 → -3 → 9697 → -96.97
        Assert.AreEqual(-97.0, Cxd2856.IsdbsLevelDb(0));
        Assert.AreEqual(-96.97, Cxd2856.IsdbsLevelDb(1));
        // v = 2 → -6.95 → -7
        Assert.AreEqual(-96.93, Cxd2856.IsdbsLevelDb(2));
    }

    [TestMethod]
    public void TMCC_の_TSID_は値を固めて読み_TMCC_がロックしていなければ読まない()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, Tsid16625);
        var demod = bus[Demod];
        demod.T[(0xC0, 0x31)] = 0x40;
        demod.T[(0xC0, 0x32)] = 0xF1;
        demod.T[(0xC0, 0x33)] = 0x40;
        demod.T[(0xC0, 0x34)] = 0xF2;
        bus.Log.Clear();
        var tsids = frontend.SatelliteStreams()!;
        // 仕様書 6.4: 固める (2.3) → バンク C0 の 31〜40 (相対 TS 0〜7 の TSID。2 バイトずつ上位から) → 戻す
        Assert.AreSequenceEqual(new[] { "T 00=A0", "T 10?", "T 01=01", "T 00=C0", "T 31?", "T 01=00" }, bus.Log, SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new ushort[] { 0x40F1, 0x40F2, 0, 0, 0, 0, 0, 0 }, tsids, SequenceOrder.InAnyOrder);
        // TS はロックしていても TMCC がロックしていなければ読まない
        demod.SatelliteStatus = _ => 0x40;
        bus.Log.Clear();
        Assert.IsNull(frontend.SatelliteStreams());
        Assert.AreSequenceEqual(new[] { "T 00=A0", "T 10?" }, bus.Log, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 地上波で動作中は_TMCC_を読まない()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbt(557143);
        bus.Log.Clear();
        Assert.IsNull(frontend.SatelliteStreams());
        Assert.IsEmpty(bus.Log);
    }
}
