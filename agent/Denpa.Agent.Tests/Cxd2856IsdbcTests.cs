namespace Denpa.Agent.Tests;

/*
 * 復調器 CXD2856ER とチューナー CXD2858ER の ISDB-C (ケーブルテレビのトランスモジュレーション方式) と、ほかの方式との切り替え (Cxd2856.cs・Cxd2858.cs)。
 * 偽のバス (Cxd2856Fakes.cs) の上で、書く順番と値を仕様書 (denpa-spec の cxd2856/spec.md) の表と照らす。添えた番号は仕様書の節。
 * 読んでから書く行 (マスクが FF でない行) は、読み出し (T C4?) のあとに書いた値が並ぶ。偽物のレジスタは書くまで 0。
 * ロックの状態は J.83B と同じレジスタ (バンク 40 の 88 と 10) なので、偽物の CableStatus・CableTs で決める
 */
[TestClass]
public class Cxd2856IsdbcTests
{
    private const byte Demod = 0x65;

    /// <summary>C51 の中心周波数 (仕様書 8.2 の 225000 + 6000 × 28 = 393000 kHz = 0x5FF28)</summary>
    private const uint C51 = 393000;

    /// <summary>H40 の中心周波数 (J.83B。仕様書 7.1)</summary>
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

    /// <summary>中継を開けてから閉じるまでの行 (最初の区切り)</summary>
    private static List<string> Relayed(List<string> log)
    {
        var start = log.IndexOf("X 08=01");
        var end = log.IndexOf("X 08=00", start);
        return log.GetRange(start + 1, end - start - 1);
    }

    /// <summary>ISDB-C の周波数の設定 (仕様書 4.6。C51)。J.83B (4.5) と違うのは 6E = 1A と 6F = 1C だけ</summary>
    private static readonly string[] IsdbcTunerLog =
    [
        "U 01=00", "U 74=02", "U 87=C440", "U 91=1626", "U 9C=0000", "U 5E=EE021E67101C78081C", "U 67?", "U 67=00",
        // 中心周波数 393000 kHz = 0x5FF28 の下位 8 ビット、次の 8 ビット、上位 4 ビット
        "U 68=0084000221001A1C28FF05FF01D90F2487", "U 88=00", "U 87=C0",
    ];

    /// <summary>J.83B の周波数の設定 (仕様書 4.5。H40)</summary>
    private static readonly string[] J83bTunerLog =
    [
        "U 01=00", "U 74=02", "U 87=C440", "U 91=1626", "U 9C=0000", "U 5E=EE021E67101C78081C", "U 67?", "U 67=00",
        "U 68=0084000221001B027E4A05FF01D90F2487", "U 88=00", "U 87=C0",
    ];

    /// <summary>選局を終える 3 行 (仕様書 2.3) と、ロックの判定 (仕様書 8.6。バンク 40 の 88 と 10)</summary>
    private static readonly string[] FinishAndLockLog = ["T 00=00", "T FE=01", "T C3=00", "T 00=40", "T 88?", "T 10?"];

    /// <summary>C51 の最初の選局 (スリープから。仕様書 8.4)</summary>
    private static readonly string[] FirstTuneLog =
    [
        // 仕様書 8.3 の手順 1〜2 (TSMF の処理をしない。TS クロックの設定より前)
        "T 00=49", "T 36?", "T 36=00",
        // 仕様書 3.3 (ISDB-C。D3 は隙間を入れない 01、33 は高い 00)。C4 は 3.2 で 80 にしてある
        "T 00=00", "T C4?", "T D3?", "T D3=01", "T DE?", "T DE=00", "T DA?", "T DA=00", "T C4?", "T C4=80", "T D1?", "T D1=02", "T D9=10",
        "T 32?", "T 32=00", "T 33?", "T 33=00", "T 32?", "T 32=01", "T 00=10", "T 66?", "T 66=01", "T 00=40", "T 66?", "T 66=01",
        // 仕様書 8.3 の手順 4〜30
        "X 00=00", "X 17=09", "T 00=00", "T A9=00", "T 2C=01", "T 4B=74", "T 49=00", "X 18=00", "T 00=11", "T 6A=48", "T 00=10", "T A5=01",
        "T 00=11", "T 33=00033B", "T 00=48", "T 2C=03", "T 00=00", "T CE=0101",
        "T 00=10", "T A6=31A8299B279C289E29A429A229A8", "T B6=13BBBC", "T 00=11", "T A3=14",
        "T 00=40", "T 14=14", "T 1E=80", "T 26=07080708",
        // 仕様書 8.3 の手順 31〜32
        "T 00=00", "T 80?", "T 80=08",
        // 仕様書 5.5 (出力にする)
        "T 00=00", "T C4?", "T 00=00", "T 81?", "T 81=00",
        // 仕様書 4.6 (中継の中で)
        "X 08=01", .. IsdbcTunerLog, "X 08=00",
        .. FinishAndLockLog,
    ];

    [TestMethod]
    public void ISDB_C_の最初の選局は仕様書の表の順に書き周波数を埋める()
    {
        var (frontend, bus, clock) = Make();
        var tuning = ChannelTable.Parse("QC51")!;
        Assert.IsTrue(frontend.TuneIsdbc(ChannelTable.Khz(tuning.Frequency)));
        Assert.AreSequenceEqual(FirstTuneLog, bus.Log, SequenceOrder.InAnyOrder);
        // 仕様書 4.6 の手順 8 のあと 50 ms。ISDB-C はロックのあとに待ち足さない (仕様書 8.6)
        Assert.AreSequenceEqual(new[] { 50 }, clock.Sleeps, SequenceOrder.InAnyOrder);
        Assert.AreEqual(0, frontend.LockMs);
    }

    [TestMethod]
    [DataRow("QV1", "U 68=0084000221001A1C486B01FF01D90F2487")]    // 93000 kHz = 0x16B48
    [DataRow("QC22", "U 68=0084000221001A1C588C02FF01D90F2487")]   // 167000 kHz = 0x28C58
    [DataRow("QU20", "U 68=0084000221001A1CB8DB07FF01D90F2487")]   // 515000 kHz = 0x7DBB8
    [DataRow("QU62", "U 68=0084000221001A1C18B40BFF01D90F2487")]   // 767000 kHz = 0xBB418
    public void チューナーには中心周波数の_kHz_を下位から_20_ビットで書く(string name, string row)
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbc(ChannelTable.Khz(ChannelTable.Parse(name)!.Frequency));
        Assert.AreEqual(row, Relayed(bus.Log)[8]);
    }

    [TestMethod]
    public void ISDB_C_のまま選局し直すときは_TS_を止める_2_行だけを書き_起動しない()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbc(C51);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbc(C51));
        // 仕様書 8.4: T 00 ← 00、C3 ← 01 だけ (帯域も IF も TSMF の設定も書き直さない) → チューナー (地上波側のままなので止めない。仕様書 10.2)
        string[] expected = ["T 00=00", "T C3=01", "X 08=01", .. IsdbcTunerLog, "X 08=00", .. FinishAndLockLog];
        Assert.AreSequenceEqual(expected, bus.Log, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void ロックしなければ_1_秒で時間切れにする()
    {
        var (frontend, _, clock) = Make(demod => demod.CableStatus = _ => 0x00);
        Assert.IsFalse(frontend.TuneIsdbc(C51));
        // 50 ms (仕様書 4.6) のあと、10 ms ごとに 1 秒まで (仕様書 8.6・11)
        Assert.IsTrue(clock.Sleeps.Skip(1).All(ms => ms == Cxd2856Frontend.LockPollMs));
        Assert.AreEqual(Cxd2856Frontend.IsdbcLockTimeoutMs, clock.Sleeps.Skip(1).Sum());
        Assert.AreEqual(1000, Cxd2856Frontend.IsdbcLockTimeoutMs);
        Assert.AreEqual(-1, frontend.LockMs);
    }

    [TestMethod]
    public void 復調だけのロックでは_TS_がロックするまで待ち_途中でロックしたらそこで返す()
    {
        // 88 の bit0 (復調のロック) と 10 の bit5 (TS のロック) がどちらも立ってロック (仕様書 8.6)。bit1 (信号が無いと分かった) は使わない
        var (frontend, _, clock) = Make(demod =>
        {
            demod.CableStatus = _ => 0x03;
            demod.CableTs = 0x00;
        });
        Assert.IsFalse(frontend.TuneIsdbc(C51));
        Assert.AreEqual(Cxd2856Frontend.IsdbcLockTimeoutMs, clock.Sleeps.Skip(1).Sum());

        var (later, _, _) = Make(demod => demod.CableStatus = read => read > 19 ? (byte)0x01 : (byte)0x00);
        Assert.IsTrue(later.TuneIsdbc(C51));
        Assert.AreEqual(190, later.LockMs);
    }

    [TestMethod]
    public void ロックしなければ待つ間に立ったビットの時刻と復調器の状態を残し_チューナーは読まない()
    {
        // 300 ms で復調のロック (88 の bit0) だけが立ち、TS のロック (10 の bit5) は立たない (仕様書 8.6)
        var (frontend, bus, _) = Make(demod =>
        {
            demod.CableStatus = read => read > 30 ? (byte)0x01 : (byte)0x00;
            demod.CableTs = 0x00;
            // 搬送波のずれ: 14 ビットの 2 の補数で -16 (仕様書 9.5)。IF の AGC: 12 ビットで 0x123
            demod.T[(0x40, 0x15)] = 0xFF;
            demod.T[(0x40, 0x16)] = 0xF0;
            demod.T[(0x40, 0x49)] = 0xF1;
            demod.T[(0x40, 0x4A)] = 0x23;
        });
        Assert.IsFalse(frontend.TuneIsdbc(C51));
        // 時間切れのあとに、復調器の信号品質 (仕様書 9.4・9.5) を Signal と同じ順に読む。
        // チューナーの AGC (仕様書 9.7) は、読むとチューナーの CPU を起こして待機に戻すので読まない (中継は選局の 1 回だけ開ける)
        Assert.AreSequenceEqual(new[]
        {
            "T 01=01", "T 00=40", "T 88?", "T 10?", "T 19?", "T 4C?", "T 15?", "T 1A?", "T 9B?", "T 01=00",
            "T 5C?", "T 60?", "T 62?", "T EA?", "T 49?",
        }, bus.Log.TakeLast(15));
        Assert.AreEqual(1, bus.Log.Count(line => line == "X 08=01"));
        var failure = frontend.IsdbcLockFailure!;
        Assert.AreEqual(C51, failure.Khz);
        Assert.IsFalse(failure.Retuned);
        Assert.AreEqual(Cxd2856Frontend.IsdbcLockTimeoutMs, failure.WaitMs);
        Assert.AreEqual(300, failure.DemodLockMs);
        Assert.AreEqual(-1, failure.TsLockMs);
        Assert.IsTrue(failure.DemodLocked);
        Assert.IsFalse(failure.TsLocked);
        Assert.AreEqual(0x123, failure.IfAgc);
        Assert.AreEqual(-16 * 48000.0 / 16384, failure.CarrierOffsetKhz);
        Assert.AreEqual(0, failure.SinceInitMs);
        Assert.AreEqual(1, failure.TunesSinceInit);
        Assert.IsNull(failure.Previous);

        // ISDB-C のまま選局し直すと、前の選局 (ロックしなかった C51。50 ms と 1 秒の待ちの前に始めた) が入る
        Assert.IsFalse(frontend.TuneIsdbc(C51));
        failure = frontend.IsdbcLockFailure!;
        Assert.IsTrue(failure.Retuned);
        Assert.AreEqual(1050, failure.SinceInitMs);
        Assert.AreEqual(2, failure.TunesSinceInit);
        Assert.AreEqual(new CxdPreviousTune("ISDB-C", C51, false, 1050), failure.Previous);

        // ロックしたら消す
        bus[Demod].CableStatus = _ => 0x01;
        bus[Demod].CableTs = 0x20;
        Assert.IsTrue(frontend.TuneIsdbc(C51));
        Assert.IsNull(frontend.IsdbcLockFailure);
    }

    [TestMethod]
    public void ロックしなかったときの前の選局はほかの方式も入れ_ロックしたかも残す()
    {
        var (frontend, bus, clock) = Make();
        // 初期化の待ちで時計は進んでいる
        var start = clock.Now;
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        var before = clock.Now - start;
        bus[Demod].CableStatus = _ => 0x00;
        Assert.IsFalse(frontend.TuneIsdbc(C51));
        var failure = frontend.IsdbcLockFailure!;
        // 地上波から起動して選局した。自動の探索がロックしていないので、搬送波のずれは読まない (仕様書 9.5)
        Assert.IsFalse(failure.Retuned);
        Assert.AreEqual(-1, failure.DemodLockMs);
        Assert.IsFalse(failure.DemodLocked);
        Assert.IsNull(failure.CarrierOffsetKhz);
        Assert.AreEqual(2, failure.TunesSinceInit);
        Assert.AreEqual(new CxdPreviousTune("ISDB-T", 557143, true, before), failure.Previous);

        // ISDB-C の選局をほかの方式で上書きしたら消す
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        Assert.IsNull(frontend.IsdbcLockFailure);
    }

    [TestMethod]
    public void ロックしなかったあとの読み出しが失敗しても_ロックしなかった結果を返す()
    {
        var (frontend, bus, _) = Make(demod => demod.CableStatus = _ => 0x00);
        // 時間切れのあとの読み出しの最初 (値を固める書き込み。仕様書 2.3) で I2C が失敗する
        bus.OnWrite = () =>
        {
            if (bus.Log[^1] == "T 01=01") throw new IOException("I2C の失敗 (テスト)");
        };
        Assert.IsFalse(frontend.TuneIsdbc(C51));
        var failure = frontend.IsdbcLockFailure!;
        Assert.AreEqual(Cxd2856Frontend.IsdbcLockTimeoutMs, failure.WaitMs);
        Assert.IsNull(failure.IfAgc);
        Assert.IsNull(failure.CarrierOffsetKhz);
    }

    [TestMethod]
    public void ロックしなかったときの_1_行は記録と_tune_に出す値を並べる()
    {
        var line = new CxdIsdbcLockFailure(
            393000, true, 1000, 300, -1, true, false, 0x123, -46.875, 61234, 12,
            new CxdPreviousTune("ISDB-C", 387000, true, 2400), "64QAM", 31.24, 5.2740, 1.5e-3, 12).Describe();
        Assert.AreEqual("ISDB-C がロックしませんでした (393000 kHz、選局し直し)  待ち 1000 ms  復調のロック (88 の bit0) 300 ms  TS のロック (10 の bit5) 立たなかった  "
            + "最後に読んだ値 bit0=1 bit5=0  復調器の IF の AGC 291  搬送波のずれ -46.9 kHz  "
            + "変調 64QAM  C/N 31.2 dB  シンボルレート 5.2740 Msps  誤り訂正の前の BER 1.50E-003  訂正できなかったパケット 12  "
            + "初期化から 61234 ms・12 回目の選局  前の選局 ISDB-C 387000 kHz (ロックした、2400 ms 前に開始)", line);
        var empty = new CxdIsdbcLockFailure(393000, false, 1000, -1, -1, false, false, null, null, 0, 1, null).Describe();
        Assert.Contains("(393000 kHz、起動して選局)", empty);
        Assert.Contains("復調器の IF の AGC -  搬送波のずれ -  変調 -  C/N -  シンボルレート -  誤り訂正の前の BER -  訂正できなかったパケット -  初期化から 0 ms", empty);
        Assert.EndsWith("前の選局 なし", empty);
    }

    [TestMethod]
    public void 周波数が_20_ビットを超えたら何も書かずに断る()
    {
        var (frontend, bus, _) = Make();
        Assert.Throws<IOException>(() => frontend.TuneIsdbc(Cxd2858.MaxTerrestrialKhz + 1));
        Assert.IsEmpty(bus.Log);
    }

    [TestMethod]
    public void ISDB_C_のスリープはチューナーを止めてから仕様書の_8_5_の順に書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbc(C51);
        bus.Log.Clear();
        frontend.Sleep();
        Assert.AreSequenceEqual(new[]
        {
            // 仕様書 4.7 の地上波側の停止 (中継の中で)
            "X 08=01", "U 74=02", "U 67?", "U 67=00", "U 5E=150000", "U 88=00", "U 87=C0", "X 08=00",
            // 仕様書 8.5 の手順 1〜3
            "T 00=00", "T C3=01", "T 80?", "T 80=1F",
            // 5.5 (高インピーダンス)
            "T 00=00", "T C4?", "T 00=00", "T 81?", "T 81=01",
            // 8.5 の手順 5〜11 (バンク 49 の 36 は戻さない)
            "T 00=11", "T A3=00", "T 00=48", "T 2C=01", "T 00=40", "T 14=1F", "T 1E=00",
            // 2.4 の共通の後始末
            "X 00=00", "X 18=01", "T 00=00", "T 49=33", "T 4B=21", "T FE=01", "T 2C=00", "T A9=00", "X 17=01",
        }, bus.Log, SequenceOrder.InAnyOrder);
        // スリープからの選局は起動からやり直す
        bus.Log.Clear();
        frontend.TuneIsdbc(C51);
        Assert.AreSequenceEqual(FirstTuneLog, bus.Log, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 地上波から_ISDB_C_へは_ISDB_T_のスリープから起動し_チューナーは止めずに書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbt(557143);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbc(C51));
        var log = bus.Log;
        // ISDB-T のスリープ (仕様書 5.7。最後は 2.4 の X 17 ← 01) → ISDB-C の起動 (8.3 は TSMF の設定から) (仕様書 10.1)
        var sleep = log.IndexOf("T 38=0102");
        var sleptAt = log.IndexOf("X 17=01");
        Assert.IsGreaterThan(0, sleep);
        Assert.IsGreaterThan(sleep, sleptAt);
        Assert.AreSequenceEqual(FirstTuneLog, log.Skip(sleptAt + 1), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 衛星から_ISDB_C_へはチューナーの衛星側を止めてから書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbs(Bs15, new CxdStream(16625));
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbc(C51));
        var log = bus.Log;
        // ISDB-S のスリープ (仕様書 6.5) → ISDB-C の起動 (仕様書 10.1)
        Assert.IsGreaterThan(log.IndexOf("X 28=13"), log.IndexOf("X 17=09"));
        Assert.IsGreaterThan(log.IndexOf("X 28=13"), log.IndexOf("T 00=49"));
        // 衛星側の停止 (仕様書 4.7) → ISDB-C の周波数 (仕様書 4.6・10.2)
        Assert.AreSequenceEqual(new[] { "U 15=02", "U 43=07", "U 0C=140000", "U 01=00", "U 05=00", "U 04=C0" }.Concat(IsdbcTunerLog), Relayed(log), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void J83B_から_ISDB_C_へは_J83B_のスリープから起動し_チューナーは止めずに書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneJ83b(H40);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbc(C51));
        var log = bus.Log;
        // J.83B のスリープ (仕様書 7.4 と 2.4) → ISDB-C の起動 (仕様書 10.1)
        var sleep = log.IndexOf("T 26=099A00EE");
        var sleptAt = log.IndexOf("X 17=01");
        Assert.IsGreaterThanOrEqualTo(0, sleep);
        Assert.IsGreaterThan(sleep, sleptAt);
        Assert.AreSequenceEqual(FirstTuneLog, log.Skip(sleptAt + 1), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void ISDB_C_から_J83B_へは_ISDB_C_のスリープから起動し_チューナーは止めずに書く()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbc(C51);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneJ83b(H40));
        var log = bus.Log;
        // ISDB-C のスリープ (仕様書 8.5。バンク 48 の 2C を戻すのは ISDB-C だけ) → 2.4 → J.83B の起動 (仕様書 10.1)
        Assert.AreSequenceEqual(new[] { "T 00=00", "T C3=01" }, log.Take(2), SequenceOrder.InAnyOrder);
        var sleep = log.IndexOf("T 00=48");
        var sleptAt = log.IndexOf("X 17=01");
        var start = log.IndexOf("X 17=08");
        Assert.IsGreaterThan(0, sleep);
        Assert.IsGreaterThan(sleep, sleptAt);
        Assert.IsGreaterThan(sleptAt, start);
        // J.83B の起動は TSMF の設定 (バンク 49) を書かない
        Assert.DoesNotContain("T 00=49", log);
        // チューナーは地上波側のまま、J.83B の周波数を全部書き直す (仕様書 10.2)
        Assert.AreSequenceEqual(J83bTunerLog, Relayed(log), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void ISDB_C_から衛星と地上波へは_ISDB_C_のスリープから起動し直す()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbc(C51);
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbs(Bs15, new CxdStream(16625)));
        var log = bus.Log;
        // TS を選ぶ (仕様書 6.3) → ISDB-C のスリープ (仕様書 8.5 と 2.4) → ISDB-S の起動 (仕様書 10.1)
        Assert.AreSequenceEqual(new[] { "T 00=C0", "T E9=40F100" }, log.Take(2), SequenceOrder.InAnyOrder);
        var sleep = log.IndexOf("T 00=48");
        var common = log.IndexOf("T 49=33");
        Assert.IsGreaterThan(1, sleep);
        Assert.IsGreaterThan(sleep, common);
        Assert.IsGreaterThan(common, log.IndexOf("X 17=0C"));
        // チューナーは地上波側を止めてから衛星の周波数 (仕様書 4.7・10.2)
        Assert.AreSequenceEqual(new[] { "U 74=02", "U 67?", "U 67=00", "U 5E=150000", "U 88=00", "U 87=C0" }, Relayed(log).Take(6), SequenceOrder.InAnyOrder);

        var (other, otherBus, _) = Make();
        other.TuneIsdbc(C51);
        otherBus.Log.Clear();
        Assert.IsTrue(other.TuneIsdbt(557143));
        Assert.IsGreaterThan(otherBus.Log.IndexOf("T 00=48"), otherBus.Log.IndexOf("X 17=06"));
        Assert.IsGreaterThan(0, otherBus.Log.IndexOf("T 00=48"));
    }

    [TestMethod]
    public void ISDB_C_の起動が途中で終わったら次の選局は_ISDB_C_のスリープからやり直す()
    {
        var (frontend, bus, _) = Make();
        string? failAt = "T 2C=03";
        bus.OnWrite = () =>
        {
            if (failAt is not null && bus.Log[^1] == failAt) throw new IOException("I2C の失敗 (テスト)");
        };
        Assert.Throws<IOException>(() => frontend.TuneIsdbc(C51));

        // スリープが途中で失敗したら、ほかの方式の起動を始めない (仕様書 8.5・10.1)
        failAt = "T 14=1F";
        bus.Log.Clear();
        Assert.Throws<IOException>(() => frontend.TuneIsdbt(557143));
        Assert.DoesNotContain("X 10=01", bus.Log);
        Assert.DoesNotContain("X 17=06", bus.Log);

        // 次の選局も ISDB-C のスリープから。済んだら初期化して ISDB-T を起動する
        failAt = null;
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        var log = bus.Log;
        var sleep = log.IndexOf("T 14=1F");
        var init = log.IndexOf("X 10=01");
        var start = log.IndexOf("X 17=06");
        Assert.IsGreaterThanOrEqualTo(0, sleep);
        Assert.IsGreaterThan(sleep, init);
        Assert.IsGreaterThan(init, start);
    }

    [TestMethod]
    public void ISDB_C_の信号品質は固めて変調と_C_N_を読み_PER_とほかの値は固めずに読む()
    {
        var (frontend, bus, _) = Make();
        frontend.TuneIsdbc(C51);
        var demod = bus[Demod];
        // 変調 2 (64QAM)、bit7 は反転を見つけた。r = 0x0408 = 1032 (b0 の上位 3 ビットは使わない)
        demod.T[(0x40, 0x19)] = 0x82;
        demod.T[(0x40, 0x4C)] = 0xE4;
        demod.T[(0x40, 0x4D)] = 0x08;
        // 搬送波のずれ: 14 ビットの 2 の補数で 0x3FF0 = -16 (上位 2 ビットは使わない)
        demod.T[(0x40, 0x15)] = 0xFF;
        demod.T[(0x40, 0x16)] = 0xF0;
        // シンボルレート: t = 0x708 = 1800 (上位 4 ビットは使わない)、i = 0x00800000、d = 0 → 1800.5
        demod.T[(0x40, 0x1A)] = 0xF7;
        demod.T[(0x40, 0x1B)] = 0x08;
        demod.T[(0x40, 0x9C)] = 0x80;
        // PER: n = 10 (1024 パケット)、b1 の bit2 が 1 (値がある)、e = 2
        demod.T[(0x40, 0x5C)] = 0x0A;
        demod.T[(0x40, 0x5D)] = 0x04;
        demod.T[(0x40, 0x5F)] = 0x02;
        // RS の前の BER: 60 の下位 5 ビットが n = 11、62 の bit7 が 1 (値がある)、e = 0x10
        demod.T[(0x40, 0x60)] = 0xEB;
        demod.T[(0x40, 0x62)] = 0x80;
        demod.T[(0x40, 0x64)] = 0x10;
        // 直せなかったパケット: EC の bit0 が 1 (値がある)、EA〜EB が 5
        demod.T[(0x40, 0xEB)] = 0x05;
        demod.T[(0x40, 0xEC)] = 0x01;
        // IF の AGC: 12 ビットで 0x123
        demod.T[(0x40, 0x49)] = 0xF1;
        demod.T[(0x40, 0x4A)] = 0x23;
        bus.Log.Clear();
        var signal = frontend.Signal()!;
        Assert.AreSequenceEqual(new[]
        {
            // 仕様書 9.4 と 9.5 の「ロックが前提」の値 (固めて読む。仕様書 2.3)
            "T 01=01", "T 00=40", "T 88?", "T 10?", "T 19?", "T 4C?", "T 15?", "T 1A?", "T 9B?", "T 01=00",
            // 固めずに読む値 (PER、RS の前の BER、直せなかったパケットの数、IF の AGC)
            "T 5C?", "T 60?", "T 62?", "T EA?", "T 49?",
            // 仕様書 9.7 の地上波・J.83B・ISDB-C (チューナーから読む)
            "X 08=01", "U 87=C441", "U 59=0501", "U 5B?", "U 59=0301", "U 5B?", "U 59=04", "U 88=00", "U 87=C0", "U 69?", "X 08=00",
        }, bus.Log, SequenceOrder.InAnyOrder);
        Assert.IsTrue(signal.Locked);
        Assert.AreEqual(-9.5 * Math.Log(1032) + 95.941, signal.Cn);
        // ISDB-C の補正は J.83B と同じ -1.5 dB (仕様書 9.7)
        Assert.AreEqual(Cxd2858.InputLevel(0, 0, 4, C51, -150) / 100.0, signal.StrengthDbm);
        Assert.AreEqual("64QAM", frontend.CableModulation);
        Assert.AreEqual(2 / 1024.0, frontend.CablePer);
        var detail = frontend.IsdbcDetail!;
        Assert.IsTrue(detail.Inverted);
        Assert.AreEqual(-16 * 48000.0 / 16384, detail.CarrierOffsetKhz);
        Assert.AreEqual(1800.5 * 48 / 16384, detail.SymbolRateMsps);
        Assert.AreEqual(16 / (2048.0 * 204 * 8), detail.PreRsBer);
        Assert.AreEqual(5, detail.Uncorrected);
        Assert.AreEqual(0x123, detail.IfAgc);

        // 自動の探索がロックしていなければ、変調と C/N と「ロックが前提」の値は読まない。固めずに読む値は読む
        demod.CableStatus = _ => 0x00;
        bus.Log.Clear();
        signal = frontend.Signal()!;
        Assert.AreSequenceEqual(new[] { "T 01=01", "T 00=40", "T 88?", "T 10?", "T 01=00", "T 5C?", "T 60?", "T 62?", "T EA?", "T 49?" }, bus.Log.Take(10), SequenceOrder.InAnyOrder);
        Assert.IsFalse(signal.Locked);
        Assert.IsNull(signal.Cn);
        Assert.IsNull(frontend.CableModulation);
        Assert.IsNull(frontend.IsdbcDetail!.Inverted);
        Assert.IsNull(frontend.IsdbcDetail!.SymbolRateMsps);
        Assert.AreEqual(5, frontend.IsdbcDetail!.Uncorrected);
    }

    [TestMethod]
    public void ISDB_C_の_C_N_は_64QAM_と_256QAM_だけで求め_値の印が無い読み出しは出さない()
    {
        // ISDB-C では変調 2 (64QAM) と 4 (256QAM) だけを使い、ほかは誤りとして C/N を返さない (仕様書 9.4)
        Assert.AreEqual(-9.5 * Math.Log(126) + 95.941, Cxd2856.IsdbcCnDb(4, 0));
        Assert.AreEqual(-9.5 * Math.Log(2000) + 95.941, Cxd2856.IsdbcCnDb(2, 2000));
        Assert.IsNull(Cxd2856.IsdbcCnDb(3, 500));
        Assert.IsNull(Cxd2856.IsdbcCnDb(1, 500));
        // 62 の bit7 が 0 なら BER は無い。EC の bit0 が 0 なら直せなかったパケットの数は無い (仕様書 9.5)
        var none = Cxd2856.IsdbcDetail(new CxdIsdbcSignal(0x01, 0x20, 2, 500, null, null, 0x0B, [0x00, 0x00, 0x10], [0x00, 0x05, 0x00], 0));
        Assert.IsNull(none.PreRsBer);
        Assert.IsNull(none.Uncorrected);
        // 搬送波のずれは正の値も、シンボルレートの端数は負の値と d も読む (i は 32 ビットの 2 の補数、d は 9F の下位 2 ビット)
        var read = Cxd2856.IsdbcDetail(new CxdIsdbcSignal(0x01, 0x20, 4, 500, null,
            [0x04, 0x00, 0x10, 0x07, 0x08, 0xFF, 0x00, 0x00, 0x00, 0x01], 0x0B, null, null, 0));
        Assert.IsFalse(read.Inverted);
        Assert.AreEqual(16 * 48000.0 / 16384, read.CarrierOffsetKhz);
        Assert.AreEqual((1800 - 16777216 / Math.Pow(2, 25)) * 48 / 16384, read.SymbolRateMsps);
    }
}
