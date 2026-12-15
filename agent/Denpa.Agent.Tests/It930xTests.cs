namespace Denpa.Agent.Tests;

/*
 * IT930x のブリッジ (It930xFrame.cs・It930xBridge.cs・It930xFirmware.cs)、機種の表 (It930x.cs)、実機で試すコマンド (It930xProbe.cs)。
 * 偽の USB (It930xFakes.cs) の上で、コマンドの形と順番を ITE の SDK と照らす。期待値に添えた関数名は SDK のもの。
 */
[TestClass]
public class It930xTests
{
    private static (It930xBridge Bridge, List<int> Sleeps) Bridge(FakeIt930x usb)
    {
        var sleeps = new List<int>();
        return (new It930xBridge(usb, sleeps.Add), sleeps);
    }

    // ---------------------------------------------------------------------
    // フレーム (BrCmd_addChecksum・BrCmd_removeChecksum)
    // ---------------------------------------------------------------------

    [TestMethod]
    public void チェックサムは_2_バイトずつ上位から足して反転する()
    {
        // 0x0022 + 0x0501 = 0x0523 → 反転して 0xFADC (偶数の長さ)
        Assert.AreEqual((ushort)0xFADC, It930xFrame.Checksum([0x00, 0x22, 0x05, 0x01]));
        // 0x0023 + 0x0700 (余った 1 バイトは上位に置く) = 0x0723 → 0xF8DC (奇数の長さ)
        Assert.AreEqual((ushort)0xF8DC, It930xFrame.Checksum([0x00, 0x23, 0x07]));
        // 0xFFFF + 0xFFFF + 0x0100 = 0x200FE → 桁あふれを捨てて 0x00FE → 0xFF01
        Assert.AreEqual((ushort)0xFF01, It930xFrame.Checksum([0xFF, 0xFF, 0xFF, 0xFF, 0x01]));
    }

    [TestMethod]
    public void フレームの先頭は全体の長さから_1_を引いた値()
    {
        // QUERYINFO、シーケンス番号 5、中身 1 (IT9300_getFirmwareVersion)
        Assert.AreSequenceEqual(new byte[] { 0x06, 0x00, 0x22, 0x05, 0x01, 0xFA, 0xDC }, It930xFrame.Build(0x0022, 5, [1]), SequenceOrder.InAnyOrder);
        // BOOT、シーケンス番号 7、中身なし
        Assert.AreSequenceEqual(new byte[] { 0x05, 0x00, 0x23, 0x07, 0xF8, 0xDC }, It930xFrame.Build(0x0023, 7, []), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void _63_バイトを超えるフレームは作らない()
    {
        Assert.AreEqual(63, It930xFrame.Build(0x0029, 0, new byte[57]).Length);
        Assert.Throws<ArgumentOutOfRangeException>(() => It930xFrame.Build(0x0029, 0, new byte[58]));
    }

    private static byte[] Reply(byte status, params byte[] data)
    {
        var reply = new byte[5 + data.Length];
        reply[0] = (byte)(reply.Length - 1);
        reply[1] = 3;
        reply[2] = status;
        data.CopyTo(reply, 3);
        var checksum = FakeIt930x.Sum(reply.AsSpan(1, reply.Length - 3));
        reply[^2] = (byte)(checksum >> 8);
        reply[^1] = (byte)checksum;
        return reply;
    }

    [TestMethod]
    public void 応答の長さとチェックサムと状態を確かめる()
    {
        Assert.AreSequenceEqual(new byte[] { 0x12, 0x34 }, It930xFrame.Parse(Reply(0, 0x12, 0x34), 2, 0), SequenceOrder.InAnyOrder);
        var shortReply = Assert.Throws<It930xException>(() => It930xFrame.Parse(Reply(0, 0x12), 2, 0));
        Assert.Contains("長さ 6 バイト、期待は 7 バイト", shortReply.Message);
        var broken = Reply(0, 0x12, 0x34);
        broken[^1] ^= 0x01;
        var checksum = Assert.Throws<It930xException>(() => It930xFrame.Parse(broken, 2, 0));
        Assert.Contains("チェックサム", checksum.Message);
        var status = Assert.Throws<It930xException>(() => It930xFrame.Parse(Reply(0x05, 0x12, 0x34), 2, 0x0001));
        Assert.Contains("状態 0x05", status.Message);
        Assert.AreEqual(It930xFailure.Status, status.Failure);
        Assert.AreEqual(It930xFailure.Broken, shortReply.Failure);
    }

    /// <summary>
    /// **データの無い応答 (5 バイト) で状態が 0 でなければ、長さの違いより先に状態のエラーにする。** 失敗の文には、送ったシーケンス番号と応答の位置 1 を添える (#3522)
    /// </summary>
    [TestMethod]
    public void データの無い応答で状態が_0_でなければ状態のエラーにし_シーケンス番号を添える()
    {
        var error = Assert.Throws<It930xException>(() => It930xFrame.Parse(Reply(0xFF), 4, It930xFrame.QueryInfo, 7));
        Assert.AreEqual(It930xFailure.Status, error.Failure);
        Assert.AreEqual((byte)0xFF, error.Status);
        Assert.AreEqual(It930xFrame.QueryInfo, error.Command);
        Assert.AreEqual("IT930x がエラーを返しました (コマンド 0x0022、送ったシーケンス番号 0x07、応答の位置 1 は 0x03、状態 0xFF。データの無い応答)", error.Message);
        // 状態が 0 なら、長さの違いのまま
        var broken = Assert.Throws<It930xException>(() => It930xFrame.Parse(Reply(0), 4, It930xFrame.QueryInfo, 7));
        Assert.Contains("長さ 5 バイト、期待は 9 バイト", broken.Message);
    }

    /// <summary>**作ったばかりのブリッジも、最初のコマンドの前に EP 0x81 に残っている応答を捨てる** (前のハンドルの応答と取り違えない)</summary>
    [TestMethod]
    public void 作ったばかりのブリッジも最初のコマンドの前に残っている応答を捨てる()
    {
        var usb = new FakeIt930x { Running = 0x01020304 };
        usb.Late(Reply(0xFF));
        var (bridge, _) = Bridge(usb);
        Assert.AreEqual(0x01020304u, bridge.Version());
    }

    /// <summary>
    /// **ファームウェアを確かめる QUERYINFO は、応答が無いか壊れていれば 1 回だけ送り直す。** 2 回とも失敗したら null。遅れて届いた応答は先に捨てる
    /// </summary>
    [TestMethod]
    public void ファームウェアを確かめる_QUERYINFO_は失敗したら_1_回だけ送り直す()
    {
        var usb = new FakeIt930x { Running = 0x01020304, KeepLate = true };
        var (bridge, _) = Bridge(usb);
        usb.Silent = 1;
        Assert.AreEqual(0x01020304u, bridge.Firmware());
        usb.Log.Clear();
        usb.Silent = 2;
        usb.KeepLate = false;
        Assert.IsNull(bridge.Firmware());
        Assert.AreSequenceEqual(new[] { "QUERYINFO", "QUERYINFO" }, usb.Log, SequenceOrder.InAnyOrder);
    }

    // ---------------------------------------------------------------------
    // コマンドとレジスタ (BrCmd_readRegisters・BrCmd_writeRegisters)
    // ---------------------------------------------------------------------

    [TestMethod]
    public void シーケンス番号は_0xFF_の次は_0()
    {
        // 偽物がシーケンス番号を 0 から 1 ずつ数えて確かめる
        var usb = new FakeIt930x();
        var (bridge, _) = Bridge(usb);
        for (var i = 0; i < 300; i++) bridge.ReadRegister(0x1222);
        Assert.AreEqual(300, bridge.Commands);
    }

    [TestMethod]
    public void 長い書き込みは_51_バイトずつ_読み出しは_58_バイトずつに分ける()
    {
        var usb = new FakeIt930x();
        var (bridge, _) = Bridge(usb);
        var data = Enumerable.Range(0, 120).Select(i => (byte)i).ToArray();
        bridge.WriteRegisters(0x4994, data);
        Assert.AreSequenceEqual(new[]
        {
            $"W 4994={Convert.ToHexString(data, 0, 51)}",
            $"W 49C7={Convert.ToHexString(data, 51, 51)}",
            $"W 49FA={Convert.ToHexString(data, 102, 18)}",
        }, usb.Log, SequenceOrder.InAnyOrder);
        usb.Log.Clear();
        Assert.AreSequenceEqual(data, bridge.ReadRegisters(0x4994, 120), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { "R 4994 58", "R 49CE 58", "R 4A08 4" }, usb.Log, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void アドレスが_0xFF_までならアドレスの長さは_1()
    {
        // 偽物がアドレスの長さを確かめる (IT9300_readRegisters)
        var usb = new FakeIt930x();
        var (bridge, _) = Bridge(usb);
        usb.Registers[0x00FF] = 0xAB;
        usb.Registers[0x0100] = 0xCD;
        Assert.AreEqual((byte)0xAB, bridge.ReadRegister(0x00FF));
        Assert.AreEqual((byte)0xCD, bridge.ReadRegister(0x0100));
    }

    [TestMethod]
    public void 応答が壊れていればそのコマンドを失敗にする()
    {
        var usb = new FakeIt930x { CorruptNext = true };
        var (bridge, _) = Bridge(usb);
        Assert.Throws<It930xException>(() => bridge.ReadRegister(0x1222));
        usb.StatusNext = 0x02;
        var status = Assert.Throws<It930xException>(() => bridge.WriteRegister(0xF103, 7));
        Assert.Contains("状態 0x02", status.Message);
        // 次のコマンドは通る
        Assert.AreEqual((byte)0, bridge.ReadRegister(0x1222));
    }

    [TestMethod]
    public void 時間切れのあとに遅れて届いた応答は捨てる()
    {
        var usb = new FakeIt930x { Silent = 1, KeepLate = true, Running = 0x01020304 };
        var (bridge, _) = Bridge(usb);
        var timeout = Assert.Throws<It930xException>(() => bridge.Version());
        Assert.Contains("応答がありません", timeout.Message);
        // 遅れて届いた QUERYINFO の応答を、レジスタの読み出しの応答と取り違えない
        usb.Registers[0x1222] = 0x5A;
        Assert.AreEqual((byte)0x5A, bridge.ReadRegister(0x1222));
    }

    [TestMethod]
    public void 壊れた応答のあとも遅れて届いた応答を捨てる()
    {
        // 1 つ目の応答を壊し、その応答が遅れてもう 1 つ届いた形にする
        var usb = new FakeIt930x { CorruptNext = true };
        var (bridge, _) = Bridge(usb);
        Assert.Throws<It930xException>(() => bridge.ReadRegister(0x1222));
        usb.Late(new byte[] { 0x05, 0x00, 0x00, 0xAA, 0x00, 0x00 });
        usb.Registers[0x1222] = 0x5A;
        Assert.AreEqual((byte)0x5A, bridge.ReadRegister(0x1222));
    }

    [TestMethod]
    public void probe_の_port_に値が無ければ使い方を出す()
    {
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe", "--port"]));
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe", "--port", "--trace"]));
        Assert.AreEqual(new It930xProbe.Options("1-2", true, null), It930xProbe.Parse(["--it930x-probe", "--port", "1-2", "--trace"]));
        Assert.AreEqual(new It930xProbe.Options(null, false, null), It930xProbe.Parse(["--it930x-probe"]));
    }

    // ---------------------------------------------------------------------
    // ファームウェア (_IT9300_loadFirmware・IT9300_initialize・IT9300_reboot)
    // ---------------------------------------------------------------------

    [TestMethod]
    public void 区切りの表は_46_個で合計は同梱のファームウェアと同じ_2169_バイト()
    {
        Assert.AreEqual(46, It930xFirmware.Segments.Count);
        Assert.AreEqual(44, It930xFirmware.Segments.Count(length => length == 48));
        Assert.AreEqual(2169, It930xFirmware.Segments.Sum());
        Assert.AreEqual(2169, It930xFirmware.Code.Length);
    }

    [TestMethod]
    public void 同梱のものと違うファームウェアは使わない()
    {
        var changed = (byte[])It930xFirmware.Code.Clone();
        changed[100] ^= 0xFF;
        var sha = Assert.Throws<InvalidDataException>(() => It930xFirmware.Check(changed));
        Assert.Contains("SHA-256", sha.Message);
        // SHA-256 が合っても、長さが区切りと合わなければ使わない (受理する SHA-256 を差し替えて確かめる)
        var shorter = It930xFirmware.Code[..2000];
        var segments = Assert.Throws<InvalidDataException>(() => It930xFirmware.Check(shorter, Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(shorter))));
        Assert.Contains("区切りが合いません", segments.Message);
    }

    private static readonly string[] Prepare =
    [
        "W 4976=00", "W 4BFB=00", "W 4978=00", "W 4977=00", "W F103=07",
    ];

    [TestMethod]
    public void 動いていなければ_SCATTER_WRITE_を_46_回送って_BOOT_し_20_ms_待ってから確かめる()
    {
        var usb = new FakeIt930x();
        var (bridge, sleeps) = Bridge(usb);
        var boot = bridge.Start(It930xFirmware.Code);
        Assert.AreEqual(new It930xBoot(0, false, FakeIt930x.BootVersion), boot);
        var expected = new List<string> { "QUERYINFO" };
        expected.AddRange(Prepare);
        expected.AddRange(It930xFirmware.Segments.Select(length => $"SCATTER {length}"));
        expected.Add("BOOT");
        expected.Add("QUERYINFO");
        Assert.AreSequenceEqual(expected, usb.Log, SequenceOrder.InAnyOrder);
        // 区切りの中身は、ファームウェアを先頭から区切りどおりに並べたもの
        Assert.AreSequenceEqual(It930xFirmware.Code, usb.Loaded.ToArray(), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { 20 }, sleeps, SequenceOrder.InAnyOrder);
        Assert.AreEqual("1.4.0.0", It930xBoot.Format(boot.Version));
    }

    [TestMethod]
    public void 前のファームウェアが動いていれば_REBOOT_して_0_に戻ったのを確かめてから読み込む()
    {
        var usb = new FakeIt930x { Running = FakeIt930x.BootVersion };
        var (bridge, sleeps) = Bridge(usb);
        var boot = bridge.Start(It930xFirmware.Code);
        Assert.AreEqual(new It930xBoot(FakeIt930x.BootVersion, true, FakeIt930x.BootVersion), boot);
        Assert.AreSequenceEqual(new[] { "QUERYINFO", "REBOOT", "QUERYINFO", "W 4976=00" }, usb.Log.Take(4), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { 10, 20 }, sleeps, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void REBOOT_のあと応答が戻るまで_10_ms_ごとに待つ()
    {
        var usb = new FakeIt930x { Running = FakeIt930x.BootVersion, SilentAfterReboot = 2 };
        var (bridge, sleeps) = Bridge(usb);
        bridge.Reboot();
        Assert.AreSequenceEqual(new[] { "REBOOT", "QUERYINFO", "QUERYINFO", "QUERYINFO" }, usb.Log, SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { 10, 10, 10 }, sleeps, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void REBOOT_のあと_30_回応答しなければ失敗()
    {
        var usb = new FakeIt930x { Running = FakeIt930x.BootVersion, SilentAfterReboot = 30 };
        var (bridge, _) = Bridge(usb);
        var error = Assert.Throws<It930xException>(bridge.Reboot);
        Assert.Contains("REBOOT のあと応答しません", error.Message);
        Assert.AreEqual(30, usb.Log.Count(line => line == "QUERYINFO"));
    }

    [TestMethod]
    public void REBOOT_のあともバージョンが_0_でなければ失敗()
    {
        var usb = new FakeIt930x { Running = FakeIt930x.BootVersion, RebootKeepsRunning = true };
        var (bridge, _) = Bridge(usb);
        var error = Assert.Throws<It930xException>(() => bridge.Start(It930xFirmware.Code));
        Assert.Contains("REBOOT のあとも、ファームウェアが動いています", error.Message);
        Assert.DoesNotContain("BOOT", usb.Log);
    }

    [TestMethod]
    public void BOOT_のあとのバージョンが_0_なら失敗()
    {
        var usb = new FakeIt930x { BootFails = true };
        var (bridge, _) = Bridge(usb);
        var error = Assert.Throws<It930xException>(() => bridge.Start(It930xFirmware.Code));
        Assert.Contains("起動しませんでした", error.Message);
    }

    // ---------------------------------------------------------------------
    // 機種の表と探し方
    // ---------------------------------------------------------------------

    [TestMethod]
    public void MLT5_系の_3_機種を_USB_の_ID_で見分ける()
    {
        Assert.AreEqual("PLEX PX-MLT5U", It930x.Find(0x0511, 0x084E)?.Name);
        Assert.AreEqual("PLEX PX-MLT5PE", It930x.Find(0x0511, 0x024E)?.Name);
        Assert.AreEqual("e-Better DTV02A-5TS-P", It930x.Find(0x0511, 0x924E)?.Name);
        // PX-MLT8UT (0511:0051) は扱わない (IT930x の仕様書 1.1 の範囲の外)
        Assert.IsNull(It930x.Find(0x0511, 0x0051));
    }

    [TestMethod]
    public void sysfs_から扱う機種だけを並べる()
    {
        // sysfs は Linux だけ (インターフェースの名前の「:」は Windows のファイル名に使えない)
        if (OperatingSystem.IsWindows()) return;
        var dir = Directory.CreateTempSubdirectory("it930xsysfs");
        try
        {
            void Usb(string name, string vendor, string product)
            {
                var at = Directory.CreateDirectory(Path.Combine(dir.FullName, name)).FullName;
                File.WriteAllText(Path.Combine(at, "idVendor"), vendor + "\n");
                File.WriteAllText(Path.Combine(at, "idProduct"), product + "\n");
            }
            Usb("1-2", "0511", "084e");
            Usb("1-3", "0511", "0051");
            Usb("1-4", "0511", "924e");
            Usb("1-2:1.0", "0511", "084e");
            var found = It930x.Found(new SysfsUsbHost(dir.FullName), null);
            Assert.AreSequenceEqual(new[] { "1-2 PLEX PX-MLT5U", "1-4 e-Better DTV02A-5TS-P" }, found.Select(item => $"{item.Port} {item.Model.Name}"), SequenceOrder.InAnyOrder);
        }
        finally
        {
            dir.Delete(true);
        }
    }

    // ---------------------------------------------------------------------
    // --it930x-probe
    // ---------------------------------------------------------------------

    [TestMethod]
    public void probe_はチップと_EEPROM_の写しを読んでからファームウェアを起動する()
    {
        var usb = new FakeIt930x();
        usb.Registers[It930xProbe.ChipVersion] = 0x02;
        usb.Registers[It930xProbe.ChipVersion + 1] = 0x06;
        usb.Registers[It930xProbe.ChipVersion + 2] = 0x93;
        usb.Registers[It930xProbe.EepromValid] = 0x01;
        usb.Registers[It930xProbe.EepromCopy + 0x54] = 0x51;
        var output = new StringWriter();
        var code = It930xProbe.Execute(() => usb, () => It930xFirmware.Code, output, _ => { }, null);
        var text = output.ToString();
        Assert.AreEqual(0, code);
        Assert.Contains("chip_version 0x02、種類 0x9306", text);
        Assert.Contains("有効の印 0x01", text);
        Assert.Contains("  +50: 00000000510000000000000000000000", text);
        Assert.Contains("起動し 1.4.0.0 (0x01040000)", text);
        // EEPROM の写しは、ファームウェアを読み込む前に読む (SDK と同じ順)
        Assert.IsLessThan(usb.Log.IndexOf("SCATTER 48"), usb.Log.IndexOf("R 4994 58"));
        // 復調器とチューナーには触らない (I2C の中継のコマンドを送らない。偽物は知らないコマンドで失敗する)
        Assert.AreEqual(Prepare.Length, usb.Log.Count(line => line.StartsWith("W ", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void REBOOT_のあとの読み書きがふつうの失敗でも_つなぎ直されたものとして開き直す()
    {
        // PX-Q3PE4 は REBOOT で USB から外れ、その間の QUERYINFO は EPROTO (抜けではない IOException) になった
        var first = new FakeIt930x { Running = FakeIt930x.BootVersion, RebootGone = true, GoneAsProtocolError = true };
        var second = new FakeIt930x();
        var opened = 0;
        var output = new StringWriter();
        var code = It930xProbe.Execute(() => ++opened == 1 ? first : second, () => It930xFirmware.Code, output, _ => { }, null);
        Assert.AreEqual(0, code);
        Assert.AreEqual(2, opened);
        Assert.Contains("REBOOT のあと USB がつなぎ直されました", output.ToString());
    }

    [TestMethod]
    public void probe_は_REBOOT_で_USB_がつなぎ直されたら_1_回だけ開き直す()
    {
        var first = new FakeIt930x { Running = FakeIt930x.BootVersion, RebootGone = true };
        var second = new FakeIt930x();
        var opened = 0;
        var output = new StringWriter();
        var code = It930xProbe.Execute(() => ++opened == 1 ? first : second, () => It930xFirmware.Code, output, _ => { }, null);
        Assert.AreEqual(0, code);
        Assert.AreEqual(2, opened);
        Assert.Contains("REBOOT のあと USB がつなぎ直されました", output.ToString());
        // 終わりに REBOOT して、ファームウェアが動いていない状態に戻す
        Assert.AreSequenceEqual(new[] { "BOOT", "QUERYINFO", "REBOOT", "QUERYINFO" }, second.Log.TakeLast(4), SequenceOrder.InAnyOrder);
        Assert.AreEqual(0u, second.Running);
        Assert.Contains("USB はつなぎ直されませんでした", output.ToString());
    }

    [TestMethod]
    public void probe_は止まった理由を出して_1_で終わる()
    {
        var usb = new FakeIt930x { BootFails = true };
        var output = new StringWriter();
        var code = It930xProbe.Execute(() => usb, () => It930xFirmware.Code, output, _ => { }, null);
        Assert.AreEqual(1, code);
        Assert.Contains("止まりました: IT930x のファームウェアが起動しませんでした", output.ToString());
    }
}
