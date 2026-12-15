namespace Denpa.Agent.Tests;

/*
 * AC のレジスタを探す一時的な計測 (AcProbe.cs) の、写しを調べる処理。形は denpa-spec の isdbt-ac/spec.md §2・§4・§5 から作る
 */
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

    [Test]
    public async Task Parse_は最後のコロンで_device_とチャンネルに分ける()
    {
        var target = AcProbeTarget.Parse(" it930x:4-12.1:4:T27 ");
        await Assert.That(target).IsEqualTo(new AcProbeTarget("it930x:4-12.1:4", "T27"));
        await Assert.That(AcProbeTarget.Parse("")).IsNull();
        await Assert.That(AcProbeTarget.Parse(null)).IsNull();
    }

    [Test]
    public async Task Parse_は地上波でないチャンネルと形の違う値を断る()
    {
        Assert.Throws<FormatException>(() => AcProbeTarget.Parse("it930x:4-12.1:4:BS15:16625"));
        Assert.Throws<FormatException>(() => AcProbeTarget.Parse("T27"));
        Assert.Throws<FormatException>(() => AcProbeTarget.Parse("it930x:4-12.1:4:"));
    }

    [Test]
    public async Task ParseBanks_は16進と範囲を並べ_重なりを除く()
    {
        await Assert.That(AcProbeTarget.ParseBanks("60, 61-63,61,FF")).IsEquivalentTo(new byte[] { 0x60, 0x61, 0x62, 0x63, 0xFF });
        await Assert.That(AcProbeTarget.ParseBanks("")).IsEqualTo(AcProbe.DefaultBanks);
        Assert.Throws<FormatException>(() => AcProbeTarget.ParseBanks("63-61"));
    }

    [Test]
    public async Task 既定のバンクは_60_のほかの全部を_1_回ずつ並べる()
    {
        await Assert.That(AcProbe.DefaultBanks.Count).IsEqualTo(255);
        await Assert.That(AcProbe.DefaultBanks.Distinct().Count()).IsEqualTo(255);
        await Assert.That(AcProbe.DefaultBanks.Contains(AcProbe.TmccBank)).IsFalse();
        await Assert.That(AcProbe.DefaultBanks[0]).IsEqualTo((byte)0x61);
    }

    [Test]
    public async Task BankFor_は偶数の窓でバンク_60_を_奇数の窓でほかを順に読む()
    {
        byte[] banks = [0x61, 0x62];
        await Assert.That(AcProbe.BankFor(0, banks)).IsEqualTo((byte)0x60);
        await Assert.That(AcProbe.BankFor(1, banks)).IsEqualTo((byte)0x61);
        await Assert.That(AcProbe.BankFor(2, banks)).IsEqualTo((byte)0x60);
        await Assert.That(AcProbe.BankFor(3, banks)).IsEqualTo((byte)0x62);
        await Assert.That(AcProbe.BankFor(5, banks)).IsEqualTo((byte)0x61);
        // 60 を含めて渡したときも 1 つおき。60 だけなら毎回 60
        await Assert.That(AcProbe.BankFor(1, [0x60, 0x70])).IsEqualTo((byte)0x70);
        await Assert.That(AcProbe.BankFor(1, [0x60])).IsEqualTo((byte)0x60);
    }

    [Test]
    public async Task Alternating_は_1_フレームごとに_2_つの値を行き来するバイトだけを返す()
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
        var found = AcAnalysis.Alternating(samples, start: 0x20);
        await Assert.That(found.Count).IsEqualTo(1);
        await Assert.That(found[0].Address).IsEqualTo(0x25);
        await Assert.That(found[0].Xor).IsEqualTo((byte)0xFF);
        await Assert.That(found[0].IntervalMs).IsGreaterThan(200);
        await Assert.That(found[0].IntervalMs).IsLessThan(260);
        var changing = AcAnalysis.Changing(samples).Select(c => c.Address).ToList();
        await Assert.That(changing).IsEquivalentTo(new[] { 5, 9, 11 });
    }

    [Test]
    public async Task FindPatterns_はビットの位置がずれた同期信号を見つける()
    {
        var data = new byte[32];
        Put(data, 8 * 4 + 3, "0011010111101110");
        var found = AcAnalysis.FindPatterns(data, start: 0x40);
        var sync = found.Single(match => match.Pattern == "TMCC の同期 35EE");
        await Assert.That(sync.Address).IsEqualTo(0x44);
        await Assert.That(sync.Bit).IsEqualTo(3);
        await Assert.That(sync.LsbFirst).IsFalse();
    }

    [Test]
    public async Task FindPatterns_はバイトの下位から並べた同期信号も見つける()
    {
        // 0x35・0xEE のビットを、バイトごとに下位から並べたもの
        var data = new byte[16];
        data[2] = 0xAC;
        data[3] = 0x77;
        var sync = AcAnalysis.FindPatterns(data).Single(match => match.Pattern == "TMCC の同期 35EE");
        await Assert.That(sync.Address).IsEqualTo(2);
        await Assert.That(sync.Bit).IsEqualTo(0);
        await Assert.That(sync.LsbFirst).IsTrue();
    }

    [Test]
    public async Task FindPatterns_は_TMCC_情報を_B26_を問わずに見つける()
    {
        var data = new byte[0x50];
        TokyoTmcc.CopyTo(data, 0x32);
        await Assert.That(AcAnalysis.FindPatterns(data).Any(match => match is { Pattern: "TMCC 情報 (東京の値)", Address: 0x32, Bit: 0, LsbFirst: false })).IsTrue();
        // 緊急警報放送が始まると先頭のバイトが 3F になる (isdbt-ac の仕様書 §2.4)
        data[0x32] = 0x3F;
        await Assert.That(AcAnalysis.FindPatterns(data).Any(match => match is { Pattern: "TMCC 情報 (東京の値)", Address: 0x32 })).IsTrue();
    }

    [Test]
    public async Task FindPatterns_は_AC_の待機の形から放送事業者の識別を読む()
    {
        var data = new byte[32];
        // B17〜B55 の 1 が 39 個、識別 7E0 (11 ビット)、B67〜B111 の 1 が 45 個
        Put(data, 13, new string('1', 39) + "11111100000" + new string('1', 45));
        var idle = AcAnalysis.FindPatterns(data).Single(match => match.Pattern == "AC の待機の形" && !match.LsbFirst);
        await Assert.That(idle.Address).IsEqualTo(1);
        await Assert.That(idle.Bit).IsEqualTo(5);
        await Assert.That(idle.Detail).IsEqualTo("放送事業者の識別 7E0");
    }

    [Test]
    public async Task FindPatterns_は全部_FF_の写しに待機の形を見つけない()
    {
        var data = Enumerable.Repeat((byte)0xFF, 64).ToArray();
        await Assert.That(AcAnalysis.FindPatterns(data).Any(match => match.Pattern == "AC の待機の形")).IsFalse();
    }

    [Test]
    public async Task DescribeTmcc_は緊急警報放送の起動フラグと階層を読む()
    {
        await Assert.That(AcAnalysis.Emergency(TokyoTmcc)).IsFalse();
        var description = AcAnalysis.DescribeTmcc(TokyoTmcc);
        await Assert.That(description).Contains("緊急警報放送 (B26) 0");
        await Assert.That(description).Contains("部分受信 1");
        await Assert.That(description).Contains("A 001 001 011 0001");
        await Assert.That(description).Contains("B 011 010 010 1100");
        await Assert.That(description).Contains("C 111 111 111 1111");
        var emergency = (byte[])TokyoTmcc.Clone();
        emergency[0] = 0x3F;
        await Assert.That(AcAnalysis.Emergency(emergency)).IsTrue();
    }

    [Test]
    public async Task Hex_は_16_バイトずつアドレスを付けて並べる()
    {
        var lines = AcAnalysis.Hex([.. Enumerable.Range(0, 20).Select(i => (byte)i)], start: 0x30).ToList();
        await Assert.That(lines).IsEquivalentTo(new[] { "30: 000102030405060708090A0B0C0D0E0F", "40: 10111213" });
    }
}
