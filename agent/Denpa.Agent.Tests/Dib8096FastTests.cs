namespace Denpa.Agent.Tests;

/*
 * DiB8096 の仕様書の外の、選局を縮める工夫 (キャパシタの較正の使い回し・温度の較正を飛ばす・探索の一部の段を詰める)。
 */
[TestClass]
public class Dib8096FastTests
{
    private const uint Uhf27 = 557_142_857;
    private const uint Uhf13 = 473_142_857;

    private static (Dib8096 Dib, FakeI2c I2c, DibModel Model, FakeTime Time) Make(Action<string>? trace = null)
    {
        var model = new DibModel();
        var i2c = new FakeI2c(model);
        var time = new FakeTime();
        var dib = new Dib8096(i2c, time, trace);
        dib.Initialize();
        return (dib, i2c, model, time);
    }

    /// <summary>キャパシタを置いた回数 (T[0x18] ← 0xE9xx)</summary>
    private static int Capacitor(FakeI2c i2c) => i2c.Log.Count(line => line.StartsWith("T18=E9", StringComparison.Ordinal));

    [TestMethod]
    public void キャパシタの較正は周波数ごとに保存して使い回す()
    {
        var (dib, i2c, _, _) = Make();
        dib.Tune(Uhf27);
        dib.Tune(Uhf13);
        i2c.Log.Clear();
        Assert.AreEqual(DibLock.DataLocked, dib.Tune(Uhf27));
        // 二分探索 (7 回置いて最後にもう 1 回) ではなく、保存した値を 1 回置いて ADC を 1 回読むだけ
        Assert.AreEqual(1, Capacitor(i2c));

        // 初めての周波数は二分探索 (7 回置いて最後にもう 1 回)
        i2c.Log.Clear();
        dib.Tune(ChannelTable.Parse("T40")!.Frequency);
        Assert.AreEqual(8, Capacitor(i2c));
    }

    [TestMethod]
    public void 保存したキャパシタで合わなければ較正し直す()
    {
        var (dib, i2c, model, _) = Make();
        dib.Tune(Uhf27);
        dib.Tune(Uhf13);
        // ADC がずれた (温度が変わったなど)
        model.Tuner[0x1D] = 2000;
        i2c.Log.Clear();
        dib.Tune(Uhf27);
        Assert.AreEqual(1 + 8, Capacitor(i2c));
    }

    [TestMethod]
    public void ロックしなければ保存したキャパシタを捨てる()
    {
        var (dib, i2c, model, _) = Make();
        dib.Tune(Uhf27);
        model.Signal = false;
        Assert.AreEqual(DibLock.Failed, dib.Tune(Uhf27));
        model.Signal = true;
        dib.Tune(Uhf13);
        i2c.Log.Clear();
        dib.Tune(Uhf27);
        Assert.AreEqual(8, Capacitor(i2c));
    }

    [TestMethod]
    public void 温度の較正は_60_秒以内なら飛ばす()
    {
        var (dib, i2c, _, time) = Make();
        dib.Tune(Uhf27);
        i2c.Log.Clear();
        dib.Tune(Uhf13);
        // 温度の較正は T[0x13] を書き換える (7.3.3)
        Assert.IsFalse(i2c.Log.Any(line => line.StartsWith("T13=", StringComparison.Ordinal)));
        time.Sleep(61_000);
        i2c.Log.Clear();
        dib.Tune(Uhf27);
        Assert.IsTrue(i2c.Log.Any(line => line.StartsWith("T13=", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void 内訳に使い回しと較正の様子を出す()
    {
        var lines = new List<string>();
        var (dib, _, model, time) = Make(lines.Add);
        dib.Tune(Uhf27);
        Assert.Contains("キャパシタ: 較正した (保存した値なし)", lines[^1]);
        Assert.Contains("温度: 測った", lines[^1]);
        Assert.Contains($"{Dib8096.FastPollMs}ms 間隔で回した歩数: ", lines[^1]);
        dib.Tune(Uhf13);
        dib.Tune(Uhf27);
        Assert.Contains("キャパシタ: 使い回し", lines[^1]);
        Assert.Contains("温度: 使い回し (前に測ってから", lines[^1]);
        model.Tuner[0x1D] = 2000;
        time.Sleep(61_000);
        dib.Tune(Uhf13);
        Assert.Contains("を超えた", lines[^1]);
        Assert.Contains("秒ぶり)", lines[^1]);
    }

    [TestMethod]
    public void 選局ごとの要約の_1_行()
    {
        var (dib, _, model, _) = Make();
        dib.Tune(Uhf27);
        Assert.StartsWith($"選局 {Uhf27} Hz: ", dib.LastSummary);
        Assert.Contains("キャパシタ: 較正した (保存した値なし)", dib.LastSummary);
        Assert.Contains("温度: 測った", dib.LastSummary);
        Assert.EndsWith("、同期した", dib.LastSummary);
        dib.Tune(Uhf13);
        dib.Tune(Uhf27);
        Assert.Contains("キャパシタ: 使い回し", dib.LastSummary);
        Assert.Contains("温度: 使い回し", dib.LastSummary);
        model.Signal = false;
        dib.Tune(Uhf27);
        Assert.EndsWith("、同期しなかった", dib.LastSummary);
    }

    [TestMethod]
    public void 探索はシンボルの時間切れに関わらない段だけ詰める()
    {
        var (dib, _, _, time) = Make();
        dib.Tune(Uhf27);
        time.Sleeps.Clear();
        dib.Tune(Uhf27);
        Assert.Contains(Dib8096.FastPollMs, time.Sleeps);
        // 段 5・7 の時間切れに関わる間は 10 ms のまま (偽物ではロックがすぐ立つので、段 4 の前の 10 ms が残る)
        Assert.Contains(10, time.Sleeps);
    }
}
