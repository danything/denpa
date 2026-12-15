namespace Denpa.Agent.Tests;

/*
 * TS パケットの先頭を探す共通の処理 (TsSync.cs)。NativeTsFramer・SianoTsAligner・Mb86h47Framer・Descrambler が使う。
 * 見つからなかったときに返す位置で、呼ぶ側が持ち越すバイトと捨てたバイトの数が決まるので、その位置も確かめる。
 */
[TestClass]
public class TsSyncTests
{
    private static byte[] Packets(int count, int offset = 0, int unit = 188)
    {
        var data = new byte[count * unit];
        for (var i = 0; i < count; i++) data[i * unit + offset] = 0x47;
        return data;
    }

    [TestMethod]
    public void FindPair_は_0x47_が_stride_おきに_2_つ続く最初の位置を返す()
    {
        // 先頭に中身の 0x47 が 1 つだけある 50 バイト
        var junk = new byte[50];
        junk[10] = 0x47;
        byte[] data = [.. junk, .. Packets(3)];
        Assert.AreEqual(50, TsSync.FindPair(data, 0, 188));
        Assert.AreEqual(50, TsSync.FindPair(data, 50, 188));
        Assert.AreEqual(238, TsSync.FindPair(data, 51, 188));
    }

    [TestMethod]
    public void FindPair_は_offset_の位置の_0x47_で揃える()
    {
        // 4 バイトの到着時刻 + 188 バイトの TS の 192 バイトの単位。途中の 96 バイトから始まる
        var units = Packets(3, offset: 4, unit: 192);
        var data = units[96..];
        var found = TsSync.FindPair(data, 0, 192, 4);
        Assert.AreEqual(96, found);
        Assert.AreEqual((byte)0x47, data[found + 4]);
    }

    [TestMethod]
    public void FindPair_は_2_つ目がまだ届いていなければ_候補にできない最初の位置を返す()
    {
        // 1 パケットと 100 バイト。2 つ目の 0x47 が無い
        byte[] data = [.. Packets(1), .. new byte[100]];
        var found = TsSync.FindPair(data, 0, 188);
        Assert.AreEqual(data.Length - 188, found);
        Assert.IsFalse(found + 188 < data.Length);
        // 2 つ目の位置の直前で切れていれば、まだ候補にしない
        byte[] cut = [0, .. Packets(1)];
        Assert.AreEqual(1, TsSync.FindPair(cut, 0, 188));
        // 始める位置がすでに先なら、その位置
        Assert.AreEqual(150, TsSync.FindPair(data, 150, 188));
        Assert.AreEqual(0, TsSync.FindPair(new byte[10], 0, 188));
        Assert.AreEqual(0, TsSync.FindPair(new byte[10], 0, 192, 4));
    }

    [TestMethod]
    public void FindSingle_は_残りが_188_バイト以上ある最初の_0x47_を返す()
    {
        byte[] data = [0, 0, 0, .. Packets(2)];
        Assert.AreEqual(3, TsSync.FindSingle(data, 0));
        // 0x47 が無ければ、残りが 188 バイトを切った最初の位置
        var none = new byte[300];
        Assert.AreEqual(300 - 187, TsSync.FindSingle(none, 0));
        Assert.AreEqual(200, TsSync.FindSingle(none, 200));
        // 残りが 188 バイトを切ったところの 0x47 は返さない
        none[150] = 0x47;
        Assert.AreEqual(300 - 187, TsSync.FindSingle(none, 0));
    }

    [TestMethod]
    public void RunEnd_は_先頭が_0x47_のパケットが続く範囲の終わりを返す()
    {
        byte[] data = [.. Packets(3), 1, 2, .. Packets(1)];
        Assert.AreEqual(188 * 3, TsSync.RunEnd(data, 0));
        // 先頭が 0x47 でなければ進めない
        Assert.AreEqual(188 * 3, TsSync.RunEnd(data, 188 * 3));
        // 188 バイトに満たない端数は範囲に入れない
        Assert.AreEqual(188, TsSync.RunEnd(Packets(2)[..300], 0));
    }
}
