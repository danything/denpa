using System.Text;

namespace Denpa.Tray.Tests;

/*
 * 通知領域のアプリが denpa の `/api/health` をどう読み、更新の前に何を確かめるか。
 * Win32 の側 (Program.cs) は CI で起こして落ちないことだけを見る (test.yml の agent-windows-install)
 */
[TestClass]
public class HealthTests
{
    [TestMethod]
    public void 新しいバージョンと録画とエンコードの本数を読む()
    {
        var health = Health.Parse("""
            {"ok":true,"version":"v2.30.0","update":{"version":"v2.31.0","url":"https://github.com/danything/denpa/releases/tag/v2.31.0"},
             "services":12,"recording":1,"encoding":2}
            """);
        Assert.AreEqual(new Health("v2.30.0", "v2.31.0", 1, 2), health);
    }

    [TestMethod]
    public void 新しいバージョンが無ければ_null()
    {
        var health = Health.Parse("""{"ok":true,"version":"v2.30.0","update":null,"services":0,"recording":0,"encoding":0}""");
        Assert.AreEqual(new Health("v2.30.0", null, 0, 0), health);
    }

    [TestMethod]
    public void 古い_denpa_の_encoding_の無い答えも読む()
    {
        var health = Health.Parse("""{"ok":true,"version":"v2.29.0","update":null,"services":0,"recording":3}""");
        Assert.AreEqual(new Health("v2.29.0", null, 3, 0), health);
    }

    [TestMethod]
    public void ok_でない答えと読めない答えは動いていないことにする()
    {
        Assert.IsNull(Health.Parse("""{"ok":false,"version":"v2.30.0"}"""));
        Assert.IsNull(Health.Parse("""{"version":"v2.30.0"}"""));
        Assert.IsNull(Health.Parse("[]"));
        Assert.IsNull(Health.Parse("<html>"));
        Assert.IsNull(Health.Parse(""));
    }

    [TestMethod]
    public void 様子の_1_行()
    {
        Assert.AreEqual("denpa が応答しません", Words.Summary(null));
        Assert.AreEqual("denpa v2.30.0", Words.Summary(new Health("v2.30.0", null, 0, 0)));
        Assert.AreEqual("denpa v2.30.0・録画中 1 本・エンコード中 2 本", Words.Summary(new Health("v2.30.0", null, 1, 2)));
        Assert.AreEqual("denpa dev・エンコード中 1 本", Words.Summary(new Health("dev", null, 0, 1)));
    }

    [TestMethod]
    public void 説明には新しいバージョンも添える()
    {
        Assert.AreEqual("denpa v2.30.0\n新しいバージョン v2.31.0 があります", Words.Tip(new Health("v2.30.0", "v2.31.0", 0, 0)));
        Assert.AreEqual("denpa が応答しません", Words.Tip(null));
        // Shell_NotifyIcon の szTip に収まる (127 文字まで)
        Assert.IsLessThan(128, Words.Tip(new Health("v12.345.678", "v12.345.679", 999, 999)).Length);
    }

    [TestMethod]
    public void 録画もエンコードもしていなければ確かめずに更新する()
    {
        Assert.IsNull(Words.AskBeforeUpdate(new Health("v2.30.0", "v2.31.0", 0, 0)));
    }

    [TestMethod]
    public void 録画中は録画の終わりを待つと言って確かめる()
    {
        var question = Words.AskBeforeUpdate(new Health("v2.30.0", "v2.31.0", 1, 0));
        Assert.AreEqual("録画中です (1 本)。録画が終わるまで待ってから入れ替えます。\n\n更新しますか", question);
    }

    [TestMethod]
    public void エンコード中はやり直しになると言って確かめる()
    {
        Assert.AreEqual("エンコード中です (1 本)。更新するとエンコードを中断し、更新のあとで最初からやり直します。\n\n更新しますか", Words.AskBeforeUpdate(new Health("v2.30.0", "v2.31.0", 0, 1)));
        var question = Words.AskBeforeUpdate(new Health("v2.30.0", "v2.31.0", 1, 2));
        Assert.AreEqual("録画中です (1 本)。録画が終わるまで待ってから入れ替えます。\n" +
            "エンコード中です (2 本)。更新するとエンコードを中断し、更新のあとで最初からやり直します。\n\n更新しますか", question);
    }

    [TestMethod]
    public void 更新は入れたときと同じ_install_ps1_をブラウザを開かずに流す()
    {
        Assert.Contains("& ([scriptblock]::Create((irm https://raw.githubusercontent.com/danything/denpa/main/install.ps1))) -NoOpen", Installer.Script);
    }

    [TestMethod]
    public void 終了は_install_ps1_の_Stop_を流す()
    {
        Assert.Contains("main/install.ps1))) -Stop\n} catch {", Installer.StopScript);
        Assert.Contains("Read-Host '終了できませんでした。Enter で閉じます'", Installer.StopScript);
    }

    [TestMethod]
    public void 起動はエージェントと本体のタスクを起こし_答えたらブラウザで開く()
    {
        var script = Starter.Script(false);
        Assert.Contains("Start-ScheduledTask -TaskName denpa-agent\n    Start-ScheduledTask -TaskName denpa\n", script);
        Assert.Contains("Start-Process \"$env:WINDIR\\explorer.exe\" http://localhost:3000; return", script);
        // エージェントだけなら、本体のタスクは無い
        Assert.DoesNotContain("-TaskName denpa\n", Starter.Script(true));
        Assert.DoesNotContain("localhost", Starter.Script(true));
    }

    [TestMethod]
    public void PowerShell_には_UTF_16LE_の_base64_で渡す()
    {
        var args = Installer.Arguments("Write-Host '更新'");
        Assert.StartsWith("-NoProfile -ExecutionPolicy Bypass -EncodedCommand ", args);
        var encoded = args.Split(' ')[^1];
        Assert.AreEqual("Write-Host '更新'", Encoding.Unicode.GetString(Convert.FromBase64String(encoded)));
    }

    [TestMethod]
    public void エージェントだけのときは応答するかを出す()
    {
        Assert.AreEqual("エージェントが応答しています", AgentWords.Summary(true));
        Assert.AreEqual("エージェントが応答しません", AgentWords.Summary(false));
    }

    [TestMethod]
    public void 登録用の_URL_は_TUNERS_FILE_を渡して_denpa_agent_の_pair_を端末のまま流す()
    {
        var script = Pairing.Script(@"C:\Program Files\denpa\bin\denpa-agent.exe", @"C:\Users\o'neil\denpa\config\tuners.json");
        // 引用符は '' に重ねる
        Assert.Contains(@"$env:TUNERS_FILE = 'C:\Users\o''neil\denpa\config\tuners.json'", script);
        // 出力を横取りすると --pair が QR を描かない
        Assert.Contains(@"Start-Process -FilePath 'C:\Program Files\denpa\bin\denpa-agent.exe' -ArgumentList '--pair' -NoNewWindow -Wait", script);
        Assert.Contains("Read-Host", script);
        // TUNERS_FILE を渡されていなければ書かない (エージェントの既定の置き場)
        Assert.DoesNotContain("TUNERS_FILE", Pairing.Script("denpa-agent.exe", ""));
    }
}
