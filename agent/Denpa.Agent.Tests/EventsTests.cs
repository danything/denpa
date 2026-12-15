using System.Text.Json.Nodes;

namespace Denpa.Agent.Tests;

/// <summary>通知 (<c>/denpa/events</c>) の中身と、取っておいた通知を新しい購読者に送り直すこと (Events.cs)</summary>
[TestClass]
public class EventsTests
{
    private static List<string> Drain(System.Threading.Channels.Channel<string> queue)
    {
        var blocks = new List<string>();
        while (queue.Reader.TryRead(out var block)) blocks.Add(block);
        return blocks;
    }

    [TestMethod]
    public void 名前だけの通知は_data_が空のオブジェクト()
    {
        var events = new Events();
        var queue = events.Subscribe();
        events.Emit("tuners");
        Assert.AreSequenceEqual(new[] { "event: tuners\ndata: {}\n\n" }, Drain(queue), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 取っておく通知は_あとから購読した側にも送り_名前だけの通知は送らない()
    {
        var events = new Events();
        events.Emit("tuners");
        events.Emit("fault", new JsonObject { ["text"] = "1 行目\n2 行目" }, retain: true);
        var late = events.Subscribe();
        var blocks = Drain(late);
        Assert.AreEqual(1, blocks.Count);
        // 文の中の改行はエスケープされ、data は 1 行に収まる
        Assert.AreEqual("event: fault\ndata: {\"text\":\"1 行目\\n2 行目\"}\n\n", blocks[0]);
    }

    [TestMethod]
    public void 取っておく通知は_新しいほうから決まった数だけ()
    {
        var events = new Events();
        for (var i = 0; i < Events.Retained + 5; i++) events.Emit("fault", new JsonObject { ["n"] = i }, retain: true);
        var blocks = Drain(events.Subscribe());
        Assert.AreEqual(Events.Retained, blocks.Count);
        Assert.Contains($"{{\"n\":5}}", blocks[0]);
        Assert.Contains($"{{\"n\":{Events.Retained + 4}}}", blocks[^1]);
    }

    [TestMethod]
    public void 異常の行には_その行の時刻と_その前の決まった時間の記録を添える()
    {
        const long At = 1_000_000_000;
        (long, string)[] recent =
        [
            (At - Events.FaultContextMs - 1, "古すぎる行"),
            (At - 1000, "選局 1"),
            (At - 10, "選局 2"),
            (At, "溢れました"),
            (At + 5, "あとの行"),
        ];
        var data = Events.FaultData("溢れました", recent, At + 100);
        Assert.AreEqual(At, data["at"]!.GetValue<long>());
        Assert.AreEqual("溢れました", data["text"]!.GetValue<string>());
        var context = data["context"]!.AsArray().Select(line => line!["text"]!.GetValue<string>()).ToArray();
        Assert.AreSequenceEqual(new[] { "選局 1", "選局 2" }, context, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 記録から押し出された異常の行は_今の時刻にして_全部を前の記録として添える()
    {
        (long, string)[] recent = [(990, "選局 1")];
        var data = Events.FaultData("溢れました", recent, 1000);
        Assert.AreEqual(1000, data["at"]!.GetValue<long>());
        Assert.AreEqual(1, data["context"]!.AsArray().Count);
    }

    [TestMethod]
    public void 添える記録は_新しいほうから決まった行数まで()
    {
        const long At = 1_000_000;
        var recent = Enumerable.Range(0, Events.FaultContextLines + 10).Select(i => (At - 1000 + i, $"行 {i}")).Append((At, "溢れました")).ToArray();
        var context = Events.FaultData("溢れました", recent, At)["context"]!.AsArray();
        Assert.AreEqual(Events.FaultContextLines, context.Count);
        Assert.AreEqual("行 10", context[0]!["text"]!.GetValue<string>());
    }
}
