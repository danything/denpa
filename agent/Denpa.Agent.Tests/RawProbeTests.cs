using System.Security.Cryptography;
using System.Text;

namespace Denpa.Agent.Tests;

/*
 * 元の TS の置き場が見えるかの確かめ (POST /denpa/raw/probe。RawProbe.cs)。
 *
 * - denpa が .denpa/ の下に書いたファイルの中身の SHA-256 を返す
 * - 無ければ 404 (denpa は「見えない」と読む)
 * - .denpa/ の外・置き場の外・大きなファイル・リンクは断る (録画の中身の手がかりを返さない)
 */
[TestClass]
public class RawProbeTests
{
    private static string NewRoot()
    {
        var root = Path.Combine(Path.GetTempPath(), $"denpa-probe-{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path.Combine(root, RawProbe.Dir));
        return root;
    }

    [TestMethod]
    public void 置き場の_denpa_の下のファイルの中身の_SHA256_を返す()
    {
        var root = NewRoot();
        try
        {
            File.WriteAllText(Path.Combine(root, ".denpa", "probe-1"), "0123abcd");

            var (status, body) = RawProbe.Hash(root, ".denpa/probe-1");

            Assert.AreEqual(200, status);
            Assert.AreEqual(Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("0123abcd"))), body["sha256"]!.GetValue<string>());
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public void 無ければ_404()
    {
        var root = NewRoot();
        try
        {
            var (status, body) = RawProbe.Hash(root, ".denpa/probe-2");

            Assert.AreEqual(404, status);
            Assert.Contains("RAW_DIR", body["error"]!.GetValue<string>());
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    [DataRow("in.ts")]
    [DataRow(".denpa")]
    [DataRow(".denpa/../in.ts")]
    [DataRow("../outside")]
    [DataRow("/etc/hostname")]
    [DataRow("")]
    [DataRow(null)]
    public void denpa_の下でなければ断る(string? path)
    {
        var root = NewRoot();
        try
        {
            File.WriteAllText(Path.Combine(root, "in.ts"), "録画");

            var (status, body) = RawProbe.Hash(root, path);

            Assert.AreEqual(400, status);
            Assert.IsFalse(body.ContainsKey("sha256"));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public void 大きなファイルは読まない()
    {
        var root = NewRoot();
        try
        {
            File.WriteAllBytes(Path.Combine(root, ".denpa", "big"), new byte[RawProbe.MaxBytes + 1]);

            var (status, _) = RawProbe.Hash(root, ".denpa/big");

            Assert.AreEqual(400, status);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public void リンクは辿らない()
    {
        var root = NewRoot();
        try
        {
            File.WriteAllText(Path.Combine(root, "in.ts"), "録画");
            File.CreateSymbolicLink(Path.Combine(root, ".denpa", "link"), Path.Combine(root, "in.ts"));

            var (status, body) = RawProbe.Hash(root, ".denpa/link");

            Assert.AreEqual(400, status);
            Assert.IsFalse(body.ContainsKey("sha256"));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    /// <summary>**.denpa/ の下のディレクトリがリンクでも辿らない** (リンクの先の、置き場の外のファイルの手がかりを返さない)</summary>
    [TestMethod]
    public void リンクのディレクトリは辿らない()
    {
        var root = NewRoot();
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "outside"));
            File.WriteAllText(Path.Combine(root, "outside", "probe"), "録画");
            Directory.CreateSymbolicLink(Path.Combine(root, ".denpa", "dir"), Path.Combine(root, "outside"));

            var (status, body) = RawProbe.Hash(root, ".denpa/dir/probe");

            Assert.AreEqual(400, status);
            Assert.IsFalse(body.ContainsKey("sha256"));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
