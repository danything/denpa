using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Denpa.Agent.Tests;

/*
 * 鍵を配るのは LAN の中だけ (CardLan.cs)。
 *
 * アドレスの判定・設定の読み方・断ったときの文と、TTL が本物のソケットに
 * 効くことを確かめる。ポートを分けたことと 403 の応答は適合テスト (agent/conformance.test.ts) が
 * 本物のエージェントを起動して確かめている。
 */
[TestClass]
public class CardLanTests
{
    private static CardLanPolicy Read(params (string Name, string Value)[] env) =>
        CardLanPolicy.Parse(name => env.FirstOrDefault(entry => entry.Name == name).Value);

    [TestMethod]
    public void 既定では配らず_TTL_は_1()
    {
        var policy = Read();
        Assert.IsNull(policy.Port);
        Assert.AreEqual(1, policy.Hops);
        Assert.AreSequenceEqual(new[]
        {
            "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7", "fe80::/10",
        }, policy.Networks.Select(network => network.ToString()).ToArray(), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    [DataRow("127.0.0.1")]
    [DataRow("10.1.2.3")]
    [DataRow("172.16.0.1")]
    [DataRow("172.31.255.254")]
    [DataRow("192.168.1.20")]
    [DataRow("::1")]
    [DataRow("fd12:3456::1")]
    [DataRow("fe80::1%2")]
    [DataRow("::ffff:192.168.1.20")]
    [DataRow("::ffff:127.0.0.1")]
    public void LAN_の中には配る(string address)
    {
        Assert.IsNull(Read().Refuse(IPAddress.Parse(address)));
    }

    [TestMethod]
    [DataRow("8.8.8.8")]
    [DataRow("172.32.0.1")]
    [DataRow("100.64.0.1")] // CGNAT (Tailscale など) は入れない
    [DataRow("169.254.1.1")]
    [DataRow("2001:db8::1")]
    [DataRow("::ffff:8.8.8.8")] // IPv4 射影でも中身は外
    [DataRow("::ffff:100.100.1.1")]
    [DataRow("64:ff9b::808:808")] // NAT64
    public void LAN_の外には配らない(string address)
    {
        var refusal = Read().Refuse(IPAddress.Parse(address));
        Assert.IsNotNull(refusal);
        Assert.AreEqual("CARD_SHARE_NETWORKS", refusal!.Rule);
        Assert.Contains("LAN の中にだけ", refusal.Message);
        // 射影アドレスは IPv4 の形式で出す (ログと画面で読めるように)
        Assert.DoesNotContain("::ffff:", refusal.Message);
    }

    [TestMethod]
    public void 相手が分からなければ配らない()
    {
        Assert.IsNotNull(Read().Refuse(null));
    }

    [TestMethod]
    public void 範囲は既定の中で狭められる()
    {
        var policy = Read(("CARD_SHARE_NETWORKS", "192.168.10.0/24, fd12:3456::/64 192.168.1.20"));
        Assert.IsNull(policy.Refuse(IPAddress.Parse("192.168.10.5")));
        Assert.IsNull(policy.Refuse(IPAddress.Parse("fd12:3456::9")));
        Assert.IsNull(policy.Refuse(IPAddress.Parse("192.168.1.20")));
        // 既定の範囲は書いたもので置き換わる
        Assert.IsNotNull(policy.Refuse(IPAddress.Parse("192.168.1.21")));
        Assert.IsNotNull(policy.Refuse(IPAddress.Parse("127.0.0.1")));

        // 既定の範囲そのものや、その中のアドレス 1 つも書ける
        var whole = Read(("CARD_SHARE_NETWORKS", "127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7,fe80::/10"));
        Assert.AreEqual(CardLanPolicy.DefaultNetworks.Count, whole.Networks.Count);
        Assert.AreEqual(4, Read(("CARD_SHARE_NETWORKS", "::1, fe80::1, ::ffff:10.1.2.3, 172.31.0.0/16")).Networks.Count);
    }

    [TestMethod]
    [DataRow("0.0.0.0/0")]
    [DataRow("::/0")]
    [DataRow("100.64.0.0/10")] // CGNAT (Tailscale など)
    [DataRow("100.100.1.1")]
    [DataRow("8.8.8.8")]
    [DataRow("203.0.113.0/24")]
    [DataRow("192.0.2.0/24")]
    [DataRow("169.254.0.0/16")]
    [DataRow("2001:db8::/32")]
    [DataRow("::ffff:0:0/96")] // IPv4 射影の範囲で IPv4 を丸ごと
    [DataRow("10.0.0.0/7")] // 既定より広い
    [DataRow("172.16.0.0/11")]
    [DataRow("fc00::/6")]
    [DataRow("192.168.1.0/24, 8.8.8.8")] // 1 つでも外があれば断る
    public void LAN_の外を含む範囲は書けない(string networks)
    {
        var error = Assert.Throws<ArgumentException>(() => Read(("CARD_SHARE_NETWORKS", networks)));
        Assert.Contains("CARD_SHARE_NETWORKS", error.Message);
        Assert.Contains("LAN の外", error.Message);
    }

    [TestMethod]
    [DataRow("1.0.0.0/8", false)]
    [DataRow("10.0.0.0/8", true)]
    [DataRow("10.20.30.0/24", true)]
    [DataRow("172.16.0.0/12", true)]
    [DataRow("172.32.0.0/16", false)]
    [DataRow("fd00::/8", true)]
    [DataRow("fe80::/64", true)]
    [DataRow("fec0::/10", false)]
    public void 既定の範囲に収まるかを見る(string network, bool inside)
    {
        Assert.AreEqual(inside, CardLanPolicy.Inside(IPNetwork.Parse(network)));
    }

    [TestMethod]
    public void 設定を読む()
    {
        var policy = Read(("CARD_SHARE_PORT", "25253"), ("CARD_TTL", "2"));
        Assert.AreEqual(25253, policy.Port);
        Assert.AreEqual(2, policy.Hops);
        // TTL は 8 まで書ける (Docker のブリッジや Kubernetes でノードをまたぐ構成の余裕)
        Assert.AreEqual(CardLanPolicy.MaxHops, Read(("CARD_TTL", "8")).Hops);

        // 空は書いていないのと同じ
        var blank = Read(("CARD_SHARE_PORT", " "), ("CARD_SHARE_NETWORKS", ""));
        Assert.IsNull(blank.Port);
        Assert.AreEqual(CardLanPolicy.DefaultNetworks.Count, blank.Networks.Count);
    }

    [TestMethod]
    [DataRow("CARD_SHARE_PORT", "0")]
    [DataRow("CARD_SHARE_PORT", "70000")]
    [DataRow("CARD_SHARE_PORT", "share")]
    [DataRow("CARD_SHARE_NETWORKS", "lan")]
    [DataRow("CARD_SHARE_NETWORKS", "10.0.0.0/33")]
    [DataRow("CARD_SHARE_NETWORKS", ",")]
    [DataRow("CARD_TTL", "0")]
    [DataRow("CARD_TTL", "9")]
    [DataRow("CARD_TTL", "64")]
    [DataRow("CARD_TTL", "256")]
    [DataRow("CARD_TTL", "one")]
    public void 読めない値は既定に戻さずに断る(string name, string value)
    {
        var error = Assert.Throws<ArgumentException>(() => Read((name, value)));
        Assert.Contains(name, error.Message);
    }

    [TestMethod]
    public void 断られたら理由の分かる文にする()
    {
        var refused = RemoteCard.Refused(
            "http://card:25253", 403, Encoding.UTF8.GetBytes("""{"error":"203.0.113.5 は鍵を配る範囲 (CARD_SHARE_NETWORKS) の外です"}"""), "鍵");
        Assert.StartsWith("鍵を配る拠点に断られました: ", refused);
        Assert.Contains("203.0.113.5", refused);

        // 前のバージョンの CARD_URL (普通の API のポート) のまま
        var old = RemoteCard.Refused("http://card:25252", 404, Encoding.UTF8.GetBytes("""{"ok":false,"error":"not found"}"""), "鍵");
        Assert.Contains("CARD_SHARE_PORT", old);

        var down = RemoteCard.Refused("http://card:25253", 503, Encoding.UTF8.GetBytes("""{"error":"カードリーダーが見つかりません"}"""), "カードの情報");
        Assert.AreEqual("鍵を配る拠点からカードの情報を受け取れません (503: カードリーダーが見つかりません)", down);
        Assert.AreEqual("鍵を配る拠点から鍵を受け取れません (502)", RemoteCard.Refused("http://card:25253", 502, [], "鍵"));
    }

    [TestMethod]
    public async Task ECM_の本文は上限まで読み_超えたらそこでやめる()
    {
        Assert.AreEqual(4096, (await CardWire.ReadUpTo(new MemoryStream(new byte[4096]), 4096))!.Length);
        Assert.AreEqual(0, (await CardWire.ReadUpTo(new MemoryStream(), 4096))!.Length);

        var large = new MemoryStream(new byte[100_000]);
        Assert.IsNull(await CardWire.ReadUpTo(large, 4096));
        // 上限を 1 バイト超えたところで読むのをやめている
        Assert.IsLessThanOrEqualTo(4097L, large.Position);
    }

    /// <summary>待ち受けて、繋いで、受け取った側と繋いだ側のソケットを返す</summary>
    private static async Task<(Socket Listener, Socket Accepted, Socket Client)> Pair(IPAddress address, int listenHops)
    {
        var listener = CardLan.Listen(new IPEndPoint(address, 0), listenHops);
        listener.Listen();
        var client = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
        var accepting = listener.AcceptAsync();
        await client.ConnectAsync(listener.LocalEndPoint!);
        return (listener, await accepting, client);
    }

    private static IEnumerable<IPAddress> Loopbacks() =>
        Socket.OSSupportsIPv6 ? new[] { IPAddress.Loopback, IPAddress.IPv6Loopback } : new[] { IPAddress.Loopback };

    [TestMethod]
    public async Task 受けた接続に_TTL_が効く()
    {
        foreach (var address in Loopbacks())
        {
            var (listener, accepted, client) = await Pair(address, 1);
            using (listener)
            using (accepted)
            using (client)
            {
                Assert.AreEqual(1, CardLan.Hops(listener));
                // 鍵を配る側は受けたあとにも付け直す (CardShareServer.Accepted)
                CardLan.LimitHops(accepted, 1);
                Assert.AreEqual(1, CardLan.Hops(accepted));
            }
        }
    }

    [TestMethod]
    public async Task Linux_では待ち受けの_TTL_を受けた接続が引き継ぐ()
    {
        // 付け直すので引き継がなくても問題無いが、SYN-ACK から効いていることの裏付け
        if (!OperatingSystem.IsLinux()) return;
        foreach (var address in Loopbacks())
        {
            var (listener, accepted, client) = await Pair(address, 3);
            using (listener)
            using (accepted)
            using (client)
            {
                Assert.AreEqual(3, CardLan.Hops(accepted));
            }
        }
    }

    [TestMethod]
    public async Task 鍵を受け取る接続にも_TTL_が効く()
    {
        foreach (var address in Loopbacks())
        {
            using var listener = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
            listener.Bind(new IPEndPoint(address, 0));
            listener.Listen();
            var port = ((IPEndPoint)listener.LocalEndPoint!).Port;
            var host = address.AddressFamily == AddressFamily.InterNetworkV6 ? $"[{address}]" : address.ToString();
            var accepting = listener.AcceptAsync(TestContext.CancellationToken);
            await using var stream = (NetworkStream)await CardLan.Connect(new DnsEndPoint(host, port), 1, CancellationToken.None);
            using var accepted = await accepting;
            Assert.AreEqual(1, CardLan.Hops(stream.Socket));
        }
    }

    public TestContext TestContext { get; set; }
}
