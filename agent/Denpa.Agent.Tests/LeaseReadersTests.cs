namespace Denpa.Agent.Tests;

/*
 * **溢れの報告に添える名前。**
 *
 * 報告は 1 分に 1 回なので、溢れた瞬間の利用者と報告した瞬間の利用者は違う。
 * 実機の 24 時間で 302 回のうち 128 回が「利用者なし」になっていて、その多くは
 * 直後の報告に同じ局・同じチューナーで `live` が付いていた。
 * 名前を添えるのは「次に見るところを決める」ためなので、当てにならない名前は
 * 無いのと同じになる。
 */
[TestClass]
public class LeaseReadersTests
{
    private static Lease Make() => new(0, "tuner0", "GR", "T27");

    [TestMethod]
    public void 誰も来ていなければ利用者なし()
    {
        Assert.AreEqual("利用者なし", Make().Readers());
    }

    [TestMethod]
    public void 抜けたあとでも名乗る()
    {
        var lease = Make();
        lease.Saw("live GR/T27");
        // 利用者はもういない (Sinks は空のまま) が、いたことは残っている
        Assert.AreEqual("live GR/T27", lease.Readers());
    }

    [TestMethod]
    public void 読んだら記録を消す()
    {
        var lease = Make();
        lease.Saw("epg T27");
        Assert.AreEqual("epg T27", lease.Readers());
        // 次の報告まで誰も来なければ、そこは本当に利用者なし
        Assert.AreEqual("利用者なし", lease.Readers());
    }

    [TestMethod]
    public void 共有している利用者は並べる()
    {
        var lease = Make();
        lease.Saw("logo GR/T27");
        lease.Saw("epg T27");
        // 並びは決まった順にする。回すたびに入れ替わると差分が読めない
        Assert.AreEqual("epg T27・logo GR/T27", lease.Readers());
    }

    [TestMethod]
    public void 同じ利用者は一度だけ()
    {
        var lease = Make();
        lease.Saw("live GR/T27");
        lease.Saw("live GR/T27");
        Assert.AreEqual("live GR/T27", lease.Readers());
    }
}