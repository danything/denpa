namespace Denpa.Agent.Tests;

/*
 * TS の連続性の飛び (ContinuityCount.cs)。PID と continuity_counter だけを持つパケットを並べて数える
 */
[TestClass]
public class ContinuityCountTests
{
    private static byte[] Packet(int pid, int counter, bool payload = true, bool error = false)
    {
        var packet = new byte[188];
        packet[0] = 0x47;
        packet[1] = (byte)((error ? 0x80 : 0) | (pid >> 8));
        packet[2] = (byte)pid;
        packet[3] = (byte)((payload ? 0x10 : 0x20) | (counter & 0x0F));
        if (!payload) packet[4] = 0;
        return packet;
    }

    private static readonly TimeSpan Late = TimeSpan.FromSeconds(5);

    [TestMethod]
    public void 一つずつ進めば飛びにしない_重送とペイロードの無いものも()
    {
        var count = new ContinuityCount();
        foreach (var (counter, payload) in new[] { (14, true), (15, true), (15, true), (0, true), (0, false), (1, true) })
            count.Push(Packet(0x100, counter, payload), Late);
        Assert.AreEqual(0, count.Jumps);
    }

    [TestMethod]
    public void 近くで飛んだ_PID_はまとめて_1_か所にする()
    {
        var count = new ContinuityCount();
        foreach (var pid in new[] { 0x100, 0x110, 0x111 }) count.Push(Packet(pid, 0), Late);
        foreach (var pid in new[] { 0x100, 0x110, 0x111 }) count.Push(Packet(pid, 5), Late + TimeSpan.FromMilliseconds(10));
        count.Push(Packet(0x100, 9), Late + TimeSpan.FromSeconds(3));
        Assert.AreEqual(4, count.Jumps);
        Assert.AreEqual(2, count.Places.Count);
        Assert.AreEqual(3, count.Places[0].Pids);
        Assert.AreEqual(1, count.Places[1].Pids);
        // 1 つの PID だけが飛んだか所は、その PID も書く
        Assert.AreEqual("5.0s(3 PID)", ContinuityCount.Describe(count.Places[0]));
        Assert.AreEqual("8.0s(PID 0x0100)", ContinuityCount.Describe(count.Places[1]));
    }

    [TestMethod]
    public void 誤りのあるパケットの数も数える()
    {
        var tracker = new ContinuityTracker();
        tracker.Push(Packet(0x100, 0));
        Assert.AreEqual(-1, tracker.Push(Packet(0x100, 1, error: true)));
        // 誤りのあるパケットは見ないので、その次で飛ぶ
        Assert.AreEqual(0x100, tracker.Push(Packet(0x100, 2)));
        Assert.AreEqual(1, tracker.Errors);
        Assert.AreEqual(1, tracker.Jumps);
    }

    [TestMethod]
    public void 最初の_1_秒と誤りのあるパケットと_NULL_は数えない()
    {
        var count = new ContinuityCount();
        count.Push(Packet(0x100, 0), TimeSpan.Zero);
        count.Push(Packet(0x100, 7), TimeSpan.FromMilliseconds(500));
        count.Push(Packet(0x100, 3, error: true), Late);
        count.Push(Packet(0x1FFF, 0), Late);
        count.Push(Packet(0x1FFF, 9), Late);
        Assert.AreEqual(0, count.Jumps);
    }
}
