using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json.Nodes;

namespace Denpa.Agent.Tests;

/*
 * denpa と組む (AgentTls.cs)。言葉 (指紋・proof) は denpa 側の TS と同じ値にならないと組めないので、
 * 決まった値で押さえる (openssl dgst -sha256 -hmac で出した値)。
 * TLS を張って当てるのは agent/conformance.test.ts
 */
[TestClass]
public class AgentTlsTests
{
    private static readonly string A = new('a', 64);
    private static readonly string D = new('d', 64);

    private static string Fresh() => Directory.CreateTempSubdirectory("denpa-tls-").FullName;

    [TestMethod]
    public void 指紋は_DER_の_SHA256_を小文字の_16_進で()
    {
        Assert.AreEqual("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", AgentTls.FingerprintOf(Encoding.UTF8.GetBytes("hello")));
    }

    [TestMethod]
    public void proof_は役ごとに_HMAC_を_base64url_で()
    {
        Assert.AreEqual("z6PeESb_y_HVNx-B8hOdDACN033EGYtjnwWMZtIUKqQ", AgentTls.Proof("token-for-test", "client", A, D));
        Assert.AreEqual("-fURODg1aztS2s1UNSJlvtKUoC-LYhgLeScEBWtY-mk", AgentTls.Proof("token-for-test", "agent", A, D));
    }

    [TestMethod]
    public void 合言葉は_32_バイトを_base64url_で_43_字()
    {
        var token = AgentTls.NewToken();
        Assert.AreEqual(43, token.Length);
        Assert.IsTrue(token.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'));
    }

    [TestMethod]
    public void 合言葉は環境変数があればそれでファイルを作らない()
    {
        var file = Path.Combine(Fresh(), "pair-token");
        Assert.AreEqual("given", AgentTls.ResolveToken(" given ", file));
        Assert.IsFalse(File.Exists(file));
    }

    [TestMethod]
    public void 合言葉は無ければファイルに作って次からはそれを使う()
    {
        var file = Path.Combine(Fresh(), "pair-token");
        var made = AgentTls.ResolveToken("", file);
        Assert.AreEqual(made, File.ReadAllText(file).Trim());
        Assert.AreEqual(made, AgentTls.ResolveToken(null, file));
        if (!OperatingSystem.IsWindows())
        {
            Assert.AreEqual(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
        }
    }

    [TestMethod]
    public void 組んだ相手は重ねずに足して読み直せる()
    {
        var file = Path.Combine(Fresh(), "clients");
        var clients = new PairedClients(file);
        Assert.IsTrue(clients.Add(D));
        Assert.IsFalse(clients.Add(D));
        Assert.IsTrue(clients.Add(A));
        Assert.AreSequenceEqual([A, D], File.ReadAllLines(file), SequenceOrder.InAnyOrder);

        var again = new PairedClients(file);
        Assert.AreEqual(2, again.Count);
        Assert.IsTrue(again.Contains(D));
        Assert.IsFalse(File.Exists($"{file}.writing"));
    }

    [TestMethod]
    public void 組んだ相手をファイルに書けなければ_足しも消しもしない()
    {
        var file = Path.Combine(Fresh(), "clients");
        var clients = new PairedClients(file);
        clients.Add(D);
        // 書きかけの名前にディレクトリを置き、書けなくする
        Directory.CreateDirectory($"{file}.writing");
        void Fails(Action change)
        {
            try
            {
                change();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                return;
            }
            Assert.Fail("書けないのに成功した");
        }
        Fails(() => clients.Add(A));
        Assert.IsFalse(clients.Contains(A));
        Fails(() => clients.Remove(D));
        Assert.IsTrue(clients.Contains(D));

        Directory.Delete($"{file}.writing");
        Assert.IsTrue(clients.Add(A));
        Assert.AreEqual(2, new PairedClients(file).Count);
    }

    [TestMethod]
    public void 鍵と証明書は一度作ったら作り直さない()
    {
        var dir = Fresh();
        var first = AgentTls.Load(dir, "t");
        Assert.IsTrue(first.Certificate.HasPrivateKey);
        Assert.AreEqual("CN=denpa-agent", first.Certificate.Subject);
        Assert.AreEqual(AgentTls.FingerprintOf(X509Certificate2.CreateFromPem(File.ReadAllText(Path.Combine(dir, "agent.crt"))).RawData), first.Fingerprint);
        var eku = first.Certificate.Extensions.OfType<X509EnhancedKeyUsageExtension>().Single();
        Assert.AreEqual("1.3.6.1.5.5.7.3.1", eku.EnhancedKeyUsages[0].Value);
        Assert.IsTrue(first.Certificate.NotAfter > DateTime.Now.AddYears(99));
        Assert.IsTrue(first.Certificate.NotBefore < DateTime.Now.AddHours(-12));

        var second = AgentTls.Load(dir, "t");
        Assert.AreEqual(first.Fingerprint, second.Fingerprint);
    }

    [TestMethod]
    public void 組んだ相手だけ通し組んでいなければ組む_API_だけ受ける()
    {
        var tls = AgentTls.Load(Fresh(), "t");
        tls.Clients.Add(D);

        Assert.AreEqual(AgentTls.Gate.Pass, tls.Decide(D, "GET", "/denpa/tuners"));
        Assert.AreEqual(AgentTls.Gate.Refuse, tls.Decide(A, "GET", "/denpa/tuners"));
        Assert.AreEqual(AgentTls.Gate.Refuse, tls.Decide(null, "GET", "/denpa/tuners"));
        Assert.AreEqual(AgentTls.Gate.Pair, tls.Decide(A, "POST", "/denpa/pair"));
        // 自分の証明書で来た相手 (--status) も通す
        Assert.AreEqual(AgentTls.Gate.Pass, tls.Decide(tls.Fingerprint, "GET", "/denpa/tuners"));
        // 組んだ相手からでも組む API に回す (組み直し)
        Assert.AreEqual(AgentTls.Gate.Pair, tls.Decide(D, "POST", "/denpa/pair"));
        Assert.AreEqual(AgentTls.Gate.Refuse, tls.Decide(A, "GET", "/denpa/pair"));
    }

    [TestMethod]
    public void 止める_API_は自分の証明書だけで組んだ_denpa_には許さない()
    {
        var tls = AgentTls.Load(Fresh(), "t");
        tls.Clients.Add(D);

        Assert.IsTrue(tls.IsSelf(tls.Fingerprint));
        // 組んだ denpa は普通の API を通るが、止める API は 403 にする (Program.cs の POST /denpa/stop)
        Assert.AreEqual(AgentTls.Gate.Pass, tls.Decide(D, "POST", AgentTls.StopPath));
        Assert.IsFalse(tls.IsSelf(D));
        Assert.IsFalse(tls.IsSelf(A));
        Assert.IsFalse(tls.IsSelf(null));
    }

    [TestMethod]
    public void 合言葉から作った_proof_なら組めてこちらの_proof_を返す()
    {
        var tls = AgentTls.Load(Fresh(), "token-for-test");
        var proof = AgentTls.Proof("token-for-test", "client", tls.Fingerprint, D);

        var result = tls.Pair(D, new JsonObject { ["client"] = D, ["proof"] = proof });

        Assert.AreEqual(200, result.Status);
        Assert.AreEqual(AgentTls.Proof("token-for-test", "agent", tls.Fingerprint, D), result.Proof);
        Assert.IsTrue(tls.Clients.Contains(D));
        Assert.AreEqual(D + "\n", File.ReadAllText(Path.Combine(tls.Dir, "clients")));
    }

    [TestMethod]
    public void 組めないときは理由を付けて断り足さない()
    {
        var tls = AgentTls.Load(Fresh(), "token-for-test");
        var proof = AgentTls.Proof("token-for-test", "client", tls.Fingerprint, D);

        // 名乗りが接続の証明書と違う
        var other = tls.Pair(A, new JsonObject { ["client"] = D, ["proof"] = proof });
        Assert.AreEqual(new AgentTls.PairResult(403, AgentTls.WrongClient, null), other);
        // 合言葉が違う
        var wrong = tls.Pair(D, new JsonObject { ["client"] = D, ["proof"] = AgentTls.Proof("other", "client", tls.Fingerprint, D) });
        Assert.AreEqual(new AgentTls.PairResult(403, AgentTls.WrongProof, null), wrong);
        // こちらの proof を出しても組めない (役が違う)
        var reflected = tls.Pair(D, new JsonObject { ["client"] = D, ["proof"] = AgentTls.Proof("token-for-test", "agent", tls.Fingerprint, D) });
        Assert.AreEqual(403, reflected.Status);
        // 本文が足りない
        Assert.AreEqual(400, tls.Pair(D, new JsonObject { ["client"] = D }).Status);
        Assert.AreEqual(400, tls.Pair(D, null).Status);

        Assert.AreEqual(0, tls.Clients.Count);
    }


    [TestMethod]
    public void 組んだ_denpa_が呼べば登録を消し_ほかの登録は残す()
    {
        var tls = AgentTls.Load(Fresh(), "t");
        tls.Clients.Add(D);
        tls.Clients.Add(A);

        // 組んだ相手からの DELETE は普通の API と同じく通す (組んでいなければ 403)
        Assert.AreEqual(AgentTls.Gate.Pass, tls.Decide(D, "DELETE", "/denpa/pair"));
        Assert.AreEqual(AgentTls.Gate.Refuse, tls.Decide("ff", "DELETE", "/denpa/pair"));

        Assert.IsTrue(tls.Unpair(D));
        Assert.IsFalse(tls.Clients.Contains(D));
        Assert.AreEqual(A + "\n", File.ReadAllText(Path.Combine(tls.Dir, "clients")));
        // 2 度目と名乗りの無い相手は何もしない
        Assert.IsFalse(tls.Unpair(D));
        Assert.IsFalse(tls.Unpair(null));
        Assert.AreEqual(1, tls.Clients.Count);
    }

    /*
     * 組む API は組む前の相手からも受けるので、本文は要る大きさ (130 バイトほど) に余裕を足したところで切る。
     * 越えた本文は上限の 1 バイト先までしか読まない
     */
    [TestMethod]
    public async Task 組む_API_の本文は上限までしか読まない()
    {
        var proof = AgentTls.Proof("token-for-test", "client", A, D);
        var real = Encoding.UTF8.GetBytes(new JsonObject { ["client"] = D, ["proof"] = proof }.ToJsonString());
        var (body, tooLarge) = await AgentTls.ReadPairBody(new MemoryStream(real), real.Length);
        Assert.IsFalse(tooLarge);
        Assert.AreEqual(proof, body?["proof"]?.GetValue<string>());

        // ちょうど上限なら読む (JSON の後ろの空白で埋める)
        var padded = new byte[AgentTls.PairBodyLimit];
        Array.Fill(padded, (byte)' ');
        real.CopyTo(padded, 0);
        Assert.IsFalse((await AgentTls.ReadPairBody(new MemoryStream(padded), null)).TooLarge);

        // Content-Length の無い (chunked の) 大きな本文は、上限の 1 バイト先で読むのをやめる
        var huge = new MemoryStream(new byte[30 * 1024 * 1024]);
        Assert.IsTrue((await AgentTls.ReadPairBody(huge, null)).TooLarge);
        Assert.AreEqual(AgentTls.PairBodyLimit + 1, huge.Position);

        // Content-Length が上限を越えていれば読まない
        var declared = new MemoryStream(new byte[2048]);
        Assert.IsTrue((await AgentTls.ReadPairBody(declared, 2048)).TooLarge);
        Assert.AreEqual(0, declared.Position);

        // JSON でなければ本文なし (Pair が 400 で断る)
        var broken = await AgentTls.ReadPairBody(new MemoryStream("{"u8.ToArray()), 1);
        Assert.IsNull(broken.Body);
        Assert.IsFalse(broken.TooLarge);
    }
}
