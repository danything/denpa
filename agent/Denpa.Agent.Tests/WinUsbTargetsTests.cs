using System.Text.Json.Nodes;

namespace Denpa.Agent.Tests;

/*
 * `denpa-agent --usb-ids`。install.ps1 -WinUsb がこの JSON を読んで、挿さっている機材のドライバを WinUSB に替える。
 * 見ること: エージェントが USB を直に持つ機材が全部入っている / 未確認として断る機材は入らない / install.ps1 が読む形式
 */
[TestClass]
public class WinUsbTargetsTests
{
    [TestMethod]
    public void USB_を直に持つ機材が全部入っている()
    {
        var ids = WinUsbTargets.All().Select(target => (target.Vendor, target.Product)).ToList();
        Assert.Contains((Zd1j.Vendor, Zd1j.Product), ids);
        Assert.Contains((Dt295.Vendor, Dt295.Product), ids);
        foreach (var model in It930x.Family) Assert.Contains((model.Vendor, model.Product), ids);
        // PX-S1UD などの Siano の機材も、エージェントが USB を直に持つ。資料で扱いが食い違う 187f:0302 は入らない
        foreach (var model in Siano.Models) Assert.Contains((model.Vendor, model.Product), ids);
        Assert.Contains((0x3275, 0x0080), ids);
        Assert.DoesNotContain((0x187F, 0x0302), ids);
        Assert.AreEqual(ids.Count, ids.Distinct().Count());
    }

    [TestMethod]
    public void 未確認として断る機材は入らない()
    {
        var ids = WinUsbTargets.All().Select(target => (target.Vendor, target.Product)).ToList();
        foreach (var model in Dt295.Family.Where(model => model.Unconfirmed is not null))
        {
            Assert.DoesNotContain((model.Vendor, model.Product), ids);
        }
    }

    [TestMethod]
    public void JSON_は_usb_と_name_の配列()
    {
        var list = JsonNode.Parse(WinUsbTargets.ToJson())!.AsArray();
        Assert.AreEqual(WinUsbTargets.All().Count, list.Count);
        var zd1j = list.Single(entry => (string?)entry!["usb"] == "054c:04b2")!;
        Assert.AreEqual("Sony CECH-ZD1 J", (string?)zd1j["name"]);
        foreach (var entry in list)
        {
            Assert.IsTrue(System.Text.RegularExpressions.Regex.IsMatch((string)entry!["usb"]!, "^[0-9a-f]{4}:[0-9a-f]{4}$"));
        }
    }
}
