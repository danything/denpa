namespace Denpa.Agent.Tests;

[TestClass]
public sealed class TunerAdditionsTests
{
    private static TunerSpec Spec(string name, string device) => new(name, ["GR"], false, device);

    [TestMethod]
    public void 挿された機材だけを足し_定義にあるものと前から挿さっていたものは足さない()
    {
        var written = new[] { Spec("gr0", "dt295:1-1") };
        var found = new[] { Spec("PIXELA PIX-DT295 1-1", "dt295:1-1"), Spec("old", "zd1j:2-1"), Spec("new", "zd1j:2-2") };
        var added = Config.Additions(written, found, new HashSet<string?> { "dt295:1-1", "zd1j:2-1" });
        Assert.AreSequenceEqual(new string?[] { "zd1j:2-2" }, added.Select(tuner => tuner.Device), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 定義から消して挿したままの機材は_挿し直すまで戻さない()
    {
        var found = new[] { Spec("PIXELA PIX-DT295 1-1", "dt295:1-1") };
        // 消したあとの探し直し: 前から挿さっているので足さない
        Assert.IsEmpty(Config.Additions([], found, new HashSet<string?> { "dt295:1-1" }));
        // 抜いて挿し直した: 抜いた時点の探し直しで控えから消えているので足す
        Assert.AreEqual(1, Config.Additions([], found, new HashSet<string?>()).Count);
    }

    [TestMethod]
    public void 名前が重なれば番号を付ける()
    {
        var written = new[] { Spec("PIXELA PIX-DT295 1-1", "dt295:9-9") };
        var found = new[] { Spec("PIXELA PIX-DT295 1-1", "dt295:1-1") };
        var added = Config.Additions(written, found, new HashSet<string?>());
        Assert.AreEqual("PIXELA PIX-DT295 1-1 (2)", added[0].Name);
    }

    /*
     * **受けられる種別は、見つけた機材の種別。** 定義の種別を書き換えても変わらない。
     * 見つけていない機材 (抜いた・手で書いたデバイス) は分からないので null (#2386)
     */
    [TestMethod]
    [DoNotParallelize]
    public void 受けられる種別は見つけた機材のもので_見つけていない機材は_null()
    {
        DeviceProbe.Remember([
            new TunerSpec("PX-W3U3 2-3 #0", ["BS", "CS"], false, "asicen:2-3:0"),
            new TunerSpec("PX-W3U3 2-3 #2", ["GR"], false, "asicen:2-3:2"),
        ]);
        Assert.AreSequenceEqual(new[] { "BS", "CS" }, DeviceProbe.Receivable("asicen:2-3:0"), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { "GR" }, DeviceProbe.Receivable("asicen:2-3:2"), SequenceOrder.InAnyOrder);
        Assert.IsNull(DeviceProbe.Receivable("asicen:2-3:9"));
        Assert.IsNull(DeviceProbe.Receivable(null));
    }
}
