namespace Denpa.Agent.Tests;

/*
 * PIX-DT295 (dt295:) の設定・選局の順序を、偽の機材 (Dt295Fake) で確かめる。順序と値は仕様書 (dt295-resident/spec.md) の節のもの。
 * 実機のレジスタの読み値は偽物が作ったものなので、受信の確認などの分岐の結果は「偽物がそう返した」というだけ。
 */
[TestClass]
public class Dt295NativeTests
{
    private static Dt295Fake Rig(int records = 40)
    {
        var fake = new Dt295Fake();
        var ring = new List<byte>();
        for (var i = 0; i < records; i++)
        {
            var record = new byte[192];
            record[0] = 0x47;
            record[1] = 0x01;
            record[3] = (byte)(0x10 | (i & 0xF));
            for (var j = 4; j < 188; j++) record[j] = (byte)(i + j);
            ring.AddRange(record);
        }
        fake.PutRing(0, ring.ToArray());
        fake.WpOnStart = (uint)ring.Count;
        return fake;
    }

    /// <summary>偽の機材を、エージェントの dt295: と同じ経路 (Dt295NativeDevice・Dt295NativeTuner) で 30 ms だけ受ける</summary>
    private static (int Code, string Output, string Log) Run(Dt295Fake fake, string channel, Action? powerCycle = null)
    {
        var port = $"test-{Guid.NewGuid():N}";
        var options = new Dt295NativeProbe.Options(port, channel, ChannelTable.Parse(channel)!, TimeSpan.FromMilliseconds(30), false);
        var output = new StringWriter();
        var log = new StringWriter();
        var code = Dt295NativeProbe.Execute(() => Dt295NativeDevice.Acquire(port, () => fake, powerCycle, _ => { }, 2000),
            () => Dt295NativeDevice.CloseIfIdle(port), options, output, log);
        return (code, output.ToString(), log.ToString());
    }

    private static int Index(IReadOnlyList<string> lines, string line, int from = 0)
    {
        var at = -1;
        for (var i = from; i < lines.Count && at < 0; i++) if (lines[i] == line) at = i;
        return at;
    }

    [TestMethod]
    public void 地上波は_設定_選局_受信の確認_取り込み_受信_後始末の順で進み_TS_が連続して届く()
    {
        var fake = Rig();
        var (code, output, log) = Run(fake, "T25");
        Assert.DoesNotContain("止めました", log);
        Assert.AreEqual(0, code);
        Assert.Contains("受信の確認: 受かった", output);

        // I2C の順: T 復調の初期値 (仕様書 7.1.1) → T チューナーの初期化 (7.1.2) → S 復調 (7.1.3) → S チューナー (7.1.4) → 締め (7.1.5) → 選局 (7.2.2)
        var i2c = fake.I2cLog;
        Assert.AreEqual("10 W 0100", i2c[0]);
        var firstS = Index(i2c, "11 W 0190");
        var closing = Index(i2c, "10 W 4700");
        var tuneHigh = Index(i2c, "10 W FEC01188");      // T25 = 545143 kHz → N = 34889 = 0x8849。上位 0x88 は初期化の 0x76 と違う
        Assert.IsGreaterThan(20, firstS);
        Assert.IsGreaterThan(firstS, closing);
        Assert.IsGreaterThan(closing, tuneHigh);
        Assert.AreEqual("10 W FEC01049", i2c[tuneHigh - 1]);
        // 受信中は 7.2.4 のとおり 0x96、0x80 (2 バイト) を読む
        Assert.IsTrue(i2c.Skip(tuneHigh).Any(line => line == "10 R 2"));

        // レジスタの順: チップの設定 (6 章) → USB のレジスタ (8.4) → I2C の準備 (6.4) → 取り込みの設定 (8.1.3) → 端点 (8.3.1) → 取り込み開始 → 停止 → hook を戻す
        var stores = fake.Stores;
        int At(uint address, uint? value = null, int from = 0) => stores.FindIndex(from, s => s.Address == address && (value is null || s.Value == value));
        var chip = At(0xF10118);
        var usb = At(0xFDBC04);
        var prepare = At(0xFD8FF8);
        var capture = At(0x1902020);
        var start = At(0x1902010, 0x02000000);
        var stop = At(0x1902010, 0x04000000);
        var unhook = stores.FindLastIndex(s => s.Address == Dt295NativePrograms.Hook);
        Assert.IsGreaterThanOrEqualTo(0, chip);
        Assert.IsGreaterThan(chip, usb);
        Assert.IsGreaterThan(usb, prepare);
        Assert.IsGreaterThan(At(0xFD8FE4), capture);
        Assert.IsGreaterThan(capture, start);
        Assert.IsGreaterThan(start, stop);
        Assert.IsGreaterThan(stop, unhook);
        // hook は Dt295NativePrograms のものを書いてから、最後に元に戻す
        var hookWrites = stores.Where(s => s.Address == Dt295NativePrograms.Hook).ToList();
        Assert.AreEqual(0xC46D02B0u, hookWrites[^1].Value);
        Assert.AreEqual(0xC46D02B0u, fake.Get(Dt295NativePrograms.Hook, 4));
        // チップの設定は元に戻る
        Assert.AreEqual(0u, fake.Get(0xF001F0, 4));
        Assert.AreEqual(0x01000000u, fake.Get(0x1600004, 4));
        // USB コアのレジスタに書くのは、I2C の準備の 4 つ (0xFD8010 |= 0x10、0xFD8014 &= ~0x10、0xFD80B0 |= 1、0xFD80C0 = 0) だけ。
        // 0xFD808C・0xFD8300 台と補助 CPU の端点 (0xFDBD10〜0xFDBD3F) には書かない
        Assert.AreSequenceEqual(new[] { 0xFD8010u, 0xFD8014u, 0xFD80B0u, 0xFD80C0u }, stores.Where(s => s.Address is (>= 0xFD8000 and <= 0xFD80FF) or (>= 0xFD8300 and <= 0xFD83FF) or (>= 0xFDBD10 and <= 0xFDBD3F))
            .Select(s => s.Address).Distinct(), SequenceOrder.InAnyOrder);
        // INITIALIZE のあとに 0xF10018 = 0x0002 (上半分。実機の常駐イメージの観測)。I2C の準備より前
        var enable = stores.FindIndex(s => s.Address == 0xF10018 && s.Value == 0x00020000);
        Assert.IsGreaterThan(stores.FindIndex(s => s.Address == 0xF10014), enable);
        Assert.IsLessThan(stores.FindIndex(s => s.Address == 0xFD8010), enable);
        // 窓は既定に戻る
        Assert.AreEqual(0x00F00000u, fake.Get(0xEA3D8, 4));
        Assert.AreEqual(0x00F00000u, fake.Get(0xE9EBC, 4));
        // 地上波側は待機させる (仕様書 9 章)
        Assert.AreSequenceEqual(new[] { "10 W 2500", "10 W 234D", "10 W 0390", "10 W FEC01200", "10 W FEC00B00" }, i2c[^5..]);

        // TS: 連続性の飛びが無く、同期バイトが全部合っている
        Assert.Contains("continuity_counter の飛び: 0 回", output);
        Assert.Contains("(100.00%)", output);
        Assert.Contains("最初の TS:", output);
        // 受信中の C/N の生の値 (地上波は 0x8B から 3 バイト) と、TC90522 系の式で直した dB
        Assert.Contains("信号 (", output);
        Assert.Contains("地上波 0x8B", output);
        Assert.DoesNotContain("来なかった", output);
    }

    [TestMethod]
    public void 衛星は_T_側を待機させてから周波数と_VCO_帯を書き_TSID_を選んで受信を確認する()
    {
        var fake = Rig();
        var (code, output, log) = Run(fake, "BS15:16400");
        Assert.DoesNotContain("止めました", log);
        Assert.AreEqual(0, code);
        Assert.Contains("受信の確認: 受かった", output);
        // 受信中の C/N の生の値 (衛星は 0xBC から 2 バイト) と、TC90522 系の式で直した dB
        Assert.Contains("衛星 0xBC", output);
        Assert.Contains("TC90522 系の式で", output);
        var i2c = fake.I2cLog;
        // BS15 の IF = 1318000 kHz → M = 1318 → N = M。reg 00〜04 = 0A 4C 00 00 00、reg 09 = 8C (仕様書 7.3.3)
        var frequency = Index(i2c, "11 W FEC0000A4C000000");
        Assert.IsGreaterThan(0, frequency);
        Assert.AreEqual(frequency + 1, Index(i2c, "11 W FEC0098C", frequency));
        // 選局の始め: T 側を待機させる (7.3.2 の t=1)
        var rest = Index(i2c, "10 W 2500", Index(i2c, "10 W 4700"));
        Assert.IsGreaterThan(0, rest);
        Assert.IsLessThan(frequency, rest);
        // TS の出し元を衛星にする: T 復調の 0E=77、0F=77
        Assert.IsGreaterThan(frequency, Index(i2c, "10 W 0E77", frequency));
        Assert.IsGreaterThan(frequency, Index(i2c, "10 W 0F77", frequency));
        // TSID を S 復調 0x8F〜0x90 に書く (7.3.4 の段 2)。16400 = 0x4010
        Assert.IsGreaterThan(frequency, Index(i2c, "11 W 8F4010", frequency));
    }

    [TestMethod]
    public void TSID_が_TMCC_の表に無い衛星の選局は失敗にして_後始末をする()
    {
        var fake = Rig();
        var (code, _, log) = Run(fake, "BS15:16625");
        Assert.AreEqual(1, code);
        Assert.Contains("TSID 16625", log);
        // 失敗しても hook を元に戻す
        Assert.AreEqual(0xC46D02B0u, fake.Get(Dt295NativePrograms.Hook, 4));
        Assert.AreEqual(0x00F00000u, fake.Get(0xEA3D8, 4));
    }

    [TestMethod]
    public void 常駐イメージの_hook_が入った機材には何も書かずに断る()
    {
        var fake = Rig();
        // 仕様書 3.2 の常駐イメージの hook
        byte[] resident = [0x9B, 0xEC, 0x14, 0xF4, 0x97, 0x0C, 0x9F, 0xA0];
        for (var i = 0; i < 8; i++) fake.Bytes[Dt295NativePrograms.Hook + (uint)i] = resident[i];
        var (code, _, log) = Run(fake, "T25");
        Assert.AreEqual(1, code);
        Assert.Contains("挿し直して", log);
        // 窓を既定にする書き込み以外、機材のメモリは書き換えない
        Assert.IsTrue(fake.Stores.All(s => s.Address is 0xEA3D8 or 0xE9EBC));
    }

    [TestMethod]
    public void 起動直後でない機材は断る()
    {
        var fake = Rig();
        fake.Put(0xF02008, 4, 0x00010000);    // 0x82008 は窓の既定で 0xF02008 (仕様書 3.1)
        var (code, _, log) = Run(fake, "T25");
        Assert.AreEqual(1, code);
        Assert.Contains("起動直後", log);
    }

    [TestMethod]
    public void 地上波の周波数レジスタと衛星の_VCO_帯は仕様書の表のとおり()
    {
        // 7.2.3
        Assert.AreEqual(0x1BC9, Dt295NativeFrontend.TerrestrialDivider(111143));
        Assert.AreEqual(0x2949, Dt295NativeFrontend.TerrestrialDivider(165143));
        Assert.AreEqual(0x3FC9, Dt295NativeFrontend.TerrestrialDivider(255143));
        Assert.AreEqual(0x7649, Dt295NativeFrontend.TerrestrialDivider(473143));
        Assert.AreEqual(0x8B49, Dt295NativeFrontend.TerrestrialDivider(557143));
        Assert.AreEqual(0xB0C9, Dt295NativeFrontend.TerrestrialDivider(707143));
        // 7.3.3 のエミュレータで確かめた例
        foreach (var (khz, registers, band) in new (uint, string, byte)[]
        {
            (950000, "0ED8000080", 0x3C), (1049480, "1064000080", 0x58), (1101000, "089A000000", 0x54),
            (1613000, "0C9A000000", 0xC4), (2150000, "10CC000000", 0xE0),
        })
        {
            var (actual, actualBand) = Dt295NativeFrontend.SatelliteDivider(khz);
            Assert.AreEqual(registers, Convert.ToHexString(actual));
            Assert.AreEqual(band, actualBand);
        }
    }

    [TestMethod]
    public void TMCC_の階層ごとのセグメント数から実在する階層を出す()
    {
        // A = 13 セグメントだけ (B・C は 0xF = なし): B4 >> 3 = 13、B5 の上位 = 0xF の下位、B6 >> 6、B7 >> 1 = 0xF
        byte[] only = [0, 0, 13 << 3, 0x03, 0xC0, 0x1E, 0, 0];
        Assert.AreEqual(0x80, Dt295NativeFrontend.PresentLayers(only));
        // 合計が 13 でなければ無効
        byte[] wrong = [0, 0, 12 << 3, 0x03, 0xC0, 0x1E, 0, 0];
        Assert.AreEqual(0, Dt295NativeFrontend.PresentLayers(wrong));
        // A = 1、B = 12、C = なし
        byte[] two = [0, 0, 1 << 3, 0x03, 0x00, 0x1E, 0, 0];
        Assert.AreEqual(0xC0, Dt295NativeFrontend.PresentLayers(two));
    }

    [TestMethod]
    public void I2C_は_ACK_が来ないアドレスを失敗にして_バスを止める()
    {
        var fake = new Dt295Fake();
        var link = new Dt295NativeLink(fake);
        var i2c = new Dt295NativeI2c(link);
        Assert.Throws<Dt295NativeException>(() => i2c.Transfer(0x20, [0x00], 0));
        // 失敗のあとも続けて使える
        i2c.Transfer(0x10, [0x01, 0x23], 0);
        Assert.AreEqual((byte)0x23, fake.Terrestrial.Regs[0x01]);
        i2c.Transfer(0x10, [0x01], 0);
        Assert.AreEqual((byte)0x23, i2c.Transfer(0x10, [], 1)[0]);
        Assert.AreEqual(4L, i2c.Transfers);
    }

    [TestMethod]
    public void I2C_はアドレスのバイトが終わらなければ_STOP_を出して失敗にする()
    {
        var fake = new Dt295Fake { I2cStuck = true };
        var i2c = new Dt295NativeI2c(new Dt295NativeLink(fake));
        Assert.Throws<Dt295NativeException>(() => i2c.Transfer(0x10, [0x01, 0x23], 0));
        // 開始 (bit4) を立てたままにしない。最後に制御へ書くのは STOP (開始・再スタート・ACK・待つ側の印を落とした値)
        Assert.AreEqual(0u, fake.Stores.Last(s => s.Address == Dt295NativeI2c.Control).Value & 0x39);
        // 失敗のあとも続けて使える
        fake.I2cStuck = false;
        i2c.Transfer(0x10, [0x01, 0x23], 0);
        Assert.AreEqual((byte)0x23, fake.Terrestrial.Regs[0x01]);
    }

    [TestMethod]
    public void USB_コアの割り込み_クロックのレジスタは許可しないと書けない()
    {
        var fake = new Dt295Fake();
        var link = new Dt295NativeLink(fake);
        Assert.Throws<Dt295NativeException>(() => link.Write32(0xFD8010, 0x08080000));
        Assert.Throws<Dt295NativeException>(() => link.MaskWrite(0xFD8300, 1, 1));
        // 範囲の書き込みも同じ。書けない語が途中にあれば、前の語も書かない
        Assert.Throws<Dt295NativeException>(() => link.WriteBytes(0xFD7FFC, new byte[8]));
        Assert.Throws<Dt295NativeException>(() => link.WriteBytes(0xFEA000, new byte[4]));
        Assert.AreEqual(0, fake.Stores.Count);
        link.AllowedCoreWrites.Add(0xFD8010);
        link.Write32(0xFD8010, 0x10);
        Assert.AreEqual(0x10u, fake.Get(0xFD8010, 4));
    }

    [TestMethod]
    public void I2C_の準備はクロックと割り込みを足して書き_書いた値で読めれば_Alive()
    {
        var fake = new Dt295Fake();
        fake.Put(0xFD8010, 4, 4);
        fake.Put(0xFD80C0, 4, 3);
        var link = new Dt295NativeLink(fake);
        // 許可が無ければ書けない (ガード)
        Assert.Throws<Dt295NativeException>(() => new Dt295NativeI2c(link).Prepare());
        foreach (var register in Dt295NativeI2c.ClockRegisters) link.AllowedCoreWrites.Add(register);
        var bus = new Dt295NativeI2c(link);
        bus.Prepare();
        Assert.AreSequenceEqual(new[] { (0xFD8010u, 0x14u), (0xFD8014u, 0u), (0xFD80B0u, 1u), (0xFD80C0u, 0u) }, fake.Stores.Where(s => s.Address is 0xFD8010 or 0xFD8014 or 0xFD80B0 or 0xFD80C0).Select(s => (s.Address, s.Value)));
        Assert.IsTrue(bus.Alive);
    }

    [TestMethod]
    public void f10080_から_f10098_の_7_語は_INITIALIZE_の前に_32_ビットで_0x00010000_を書き_読まずに_終わりに_0_に戻す()
    {
        var fake = Rig();
        var (code, _, _) = Run(fake, "T25");
        Assert.AreEqual(0, code);
        uint[] words = [0xF10080, 0xF10084, 0xF10088, 0xF1008C, 0xF10090, 0xF10094, 0xF10098];
        foreach (var address in words)
        {
            var values = fake.Stores.Where(s => s.Address == address).Select(s => s.Value).ToList();
            Assert.AreSequenceEqual(new[] { 0x00010000u, 0u }, values);
        }
        // 0xF10080〜0xF100FF は一度も読まない (書く前の値も、書いたあとの読み戻しも)
        Assert.AreEqual(0, fake.ReadsF10080);
        // 0xF10118 (INITIALIZE の最初の書き込み) より前
        Assert.IsLessThan(fake.Stores.FindIndex(s => s.Address == 0xF10118), fake.Stores.FindIndex(s => s.Address == 0xF10098 && s.Value == 0x00010000));
    }

    [TestMethod]
    public void f10114_のビット_21_は_I2C_の準備の直前に足して書き_読み戻しを記録に出し_終わりに戻す()
    {
        var fake = Rig();
        fake.Put(0xF10114, 4, 0x80000000);
        var (code, _, _) = Run(fake, "T25");
        Assert.AreEqual(0, code);
        Assert.AreSequenceEqual(new[] { 0x80200000u, 0x80000000u }, fake.Stores.Where(s => s.Address == 0xF10114).Select(s => s.Value));
        // I2C の準備 (0xFD8FF8 の書き込み) より前
        Assert.IsLessThan(fake.Stores.FindIndex(s => s.Address == 0xFD8FF8), fake.Stores.FindIndex(s => s.Address == 0xF10114));
    }

    [TestMethod]
    public void 取り込みの開始と停止は_0x1902010_に_0x02000000_と_0x04000000_を書き_0x1900020_を_0x22000200_にして終わりに戻す()
    {
        var fake = Rig();
        fake.Put(0x1900020, 4, 0x02000200);
        var (code, _, _) = Run(fake, "T25");
        Assert.AreEqual(0, code);
        var starts = fake.Stores.Where(s => s.Address == 0x1902010).Select(s => s.Value).ToList();
        Assert.AreSequenceEqual(new[] { 0x02000000u, 0x04000000u }, starts);
        Assert.AreSequenceEqual(new[] { 0x22000200u, 0x02000200u }, fake.Stores.Where(s => s.Address == 0x1900020).Select(s => s.Value));
    }

    [TestMethod]
    public void f1001c_は_INITIALIZE_で_0x50800000_を落とし_F10018_と一緒に_0x00020000_を立て_終わりに戻す()
    {
        var fake = Rig();
        fake.Put(0xF1001C, 4, 0x7FFD0000);
        var (code, _, _) = Run(fake, "T25");
        Assert.AreEqual(0, code);
        Assert.AreSequenceEqual(new[] { 0x2F7D0000u, 0x2F7F0000u, 0x7FFD0000u }, fake.Stores.Where(s => s.Address == 0xF1001C).Select(s => s.Value));
        // 0xF1001C の 2 回目は 0xF10018 と同じ段階 (0xF10018 = 0x00020000 の書き込みのあと)
        var stores = fake.Stores;
        Assert.IsGreaterThan(stores.FindIndex(s => s.Address == 0xF10018 && s.Value == 0x00020000), stores.FindIndex(s => s.Address == 0xF1001C && s.Value == 0x2F7F0000));
    }

    [TestMethod]
    public void I2C_の準備は_0xFD8014_の_bit4_だけを落とし_0x08080000_を足さない()
    {
        var fake = new Dt295Fake();
        fake.Put(0xFD8014, 4, 0x0F3F001B);
        var link = new Dt295NativeLink(fake);
        foreach (var register in Dt295NativeI2c.ClockRegisters) link.AllowedCoreWrites.Add(register);
        var bus = new Dt295NativeI2c(link);
        bus.Prepare();
        Assert.AreSequenceEqual(new[] { 0x0F3F000Bu }, fake.Stores.Where(s => s.Address == 0xFD8014).Select(s => s.Value), SequenceOrder.InAnyOrder);
        // 戻すと元の値 (bit4 が立った値) に戻る
        bus.RestorePrepared();
        Assert.AreEqual(0x0F3F001Bu, fake.Get(0xFD8014, 4));
    }

    [TestMethod]
    public void I2C_のレジスタが書いた値で読めなければ_Alive_にならない()
    {
        var fake = new Dt295Fake { I2cDead = true };
        var link = new Dt295NativeLink(fake);
        foreach (var register in Dt295NativeI2c.ClockRegisters) link.AllowedCoreWrites.Add(register);
        var bus = new Dt295NativeI2c(link);
        bus.Prepare();
        Assert.IsFalse(bus.Alive);
    }

    [TestMethod]
    public void 窓を通すアクセスは_バンクを動かして読み書きし_戻すと既定に戻る()
    {
        var fake = new Dt295Fake();
        fake.Put(0x1900404, 4, 0xABCD0123);
        var link = new Dt295NativeLink(fake);
        Assert.AreEqual(0xABCD0123u, link.Read32(0x1900404));
        // 読む側の窓だけ動く
        Assert.AreEqual(0x01900000u, fake.Get(0xE9EBC, 4));
        Assert.AreEqual(0x00F00000u, fake.Get(0xEA3D8, 4));
        link.Write32(0x1900408, 5);
        Assert.AreEqual(5u, fake.Get(0x1900408, 4));
        link.Write16(0x1901002, 0x0607);
        Assert.AreEqual(0x00000607u, fake.Get(0x1901000, 4));
        link.RestoreWindows();
        Assert.AreEqual(0x00F00000u, fake.Get(0xE9EBC, 4));
        Assert.AreEqual(0x00F00000u, fake.Get(0xEA3D8, 4));
    }

    [TestMethod]
    public void 閉じたあとの機材は起動直後の状態に戻り_続けて開き直せる()
    {
        var fake = Rig();
        var first = Run(fake, "T25");
        Assert.AreEqual(0, first.Code);
        // 後始末で hook は元のまま、状態も 0 (実機の再実行と同じ)
        Assert.AreEqual(0xC46D02B0u, fake.Get(Dt295NativePrograms.Hook, 4));
        // 続けて開き直せる (電源の入れ直しなし)。取り込みのリングは偽物が使い切ったので、TS は流さず、開いて閉じるだけ
        var port = $"test-{Guid.NewGuid():N}";
        var again = Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000);
        Assert.IsFalse(again.Faulted);
        again.Release();
        Dt295NativeDevice.CloseIfIdle(port);
        Assert.AreEqual(0xC46D02B0u, fake.Get(Dt295NativePrograms.Hook, 4));
    }

    [TestMethod]
    public void 前の実行の_hook_が残った機材は_Linux_ではポートの電源を入れ直してから開き_ほかの_OS_では挿し直しを求めて断る()
    {
        var fake = Rig();
        // 前の実行が途中で止まった状態: 機材に置いた body と hook が残っている
        fake.PlaceBody(hook: true);

        var refused = Run(fake, "T25");
        Assert.AreEqual(1, refused.Code);
        Assert.Contains("挿し直してください", refused.Log);
        Assert.IsTrue(fake.Stores.All(s => s.Address is 0xEA3D8 or 0xE9EBC));

        var cycled = 0;
        var accepted = Run(fake, "T25", () =>
        {
            cycled++;
            for (var i = 0; i < 8; i++) fake.Bytes[Dt295NativePrograms.Hook + (uint)i] = Dt295NativePrograms.OriginalHook[i];
        });
        Assert.AreEqual(1, cycled);
        Assert.AreEqual(0, accepted.Code);
    }

    [TestMethod]
    public void 主_CPU_から動かした_I2C_が読めない機材は_何も続けずに設定を戻して断る()
    {
        var fake = Rig();
        fake.I2cDead = true;
        fake.Put(0xFD8010, 4, 4);
        var (code, _, log) = Run(fake, "T25");
        Assert.AreEqual(1, code);
        Assert.Contains("I2C のレジスタが書いた値で読めません", log);
        // 書いた設定は戻る
        Assert.AreEqual(4u, fake.Get(0xFD8010, 4));
        Assert.AreEqual(0xC46D02B0u, fake.Get(Dt295NativePrograms.Hook, 4));
    }

    [TestMethod]
    public void 復調の初期値は番号が続くレジスタを_1_転送にまとめ_値と順は表のとおり()
    {
        var fake = Rig();
        Run(fake, "T25");
        var i2c = fake.I2cLog;
        // T 復調 (7.1.1): 0x1C〜0x1F、0x25〜0x26、0x3B〜0x3C、0x73〜0x77 は続く番号
        Assert.Contains("10 W 1C20566A9A", i2c);
        Assert.Contains("10 W 250000", i2c);
        Assert.Contains("10 W 3B213F", i2c);
        Assert.Contains("10 W 734511020001", i2c);
        Assert.DoesNotContain("10 W 7445", i2c);
        // S 復調 (7.1.3): 0x03〜0x04、0x07〜0x08、0x10〜0x11、0x1C〜0x1F
        Assert.Contains("11 W 030002", i2c);
        Assert.Contains("11 W 073311", i2c);
        Assert.Contains("11 W 10B000", i2c);
        Assert.Contains("11 W 1C59AA2019", i2c);
    }

    [TestMethod]
    public void S_側の初期化は_T_チューナーの_100_ms_の待ちの間に入る()
    {
        var fake = Rig();
        Run(fake, "T25");
        var i2c = fake.I2cLog;
        var afterWait = Index(i2c, "10 W FEC00301");          // T チューナーの 03=01。ここから 100 ms の待ち
        var firstS = Index(i2c, "11 W 0190");                  // S 復調の最初の書き込み
        var lastS = Index(i2c, "11 W FEC011C0A7");             // S チューナーの最後の書き込み
        var resumed = Index(i2c, "10 W FEC00D", afterWait);    // 待ちのあとの T チューナーの 0x0D のリード・モディファイ・ライト
        Assert.IsGreaterThan(0, afterWait);
        Assert.IsGreaterThan(afterWait, firstS);
        Assert.IsGreaterThan(firstS, lastS);
        Assert.IsTrue(resumed == -1 || resumed > lastS);
    }

    [TestMethod]
    public void 時間の内訳は設定_各待ち_選局_ロック待ち_取り込み_最初の_TS_を制御転送と_I2C_の数つきで出す()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var timeline = new Dt295Timeline();
        var options = new Dt295NativeProbe.Options(port, "T25", ChannelTable.Parse("T25")!, TimeSpan.FromMilliseconds(30), false);
        var output = new StringWriter();
        var code = Dt295NativeProbe.Execute(() => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000, timeline),
            () => Dt295NativeDevice.CloseIfIdle(port), options, output, new StringWriter(), timeline);
        Assert.AreEqual(0, code);
        var text = output.ToString();
        Assert.Contains("時間の内訳", text);
        // チップの設定の段、I2C の段、各待ち (理由つき)、選局、受信の確認の周回、取り込み、最初の TS
        foreach (var expected in new[]
        {
            "手順 1〜3", "手順 10〜12", "T 復調の初期値", "T チューナーの初期化", "S 復調の初期値", "待ち 100 ms (この間に別の処理) (仕様書 7.1.2", "待ち 4 ms (仕様書 7.1.3",
            "t=23 周波数の設定", "t=146 復調の仕上げ", "受信の確認 (地上波)", "取り込みの設定", "取り込みの開始", "最初の TS を待つ", "固定の待ち:",
        })
        {
            Assert.Contains(expected, text);
        }
        Assert.DoesNotContain("仕様書 7.2.2。t=46", text);
        // カードは選局と並べて準備し、開き始めてからの時間を出す (偽の機材にカードは無いので、済んでいない)
        Assert.Contains("カード: 準備完了まで", text);
        // 受信の確認は周回と待ちの合計を補足に出す
        Assert.Contains("周、周の間の待ち", text);
        // 待ちの合計は 7.1 の 130 ms のみ (7.2.2 の固定の待ち 140 ms は省いた)
        var waits = text.Split('\n').First(line => line.StartsWith("固定の待ち:", StringComparison.Ordinal));
        Assert.Contains("合計", waits);
        // 受信の平均は、最初の読み出しから最後の読み出しまでの秒数で割る (読み出しが 1 回だけなら求められないと出す)
        Assert.Contains("受信の平均:", text);
    }

    [TestMethod]
    public async Task 止めたあとに残った読み取りはスレッドから例外を出さずに終わり_Output_を取り直すと例外になる()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000), () => Dt295NativeDevice.CloseIfIdle(port));
        var tuning = ChannelTable.Parse("T25")!;
        tuner.Tune(tuning);
        // 本番の読み出し (TunerPool.Read) と同じく、Output は 1 回だけ取って DeviceStream として読み続ける
        var ring = (DeviceStream)tuner.Output;
        var reader = Task.Run(() =>
        {
            var buffer = new byte[188 * 64];
            try
            {
                while (ring.Read(buffer, 0, buffer.Length, () => false) > 0)
                {
                }
            }
            catch (Exception error) when (error is IOException or ObjectDisposedException)
            {
                // TunerPool.Read も catch して記録するだけ
            }
        }, TestContext.CancellationToken);

        tuner.Dispose();

        Assert.AreSame(reader, await Task.WhenAny(reader, Task.Delay(TimeSpan.FromSeconds(10), TestContext.CancellationToken)));
        await reader;
        Assert.Throws<InvalidOperationException>(() => _ = tuner.Output);
    }

    [TestMethod]
    public void カードが読み書きしている間だけ_TS_の要求を小さくする()
    {
        var fake = Rig();
        var link = new Dt295NativeLink(fake);
        Assert.IsFalse(link.CardBusy);
        link.EnterCard();
        Assert.IsTrue(link.CardBusy);
        link.LeaveCard();
        Assert.IsFalse(link.CardBusy);
        var (small, large) = (Dt295NativeStream.CardKickPackets, Dt295NativeStream.KickPackets);
        Assert.IsTrue(small < large);

        // カードの送受信の間だけ立ち、終わったら戻る
        var atr = Convert.FromHexString("3BF01200FF9181B17C451F0399");
        fake.CardAtr = atr;
        fake.CardResponder = block => (block[1] & 0xC0) == 0xC0 ? T1Protocol.Block((byte)(block[1] | 0x20), block[3..^1]) : T1Protocol.Block(0x00, [0x90, 0x00]);
        using var card = new Dt295NativeCard("DT295 カード", () => link, delay: _ => { });
        card.Reset();
        Assert.IsFalse(link.CardBusy);
        card.Transmit([0x90, 0x32, 0x00, 0x00, 0x00]);
        Assert.IsFalse(link.CardBusy);
    }

    [TestMethod]
    public void 制御転送が通らなくなった機材は_設定を戻そうとしても書き込めないまま閉じ_次に取るときは開き直す()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var device = Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000);
        fake.Wedged = true;
        Assert.Throws<IOException>(() => device.Link.Read32(0xFD8010));
        Assert.IsTrue(device.Faulted);
        var stores = fake.Stores.Count;
        device.Release();
        // 閉じるときは設定を戻そうとするが (時間切れ 2 回で止める)、機材には 1 つも書けていない
        Assert.AreEqual(stores, fake.Stores.Count);
        // ポートの電源を入れ直した (新しい機材と同じ起動直後の状態に戻った)
        var again = Dt295NativeDevice.Acquire(port, () => Rig(), null, _ => { }, 2000);
        Assert.AreNotSame(device, again);
        again.Release();
        Dt295NativeDevice.CloseIfIdle(port);
    }

    [TestMethod]
    public void スリープからの復帰で機材が初期化されていたら_次の選局で機材を開き直して_1_回で選局が通る()
    {
        var fake = Rig();
        var current = fake;
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => current, null, _ => { }, 2000), () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            tuner.Tune(ChannelTable.Parse("T25")!);
            var first = tuner.Device!;

            // 開いていたハンドルの先の機材が初期化された。開き直すと新しいハンドル (偽物では取り込みのリングを詰め直したもの) になる
            fake.Reboot();
            current = Rig();
            tuner.Tune(ChannelTable.Parse("T26")!);

            Assert.IsTrue(first.Faulted);
            Assert.AreNotSame(first, tuner.Device);
            Assert.IsFalse(tuner.Device!.Faulted);
            // 新しいハンドルの機材に、プログラムを置き直している
            Assert.AreNotEqual(0xC46D02B0u, current.Get(Dt295NativePrograms.Hook, 4));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 開いたままの機材の_USB_がつながり直していたら_開き直してその選局で受ける()
    {
        var before = Rig();
        var after = Rig();
        var opened = new Queue<Dt295Fake>([before, after]);
        var port = $"test-{Guid.NewGuid():N}";
        Dt295NativeDevice Acquire() => Dt295NativeDevice.Acquire(port, opened.Dequeue, null, _ => { }, 2000);
        var tuner = new Dt295NativeTuner("test", Acquire, () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            // 誰も使っていない間 (PC のスリープなど) に USB がつながり直した
            var first = Acquire();
            first.Release();
            before.Gone = true;

            tuner.Tune(ChannelTable.Parse("T25")!);

            Assert.IsTrue(first.Faulted);
            Assert.AreSame(after, tuner.Device!.Usb);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 同じ種別の選局し直しは先頭の手順を省き_衛星へ替わるときは先に_T_側を待機させる()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var device = Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000);
        List<string> Tune(Action action)
        {
            var from = fake.I2cLog.Count;
            action();
            return fake.I2cLog.Skip(from).ToList();
        }
        var terrestrial = (Action)(() => device.Frontend.TuneTerrestrial(545143));
        var satellite = (Action)(() => device.Frontend.TuneSatellite(1318000));

        // 開いたあとの最初の地上波: 0B=01 (チューナーを動かす) が先頭に入る
        var first = Tune(terrestrial);
        Assert.Contains("10 W FEC00B01", first);
        // 続けて地上波: 0B=01 は前に地上波を選んでいるので入らない。12=01 は入る
        var again = Tune(terrestrial);
        Assert.DoesNotContain("10 W FEC00B01", again);
        Assert.Contains("10 W FEC01201", again);
        Assert.IsLessThan(first.Count, again.Count);

        // 衛星へ: 先に T 側を待機させ (復調 25=00・23=4D・03=90)、TS の出し元を衛星にする (T 復調 0E=77・0F=77)
        var toSatellite = Tune(satellite);
        Assert.Contains("10 W 2500", toSatellite);
        Assert.Contains("10 W 0E77", toSatellite);
        // 続けて衛星: T 側はもう待機しているので待機させる表は入らない
        var satelliteAgain = Tune(satellite);
        Assert.DoesNotContain("10 W 2500", satelliteAgain);
        Assert.Contains("10 W 0E77", satelliteAgain);
        // 衛星から地上波へ戻るときの順 (先に S 側を待機させる) は、地上波の選局の I2C を全部照らすテストで確かめる

        device.Release();
        Dt295NativeDevice.CloseIfIdle(port);
    }

    [TestMethod]
    public void 衛星の受信の確認は_C5_の_bit1_が立たなければ_TSID_が合っていても受かったとしない()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var device = Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000);
        device.Frontend.TuneSatellite(1318000);

        fake.Satellite.Regs[0xC5] = 0;
        Assert.IsFalse(device.Frontend.WaitSatelliteLock(TimeSpan.FromMilliseconds(50), 0x4010));
        fake.Satellite.Regs[0xC5] = 0x02;
        Assert.IsTrue(device.Frontend.WaitSatelliteLock(TimeSpan.FromSeconds(5), 0x4010));

        device.Release();
        Dt295NativeDevice.CloseIfIdle(port);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public void ロックの試験は_くり返した回数と成功の割合と時間を出し_全部成功なら_0_を返す(bool reopen)
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var options = new Dt295NativeProbe.Options(port, "T25", ChannelTable.Parse("T25")!, TimeSpan.FromSeconds(1), false, LockTest: 3, Reopen: reopen);
        var output = new StringWriter();

        var code = Dt295NativeProbe.LockTest(options, timeline => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000, timeline),
            () => Dt295NativeDevice.CloseIfIdle(port), () => Dt295NativeDevice.CloseIfIdle(port), output);

        var text = output.ToString();
        Assert.AreEqual(0, code);
        Assert.Contains($"機材を開き直す: {(reopen ? "はい" : "いいえ")}", text);
        Assert.Contains("結果: 成功 3/3 (100.0%)", text);
        Assert.Contains("受信の確認 最小", text);
    }

    [TestMethod]
    public void 復調のレジスタの経過は_ロックの印が立つまでと立ってからの標本を読み_書き込みをしない()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var options = new Dt295NativeProbe.Options(port, "T25", ChannelTable.Parse("T25")!, TimeSpan.FromSeconds(1), false, DemodTrace: true);
        var output = new StringWriter();
        var storesBefore = 0;

        var code = Dt295NativeProbe.DemodTrace(options, timeline =>
        {
            var device = Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000, timeline);
            storesBefore = fake.Stores.Count;
            return device;
        }, () => Dt295NativeDevice.CloseIfIdle(port), output);

        var text = output.ToString();
        Assert.AreEqual(0, code);
        Assert.Contains("T 復調のレジスタの経過: T25", text);
        Assert.Contains("ロックの印 (0x81 の bit4)", text);
        // 選局のあと標本を読むだけで、USB のレジスタには書かない
        Assert.IsFalse(fake.Stores.Skip(storesBefore).Any(s => s.Address is >= 0xFD8000 and <= 0xFD80FF));
    }

    [TestMethod]
    public void 復調のレジスタの経過は_機材を開けなければ_理由を出して_1_を返す()
    {
        var options = new Dt295NativeProbe.Options("test", "T25", ChannelTable.Parse("T25")!, TimeSpan.FromSeconds(1), false, DemodTrace: true);
        var output = new StringWriter();
        var closed = false;

        var code = Dt295NativeProbe.DemodTrace(options, _ => throw new IOException("ほかのソフトが使っています"), () => closed = true, output);

        Assert.AreEqual(1, code);
        Assert.Contains("ほかのソフトが使っています", output.ToString());
        Assert.IsTrue(closed);
    }

    [TestMethod]
    public void 同じチャンネルをもう一度選局すると_受信が続いていれば周波数を書き直さず_取り込みは始め直して_TS_が届く()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000), () => Dt295NativeDevice.CloseIfIdle(port));
        var t25 = ChannelTable.Parse("T25")!;
        var t26 = ChannelTable.Parse("T26")!;
        int Writes() => fake.I2cLog.Count(line => line.StartsWith("10 W FEC011"));
        try
        {
            tuner.Tune(t25);
            var first = Writes();
            Assert.IsGreaterThan(0, first);
            var starts = fake.Stores.Count(s => s.Address == 0x1902010 && s.Value == 0x02000000);

            tuner.Tune(t25);
            Assert.AreEqual(first, Writes());
            Assert.AreEqual(starts + 1, fake.Stores.Count(s => s.Address == 0x1902010 && s.Value == 0x02000000));
            var ring = (DeviceStream)tuner.Output;
            var buffer = new byte[188 * 8];
            var got = 0;
            var giveUp = System.Diagnostics.Stopwatch.StartNew();
            while (got < buffer.Length)
            {
                var n = ring.Read(buffer, got, buffer.Length - got, () => giveUp.Elapsed > TimeSpan.FromSeconds(10));
                if (n <= 0) break;
                got += n;
            }
            Assert.AreEqual(buffer.Length, got);
            Assert.AreEqual((byte)0x47, buffer[0]);

            // 別のチャンネルでは周波数を書く
            tuner.Tune(t26);
            Assert.IsGreaterThan(first, Writes());

            // 別の手段で復調の周波数が替わっていたら (診断の離れる選局など)、同じチャンネルでも選局し直す
            tuner.Tune(t25);
            var settled = Writes();
            tuner.Device!.Frontend.TuneTerrestrial((uint)((t26.Frequency + 500UL) / 1000));
            var away = Writes();
            Assert.IsGreaterThan(settled, away);
            tuner.Tune(t25);
            Assert.IsGreaterThan(away, Writes());
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 受信の確認が通っても_TS_が来なければ_次は同じチャンネルでも周波数から選局し直す()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000), () => Dt295NativeDevice.CloseIfIdle(port));
        var t25 = ChannelTable.Parse("T25")!;
        int Writes() => fake.I2cLog.Count(line => line.StartsWith("10 W FEC011"));
        try
        {
            // 取り込みを始めても、書き込み位置が進まない
            var end = fake.WpOnStart;
            fake.WpOnStart = 0;
            tuner.FirstTsTimeout = TimeSpan.FromMilliseconds(200);
            var error = Assert.Throws<IOException>(() => tuner.Tune(t25));
            Assert.Contains("TS が来ません", error.Message);
            var first = Writes();

            fake.WpOnStart = end;
            tuner.FirstTsTimeout = Dt295NativeTuner.FirstTs;
            tuner.Tune(t25);
            Assert.IsGreaterThan(first, Writes());
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 最初の_TS_の前に取り込みが失敗したら_上限まで待たずに理由を返す()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000), () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            // 取り込みを始めると、書き込み位置がリングの長さ以上になる
            fake.WpOnStart = Dt295NativePrograms.RingLength;
            tuner.FirstTsTimeout = TimeSpan.FromSeconds(60);
            var started = System.Diagnostics.Stopwatch.StartNew();
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T25")!));
            Assert.Contains("取り込みの異常", error.Message);
            Assert.IsLessThan(TimeSpan.FromSeconds(30), started.Elapsed);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 同期が続く範囲をまとめて渡し_端数は次に持ち越し_同期のずれは捨てる()
    {
        byte[] Packets(int count, byte tag) => Enumerable.Range(0, count).SelectMany(i => new byte[188].Select((_, at) => at == 0 ? (byte)0x47 : tag)).ToArray();
        var framer = new NativeTsFramer();
        var runs = new List<byte[]>();
        // 3 パケットと 100 バイトの端数。まとめて 1 つ
        var data = Packets(3, 1).Concat(new byte[100].Select((_, at) => at == 0 ? (byte)0x47 : (byte)2)).ToArray();
        framer.PushRuns(data, run => runs.Add(run.ToArray()));
        Assert.AreEqual(1, runs.Count);
        Assert.AreEqual(188 * 3, runs[0].Length);
        // 続きで端数が 1 パケットになり、そのあとの 3 パケットはまとめて 1 つ
        framer.PushRuns(new byte[88].Select(_ => (byte)2).Concat(Packets(3, 3)).ToArray(), run => runs.Add(run.ToArray()));
        Assert.AreEqual(3, runs.Count);
        Assert.AreEqual(188, runs[1].Length);
        Assert.AreEqual((byte)0x47, runs[1][0]);
        Assert.AreEqual((byte)2, runs[1][187]);
        Assert.AreEqual(188 * 3, runs[2].Length);
        // 同期のずれは 1 バイトずつ捨て、そのあとの範囲を 1 つで渡す
        runs.Clear();
        framer.PushRuns(new byte[] { 0, 0, 0 }.Concat(Packets(2, 4)).ToArray(), run => runs.Add(run.ToArray()));
        Assert.AreEqual(1, runs.Count);
        Assert.AreEqual(188 * 2, runs[0].Length);
        Assert.AreEqual(3L, framer.Discarded);
        // 端数に足しても 1 パケットにならなければ、足したぶんも持ち越す
        runs.Clear();
        var split = Packets(1, 5);
        framer.PushRuns(split[..100], run => runs.Add(run.ToArray()));
        framer.PushRuns(split[100..150], run => runs.Add(run.ToArray()));
        Assert.AreEqual(0, runs.Count);
        framer.PushRuns(split[150..].Concat(Packets(1, 6)).ToArray(), run => runs.Add(run.ToArray()));
        Assert.AreSequenceEqual(new[] { 188, 188 }, runs.Select(run => run.Length));
        Assert.AreEqual((byte)5, runs[0][187]);
    }

    [TestMethod]
    public void 地上波の選局は固定の待ちを置かずに_仕様書_7_2_2_の_I2C_を表の順にすべて書き_衛星のあとは先に_S_側を待機させる()
    {
        var fake = Rig();
        var port = $"test-{Guid.NewGuid():N}";
        var waits = new List<int>();
        var device = Dt295NativeDevice.Acquire(port, () => fake, null, waits.Add, 2000);
        // 仕様書 7.2.2 の表の順 (T25 = 545143 kHz → N = 0x8849。f ≦ 699999 なので 31=81・7C=1F)。
        // リード・モディファイ・ライトは、チューナーが「FEC0FB <reg>」→「FEC1」→ 1 バイト読み → 書き、復調が「<reg>」→ 1 バイト読み → 書き。
        // リード・モディファイ・ライトで書く値は、偽の機材が返した値に仕様書のマスクを当てたもの
        string[] Terrestrial(int demod0E) =>
        [
            "10 W FEC00B01",                                                // t=1 0B=01 (前に地上波を選んでいないときだけ)
            "10 W FEC01201",                                                // t=2 12=01
            "10 W 0300", "10 W 1DAA", "10 W 1EAA", "10 W 1FAA", "10 W 2500", "10 W 234D",  // t=22 T 復調
            "10 W FEC0FB0D", "10 W FEC1", "10 R 1", "10 W FEC00D00",        // t=22 0D: 旧 & 0xFE
            "10 W FEC00F20",                                                // t=22 0F=20
            "10 W FEC01049", "10 W FEC01188", "10 W FEC00001", "10 W FEC03181", "10 W FEC00000", "10 W FEC07C1F", "10 W FEC01200",  // t=23
            "10 W FEC0FB6E", "10 W FEC1", "10 R 1", "10 W FEC06E81",        // t=23 6E: 旧 | 0x80
            "10 W FEC0FB14", "10 W FEC1", "10 R 1", "10 W FEC01413",        // t=24 14: 旧 & 0xDF
            "10 W FEC01201",                                                // t=25 12=01
            "10 W FEC0FB6E", "10 W FEC1", "10 R 1", "10 W FEC06E01",        // t=45 6E: 旧 & 0x7F
            "10 W 0E", "10 R 1", $"10 W 0E{demod0E:X2}",                    // t=45 0E: (旧 & 0x70) | 0x01
            "10 W 0F10", "10 W 4F05", "10 W 0140",                          // t=45
            "10 W 234C",                                                    // t=46
            "10 W 1D02", "10 W 1E2A", "10 W 1F8A",                          // t=146
        ];
        // 衛星を選んでいたあとに先に流す、S 側を待機させる表 (仕様書 7.2.2。推定)
        string[] restSatellite =
        [
            "11 W 1CAA", "11 W 1F2A", "11 W 1E28", "11 W 0A00", "11 W 0301", "11 W 1701",
            "11 W FEC02AB9", "11 W FEC02970", "11 W FEC0283E", "11 W FEC02A19", "11 W FEC01C00", "11 W FEC011C0A7",
        ];
        List<string> Tune(Action action)
        {
            waits.Clear();
            var from = fake.I2cLog.Count;
            action();
            return fake.I2cLog.Skip(from).ToList();
        }
        try
        {
            // 開いたあとの最初の地上波。0E は初期化のあとの値 (偽物は 0x00) から 0x01 になる
            var first = Tune(() => device.Frontend.TuneTerrestrial(545143));
            Assert.IsEmpty(waits);
            Assert.AreSequenceEqual(Terrestrial(0x01), first);

            // 衛星から地上波へ戻る。0E は衛星の選局で 0x77 になっているので (0x77 & 0x70) | 0x01 = 0x71
            Tune(() => device.Frontend.TuneSatellite(1318000));
            var back = Tune(() => device.Frontend.TuneTerrestrial(545143));
            Assert.IsEmpty(waits);
            Assert.AreSequenceEqual([.. restSatellite, .. Terrestrial(0x71)], back);
        }
        finally
        {
            device.Release();
            Dt295NativeDevice.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 取り込みを始めてから_600ms_は_CardProgram_有効時だけ_TS_の要求を小さくし_その後はカードの使用中だけ小さくする()
    {
        var init = Dt295NativeStream.InitialKickPackets;
        var card = Dt295NativeStream.CardKickPackets;
        var normal = Dt295NativeStream.KickPackets;
        var window = Dt295NativeStream.InitialKickWindow;

        Assert.IsTrue(init < card && card < normal);
        Assert.AreEqual(init, Dt295NativeStream.SelectKickPackets(cardBusy: false, cardProgram: true, TimeSpan.Zero));
        Assert.AreEqual(init, Dt295NativeStream.SelectKickPackets(cardBusy: true, cardProgram: true, window - TimeSpan.FromMilliseconds(1)));
        Assert.AreEqual(card, Dt295NativeStream.SelectKickPackets(cardBusy: true, cardProgram: true, window));
        Assert.AreEqual(card, Dt295NativeStream.SelectKickPackets(cardBusy: true, cardProgram: true, TimeSpan.FromSeconds(1)));
        Assert.AreEqual(normal, Dt295NativeStream.SelectKickPackets(cardBusy: false, cardProgram: true, window));
        Assert.AreEqual(normal, Dt295NativeStream.SelectKickPackets(cardBusy: false, cardProgram: true, TimeSpan.FromSeconds(1)));

        Assert.AreEqual(normal, Dt295NativeStream.SelectKickPackets(cardBusy: false, cardProgram: false, TimeSpan.Zero));
        Assert.AreEqual(card, Dt295NativeStream.SelectKickPackets(cardBusy: true, cardProgram: false, window - TimeSpan.FromMilliseconds(1)));
    }

    /// <summary>取り込みのリングの 1 レコード (192 バイト。先頭の 188 バイトが TS パケット)。PID の下位を <paramref name="pidLow"/> にする</summary>
    private static byte[] TeiRecord(int index, byte pidLow, bool tei)
    {
        var record = new byte[192];
        record[0] = 0x47;
        record[1] = (byte)((tei ? 0x80 : 0x00) | 0x01);
        record[2] = pidLow;
        record[3] = (byte)(0x10 | (index & 0xF));
        return record;
    }

    /// <summary><paramref name="count"/> 個のレコード。<paramref name="allTei"/> でなければ、偶数番目だけ TEI=1 にする</summary>
    private static List<byte> TeiRecords(int count, byte pidLow, bool allTei = false)
    {
        var records = new List<byte>();
        for (var i = 0; i < count; i++) records.AddRange(TeiRecord(i, pidLow, tei: allTei || (i & 1) == 0));
        return records;
    }

    private static byte[] ReadTsPacket(DeviceStream ring)
    {
        var buf = new byte[188];
        var got = 0;
        var deadline = System.Diagnostics.Stopwatch.StartNew();
        while (got < 188 && deadline.Elapsed < TimeSpan.FromSeconds(5))
        {
            var n = ring.Read(buf, got, 188 - got, () => deadline.Elapsed >= TimeSpan.FromSeconds(5));
            if (n <= 0) break;
            got += n;
        }
        if (got != 188) throw new TimeoutException($"188 バイト読めませんでした ({got})");
        return buf;
    }

    [TestMethod]
    public async Task 地上波で_B_階層だけがロックしたら_15ms_待って取り込みを始め_確認の前と確認後の決まった時間は_TEI_を捨てる()
    {
        var fake = new Dt295Fake();
        fake.Terrestrial.Regs[0x81] = 0x10;
        fake.Terrestrial.Regs[0x96] = 0x40; // B 階層だけロック
        var initial = TeiRecords(24, 0x21);
        var beforeConfirm = TeiRecords(16, 0x22);
        var afterConfirm = TeiRecords(16, 0x23);
        fake.PutRing(0, [.. initial, .. beforeConfirm, .. afterConfirm]);
        fake.WpOnStart = (uint)initial.Count;

        var waits = new List<int>();
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, waits.Add, 2000),
            () => Dt295NativeDevice.CloseIfIdle(port))
        {
            // 偽物の機材は、取り込みのリングからの転送を機材のプログラムの模擬で動かすので遅い。テストを並べて動かすと、
            // 確認のあとにリングへ書いたパケットが届くまでに PostConfirmTeiDrop (実機の余裕) より長くかかることがある。
            // このテストのあいだは捨てる時間が終わらないようにする
            TeiDropAfterConfirm = TimeSpan.FromMinutes(1),
        };
        try
        {
            tuner.Tune(ChannelTable.Parse("T25")!);
            Assert.Contains(Dt295NativeFrontend.LayerBWaitMs, waits);
            Assert.IsFalse(tuner.Confirmed.IsCompleted);

            var ring = (DeviceStream)tuner.Output;
            for (var i = 0; i < 4; i++)
            {
                var pkt = ReadTsPacket(ring);
                Assert.IsTrue((pkt[1] & 0x80) == 0);
            }

            // 受信の確認の前に届いた TEI=1 は捨てる。機材のプログラムは 512 バイトずつ送るので、リングの最後の 2 個 (TEI=1 と TEI=0) は
            // 次にリングへ書くまで届かない。それより前の TEI=0 の 7 個を読むまで、確認は通さない
            fake.Wp = (uint)(initial.Count + beforeConfirm.Count);
            var seen = 0;
            while (seen < 7)
            {
                var pkt = ReadTsPacket(ring);
                Assert.IsTrue((pkt[1] & 0x80) == 0);
                if (pkt[2] == 0x22) seen++;
            }
            Assert.IsFalse(tuner.Confirmed.IsCompleted);

            // 確認が通ったあとも、捨てる時間のうちに届いた TEI=1 は捨てる (確認の前に届かなかった 2 個もここで届く)
            fake.Terrestrial.Regs[0x96] = 0xE0;
            await tuner.Confirmed.WaitAsync(TimeSpan.FromSeconds(5), TestContext.CancellationToken);
            fake.Wp = (uint)(initial.Count + beforeConfirm.Count + afterConfirm.Count);
            seen = 0;
            while (seen < 7)
            {
                var pkt = ReadTsPacket(ring);
                Assert.IsTrue((pkt[1] & 0x80) == 0);
                if (pkt[2] == 0x23) seen++;
            }
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public async Task B_階層のロックから始めても_確認から_PostConfirmTeiDrop_が過ぎたら_TEI_も通す()
    {
        var fake = new Dt295Fake();
        fake.Terrestrial.Regs[0x81] = 0x10;
        fake.Terrestrial.Regs[0x96] = 0x40; // B 階層だけロック
        var initial = TeiRecords(8, 0x21);
        var afterConfirm = TeiRecords(16, 0x23, allTei: true);
        fake.PutRing(0, [.. initial, .. afterConfirm]);
        fake.WpOnStart = (uint)initial.Count;

        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000),
            () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            tuner.Tune(ChannelTable.Parse("T25")!);
            var ring = (DeviceStream)tuner.Output;
            Assert.IsTrue((ReadTsPacket(ring)[1] & 0x80) == 0);

            fake.Terrestrial.Regs[0x96] = 0xE0;
            await tuner.Confirmed.WaitAsync(TimeSpan.FromSeconds(5), TestContext.CancellationToken);
            await Task.Delay(Dt295NativeStream.PostConfirmTeiDrop * 2, TestContext.CancellationToken);
            fake.Wp = (uint)(initial.Count + afterConfirm.Count);
            byte[] pkt;
            do
            {
                pkt = ReadTsPacket(ring);
            }
            while (pkt[2] != 0x23);
            Assert.IsTrue((pkt[1] & 0x80) != 0);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void ワンセグ専用局のように_B_階層が無い局は従来の受信の確認から始め_15ms_待たずに_TEI_も通す()
    {
        var fake = Rig(records: 8);
        // 確認前から TEI=1 を 1 個混ぜる (Full で始まるためそのまま通る)
        fake.PutRing(0, [0x47, 0x81, 0x20, 0x10]);
        fake.Terrestrial.Regs[0x80] = 0x00;
        fake.Terrestrial.Regs[0x81] = 0x10;
        fake.Terrestrial.Regs[0x96] = 0x80; // A 階層のみロック (B 階層 bit6 は 0)
        // TMCC (0xB2..0xB9): A=13 (tmcc[2]=0x68), B=0xF (tmcc[3]=0x03, tmcc[4]=0xC0), C=0xF (tmcc[5]=0x1E)
        fake.Terrestrial.Regs[0xB4] = 0x68;
        fake.Terrestrial.Regs[0xB5] = 0x03;
        fake.Terrestrial.Regs[0xB6] = 0xC0;
        fake.Terrestrial.Regs[0xB7] = 0x1E;

        var waits = new List<int>();
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, waits.Add, 2000),
            () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            var device = Dt295NativeDevice.Acquire(port, () => fake, null, waits.Add, 2000);
            waits.Clear();
            device.Release();

            tuner.Tune(ChannelTable.Parse("T25")!);
            Assert.DoesNotContain(Dt295NativeFrontend.LayerBWaitMs, waits);

            var ring = (DeviceStream)tuner.Output;
            var buffer = new byte[188];
            var n = ring.Read(buffer, 0, buffer.Length, () => false);
            Assert.AreEqual(188, n);
            Assert.IsTrue((buffer[1] & 0x80) != 0);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void B_階層のロックから始めて受信の確認が期限までに通らなければ_TS_を出したあとで_SyncFailed_を送出する()
    {
        var fake = Rig(records: 4);
        fake.Terrestrial.Regs[0x81] = 0x10;
        fake.Terrestrial.Regs[0x96] = 0x40; // ずっと B 階層のみ
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000),
            () => Dt295NativeDevice.CloseIfIdle(port))
        {
            // 最初の TS が期限までに届くように、テストを並べて動かしても足りる長さにする
            LockTimeout = TimeSpan.FromSeconds(1),
        };
        try
        {
            tuner.Tune(ChannelTable.Parse("T25")!);
            var ring = (DeviceStream)tuner.Output;
            var buffer = new byte[188 * 4];
            var totalBytes = 0;
            var deadline = System.Diagnostics.Stopwatch.StartNew();
            IOException? thrown = null;
            try
            {
                while (deadline.Elapsed < TimeSpan.FromSeconds(5))
                {
                    var n = ring.Read(buffer, 0, buffer.Length, () => deadline.Elapsed >= TimeSpan.FromSeconds(5));
                    if (n <= 0) break;
                    totalBytes += n;
                }
            }
            catch (IOException error)
            {
                thrown = error;
            }
            Assert.IsGreaterThan(0, totalBytes);
            Assert.IsNotNull(thrown);
            Assert.Contains(ITuneDevice.SyncFailed, thrown!.Message);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>期限 0 ms は、取り込みを始めた直後に期限が切れるとき (受信の確認のスレッドが、読み出しのスレッドを待って止める)</summary>
    [TestMethod]
    [DataRow(0)]
    [DataRow(180)]
    public void B_階層のロックから始めて_全部のパケットに_TEI_が付いたまま期限を過ぎたら_選局が_SyncFailed_で失敗する(int lockMs)
    {
        var fake = Rig(records: 4);
        for (var at = 1u; at < 192 * 4; at += 192) fake.PutRing(at, [0x81]);
        fake.Terrestrial.Regs[0x81] = 0x10;
        fake.Terrestrial.Regs[0x96] = 0x40;
        var port = $"test-{Guid.NewGuid():N}";
        var tuner = new Dt295NativeTuner("test", () => Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000),
            () => Dt295NativeDevice.CloseIfIdle(port))
        {
            LockTimeout = TimeSpan.FromMilliseconds(lockMs),
        };
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T25")!));
            Assert.AreEqual(ITuneDevice.SyncFailed, error!.Message);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    public TestContext TestContext { get; set; }
}