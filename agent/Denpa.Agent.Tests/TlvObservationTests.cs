using System.Text;

namespace Denpa.Agent.Tests;

/// <summary>テストで作る TLV・MMTP・MMT-SI (TlvObservation.cs が読む並び)</summary>
internal static class TlvFake
{
    public static byte[] Tlv(byte type, byte[] body) => [SplitTlv.Sync, type, (byte)(body.Length >> 8), (byte)body.Length, .. body];

    /// <summary>CRC を持つセクション (table_id・section_length・table_id_extension・バージョン・section_number・last_section_number・中身・CRC)</summary>
    public static byte[] Section(byte table, ushort extension, byte[] body)
    {
        var length = 5 + body.Length + 4;
        byte[] head = [table, (byte)(0xF0 | (length >> 8)), (byte)length, (byte)(extension >> 8), (byte)extension, 0xC1, 0x00, 0x00];
        var without = head.Concat(body).ToArray();
        var crc = Descrambler.Crc32(without);
        return [.. without, (byte)(crc >> 24), (byte)(crc >> 16), (byte)(crc >> 8), (byte)crc];
    }

    /// <summary>MMT の記述子 (タグが 0xF000 以上なら長さ 2 バイト)</summary>
    public static byte[] Descriptor(ushort tag, byte[] body) => tag < 0xF000
        ? [(byte)(tag >> 8), (byte)tag, (byte)body.Length, .. body]
        : [(byte)(tag >> 8), (byte)tag, (byte)(body.Length >> 8), (byte)body.Length, .. body];

    /// <summary>M2 セクションメッセージ (0x8000) を運ぶ、スクランブルされていない MMTP の信号パケットを、ヘッダー圧縮した IP (ヘッダー無し 0x61) の TLV にしたもの</summary>
    public static byte[] M2(ushort pid, byte[] section)
    {
        byte[] message = [0x80, 0x00, 0x00, (byte)(section.Length >> 8), (byte)section.Length, .. section];
        byte[] mmtp = [0x40, 0x02, (byte)(pid >> 8), (byte)pid, 0, 0, 0, 0, 0, 0, 0, 1, 0x00, 0x00, .. message];
        return Tlv(0x03, [0x00, 0x10, 0x61, .. mmtp]);
    }

    public static byte[] Utf8(string text) => Encoding.UTF8.GetBytes(text);
}

/*
 * カードが無くても TLV から分かること (TlvObservation.cs)。録画の 1,082 単位 (SplitTlvFake.Capture) と、組み立てた MMT-SI で確かめる
 */
[TestClass]
public class TlvObservationTests
{
    private static TlvObservation Observe(IEnumerable<byte[]> packets)
    {
        var observation = new TlvObservation();
        foreach (var packet in packets) observation.Push(packet);
        return observation;
    }

    /// <summary>録画の単位を組み立てた TLV パケット</summary>
    private static List<byte[]> Captured() => SplitTlvFake.Assemble(new SplitTlv(), SplitTlvFake.Chunk(SplitTlvFake.Capture()));

    [TestMethod]
    public void 録画の_MPT_から_CA_system_id_と_ECM_の_packet_id_を読み_ECM_を取っておく()
    {
        var observation = Observe(Captured());

        Assert.AreSequenceEqual(new List<(int, int)> { (0x0005, 0xFFF1) }, observation.AccessControl.ToList(), SequenceOrder.InAnyOrder);
        var ecm = observation.Ecm;
        Assert.IsNotNull(ecm);
        Assert.AreEqual(0xFFF1, ecm!.Value.Pid);
        Assert.AreEqual((byte)0x82, ecm.Value.Section[0]);
        Assert.AreEqual(160, ecm.Value.Section.Length);
        Assert.AreEqual(0u, Descrambler.Crc32(ecm.Value.Section));
        var lines = observation.Describe().ToList();
        Assert.Contains("MPT  package 0x00A1  CA_system_id 0x0005 ECM 0xFFF1  アセット hev1 0xF100 mp4a 0xF110 stpp 0xF130", lines);
        // 映像 (0xF100) はどれも奇数の鍵でスクランブルされている
        var video = lines.Single(line => line.StartsWith("MMTP 0xF100 hev1  MPU ", StringComparison.Ordinal));
        Assert.Contains("スクランブル なし 0・偶数 0・奇数 ", video);
        Assert.IsFalse(video.Contains("予約の値", StringComparison.Ordinal));
        Assert.IsGreaterThan(0L, Count(video, "・奇数 "));
        // 信号 (PA メッセージ) はスクランブルされていない
        var signalling = lines.Single(line => line.StartsWith("MMTP 0xFF01 ", StringComparison.Ordinal));
        Assert.IsGreaterThan(0L, Count(signalling, "スクランブル なし "));
        Assert.Contains("ECM 0xFFF1  table_id 0x82 1 セクション (長さ 160)", lines);
    }

    /// <summary><paramref name="line"/> の中で <paramref name="label"/> のすぐあとに続く数</summary>
    private static long Count(string line, string label)
    {
        var at = line.IndexOf(label, StringComparison.Ordinal) + label.Length;
        var end = at;
        while (end < line.Length && char.IsAsciiDigit(line[end])) end++;
        return long.Parse(line[at..end], System.Globalization.CultureInfo.InvariantCulture);
    }

    /// <summary>印は値のバイトのビット 4・3。上位 3 ビットは予約の 1 なので、スクランブルしていなくても 0 にはならない</summary>
    [TestMethod]
    [DataRow((byte)0xE0, "スクランブル なし 1・偶数 0・奇数 0")]
    [DataRow((byte)0xF0, "スクランブル なし 0・偶数 1・奇数 0")]
    [DataRow((byte)0xF8, "スクランブル なし 0・偶数 0・奇数 1")]
    public void スクランブルの印をヘッダー拡張から読む(byte value, string expected)
    {
        byte[] mmtp = [0x02, 0x00, 0xF1, 0x00, 0, 0, 0, 0, 0, 0, 0, 1, 0x00, 0x00, 0x00, 0x05, 0x80, 0x01, 0x00, 0x01, value, 0x00, 0x00];

        var lines = Observe([TlvFake.Tlv(0x03, [0x00, 0x10, 0x61, .. mmtp])]).Describe().ToList();

        Assert.Contains(expected, lines.Single(line => line.StartsWith("MMTP 0xF100 ", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void バイト列をどこで切って渡しても同じに読み_先頭の食い違いは読み飛ばす()
    {
        var packets = Captured();
        var whole = Observe(packets).Describe().ToList();
        var bytes = new byte[] { 0x12, 0x7F, 0x00 }.Concat(packets.SelectMany(packet => packet)).ToArray();
        var observation = new TlvObservation();
        var random = new Random(26);
        for (var at = 0; at < bytes.Length;)
        {
            var size = Math.Min(random.Next(1, 5000), bytes.Length - at);
            observation.Feed(bytes.AsSpan(at, size));
            at += size;
        }

        var lines = observation.Describe().ToList();
        Assert.AreEqual(whole[0] + "  読み飛ばしたバイト 3", lines[0]);
        Assert.AreSequenceEqual(whole.Skip(1), lines.Skip(1));
    }

    [TestMethod]
    public void TLV_NIT_と_MH_SDT_と_MH_EIT_が読めるかを出す()
    {
        // TLV-NIT: network_id 0x000B、ネットワーク名記述子 (0x40)。TLV ストリームの並びは空
        var name = TlvFake.Utf8("高度ＢＳデジタル放送");
        byte[] nitBody = [(byte)(0xF0 | ((name.Length + 2) >> 8)), (byte)(name.Length + 2), 0x40, (byte)name.Length, .. name, 0xF0, 0x00];
        var nit = TlvFake.Tlv(0xFE, TlvFake.Section(0x40, 0x000B, nitBody));
        // MH-SDT[other]: original_network_id 0x000B、局 0x0097 のサービス記述子 (0x8019)
        var service = TlvFake.Utf8("ＢＳ朝日　４Ｋ");
        var serviceDescriptor = TlvFake.Descriptor(0x8019, [0x01, 0x00, (byte)service.Length, .. service]);
        byte[] sdtBody = [0x00, 0x0B, 0xFF, 0x00, 0x97, 0xFC, (byte)(0x80 | (serviceDescriptor.Length >> 8)), (byte)serviceDescriptor.Length, .. serviceDescriptor];
        var sdt = TlvFake.M2(0x8004, TlvFake.Section(0xA0, 0xB070, sdtBody));
        // MH-EIT[p/f]: 局 0x00A1 の番組。MH-短形式イベント記述子 (0xF001。長さ 2 バイト)
        var title = TlvFake.Utf8("🈑報道１９３０");
        var shortEvent = TlvFake.Descriptor(0xF001, [(byte)'j', (byte)'p', (byte)'n', (byte)title.Length, .. title, 0x00, 0x00]);
        byte[] eitBody = [0xB1, 0x11, 0x00, 0x0B, 0x00, 0x8B, 0x00, 0x01, 0xEB, 0x3C, 0x19, 0x30, 0x00, 0x01, 0x00, 0x00, 0x80 | 0x00, (byte)shortEvent.Length, .. shortEvent];
        var eit = TlvFake.M2(0x8000, TlvFake.Section(0x8B, 0x00A1, eitBody));

        var lines = Observe([nit, sdt, eit]).Describe().ToList();

        Assert.Contains("TLV-NIT  読めます  network_id 0x000B「高度ＢＳデジタル放送」  1 セクション", lines);
        Assert.Contains("MH-SDT  読めます  自 TLV ストリーム 0・ほか 1 セクション  0x0097「ＢＳ朝日　４Ｋ」 (ほか) free_CA_mode 0", lines);
        Assert.Contains("MH-EIT  読めます  1 セクション  局 0x00A1「🈑報道１９３０」", lines);
        Assert.Contains("MPT  来ていません", lines);
    }

    [TestMethod]
    public void CRC_の合わない_MH_EIT_は読めたとしない()
    {
        var section = TlvFake.Section(0x8B, 0x00A1, [0xB1, 0x11, 0x00, 0x0B, 0x00, 0x8B]);
        section[^1] ^= 0x01;

        var lines = Observe([TlvFake.M2(0x8000, section)]).Describe().ToList();

        Assert.Contains("MH-EIT  CRC が合いません (1 セクション)", lines);
        Assert.Contains("MH-SDT  来ていません", lines);
        Assert.Contains("TLV-NIT  来ていません", lines);
    }

    /// <summary>ECM を受け取って、決めた返り値を返すカード</summary>
    private sealed class FakeCard(int code) : IKeySource
    {
        public byte[]? Asked { get; private set; }

        public CardInit Init() => new(new byte[32], new byte[8], 0x0005, [1]);

        public EcmAnswer Ecm(ReadOnlySpan<byte> ecm)
        {
            Asked = ecm.ToArray();
            return new EcmAnswer(new byte[8], new byte[8], code);
        }

        public int Confirm(ReadOnlySpan<byte> verificationData, ushort dateMjd) => throw new NotSupportedException();

        public int Emm(ReadOnlySpan<byte> payload) => throw new NotSupportedException();
    }

    [TestMethod]
    public void ECM_の試験は_B25_と同じ切り方で_ECM_をカードに渡し_鍵を返したかを出す()
    {
        var observation = Observe(Captured());
        var section = observation.Ecm!.Value.Section;

        var refused = new FakeCard(0xA102);
        var lines = Probe.EcmTestLines(observation, refused).ToList();
        Assert.IsTrue(refused.Asked!.AsSpan().SequenceEqual(section.AsSpan(8, section.Length - 12)));
        Assert.AreEqual("ECM の試験: packet_id 0xFFF1 の ECM (table_id 0x82、160 バイト。カードに渡すのは 148 バイト) をカードに渡します", lines[0]);
        Assert.AreEqual("ECM の試験: カードの CA_system_id 0x0005。カードが鍵を返しません (0xA102)", lines[1]);

        var entitled = Probe.EcmTestLines(observation, new FakeCard(0x0200)).ToList();
        Assert.Contains("カードが鍵を返しました (0x0200)", entitled[1]);
    }

    [TestMethod]
    public void ECM_が来ていなければ_カードに渡さない()
    {
        var card = new FakeCard(0x0200);

        var lines = Probe.EcmTestLines(new TlvObservation(), card).ToList();

        Assert.IsNull(card.Asked);
        Assert.AreSequenceEqual(new List<string> { "ECM の試験: MPT のアクセス制御記述子が来なかったため、ECM の packet_id が分かりません" }, lines, SequenceOrder.InAnyOrder);
    }
}
