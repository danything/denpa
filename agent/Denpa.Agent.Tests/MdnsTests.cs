using System.Buffers.Binary;
using System.Text;

namespace Denpa.Agent.Tests;

/*
 * LAN に知らせる mDNS (Mdns.cs)。Linux の自前の応答が組むパケットを、DNS の決まりどおりに読み戻して確かめる。
 * denpa の側の読み取り (src/lib/server/agent-mdns.ts) も同じ形式を読む
 */
[TestClass]
public class MdnsTests
{
    private const string Id = "0123456789abcdef";
    private static readonly MdnsService Service = new(Mdns.InstanceName("居間", Id), "tuner.local", 25252, Mdns.Txt(Id, "居間"));
    private static readonly string[] Browse = ["_denpa-agent", "_tcp", "local"];

    [TestMethod]
    public void インスタンスの名前は指紋を足した_1_つのラベル()
    {
        Assert.AreEqual("居間 (01234567)", Mdns.InstanceName("居間", Id));
        // ラベルの区切りにしない
        Assert.AreEqual("tuner-local (01234567)", Mdns.InstanceName("tuner.local", Id));
        var longName = Mdns.InstanceName(new string('あ', 40), Id);
        Assert.IsLessThanOrEqualTo(63, Encoding.UTF8.GetByteCount(longName));
        Assert.EndsWith(" (01234567)", longName);
    }

    [TestMethod]
    public void TXT_はバージョンと_id_と名前だけ()
    {
        Assert.AreSequenceEqual(new[] { "v=1", $"id={Id}", "name=居間" }, Strings(Mdns.Txt(Id, "居間")));
    }

    /// <summary>**名前は 250 バイトまでに字の切れ目で詰める** (Windows も TXT と同じ値を渡す。Mdns.TxtName)</summary>
    [TestMethod]
    public void 長い名前は_250_バイトまでに字の切れ目で詰める()
    {
        var name = new string('居', 100);
        var trimmed = Mdns.TxtName(name);
        Assert.AreEqual(249, System.Text.Encoding.UTF8.GetByteCount(trimmed));
        Assert.AreEqual(new string('居', 83), trimmed);
        Assert.Contains($"name={trimmed}", Strings(Mdns.Txt(Id, name)));
        Assert.AreEqual("居間", Mdns.TxtName("居間"));
    }

    [TestMethod]
    public void 型の問いには_PTR_を返し_SRV_と_TXT_を足す()
    {
        var query = MdnsMessage.ReadQuery(Query(0, Browse, 12));
        Assert.IsNotNull(query);
        var answers = MdnsMessage.Answers(Service, query!.Questions);
        Assert.AreSequenceEqual(new[] { MdnsAnswer.Browse }, answers, SequenceOrder.InAnyOrder);

        var packet = Read(MdnsMessage.Response(Service, 0, null, answers));
        Assert.AreEqual((ushort)0, packet.Id);
        Assert.IsEmpty(packet.Questions);
        Assert.AreEqual(1, packet.Answers.Count);
        var ptr = packet.Answers[0];
        Assert.AreEqual("_denpa-agent._tcp.local", ptr.Name);
        Assert.AreEqual((ushort)12, ptr.Type);
        Assert.AreEqual((ushort)1, ptr.Class);
        Assert.AreEqual(4500u, ptr.Ttl);
        Assert.AreEqual("居間 (01234567)._denpa-agent._tcp.local", ptr.Target);

        Assert.AreEqual(2, packet.Additional.Count);
        var srv = packet.Additional.Single(record => record.Type == 33);
        Assert.AreEqual("居間 (01234567)._denpa-agent._tcp.local", srv.Name);
        // キャッシュを捨てる印 (0x8000) が付く
        Assert.AreEqual((ushort)0x8001, srv.Class);
        Assert.AreEqual(120u, srv.Ttl);
        Assert.AreEqual((ushort)25252, srv.Port);
        Assert.AreEqual("tuner.local", srv.Target);
        var txt = packet.Additional.Single(record => record.Type == 16);
        Assert.AreSequenceEqual(new[] { "v=1", $"id={Id}", "name=居間" }, Strings(txt.Data));
    }

    [TestMethod]
    public void 送り元が_5353_でない問いには_ID_と問いを付け_TTL_を短くする()
    {
        var query = MdnsMessage.ReadQuery(Query(0x1234, Browse, 12))!;
        var packet = Read(MdnsMessage.Response(Service, query.Id, query.Questions, MdnsMessage.Answers(Service, query.Questions)));
        Assert.AreEqual((ushort)0x1234, packet.Id);
        Assert.AreSequenceEqual(new[] { "_denpa-agent._tcp.local" }, packet.Questions, SequenceOrder.InAnyOrder);
        foreach (var record in packet.Answers.Concat(packet.Additional))
        {
            Assert.IsLessThanOrEqualTo(10u, record.Ttl);
            Assert.AreEqual((ushort)1, record.Class);
        }
    }

    [TestMethod]
    public void インスタンスとサービスの一覧の問いにも答え_ほかには答えない()
    {
        string[] instance = ["居間 (01234567)", "_denpa-agent", "_tcp", "local"];
        Assert.AreSequenceEqual(new[] { MdnsAnswer.Srv }, AnswersTo(instance, 33), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { MdnsAnswer.Srv, MdnsAnswer.Txt }, AnswersTo(instance, 255));
        Assert.AreSequenceEqual(new[] { MdnsAnswer.Services }, AnswersTo(["_services", "_dns-sd", "_udp", "local"], 12), SequenceOrder.InAnyOrder);
        // 大文字と小文字は区別しない
        Assert.AreSequenceEqual(new[] { MdnsAnswer.Browse }, AnswersTo(["_DENPA-AGENT", "_TCP", "LOCAL"], 12), SequenceOrder.InAnyOrder);
        Assert.IsEmpty(AnswersTo(["_http", "_tcp", "local"], 12));
    }

    [TestMethod]
    public void 止めるときは_TTL_0_で送る()
    {
        var packet = Read(MdnsMessage.Response(Service, 0, null, MdnsMessage.Announcement, goodbye: true));
        Assert.AreEqual(3, packet.Answers.Count + packet.Additional.Count);
        foreach (var record in packet.Answers.Concat(packet.Additional)) Assert.AreEqual(0u, record.Ttl);
    }

    [TestMethod]
    public void 答えと壊れたパケットは問いとして読まない()
    {
        Assert.IsNull(MdnsMessage.ReadQuery(MdnsMessage.Response(Service, 0, null, MdnsMessage.Announcement)));
        Assert.IsNull(MdnsMessage.ReadQuery(new byte[5]));
        // 名前の圧縮が自分を指す (輪)
        byte[] loop = [0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12, 0, 12, 0, 1];
        Assert.IsNull(MdnsMessage.ReadQuery(loop));
    }

    [TestMethod]
    public async Task 見直しが失敗しても次の回へ続け_止めたあとの失敗は記録しない()
    {
        var why = $"見直しの失敗 {Guid.NewGuid()}";
        bool Logged() => Log.Recent.Snapshot().Any(line => line.Text.Contains(why, StringComparison.Ordinal));
        using var stop = new CancellationTokenSource();
        await stop.CancelAsync();
        await MdnsResponder.Guard(() => throw new InvalidOperationException(why), stop.Token);
        Assert.IsFalse(Logged());
        // 例外を送出せずに戻る (送出すると、30 秒ごとの見直しのループが終わる)
        await MdnsResponder.Guard(() => Task.FromException(new InvalidOperationException(why)), CancellationToken.None);
        Assert.IsTrue(Logged());
    }

    // --- 読み書きの手伝い ---------------------------------------------------

    private static List<MdnsAnswer> AnswersTo(string[] name, ushort type) =>
        MdnsMessage.Answers(Service, MdnsMessage.ReadQuery(Query(0, name, type))!.Questions);

    private static byte[] Query(ushort id, string[] name, ushort type)
    {
        var bytes = new List<byte> { (byte)(id >> 8), (byte)id, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0 };
        foreach (var label in name)
        {
            var encoded = Encoding.UTF8.GetBytes(label);
            bytes.Add((byte)encoded.Length);
            bytes.AddRange(encoded);
        }
        bytes.AddRange([0, (byte)(type >> 8), (byte)type, 0, 1]);
        return [.. bytes];
    }

    private static string[] Strings(byte[] txt)
    {
        List<string> found = [];
        for (var at = 0; at < txt.Length; at += 1 + txt[at]) found.Add(Encoding.UTF8.GetString(txt, at + 1, txt[at]));
        return [.. found];
    }

    private sealed record Rr(string Name, ushort Type, ushort Class, uint Ttl, byte[] Data, string? Target, ushort Port);

    private sealed record Packet(ushort Id, List<string> Questions, List<Rr> Answers, List<Rr> Additional);

    private static string NameAt(byte[] bytes, ref int offset) => string.Join('.', MdnsMessage.ReadName(bytes, ref offset)!);

    private static Packet Read(byte[] bytes)
    {
        var id = BinaryPrimitives.ReadUInt16BigEndian(bytes);
        if (BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(2)) != 0x8400) throw new InvalidDataException("答えの印が無い");
        int Count(int at) => BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(at));
        var offset = 12;
        List<string> questions = [];
        for (var index = 0; index < Count(4); index++)
        {
            questions.Add(NameAt(bytes, ref offset));
            offset += 4;
        }
        List<Rr> Records(int count)
        {
            List<Rr> records = [];
            for (var index = 0; index < count; index++)
            {
                var name = NameAt(bytes, ref offset);
                var type = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset));
                var klass = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset + 2));
                var ttl = BinaryPrimitives.ReadUInt32BigEndian(bytes.AsSpan(offset + 4));
                var length = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset + 8));
                offset += 10;
                var data = bytes.AsSpan(offset, length).ToArray();
                string? target = null;
                ushort port = 0;
                var inner = offset;
                if (type == 12) target = NameAt(bytes, ref inner);
                if (type == 33)
                {
                    port = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset + 4));
                    inner = offset + 6;
                    target = NameAt(bytes, ref inner);
                }
                offset += length;
                records.Add(new Rr(name, type, klass, ttl, data, target, port));
            }
            return records;
        }
        var answers = Records(Count(6));
        Records(Count(8));
        var additional = Records(Count(10));
        if (offset != bytes.Length) throw new InvalidDataException("余りがある");
        return new Packet(id, questions, answers, additional);
    }
}
