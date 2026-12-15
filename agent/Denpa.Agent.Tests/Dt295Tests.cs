namespace Denpa.Agent.Tests;

/*
 * PIX-DT295 の名前と検出 (Dt295.cs)。機材の設定・選局・カードは Dt295NativeTests.cs・Dt295NativeCardTests.cs。
 */
[TestClass]
public class Dt295Tests
{
    // ---------------------------------------------------------------------
    // 名前と検出
    // ---------------------------------------------------------------------

    [TestMethod]
    public void 設定の_device_は_dt295_とポート()
    {
        Assert.AreEqual("dt295:4-12.1", Dt295.Device("4-12.1"));
        Assert.AreEqual("4-12.1", Dt295.Parse("dt295:4-12.1"));
        Assert.IsNull(Dt295.Parse("dt295:abc"));
        Assert.IsNull(Dt295.Parse("zd1j:4-12.1"));
        Assert.IsTrue(Dt295.Is("dt295:1-2"));
        Assert.IsFalse(Dt295.Is(null));
    }

    private static void Usb(DirectoryInfo dir, string name, string vendor, string product)
    {
        var at = Directory.CreateDirectory(Path.Combine(dir.FullName, name)).FullName;
        File.WriteAllText(Path.Combine(at, "idVendor"), vendor + "\n");
        File.WriteAllText(Path.Combine(at, "idProduct"), product + "\n");
    }

    [TestMethod]
    public void sysfs_から_06b8_103b_だけを並べる()
    {
        // sysfs は Linux だけ (インターフェースの名前の「:」は Windows のファイル名に使えない)
        if (OperatingSystem.IsWindows()) return;
        var dir = Directory.CreateTempSubdirectory("dt295sysfs");
        try
        {
            Usb(dir, "1-2", "06b8", "103b");
            Usb(dir, "1-3", "054c", "04b2");
            Usb(dir, "1-2:1.0", "06b8", "103b");
            Usb(dir, "2-1.4", "06b8", "103b");
            Assert.AreSequenceEqual(new[] { "1-2", "2-1.4" }, Dt295.Ports(new SysfsUsbHost(dir.FullName), null), SequenceOrder.InAnyOrder);
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [TestMethod]
    [DataRow(0x06B8, 0x103B, "PIXELA PIX-DT295", true)]
    [DataRow(0x06B8, 0x103C, "PIXELA PIX-DT295 W", false)]
    [DataRow(0x06B8, 0x1038, "PIXELA PIX-DT420", false)]
    [DataRow(0x06B8, 0x1039, "PIXELA PIX-DT410", false)]
    [DataRow(0x04C5, 0x202F, "PIX-DTxxx (SPI モード)", false)]
    public void 公式_INF_の_ID_を見分けて_DT295_だけを使う(int vendor, int product, string name, bool supported)
    {
        var model = Dt295.Family.FirstOrDefault(item => item.Vendor == vendor && item.Product == product);
        Assert.IsNotNull(model);
        Assert.AreEqual(name, model!.Name);
        Assert.AreEqual(supported, model.Supported);
    }

    [TestMethod]
    public void 未確認の機材は_USB_に触らずに断る()
    {
        var opened = 0;
        IUsbDevice Open(Dt295Model model)
        {
            opened++;
            return new Dt295Fake();
        }
        foreach (var model in Dt295.Family.Where(model => !model.Supported))
        {
            var error = Assert.Throws<IOException>(() => Dt295.OpenUsb("3-1", _ => model, Open));
            Assert.Contains(model.Name, error.Message);
            Assert.Contains("未確認", error.Message);
        }
        Assert.Throws<IOException>(() => Dt295.OpenUsb("3-1", _ => null, Open));
        Assert.AreEqual(0, opened);
    }

    [TestMethod]
    public void sysfs_から同じドライバの機材を見分けて並べる()
    {
        if (OperatingSystem.IsWindows()) return;
        var dir = Directory.CreateTempSubdirectory("dt295family");
        try
        {
            Usb(dir, "1-1", "06b8", "103b");
            Usb(dir, "1-2", "06b8", "103c");
            Usb(dir, "1-3", "06b8", "1038");
            Usb(dir, "1-6", "06b8", "103a");
            Assert.AreEqual("PIXELA PIX-DT420", Dt295.Identify(new SysfsUsbHost(dir.FullName), "1-3")?.Name);
            Assert.IsNull(Dt295.Identify(new SysfsUsbHost(dir.FullName), "1-6"));
            List<string> warnings = [];
            Assert.AreSequenceEqual(new[] { "1-1" }, Dt295.Ports(new SysfsUsbHost(dir.FullName), warnings.Add), SequenceOrder.InAnyOrder);
            Assert.AreEqual(2, warnings.Count);
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [TestMethod]
    public void dt295_の_device_は開かずに_Dt295NativeTuner_にする()
    {
        using var tuner = TunerPool.OpenDevice("dt295:1-2", null);
        Assert.IsExactInstanceOfType<Dt295NativeTuner>(tuner);
        Assert.IsFalse(tuner.Tuned);
        Assert.Throws<IOException>(() => TunerPool.OpenDevice("dt295:bad", null));
    }

    [TestMethod]
    public void card_は_PIX_DT295_が無くても_1_行出し_どんな失敗も行にする()
    {
        var none = new StringWriter();
        Dt295.DescribeCards([], none);
        Assert.AreEqual("PIXELA PIX-DT295: 見つかりません", none.ToString().Trim());

        var output = new StringWriter();
        Dt295.DescribeCards(
        [
            new CardLinkCandidate("PIXELA PIX-DT295 9-15 Card Reader", () => throw new DllNotFoundException("IOKit を読み込めません")),
            new CardLinkCandidate("PIXELA PIX-DT295 9-16 Card Reader", () => throw new IOException("usb 9-16 を開けません")),
        ], output);
        var lines = output.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
        Assert.AreEqual(2, lines.Length);
        Assert.StartsWith("内蔵 PIXELA PIX-DT295 9-15 Card Reader: DllNotFoundException: IOKit を読み込めません (", lines[0]);
        Assert.StartsWith("内蔵 PIXELA PIX-DT295 9-16 Card Reader: usb 9-16 を開けません (", lines[1]);
    }
}
