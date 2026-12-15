namespace Denpa.Agent.Tests;

/*
 * ATR の読み方と T=1 のブロックのやり取り。
 *
 * カードは台本 (送るはずのブロックと、それへの応答) で置き換える。送ったものが台本と
 * 違えばその場で例外を送出する。本物のカードで当てるのは Ccid.Describe() (`denpa-agent --card`)。
 */
[TestClass]
public class T1Tests
{
    private static readonly byte[] BcasAtr = Convert.FromHexString("3BF01200FF9181B17C451F0399");

    private static byte[] I(int ns, bool more, string inf) =>
        T1Protocol.Block((byte)((ns << 6) | (more ? 0x20 : 0)), Convert.FromHexString(inf));

    private static byte[] R(int nr, int error = 0) => T1Protocol.Block((byte)(0x80 | (nr << 4) | error), []);

    private static byte[] S(int type, string inf) => T1Protocol.Block((byte)(0xC0 | type), Convert.FromHexString(inf));

    /// <summary>台本どおりに応答するカード。送ったブロックごとの WTX の倍率も記録する</summary>
    private sealed class Script(params (byte[] Expect, byte[]? Reply)[] steps)
    {
        private readonly Queue<(byte[] Expect, byte[]? Reply)> _steps = new(steps);
        public List<byte> Wtx { get; } = [];
        public bool Done => _steps.Count == 0;

        public byte[]? Exchange(byte[] sent, byte wtx)
        {
            if (!_steps.TryDequeue(out var step)) throw new InvalidOperationException($"台本より多く送りました: {Convert.ToHexString(sent)}");
            if (!sent.AsSpan().SequenceEqual(step.Expect))
            {
                throw new InvalidOperationException($"送ったもの {Convert.ToHexString(sent)} が台本 {Convert.ToHexString(step.Expect)} と違います");
            }
            Wtx.Add(wtx);
            return step.Reply;
        }
    }

    private static Atr WithIfsc(int ifsc) => Atr.Parse(BcasAtr) with { Ifsc = ifsc };

    [TestMethod]
    public void B_CAS_の_ATR_を読む()
    {
        var atr = Atr.Parse(BcasAtr);
        Assert.AreEqual((byte)0x12, atr.FiDi);
        Assert.AreEqual((byte)0xFF, atr.GuardN);
        Assert.IsTrue(atr.Specific);
        Assert.IsTrue(atr.T1);
        // TD2 が T=1 を示したあとの TA3 / TB3
        Assert.AreEqual(0x7C, atr.Ifsc);
        Assert.AreEqual(4, atr.Bwi);
        Assert.AreEqual(5, atr.Cwi);
        Assert.IsFalse(atr.Crc);
        Assert.IsFalse(atr.Inverse);
    }

    [TestMethod]
    public void T0_だけのカードと既定値()
    {
        // TA1 も TD1 も無い。歴史バイト 2 つ、TCK は無い
        var atr = Atr.Parse(Convert.FromHexString("3B021450"));
        Assert.IsFalse(atr.T1);
        Assert.AreEqual((byte)0x11, atr.FiDi);
        Assert.AreEqual(32, atr.Ifsc);
        Assert.IsFalse(atr.Specific);
    }

    [TestMethod]
    public void 壊れた_ATR_は例外にする()
    {
        var badTck = (byte[])BcasAtr.Clone();
        badTck[^1] ^= 1;
        Assert.Contains("TCK", Assert.Throws<IOException>(() => Atr.Parse(badTck)).Message);
        Assert.Contains("切れて", Assert.Throws<IOException>(() => Atr.Parse(BcasAtr.AsSpan(0, 8))).Message);
        Assert.Throws<IOException>(() => Atr.Parse(Convert.FromHexString("3A00")));
    }

    [TestMethod]
    public void 一往復で番号が進む()
    {
        var script = new Script(
            (I(0, false, "90320000"), I(0, false, "019000")),
            (I(1, false, "90340000"), I(1, false, "029000")));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        Assert.AreEqual("019000", Convert.ToHexString(t1.Transmit(Convert.FromHexString("90320000"))));
        Assert.AreEqual("029000", Convert.ToHexString(t1.Transmit(Convert.FromHexString("90340000"))));
        Assert.IsTrue(script.Done);
    }

    [TestMethod]
    public void 送る側の連結()
    {
        // IFSC 4 で 10 バイト → 4 / 4 / 2。カードは R(次の番号) で続きを求める
        var script = new Script(
            (I(0, true, "00010203"), R(1)),
            (I(1, true, "04050607"), R(0)),
            (I(0, false, "0809"), I(0, false, "9000")));
        var t1 = new T1Protocol(WithIfsc(4), script.Exchange);
        Assert.AreEqual("9000", Convert.ToHexString(t1.Transmit(Convert.FromHexString("00010203040506070809"))));
        Assert.IsTrue(script.Done);
    }

    [TestMethod]
    public void 受ける側の連結()
    {
        var script = new Script(
            (I(0, false, "90340000"), I(0, true, "AABB")),
            (R(1), I(1, true, "CCDD")),
            (R(0), I(0, false, "9000")));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        Assert.AreEqual("AABBCCDD9000", Convert.ToHexString(t1.Transmit(Convert.FromHexString("90340000"))));
        Assert.IsTrue(script.Done);
    }

    [TestMethod]
    public void 応答が無い_化けたときは_R_ブロックでリクエストし直す()
    {
        var garbled = I(0, false, "9000");
        garbled[^1] ^= 0xFF;
        var script = new Script(
            // カードの応答が無い (ICC_MUTE) → R(0, その他の誤り)。カードは I を受けていなかったので R(0) で再送を求める
            (I(0, false, "0102"), null),
            (R(0, 2), R(0)),
            (I(0, false, "0102"), garbled),
            // LRC が合わない → R(0, EDC 誤り)。カードは応答を送り直す
            (R(0, 1), I(0, false, "9000")));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        Assert.AreEqual("9000", Convert.ToHexString(t1.Transmit(Convert.FromHexString("0102"))));
        Assert.IsTrue(script.Done);
    }

    [TestMethod]
    public void 化け続けたら例外にする()
    {
        var script = new Script(
            (I(0, false, "01"), null),
            (R(0, 2), null),
            (R(0, 2), null),
            (R(0, 2), null));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        Assert.Throws<IOException>(() => t1.Transmit([0x01]));
        Assert.IsTrue(script.Done);
    }

    [TestMethod]
    public void WTX_に応答して次の待ちを延ばす()
    {
        var script = new Script(
            (I(0, false, "01"), S(0x03, "05")),
            (S(0x23, "05"), I(0, false, "9000")));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        Assert.AreEqual("9000", Convert.ToHexString(t1.Transmit([0x01])));
        // 倍率は WTX の応答を送るときに XfrBlock の bBWI に載せる
        Assert.AreSequenceEqual([(byte)0, (byte)5], script.Wtx, SequenceOrder.InAnyOrder);
    }

    /// <summary>**待ちの延長を求め続けるカードで永久に返らない**、を塞いである</summary>
    [TestMethod]
    public void WTX_を求め続けるカードは打ち切る()
    {
        var steps = new List<(byte[], byte[]?)> { (I(0, false, "01"), S(0x03, "05")) };
        for (var i = 0; i < 16; i++) steps.Add((S(0x23, "05"), S(0x03, "05")));
        var script = new Script([.. steps]);
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        Assert.Contains("求め続けます", Assert.Throws<IOException>(() => t1.Transmit([0x01])).Message);
        Assert.IsTrue(script.Done);
    }

    [TestMethod]
    public void カードからの_IFS_要求で送る長さが変わる()
    {
        var script = new Script(
            (I(0, true, "0001"), S(0x01, "04")),
            // 応答を返すと、カードは受け取ったことを示す R(1) を返す。続きは新しい IFSC で切る
            (S(0x21, "04"), R(1)),
            (I(1, false, "020304"), I(0, false, "9000")));
        var t1 = new T1Protocol(WithIfsc(2), script.Exchange);
        Assert.AreEqual("9000", Convert.ToHexString(t1.Transmit(Convert.FromHexString("0001020304"))));
        Assert.AreEqual(4, t1.Ifsc);
    }

    [TestMethod]
    public void IFSD_を上げる()
    {
        var script = new Script(
            (S(0x01, "FE"), S(0x21, "FE")),
            // 上げたので 100 バイトの I ブロックも受ける (32 のままなら化けた扱い)
            (I(0, false, "01"), I(0, false, new string('A', 196) + "9000")));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        t1.NegotiateIfsd(254);
        Assert.AreEqual(254, t1.Ifsd);
        Assert.AreEqual(100, t1.Transmit([0x01]).Length);
    }

    [TestMethod]
    public void IFS_に応答しないカードは既定のまま()
    {
        var script = new Script(
            (S(0x01, "FE"), null),
            (S(0x01, "FE"), null),
            (S(0x01, "FE"), null),
            (S(0x01, "FE"), null));
        var t1 = new T1Protocol(WithIfsc(0x7C), script.Exchange);
        t1.NegotiateIfsd(254);
        Assert.AreEqual(32, t1.Ifsd);
    }

    [TestMethod]
    public void CRC_のカードは断る()
    {
        Assert.Throws<IOException>(() => new T1Protocol(Atr.Parse(BcasAtr) with { Crc = true }, (_, _) => null));
        // 誤りの検出は LRC (NAD・PCB・LEN・INF の XOR を最後に付ける)
        Assert.AreEqual("00400190D1", Convert.ToHexString(T1Protocol.Block(0x40, [0x90])));
    }
}
