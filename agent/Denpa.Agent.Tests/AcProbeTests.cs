namespace Denpa.Agent.Tests;

/*
 * AC のレジスタを探す一時的な計測 (AcProbe.cs) の、写しを調べる処理。形は denpa-spec の isdbt-ac/spec.md §2・§4・§5 から作る
 */
[TestClass]
public class AcProbeTests
{
    private static readonly byte[] TokyoTmcc = [0x3D, 0x25, 0x8B, 0x4B, 0x3F, 0xFF, 0x25, 0x8B, 0x4B, 0x3F, 0xFF, 0xFF, 0xFC];

    /// <summary><paramref name="bits"/> (0 と 1 の文字) を、<paramref name="data"/> の <paramref name="at"/> ビット目から上位から順に書く</summary>
    private static void Put(byte[] data, int at, string bits)
    {
        for (var i = 0; i < bits.Length; i++)
        {
            var index = at + i;
            var mask = (byte)(0x80 >> (index % 8));
            if (bits[i] == '1') data[index / 8] |= mask;
            else data[index / 8] &= (byte)~mask;
        }
    }

    [TestMethod]
    public void Parse_は最後のコロンで_device_とチャンネルに分ける()
    {
        var target = AcProbeTarget.Parse(" it930x:4-12.1:4:T27 ");
        Assert.AreEqual(new AcProbeTarget("it930x:4-12.1:4", "T27"), target);
        Assert.IsNull(AcProbeTarget.Parse(""));
        Assert.IsNull(AcProbeTarget.Parse(null));
    }

    [TestMethod]
    public void Parse_は地上波でないチャンネルと形の違う値を断る()
    {
        Assert.Throws<FormatException>(() => AcProbeTarget.Parse("it930x:4-12.1:4:BS15:16625"));
        Assert.Throws<FormatException>(() => AcProbeTarget.Parse("T27"));
        Assert.Throws<FormatException>(() => AcProbeTarget.Parse("it930x:4-12.1:4:"));
    }

    [TestMethod]
    public void ParseBanks_は16進と範囲を並べ_重なりを除く()
    {
        Assert.AreSequenceEqual(new byte[] { 0x60, 0x61, 0x62, 0x63, 0xFF }, AcProbeTarget.ParseBanks("60, 61-63,61,FF"));
        Assert.AreSequenceEqual(AcProbe.DefaultBanks, AcProbeTarget.ParseBanks(""));
        Assert.Throws<FormatException>(() => AcProbeTarget.ParseBanks("63-61"));
        // OverflowException になり、エージェントが起動時に終了していた
        Assert.Throws<FormatException>(() => AcProbeTarget.ParseBanks("100"));
        Assert.Throws<FormatException>(() => AcProbeTarget.ParseBanks("60-100"));
    }

    [TestMethod]
    public void 既定のバンクは_60_のほかの全部を_1_回ずつ並べる()
    {
        Assert.AreEqual(255, AcProbe.DefaultBanks.Count);
        Assert.AreEqual(255, AcProbe.DefaultBanks.Distinct().Count());
        Assert.IsFalse(AcProbe.DefaultBanks.Contains(AcProbe.TmccBank));
        Assert.AreEqual((byte)0x61, AcProbe.DefaultBanks[0]);
    }

    [TestMethod]
    public void BankFor_は偶数の窓でバンク_60_を_奇数の窓でほかを順に読む()
    {
        byte[] banks = [0x61, 0x62];
        Assert.AreEqual((byte)0x60, AcProbe.BankFor(0, banks));
        Assert.AreEqual((byte)0x61, AcProbe.BankFor(1, banks));
        Assert.AreEqual((byte)0x60, AcProbe.BankFor(2, banks));
        Assert.AreEqual((byte)0x62, AcProbe.BankFor(3, banks));
        Assert.AreEqual((byte)0x61, AcProbe.BankFor(5, banks));
        // 60 を含めて渡したときも 1 つおき。60 だけなら毎回 60
        Assert.AreEqual((byte)0x70, AcProbe.BankFor(1, [0x60, 0x70]));
        Assert.AreEqual((byte)0x60, AcProbe.BankFor(1, [0x60]));
    }

    [TestMethod]
    public void Alternating_は_1_フレームごとに_2_つの値を行き来するバイトだけを返す()
    {
        // 100 ms おきに 60 秒。5 は同期信号のように 1 フレームごとに反転、7 は変わらない、9 は読むたびに増える、11 は 1 秒ごとに行き来する
        var samples = new List<AcSample>();
        for (var i = 0; i < 600; i++)
        {
            var ms = i * 100L;
            var data = new byte[16];
            var odd = (long)(ms / AcAnalysis.FrameMs) % 2 == 1;
            data[5] = odd ? (byte)0xCA : (byte)0x35;
            data[7] = 0x3D;
            data[9] = (byte)i;
            data[11] = ms / 1000 % 2 == 1 ? (byte)0x01 : (byte)0x00;
            samples.Add(new AcSample(ms, data));
        }
        var found = AcAnalysis.Alternating(samples);
        Assert.AreEqual(1, found.Count);
        Assert.AreEqual(5, found[0].Address);
        Assert.AreEqual((byte)0xFF, found[0].Xor);
        Assert.IsGreaterThan(200, found[0].IntervalMs);
        Assert.IsLessThan(260, found[0].IntervalMs);
        var changing = AcAnalysis.Changing(samples).Select(c => c.Address).ToList();
        Assert.AreSequenceEqual(new[] { 5, 9, 11 }, changing);
    }

    [TestMethod]
    public void FindPatterns_はビットの位置がずれた同期信号を見つける()
    {
        var data = new byte[32];
        Put(data, 8 * 4 + 3, "0011010111101110");
        var found = AcAnalysis.FindPatterns(data);
        var sync = found.Single(match => match.Pattern == "TMCC の同期 35EE");
        Assert.AreEqual(4, sync.Address);
        Assert.AreEqual(3, sync.Bit);
        Assert.IsFalse(sync.LsbFirst);
    }

    [TestMethod]
    public void FindPatterns_はバイトの下位から並べた同期信号も見つける()
    {
        // 0x35・0xEE のビットを、バイトごとに下位から並べたもの
        var data = new byte[16];
        data[2] = 0xAC;
        data[3] = 0x77;
        var sync = AcAnalysis.FindPatterns(data).Single(match => match.Pattern == "TMCC の同期 35EE");
        Assert.AreEqual(2, sync.Address);
        Assert.AreEqual(0, sync.Bit);
        Assert.IsTrue(sync.LsbFirst);
    }

    [TestMethod]
    public void FindPatterns_は_TMCC_情報を_B26_を問わずに見つける()
    {
        var data = new byte[0x50];
        TokyoTmcc.CopyTo(data, 0x32);
        Assert.IsTrue(AcAnalysis.FindPatterns(data).Any(match => match is { Pattern: "TMCC 情報 (東京の値)", Address: 0x32, Bit: 0, LsbFirst: false }));
        // 緊急警報放送が始まると先頭のバイトが 3F になる (isdbt-ac の仕様書 §2.4)
        data[0x32] = 0x3F;
        Assert.IsTrue(AcAnalysis.FindPatterns(data).Any(match => match is { Pattern: "TMCC 情報 (東京の値)", Address: 0x32 }));
    }

    [TestMethod]
    public void FindPatterns_は_AC_の待機の形から放送事業者の識別を読む()
    {
        var data = new byte[32];
        // B17〜B55 の 1 が 39 個、識別 7E0 (11 ビット)、B67〜B111 の 1 が 45 個
        Put(data, 13, new string('1', 39) + "11111100000" + new string('1', 45));
        var idle = AcAnalysis.FindPatterns(data).Single(match => match.Pattern == "AC の待機の形" && !match.LsbFirst);
        Assert.AreEqual(1, idle.Address);
        Assert.AreEqual(5, idle.Bit);
        Assert.AreEqual("放送事業者の識別 7E0", idle.Detail);
    }

    [TestMethod]
    public void FindPatterns_は全部_FF_の写しに待機の形を見つけない()
    {
        var data = Enumerable.Repeat((byte)0xFF, 64).ToArray();
        Assert.IsFalse(AcAnalysis.FindPatterns(data).Any(match => match.Pattern == "AC の待機の形"));
    }

    [TestMethod]
    public void DescribeTmcc_は緊急警報放送の起動フラグと階層を読む()
    {
        Assert.IsFalse(AcAnalysis.Emergency(TokyoTmcc));
        var description = AcAnalysis.DescribeTmcc(TokyoTmcc);
        Assert.Contains("緊急警報放送 (B26) 0", description);
        Assert.Contains("部分受信 1", description);
        Assert.Contains("A 001 001 011 0001", description);
        Assert.Contains("B 011 010 010 1100", description);
        Assert.Contains("C 111 111 111 1111", description);
        var emergency = (byte[])TokyoTmcc.Clone();
        emergency[0] = 0x3F;
        Assert.IsTrue(AcAnalysis.Emergency(emergency));
    }

    [TestMethod]
    public void Hex_は_16_バイトずつアドレスを付けて並べる()
    {
        var lines = AcAnalysis.Hex([.. Enumerable.Range(0, 20).Select(i => (byte)i)]).ToList();
        Assert.AreSequenceEqual(new[] { "00: 000102030405060708090A0B0C0D0E0F", "10: 10111213" }, lines);
    }
}
