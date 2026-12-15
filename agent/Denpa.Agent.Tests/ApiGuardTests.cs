namespace Denpa.Agent.Tests;

/*
 * API を呼ぶ側に録画を上書きさせない確認。
 *
 * - 後から復号する (/denpa/decode) ときは、もうあるファイルを上書きしない。
 *   復号できなかったら、その復号で作った書きかけを消す (やり直しが「もうあります」で断られないように)
 */
[TestClass]
public class ApiGuardTests
{
    [TestMethod]
    public void 復号の書き出し先がもうあれば上書きしない()
    {
        var root = Path.Combine(Path.GetTempPath(), $"denpa-decode-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            File.WriteAllBytes(Path.Combine(root, "in.ts"), new byte[188]);
            var kept = Path.Combine(root, "kept.ts");
            File.WriteAllText(kept, "録画");

            var result = Scramble.Decode(root, "in.ts", "kept.ts", TestContext.CancellationToken);

            Assert.IsFalse(result["ok"]!.GetValue<bool>());
            Assert.Contains("もうあります", result["error"]!.GetValue<string>());
            Assert.AreEqual("録画", File.ReadAllText(kept));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public void 復号できなければ書きかけを残さない()
    {
        var root = Path.Combine(Path.GetTempPath(), $"denpa-decode-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            // スクランブルされたままの映像のパケットだけ。PMT も ECM も無いので鍵を受け取れない
            var packets = new byte[188 * 10];
            for (var at = 0; at < packets.Length; at += 188)
            {
                packets[at] = 0x47;
                packets[at + 1] = 0x01;
                packets[at + 2] = 0x11;
                packets[at + 3] = (byte)(0x90 | (at / 188 & 0x0F));
            }
            File.WriteAllBytes(Path.Combine(root, "in.ts"), packets);

            var result = Scramble.Decode(root, "in.ts", "out.ts", TestContext.CancellationToken);

            Assert.IsFalse(result["ok"]!.GetValue<bool>());
            Assert.Contains("スクランブルのまま", result["error"]!.GetValue<string>());
            Assert.IsFalse(File.Exists(Path.Combine(root, "out.ts")));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    /// <summary>
    /// **残ったものは全部のパケットと比べる。** 先頭の数秒だけがスクランブルされたまま録れた TS (#3431) は、残りが復号できていれば
    /// 断らない。復号したパケットと比べていた頃は、先頭で少し残っただけで断り、再エンコードしても毎回失敗していた
    /// </summary>
    [TestMethod]
    public void 先頭だけ少し残っても_全部の_1_パーセント以下なら断らない()
    {
        var root = Path.Combine(Path.GetTempPath(), $"denpa-decode-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            // 先頭の 10 個はスクランブルされたまま (鍵を受け取れない)、残りの 2000 個は復号できている
            File.WriteAllBytes(Path.Combine(root, "in.ts"), Packets(10, 2000));

            var result = Scramble.Decode(root, "in.ts", "out.ts", TestContext.CancellationToken);

            Assert.IsTrue(result["ok"]!.GetValue<bool>());
            Assert.AreEqual(188L * 2010, new FileInfo(Path.Combine(root, "out.ts")).Length);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    /// <summary>denpa がリクエストを切ったら、読むのをやめて書きかけを消す (やり直した復号と同じファイルを取り合わない)</summary>
    [TestMethod]
    public void リクエストが切れたら書きかけを残さない()
    {
        var root = Path.Combine(Path.GetTempPath(), $"denpa-decode-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            File.WriteAllBytes(Path.Combine(root, "in.ts"), Packets(0, 2000));

            var result = Scramble.Decode(root, "in.ts", "out.ts", new CancellationToken(canceled: true));

            Assert.IsFalse(result["ok"]!.GetValue<bool>());
            Assert.IsFalse(File.Exists(Path.Combine(root, "out.ts")));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    /// <summary>映像の PID 0x0111 のパケット。先頭の <paramref name="scrambled"/> 個はスクランブルの印を立て、続く <paramref name="clear"/> 個は立てない</summary>
    private static byte[] Packets(int scrambled, int clear)
    {
        var packets = new byte[188 * (scrambled + clear)];
        for (var index = 0; index < scrambled + clear; index++)
        {
            var at = index * 188;
            packets[at] = 0x47;
            packets[at + 1] = 0x01;
            packets[at + 2] = 0x11;
            packets[at + 3] = (byte)((index < scrambled ? 0x90 : 0x10) | (index & 0x0F));
        }
        return packets;
    }

    public TestContext TestContext { get; set; }
}
