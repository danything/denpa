namespace Denpa.Agent.Tests;

/*
 * `GET /denpa/about`。返す形は conformance.test.ts が本物に当てるので、こちらは
 * **バージョンをどこから読むか**と、macOS の CCID ドライバの見分け方を見る。
 */
[TestClass]
public class AboutTests
{
    [TestMethod]
    public void 名前は_AGENT_NAME_が無ければ機械の名前()
    {
        Assert.AreEqual("書斎", About.ResolveName(" 書斎 ", "host"));
        Assert.AreEqual("host", About.ResolveName("", "host"));
        Assert.AreEqual("host", About.ResolveName(null, "host"));
    }

    [TestMethod]
    public void 中に持っているバージョンを先に使う()
    {
        Assert.AreEqual("v1.2.3", About.ResolveVersion("v1.2.3", "v9.9.9"));
    }

    [TestMethod]
    public void 中身が_dev_なら環境変数から読む()
    {
        // Linux のイメージ: main で組んだ実行ファイルに、リリースで DENPA_VERSION を足す
        Assert.AreEqual("v1.2.3", About.ResolveVersion("dev", "v1.2.3"));
        Assert.AreEqual("v1.2.3", About.ResolveVersion(null, " v1.2.3 "));
    }

    [TestMethod]
    public void どちらも無ければ_dev()
    {
        Assert.AreEqual("dev", About.ResolveVersion("dev", null));
        Assert.AreEqual("dev", About.ResolveVersion("dev", ""));
        Assert.AreEqual("dev", About.ResolveVersion(null, null));
    }

    [TestMethod]
    public void SDK_が足すコミットは落とす()
    {
        Assert.AreEqual("v1.2.3", About.ResolveVersion("v1.2.3+abc123", null));
        Assert.AreEqual("v1.2.3", About.ResolveVersion("dev+abc123", "v1.2.3"));
    }

    [TestMethod]
    public void OS_と_arch_は決まった名前で返す()
    {
        Assert.AreEqual(OperatingSystem.IsMacOS() ? "macos" : OperatingSystem.IsWindows() ? "windows" : "linux", About.Os);
        Assert.IsTrue(About.Arch is "x64" or "arm64");
        var json = About.ToJson();
        Assert.AreEqual(About.Version, json["version"]!.GetValue<string>());
        Assert.IsGreaterThan(0, json["runtime"]!.GetValue<string>().Length);
        // ccidDriver は macOS だけ
        Assert.AreEqual(!OperatingSystem.IsMacOS(), json["ccidDriver"] is null);
    }

    [TestMethod]
    public void useIFDCCID_が_1_なら従来の_ifd_ccid()
    {
        Assert.AreEqual("ifd-ccid", PcscLink.CcidDriverFrom(0, "1\n"));
    }

    [TestMethod]
    public void useIFDCCID_が_0_か無ければ_Apple_の標準のもの()
    {
        Assert.AreEqual("apple", PcscLink.CcidDriverFrom(0, "0"));
        // 鍵が無いと defaults は 1 で終わる
        Assert.AreEqual("apple", PcscLink.CcidDriverFrom(1, "The domain/default pair of (…, useIFDCCID) does not exist"));
        Assert.AreEqual("apple", PcscLink.CcidDriverFrom(-1, "timeout"));
    }
}
