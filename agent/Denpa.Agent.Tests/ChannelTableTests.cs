namespace Denpa.Agent.Tests;

/*
 * 選局表。
 *
 * ここは**数字が 1 つ違っても ioctl は通り、ただ同期しないだけ**という出方を
 * するので、値そのものを押さえておく。当てているのは recisdb が持っている表と
 * 同じ数字で、いま実機で選局できているものと揃っているかどうかがすべて
 * (実際に受信できるかは `--tune` で実機に当てる。Probe.cs)。
 */

[TestClass]
public class ChannelTableTests
{
    [TestMethod]
    public void 地上波は_Hz_で数える()
    {
        // UHF 13ch = 473.142857 MHz。1/7 MHz のずれは放送のとおりで、丸めない
        Assert.AreEqual(473_142_857u, ChannelTable.Parse("T13")!.Frequency);
        Assert.AreEqual(557_142_857u, ChannelTable.Parse("T27")!.Frequency);
        Assert.AreEqual(767_142_857u, ChannelTable.Parse("T62")!.Frequency);
    }

    [TestMethod]
    public void CATV_は地上波と同じ選局で周波数だけが違う()
    {
        // ミッドバンド C13-C22 (C13 = 111.142857 MHz。C22 だけは 6 MHz おきの並びから 2 MHz 上) とスーパーハイバンド C23-C63 (C23 = 225.142857 MHz)
        var c13 = ChannelTable.Parse("C13")!;
        Assert.AreEqual("GR", c13.Type);
        Assert.AreEqual(ChannelTable.SysIsdbt, c13.Delivery);
        Assert.AreEqual(111_142_857u, c13.Frequency);
        Assert.AreEqual(167_142_857u, ChannelTable.Parse("C22")!.Frequency);
        Assert.AreEqual(225_142_857u, ChannelTable.Parse("C23")!.Frequency);
        Assert.AreEqual(237_142_857u, ChannelTable.Parse("C25")!.Frequency);
        Assert.AreEqual(465_142_857u, ChannelTable.Parse("C63")!.Frequency);
        // 範囲の外と CS は CATV として読まない
        Assert.IsNull(ChannelTable.Parse("C12"));
        Assert.IsNull(ChannelTable.Parse("C64"));
        Assert.AreEqual("CS", ChannelTable.Parse("CS02")!.Type);
    }

    [TestMethod]
    public void 衛星は_kHz_で数える()
    {
        /*
         * DVB API の決まりで、**地上波は Hz、衛星は kHz**。取り違えても
         * ioctl は通るので、ここを間違えると「同期しない」としか見えない
         */
        var bs = ChannelTable.Parse("BS01:16400")!;
        Assert.AreEqual(ChannelTable.SysIsdbs, bs.Delivery);
        Assert.AreEqual(1_049_480u, bs.Frequency);

        // 中継は 38.36 MHz 刻み。BS03 は BS01 の 1 つ隣
        Assert.AreEqual(1_087_840u, ChannelTable.Parse("BS03:16432")!.Frequency);
        Assert.AreEqual(1_471_440u, ChannelTable.Parse("BS23:18288")!.Frequency);

        // CS は 40 MHz 刻みで、BS とは別の並び
        Assert.AreEqual(1_613_000u, ChannelTable.Parse("CS02:24608")!.Frequency);
        Assert.AreEqual(2_053_000u, ChannelTable.Parse("CS24:29056")!.Frequency);
    }

    [TestMethod]
    public void 衛星は名前の_TSID_で_TS_を選ぶ()
    {
        // BS-15 の 2 本は**同じ周波数**。見分けるのは名前の TSID で、そのまま復調器に渡す
        var nhk = ChannelTable.Parse("BS15:16625")!;
        var bs10 = ChannelTable.Parse("BS15:18675")!;
        Assert.AreEqual(nhk.Frequency, bs10.Frequency);
        Assert.AreEqual(16625u, nhk.StreamId);
        Assert.AreEqual(18675u, bs10.StreamId);
    }

    [TestMethod]
    public void TSID_の無い衛星の名前は中継器の先頭の_TS()
    {
        // denpa が NIT を読むときに選局する。どの TS にもネットワーク全体の NIT が流れているので、選り分けなくてよい
        var entry = ChannelTable.Parse("BS15")!;
        Assert.AreEqual(ChannelTable.Parse("BS15:16625")!.Frequency, entry.Frequency);
        Assert.AreEqual(ChannelTable.NoStreamId, entry.StreamId);
    }

    [TestMethod]
    public void CS_と地上波は選り分けない()
    {
        // CS は 1 つの中継器に 1 本しか入っていない。名前の TSID は TS を見分けるためだけ
        Assert.AreEqual(ChannelTable.NoStreamId, ChannelTable.Parse("CS04:28736")!.StreamId);
        Assert.AreEqual(ChannelTable.NoStreamId, ChannelTable.Parse("CS04")!.StreamId);
        Assert.AreEqual(ChannelTable.NoStreamId, ChannelTable.Parse("T27")!.StreamId);
    }

    [TestMethod]
    [DataRow("BS01:16400/152")]     // 名前に番組番号は付けない (観る局は /denpa/stream の service で渡す)
    [DataRow("BS15/101")]
    [DataRow("CS04:28736/161")]
    [DataRow("BS15:16625/")]
    [DataRow("T27/152")]
    [DataRow("C13/152")]
    public void 番組番号を付けた名前は受け取らない(string name)
    {
        Assert.IsNull(ChannelTable.Parse(name));
    }

    [TestMethod]
    public void ゼロ詰めは同じものとして読む()
    {
        Assert.AreEqual(ChannelTable.Parse("BS1:16400"), ChannelTable.Parse("BS01:16400"));
    }

    [TestMethod]
    [DataRow("T12")]      // UHF は 13 から
    [DataRow("T63")]      // 62 まで
    [DataRow("BS02:16400")]   // BS は奇数だけ
    [DataRow("BS25:16400")]
    [DataRow("BS15_0")]   // 相対の番号は読まない (予告なしに詰められる。TSID で指す)
    [DataRow("BS15:")]
    [DataRow("BS15:0")]   // TSID は 1〜65535
    [DataRow("BS15:65536")]
    [DataRow("BS15:1x")]
    [DataRow("CS01:24608")]   // CS は偶数だけ
    [DataRow("CS26")]
    [DataRow("")]
    [DataRow("T")]
    [DataRow("SKY1")]
    [DataRow("H00")]      // J.83B は H01 から
    [DataRow("H106")]     // H105 まで
    [DataRow("H")]
    [DataRow("H40:1")]
    public void 受け取らない名前(string name)
    {
        Assert.IsNull(ChannelTable.Parse(name));
    }

    [TestMethod]
    [DataRow("BS15_0", true)]
    [DataRow("BS01_1", true)]
    [DataRow("CS02_0", true)]
    [DataRow("BS25:16400", false)]
    [DataRow("T12", false)]
    [DataRow("XBS15_0", false)]
    public void 前のバージョンの衛星の名前は_作り直すまで選局できないと断る(string name, bool legacy)
    {
        // 「選局表にありません」だけでは、どこに古い名前が残っているかが分からない (#1578)
        var text = ChannelTable.NotInTable(name);
        Assert.IsTrue(text.StartsWith(name, StringComparison.Ordinal));
        Assert.AreEqual(legacy, text.Contains("前のバージョンの衛星のチャンネルの名前", StringComparison.Ordinal));
        Assert.AreEqual(!legacy, text.Contains("選局表にありません", StringComparison.Ordinal));
    }

    [TestMethod]
    public void J83B_は_H01_から_H105_の名前で_SKY_の選局になる()
    {
        // 93.25 MHz から 6.5 MHz おきの中心周波数 (CXD2856 の仕様書 7.1)。地上波と同じく Hz で、1/7 MHz はずらさない
        var h01 = ChannelTable.Parse("H01")!;
        Assert.AreEqual("SKY", h01.Type);
        Assert.AreEqual(ChannelTable.SysDvbcAnnexB, h01.Delivery);
        Assert.IsTrue(h01.Cable);
        Assert.IsFalse(h01.Satellite);
        Assert.AreEqual(ChannelTable.NoStreamId, h01.StreamId);
        Assert.AreEqual(93_250_000u, h01.Frequency);
        Assert.AreEqual(346_750_000u, ChannelTable.Parse("H40")!.Frequency);
        Assert.AreEqual(769_250_000u, ChannelTable.Parse("H105")!.Frequency);
        // 0 詰めは無くてもよい
        Assert.AreEqual(h01, ChannelTable.Parse("H1"));
        // ずらした周波数を持たないもの
        Assert.IsNull(h01.ShiftedFrequency);
        foreach (var name in new[] { "H10", "H13", "H25", "H29", "H43", "H45" })
            Assert.IsNull(ChannelTable.Parse(name)!.ShiftedFrequency);
    }

    [TestMethod]
    [DataRow("H11", 158_250_000u, 159_250_000u)]  // +1 MHz
    [DataRow("H12", 164_750_000u, 165_750_000u)]
    [DataRow("H26", 255_750_000u, 259_750_000u)]  // +4 MHz
    [DataRow("H27", 262_250_000u, 266_250_000u)]
    [DataRow("H28", 268_750_000u, 272_750_000u)]
    [DataRow("H44", 372_750_000u, 374_950_000u)]  // +2.2 MHz
    public void 地域によってずらして送られるチャンネルはずらした周波数も持つ(string name, uint frequency, uint shifted)
    {
        // CXD2856 の仕様書 7.1。どちらで送られているかは選局してみるまで分からない
        var tuning = ChannelTable.Parse(name)!;
        Assert.AreEqual(frequency, tuning.Frequency);
        Assert.AreEqual(shifted, tuning.ShiftedFrequency);
    }

    [TestMethod]
    [DataRow("QV1", 93_000_000u)]      // VHF 1〜3 は 93 MHz から 6 MHz おき
    [DataRow("QV3", 105_000_000u)]
    [DataRow("QC13", 111_000_000u)]    // C13〜C21 は 111 MHz から
    [DataRow("QC21", 159_000_000u)]
    [DataRow("QC22", 167_000_000u)]    // C22 と VHF 4〜7 は 6 MHz おきの並びから 2 MHz ずれている
    [DataRow("QV4", 173_000_000u)]
    [DataRow("QV7", 191_000_000u)]
    [DataRow("QV8", 195_000_000u)]     // VHF 8〜12 は 195 MHz から
    [DataRow("QV12", 219_000_000u)]
    [DataRow("QC23", 225_000_000u)]    // C23〜C63 は 225 MHz から
    [DataRow("QC51", 393_000_000u)]
    [DataRow("QC63", 465_000_000u)]
    [DataRow("QU13", 473_000_000u)]    // UHF 13〜62 は 473 MHz から
    [DataRow("QU20", 515_000_000u)]
    [DataRow("QU62", 767_000_000u)]
    public void ISDB_C_は_QC_QU_QV_の名前で中心周波数の選局になる(string name, uint frequency)
    {
        // CXD2856 の仕様書 8.2 の表。地上波や CATV のパススルー (C13〜C63) と違って 1/7 MHz は足さない
        var tuning = ChannelTable.Parse(name)!;
        Assert.AreEqual(frequency, tuning.Frequency);
        Assert.AreEqual(ChannelTable.Catv, tuning.Type);
        Assert.AreEqual(ChannelTable.SysIsdbc, tuning.Delivery);
        Assert.IsTrue(tuning.IsdbC);
        // J.83B とは別の方式として見分ける
        Assert.IsFalse(tuning.Cable);
        Assert.IsFalse(tuning.Satellite);
        Assert.AreEqual(ChannelTable.NoStreamId, tuning.StreamId);
        Assert.AreEqual(0, tuning.TsmfIndex);
    }

    [TestMethod]
    public void ISDB_C_の名前の後ろに_TSMF_の何本目の_TS_かを付けられる()
    {
        // 有効な TS を相対 TS 番号の小さい順に並べたときの 0〜14 本目 (CXD2856 の仕様書 8.7)
        var plain = ChannelTable.Parse("QC30")!;
        var third = ChannelTable.Parse("QC30:2")!;
        Assert.AreEqual(2, third.TsmfIndex);
        Assert.AreEqual(plain.Frequency, third.Frequency);
        Assert.AreEqual(plain, ChannelTable.Parse("QC30:0"));
        Assert.AreEqual(14, ChannelTable.Parse("QU13:14")!.TsmfIndex);
        // 0 詰めは無くてもよい
        Assert.AreEqual(ChannelTable.Parse("QV1"), ChannelTable.Parse("QV01"));
        // J.83B と ISDB-T の CATV (C13〜C63) はいままでどおり
        Assert.IsFalse(ChannelTable.Parse("C30")!.IsdbC);
        Assert.AreEqual(267_142_857u, ChannelTable.Parse("C30")!.Frequency);
        Assert.IsFalse(ChannelTable.Parse("H40")!.IsdbC);
    }

    [TestMethod]
    public void ISDB_C_は_QF_と_kHz_で周波数を直に指せる()
    {
        // ケーブル局の NIT に、選局表の並びに無い周波数が載っていたときに denpa が使う
        var direct = ChannelTable.Parse("QF246500")!;
        Assert.AreEqual(246_500_000u, direct.Frequency);
        Assert.IsTrue(direct.IsdbC);
        Assert.AreEqual(ChannelTable.Catv, direct.Type);
        Assert.IsNull(direct.ShiftedFrequency);
        Assert.AreEqual(1, ChannelTable.Parse("QF246500:1")!.TsmfIndex);
        // 並びにある周波数と同じでも、名前が違えば別のもの (ずらした周波数は持たない)
        Assert.AreEqual(ChannelTable.Parse("QC26")!.Frequency, ChannelTable.Parse("QF243000")!.Frequency);
        Assert.AreEqual(90_000_000u, ChannelTable.Parse("QF90000")!.Frequency);
        Assert.AreEqual(770_000_000u, ChannelTable.Parse("QF770000")!.Frequency);
        // 範囲の外・7 桁・数字でないもの・TSMF の番号が大きすぎるものは受けない
        foreach (var bad in new[] { "QF89999", "QF770001", "QF1000000", "QF", "QFx", "QF246500:15" })
            Assert.IsNull(ChannelTable.Parse(bad));
    }

    [TestMethod]
    [DataRow("QC24", 231_000_000u, 233_000_000u)]
    [DataRow("QC25", 237_000_000u, 239_000_000u)]
    [DataRow("QC26", 243_000_000u, 245_000_000u)]
    [DataRow("QC27", 249_000_000u, 251_000_000u)]
    public void ISDB_C_の_QC24_から_QC27_は_2_MHz_ずらした周波数も持つ(string name, uint frequency, uint shifted)
    {
        // どちらで送られているかは確かめられていない (CXD2856 の仕様書 8.2)。表の周波数を先に試す
        var tuning = ChannelTable.Parse(name)!;
        Assert.AreEqual(frequency, tuning.Frequency);
        Assert.AreEqual(shifted, tuning.ShiftedFrequency);
        foreach (var other in new[] { "QC22", "QC23", "QC28", "QV4", "QU24" })
            Assert.IsNull(ChannelTable.Parse(other)!.ShiftedFrequency);
    }

    [TestMethod]
    [DataRow("Q")]
    [DataRow("QC")]
    [DataRow("QC12")]     // CATV の帯域は C13 から
    [DataRow("QC64")]     // C63 まで
    [DataRow("QU12")]     // UHF は 13 から
    [DataRow("QU63")]     // 62 まで
    [DataRow("QV0")]      // VHF は 1 から
    [DataRow("QV13")]     // 12 まで
    [DataRow("QX30")]
    [DataRow("QC30:")]
    [DataRow("QC30:15")]  // TSMF の TS は 0〜14 本目
    [DataRow("QC30:1x")]
    [DataRow("QC30:100")]
    [DataRow("QC30/152")]
    public void ISDB_C_の読めない名前は受け取らない(string name)
    {
        Assert.IsNull(ChannelTable.Parse(name));
    }

    [TestMethod]
    [DataRow("BS07")]
    [DataRow("BS17:18000")]
    public void ISDB_S3_の中継は受け取らない(string name)
    {
        // BS-7 と BS-17 は 4K/8K。この復調器では受からない (実機に渡すと「同期しない」まで 5 秒かかる)
        Assert.IsNull(ChannelTable.Parse(name));
    }
}
