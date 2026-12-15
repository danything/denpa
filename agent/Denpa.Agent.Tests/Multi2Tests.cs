namespace Denpa.Agent.Tests;

/*
 * MULTI2 の結果を、libaribb25 で取った値と比べる。
 *
 * 比べる値は libaribb25 に同じ鍵と中身を渡して取った。**今まで録れていたものが
 * 同じように復号できること**が肝心なので、仕様書から作った値ではなくこちらと比べる。
 * 鍵と中身はでたらめ (固定の種の LCG) で、意味は無い。
 */
[TestClass]
public class Multi2Tests
{
    private const string System = "dc0465aa1fad1d5adae5ac1b1e5f1370796cfd10ff19af601d04acb41d022b46";
    private const string Cbc = "78733af2df5faeb7";
    private const string Odd = "0859d1ee3910cb48";
    private const string Even = "95b5cc892911ff06";

    private const string Data =
        "b6622edf3cf935fd4b9428ca097c44b3025e965fb3ea6dacd42d816e69afe0e6874c9c04e7d2365d2c60c9eaf479f686" +
        "a0eb9326e46212d50dcbb377156a6a3a68ba8edb7408469ef3ceb30af8d0dd68bbf85ffa24f2d2fc1887fb5c87bab438" +
        "32a59b1b3d107cf778d67fe26df81191297e9395cb12c557ce5af1d41618d719bc045b7e9965f1a29471c42aac6aa938" +
        "c475c7ad3238021f053b2c991afceb15decf68bae07cbcd61e971b9a0b9dbe9763d392fcafdfa28c";

    /// <summary>偶数の鍵で 184 バイト (1 パケットの中身まるごと) を復号した結果</summary>
    private const string EvenDecrypted =
        "3fd15add3457b22305c9060ec8e1f4074e84cf3bc847432d9c3eed2c6c615fb3232f2de1578a9ef3783d91290d8daff3" +
        "a94ece918be027661804d9a3ec3d39d6716ae39fac832025fa125aa34276b9a778d2e0e185d5e888b19c29e7bca3dc86" +
        "8cf604b60797187cc5fc2dfdc582039eab541510691e932acccefe87add8c4de9a47f0fb07335a206db30f24b1b40b43" +
        "3e7cff77af8f84b67b25e8769b6923c0bb85bb1356417c27c24ad07d45b65e55fa29d50d2390cfd1";

    private const string OddDecrypted =
        "5b45426a46c6080411612d366f2a1904a910b430bf02cf743e61cacb715dc00471b578a1b0e1862674dcaf67c5b3996f" +
        "4c39e5735e3fc83677168ef7a31ef9c6e3686a526472b53a8d72f6a11283a68a6ebf843f3c090dc1343af2924f888613" +
        "cb073b596263b1a9527d5304b48126791d5a209b1562a41a9d78a7f8642c52a3a33b6bd0c35a08a40a2a9e2afa57dab6" +
        "d4697376922eb771fb476aa830057353265277facb2bccea3b131cccdd0a04cdcfec7f383ee6a429";

    private const string EvenEncrypted =
        "a5917922e26fe7a8d1f116c2cc58eb1d5c8b5ff8b94691ea54843b00c66d8118ad98df290977b5d075b282cb8f7033fe" +
        "0416235aea0f143a2f48a04cb5ed3853c9ae82c839f452d70eaf02f37767773ec03f6a6d9a89085d8c20b80d4d08ae5d" +
        "06ff813256feedb79e5ec2a9008b8ef101e0d9025f5526660f338de6e75a7c209f13310160bb04ad27d1347e363a8907" +
        "d9b78a13df5b27a82b3f0d75802c2464dbc64ad477fc8766c7e891b55d900a57fdb2f9489fdc8c99";

    private static Multi2 Cipher()
    {
        var cipher = new Multi2(Convert.FromHexString(System), Convert.FromHexString(Cbc));
        cipher.SetKeys(Convert.FromHexString(Odd), Convert.FromHexString(Even));
        return cipher;
    }

    private static string Decrypt(bool even, int length)
    {
        var data = Convert.FromHexString(Data)[..length];
        Cipher().Decrypt(even, data);
        return Convert.ToHexString(data).ToLowerInvariant();
    }

    [TestMethod]
    public async Task 偶数の鍵で_1_パケットぶん復号できる() =>
        Assert.AreEqual(EvenDecrypted, Decrypt(even: true, 184));

    [TestMethod]
    public async Task 奇数の鍵で_1_パケットぶん復号できる() =>
        Assert.AreEqual(OddDecrypted, Decrypt(even: false, 184));

    /// <summary>
    /// 8 バイトに満たない尻尾は OFB。**尻尾の前までは CBC の結果と同じ**で、
    /// 尻尾だけが違う値になる
    /// </summary>
    [TestMethod]
    public void 半端な尻尾は_OFB_で復号する()
    {
        Assert.AreEqual(EvenDecrypted[..352] + "0d1edd8466823f", Decrypt(even: true, 183));
        Assert.AreEqual(OddDecrypted[..352] + "3f9f4389a742a6", Decrypt(even: false, 183));
    }

    /// <summary>丸ごとのブロックが 1 つも無いと、CBC の初期値を暗号化して XOR するだけ</summary>
    [TestMethod]
    public void 短い中身も復号できる()
    {
        Assert.AreEqual(EvenDecrypted[..16], Decrypt(even: true, 8));
        Assert.AreEqual("0e577d185d", Decrypt(even: true, 5));
        Assert.AreEqual("0c10a3f70e", Decrypt(even: false, 5));
    }

    [TestMethod]
    public void 暗号化する向きも同じ値になる()
    {
        var data = Convert.FromHexString(Data);
        Cipher().Encrypt(even: true, data);
        Assert.AreEqual(EvenEncrypted, Convert.ToHexString(data).ToLowerInvariant());

        var tail = Convert.FromHexString(Data)[..183];
        Cipher().Encrypt(even: true, tail);
        Assert.AreEqual(EvenEncrypted[..352] + "5e7511322ca057", Convert.ToHexString(tail).ToLowerInvariant());
    }

    /// <summary>SIMD で並べる経路と 1 つずつの経路の境目 (長さ) を跨いでも、暗号化して復号すれば戻る</summary>
    [TestMethod]
    public void どの長さでも暗号化して復号すれば戻る()
    {
        var cipher = Cipher();
        var random = new Random(7);
        for (var length = 1; length <= 600; length++)
        {
            var plain = new byte[length];
            random.NextBytes(plain);
            var data = plain.ToArray();
            cipher.Encrypt(even: length % 2 == 0, data);
            cipher.Decrypt(even: length % 2 == 0, data);
            if (!data.AsSpan().SequenceEqual(plain))
            {
                Assert.AreEqual(-1, length);
            }
        }
    }

    [TestMethod]
    public void 鍵を捨てたら入っていないことになる()
    {
        var cipher = Cipher();
        Assert.IsTrue(cipher.HasKeys);
        cipher.Clear();
        Assert.IsFalse(cipher.HasKeys);
    }
}
