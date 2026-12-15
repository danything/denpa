namespace Denpa.Agent.Tests;

/*
 * `GET /denpa/logs` が返す直近のログ。返し方は conformance.test.ts が見るので、
 * こちらは**数の上限と順番**と、いろいろなスレッドから同時に書かれても壊れないことを見る。
 */
[TestClass]
public class LogRingTests
{
    [TestMethod]
    public void 古い順に返す()
    {
        var ring = new LogRing(5);
        ring.Add("a");
        ring.Add("b");
        ring.Add("c");
        Assert.AreSequenceEqual(["a", "b", "c"], ring.Snapshot().Select(line => line.Text));
    }

    [TestMethod]
    public void 上限を超えると古いものから捨てる()
    {
        var ring = new LogRing(2000);
        for (var i = 0; i < 2500; i++) ring.Add($"{i}");
        var lines = ring.Snapshot();
        Assert.AreEqual(2000, lines.Length);
        Assert.AreEqual("500", lines[0].Text);
        Assert.AreEqual("2499", lines[^1].Text);
    }

    [TestMethod]
    public void 時刻はミリ秒で古い順に並ぶ()
    {
        var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var ring = new LogRing(3);
        for (var i = 0; i < 4; i++) ring.Add($"{i}");
        var at = ring.Snapshot().Select(line => line.At).ToArray();
        Assert.IsGreaterThanOrEqualTo(before, at[0]);
        Assert.IsTrue(at.Zip(at.Skip(1)).All(pair => pair.First <= pair.Second));
    }

    [TestMethod]
    public async Task 同時に書いても壊れない()
    {
        var ring = new LogRing(2000);
        await Task.WhenAll(Enumerable.Range(0, 8).Select(worker => Task.Run(() =>
        {
            for (var i = 0; i < 1000; i++)
            {
                ring.Add($"{worker}:{i}");
                if (i % 100 == 0) _ = ring.Snapshot();
            }
        }, TestContext.CancellationToken)));
        var lines = ring.Snapshot();
        Assert.AreEqual(2000, lines.Length);
        Assert.IsTrue(lines.All(line => line.Text is not null));
    }

    [TestMethod]
    public void JSON_の形式()
    {
        var ring = new LogRing(2);
        ring.Add("起動しました");
        var body = ring.ToJson();
        var first = body["lines"]![0]!;
        Assert.AreEqual("起動しました", first["text"]!.GetValue<string>());
        Assert.IsGreaterThan(0, first["at"]!.GetValue<long>());
    }

    public TestContext TestContext { get; set; }
}
