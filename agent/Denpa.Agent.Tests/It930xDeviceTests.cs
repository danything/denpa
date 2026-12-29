namespace Denpa.Agent.Tests;

/*
 * IT930x の機材 (It930xDevice.cs)、ブリッジの I2C と GPIO (It930xBridge.cs)、設定の device の形と自動検出 (It930x.cs)。
 * 偽のブリッジ (It930xFakes.cs) の I2C を、偽の復調器とチューナー (Cxd2856Fakes.cs) につなぐ。
 * ブリッジのレジスタのアドレスは ITE の SDK (brRegister.h・brVariable.h) のもの、値と順は仕様書 (denpa-spec の cxd2856/spec.md) の節。
 */
[TestClass]
public class It930xDeviceTests
{
    private static readonly It930xModel Pe = It930x.Find(0x0511, 0x024E)!;

    /// <summary>PX-MLT5PE の割り当て (仕様書 1.2) のとおりに偽の復調器を並べた偽のブリッジ</summary>
    private static (FakeIt930x Usb, FakeCxdBus Bus1, FakeCxdBus Bus3) Fake(bool disposedThrows = false)
    {
        var usb = new FakeIt930x { DisposedThrows = disposedThrows };
        var bus1 = new FakeCxdBus(0x6C, 0x64);
        var bus3 = new FakeCxdBus(0x65, 0x6C, 0x64);
        usb.I2c[1] = bus1;
        usb.I2c[3] = bus3;
        return (usb, bus1, bus3);
    }

    private static It930xDevice Open(FakeIt930x usb, string port, FakeClock clock, It930xModel? model = null) =>
        It930xDevice.Acquire(port, () => (usb, model ?? Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code);

    [TestMethod]
    public void 機種ごとの受信機の割り当ては仕様書_1_2_の表()
    {
        var u = It930x.Find(0x0511, 0x084E)!;
        var dtv = It930x.Find(0x0511, 0x924E)!;
        Assert.AreSequenceEqual(new (byte, byte, int)[]
        {
            (3, 0x65, 0), (1, 0x6C, 1), (1, 0x64, 2), (3, 0x6C, 3), (3, 0x64, 4),
        }, Pe.Receivers.Select(r => (r.I2cBus, r.DemodAddress, r.TsInput)), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { 4, 3, 1, 2, 0 }, u.Receivers.Select(r => r.TsInput), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(Pe.Receivers.Select(r => (r.I2cBus, r.DemodAddress)), u.Receivers.Select(r => (r.I2cBus, r.DemodAddress)), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(Pe.Receivers, dtv.Receivers, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void I2C_は_GENERIC_WRITE_と_GENERIC_READ_で_8_ビットのアドレスを渡す()
    {
        var (usb, _, bus3) = Fake();
        var bridge = new It930xBridge(usb, _ => { });
        bridge.I2cWrite(3, 0x65, [0x00, 0x00]);
        bridge.I2cWrite(3, 0x65, [0xFD]);
        var read = bridge.I2cRead(3, 0x65, 1);
        Assert.AreSequenceEqual(new byte[] { 0x90 }, read, SequenceOrder.InAnyOrder);
        // 偽のブリッジは 8 ビットのアドレス (0xCA) を受けて 7 ビット (0x65) に戻して控える
        Assert.AreSequenceEqual(new[] { "I2C W 3 65 0000", "I2C W 3 65 FD", "I2C R 3 65 1" }, usb.Log, SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { "65 T 00=00", "65 T FD?" }, bus3.Log, SequenceOrder.InAnyOrder);
        Assert.Throws<ArgumentOutOfRangeException>(() => bridge.I2cWrite(3, 0x65, new byte[It930xBridge.MaxI2cWrite + 1]));
        Assert.Throws<ArgumentOutOfRangeException>(() => bridge.I2cRead(3, 0x65, It930xBridge.MaxI2cRead + 1));
    }

    [TestMethod]
    public void 次の段の_I2C_の欄は受信機の番号で並ぶ()
    {
        var usb = new FakeIt930x();
        var bridge = new It930xBridge(usb, _ => { });
        usb.Registers[It930xBridge.EepromValid] = 1;
        var valid = bridge.ConfigureReceivers(Pe.Receivers);
        Assert.AreEqual((byte)1, valid);
        Assert.AreSequenceEqual(new[]
        {
            // I2C の速さ (IT930x の仕様書 4.2)
            "W F6A7=07", "W F103=07",
            // 端子の駆動の強さ (IT9300_initialize)
            "W D833=01", "W D830=00", "W D831=01", "W D832=00",
            // 受信機 0〜4 の T の 8 ビットのアドレスとバス (IT930x の仕様書 4.2・5.1)
            "W 4975=CA", "W 4971=03", "W 4974=D8", "W 4970=01", "W 4973=C8", "W 496F=01", "W 4972=D8", "W 496E=03", "W 4964=C8", "W 4963=03",
            "R 4979 1",
        }, usb.Log, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 開くとファームウェアのあとに_GPIO_を設定して電源を入れる()
    {
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var device = Open(usb, "9-1", clock);
        try
        {
            var log = usb.Log.Where(line => line.StartsWith("W D8", StringComparison.Ordinal)).ToList();
            Assert.AreSequenceEqual(new[]
            {
                "W D833=01", "W D830=00", "W D831=01", "W D832=00",
                // 開いたとき (IT930x の仕様書 7.2): GPIOH7 = 1 (電源を切る)、GPIOH2 = 0 (リセット中)、GPIOH11 = 0 (LNB を切る)。出力にする・有効・値の順
                "W D8C4=01", "W D8C5=01", "W D8C3=01",
                "W D8B8=01", "W D8B9=01", "W D8B7=00",
                "W D8D4=01", "W D8D5=01", "W D8D3=00",
                // 電源を入れる: GPIOH7 ← 0、80 ms、GPIOH2 ← 1、20 ms
                "W D8C3=00", "W D8B7=01",
            }, log, SequenceOrder.InAnyOrder);
            // BOOT のあと 20 ms (SDK)、GPIO のあと 20 ms (仕様書 11)、電源の 80 ms と 20 ms (IT930x の仕様書 7.2)
            Assert.AreSequenceEqual(new[] { 20, 20, 80, 20 }, clock.Sleeps, SequenceOrder.InAnyOrder);
            // 受信機には、使うまで触らない
            Assert.IsFalse(usb.Log.Any(line => line.StartsWith("I2C", StringComparison.Ordinal)));
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-1", TimeSpan.Zero);
        }
        // 閉じると電源を切る (IT930x の仕様書 7.2: GPIOH2 ← 0、GPIOH7 ← 1)
        Assert.AreSequenceEqual(new[] { "W D8B7=00", "W D8C3=01" }, usb.Log.Where(line => line.StartsWith("W D8", StringComparison.Ordinal)).TakeLast(2), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 閉じ終えるまで同じポートを開き直さない()
    {
        /*
         * 同じ機材 (同じ偽物) を閉じている途中に、別のスレッドが開き直そうとする。時間で待たず、合図で順を決める:
         * 1. 閉じる側が電源を切る書き込みの 1 つ目 (GPIOH2 ← 0) を出したところで、開き直すスレッドを始める
         * 2. 開き直す側が機材の一覧のロックを取る直前に合図 (reached) を出す
         * 3. 閉じる側は、開き直す側がロックで止まる (WaitSleepJoin) か、USB を開いてしまう (opened) まで待ってから閉じ終える
         * 正しく作られていれば開き直す側はロックで止まり、USB を開くのは古いほうの電源断のあとになる
         */
        var (usb, _, _) = Fake();
        var first = Open(usb, "9-6", new FakeClock());
        first.Release();
        using var reached = new ManualResetEventSlim();
        using var opened = new ManualResetEventSlim();
        It930xDevice? second = null;
        Exception? failure = null;
        var openedAfterPowerOff = false;
        var clock = new FakeClock();
        var reopening = new Thread(() =>
        {
            try
            {
                second = It930xDevice.Acquire("9-6", () =>
                {
                    // 閉じる側の GPIOH2 ← 0 のあとに GPIOH7 ← 1 (電源断) まで届いているか
                    lock (usb.Log) openedAfterPowerOff = usb.Log.IndexOf("W D8C3=01", usb.Log.LastIndexOf("W D8B7=00") + 1) >= 0;
                    opened.Set();
                    usb.ResetSequence();
                    return (usb, Pe);
                }, clock.Sleep, () => clock.Now, () => It930xFirmware.Code, reached.Set);
            }
            catch (Exception error)
            {
                failure = error;
            }
        }) { IsBackground = true, Name = "reopen" };
        var started = 0;
        usb.OnNote = line =>
        {
            // 開き直すスレッドの書き込みでもここを通るので、1 回だけ始める
            if (line != "W D8B7=00" || Interlocked.Exchange(ref started, 1) != 0) return;
            reopening.Start();
            if (!reached.Wait(TimeSpan.FromSeconds(10), TestContext.CancellationToken)) throw new InvalidOperationException("開き直すスレッドが Acquire に入らなかった");
            if (!SpinWait.SpinUntil(() => opened.IsSet || (reopening.ThreadState & ThreadState.WaitSleepJoin) != 0, TimeSpan.FromSeconds(10)))
            {
                throw new InvalidOperationException("開き直すスレッドがロックで止まらず、USB も開かなかった");
            }
        };
        try
        {
            It930xDevice.CloseIfIdle("9-6", TimeSpan.Zero);
            Assert.AreEqual(1, started);
            Assert.IsTrue(reopening.Join(TimeSpan.FromSeconds(10)));
            Assert.IsNull(failure);
            // 開き直した側が USB を開いたのは、古いほうの電源断 (GPIOH7 ← 1) のあと
            Assert.IsTrue(openedAfterPowerOff);
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            Assert.AreEqual("W D8C3=00", log.Last(line => line.StartsWith("W D8C3=", StringComparison.Ordinal)));
            Assert.AreEqual("W D8B7=01", log.Last(line => line.StartsWith("W D8B7=", StringComparison.Ordinal)));
        }
        finally
        {
            usb.OnNote = null;
            second?.Release();
            It930xDevice.CloseIfIdle("9-6", TimeSpan.Zero);
        }
    }

    [TestMethod]
    public void 受信機の一部が初期化できなくてもほかの受信機は使える()
    {
        var (usb, bus1, _) = Fake();
        bus1[0x64].ChipId = 0x00;
        var device = Open(usb, "9-2", new FakeClock());
        try
        {
            var error = Assert.Throws<IOException>(() => device.Frontend(2));
            Assert.Contains("受信機 2 を初期化できません", error.Message);
            Assert.AreEqual((byte)0x90, ((CxdReceiver)device.Frontend(1)).Chip.ChipId);
            // 失敗した受信機は、次にもう一度試す
            bus1[0x64].ChipId = 0x91;
            Assert.AreEqual((byte)0x91, ((CxdReceiver)device.Frontend(2)).Chip.ChipId);
            Assert.IsFalse(device.Faulted);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-2", TimeSpan.Zero);
        }
    }

    /// <summary>GPIOH7 (受信機の電源) と GPIOH2 (リセット) に書いた行</summary>
    private static List<string> PowerLines(FakeIt930x usb)
    {
        lock (usb.Log) return [.. usb.Log.Where(line => line.StartsWith("W D8C3=", StringComparison.Ordinal) || line.StartsWith("W D8B7=", StringComparison.Ordinal))];
    }

    /// <summary>
    /// 電源が入っている間に GPIOH2 が 1 → 0 → 1 と動くまで、どのチップも I2C に応答しない (状態 0x17)。開くときの手順では電源の入る前から 0 なので、応答しないままになる。
    /// 電源を切ると、また応答しなくなる
    /// </summary>
    private static void NeedsResetPulse(FakeIt930x usb)
    {
        var (powered, reset, fell, ready) = (false, true, false, false);
        usb.OnNote = line =>
        {
            switch (line)
            {
                case "W D8C3=00":
                    powered = true;
                    break;
                case "W D8C3=01":
                    (powered, fell, ready) = (false, false, false);
                    break;
                case "W D8B7=00":
                    if (powered && !reset) fell = true;
                    reset = true;
                    ready = false;
                    break;
                case "W D8B7=01":
                    if (powered && fell) ready = true;
                    reset = false;
                    break;
            }
        };
        usb.I2cStatus = (_, _) => ready ? (byte)0 : (byte)0x17;
    }

    [TestMethod]
    public void どの受信機も初期化できていなければ_リセットのパルスをかけて電源を入れ直し_1_回だけやり直す()
    {
        var (usb, _, _) = Fake();
        NeedsResetPulse(usb);
        var clock = new FakeClock();
        var device = Open(usb, "9-61", clock);
        try
        {
            var (lines, sleeps) = (PowerLines(usb).Count, clock.Sleeps.Count);
            Assert.AreEqual((byte)0x90, ((CxdReceiver)device.Frontend(0)).Chip.ChipId);
            // 切る → 100 ms → 入れる (GPIOH2 ← 1、GPIOH7 ← 0) → 80 ms → リセットのパルス (20 ms ずつ)。IT930x の仕様書 7.2 の [P] の順
            Assert.AreSequenceEqual(new[] { "W D8B7=00", "W D8C3=01", "W D8B7=01", "W D8C3=00", "W D8B7=00", "W D8B7=01" }, PowerLines(usb).Skip(lines));
            Assert.AreSequenceEqual(new[] { 100, 80, 20, 20 }, clock.Sleeps.Skip(sleeps).Take(4));
            // ほかの受信機は、電源を入れ直さずに初期化できる
            device.Frontend(1);
            Assert.AreEqual(lines + 6, PowerLines(usb).Count);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-61", TimeSpan.Zero);
        }
    }

    [TestMethod]
    public void カードなどが機材を使っていれば_電源は切らずにリセットのパルスだけをかけてやり直す()
    {
        var (usb, _, _) = Fake();
        NeedsResetPulse(usb);
        var clock = new FakeClock();
        var device = Open(usb, "9-62", clock);
        var card = Open(usb, "9-62", clock);
        try
        {
            var (lines, sleeps) = (PowerLines(usb).Count, clock.Sleeps.Count);
            Assert.AreEqual((byte)0x90, ((CxdReceiver)device.Frontend(0)).Chip.ChipId);
            Assert.AreSequenceEqual(new[] { "W D8B7=00", "W D8B7=01" }, PowerLines(usb).Skip(lines));
            Assert.AreSequenceEqual(new[] { 20, 20 }, clock.Sleeps.Skip(sleeps).Take(2));
        }
        finally
        {
            card.Release();
            device.Release();
            It930xDevice.CloseIfIdle("9-62", TimeSpan.Zero);
        }
    }

    [TestMethod]
    public void 入れ直しても応答しなければ_何番目の_I2C_かを添えて失敗にし_次からは入れ直さない()
    {
        var (usb, _, _) = Fake();
        usb.I2cStatus = (_, _) => 0x17;
        var device = Open(usb, "9-63", new FakeClock());
        try
        {
            // 初期化の最初の書き込み (CXD2856 の仕様書 2.2 の手順 1)。受信機 0 の X はバス 3 の 0x67
            var error = Assert.Throws<IOException>(() => device.Frontend(0));
            Assert.Contains("受信機 0 を初期化できません", error.Message);
            Assert.Contains("状態 0x17", error.Message);
            Assert.Contains("[I2C の 1 番目: バス 3、アドレス 0x67、レジスタ 0x00 から 1 バイトの書き込み]", error.Message);
            Assert.IsFalse(device.Faulted);
            var tried = PowerLines(usb).Count;
            error = Assert.Throws<IOException>(() => device.Frontend(1));
            Assert.Contains("[I2C の 1 番目: バス 1、アドレス 0x6E、レジスタ 0x00 から 1 バイトの書き込み]", error.Message);
            Assert.AreEqual(tried, PowerLines(usb).Count);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-63", TimeSpan.Zero);
        }
    }

    /// <summary>
    /// **受信機を初期化できなければ、使えないチューナーとして選局を断る** (<see cref="TunerPool"/> がほかのチューナーで選局し直し、後ろに回す)。
    /// 初期化できるようになれば、同じチューナーで受信機を開ける
    /// </summary>
    [TestMethod]
    public void 受信機を初期化できなければ_使えないチューナーとして選局を断る()
    {
        var (usb, _, _) = Fake();
        usb.I2cStatus = (_, _) => 0x17;
        var clock = new FakeClock();
        var card = Open(usb, "9-66", clock);
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-66", clock), () => It930xDevice.CloseIfIdle("9-66", TimeSpan.Zero)) { TsProbeMs = 50 };
        try
        {
            var error = Assert.Throws<TunerUnusableException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("受信機 0 を初期化できません", error.Message);
            Assert.IsFalse(card.Faulted);
            usb.I2cStatus = null;
            Assert.IsNotNull(card.Frontend(0));
        }
        finally
        {
            tuner.Dispose();
            card.Release();
            It930xDevice.CloseIfIdle("9-66", TimeSpan.Zero);
        }
    }

    /// <summary>初期化の途中で USB が抜けたら、使えないチューナーとはしない (挿し直せば、次の選局で開き直して使える)</summary>
    [TestMethod]
    public void 初期化の途中で_USB_が抜けたら_使えないチューナーとはしない()
    {
        var (usb, _, _) = Fake();
        usb.I2cStatus = (_, _) => throw new UsbGoneException("fake-it930x が抜かれました");
        var device = Open(usb, "9-67", new FakeClock());
        try
        {
            var error = Assert.Throws<IOException>(() => device.Frontend(0));
            Assert.Contains("受信機 0 を初期化できません", error.Message);
            Assert.IsFalse(error is TunerUnusableException);
            Assert.IsTrue(device.Faulted);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-67", TimeSpan.Zero);
        }
    }

    /// <summary>**--chips は、条件ごとに応答した I2C のアドレスを並べる。** 電源が入るまで応答しない機材では、入れた条件にだけ並ぶ。終わりに電源を切り、LNB の給電は入れない</summary>
    [TestMethod]
    public void CXD2856_の機種の_chips_は_条件ごとに応答したアドレスを並べて電源を切る()
    {
        var (usb, _, _) = Fake();
        var powered = false;
        usb.OnNote = line => powered = line switch { "W D8C3=00" => true, "W D8C3=01" => false, _ => powered };
        usb.I2cStatus = (bus, address) => !powered ? (byte)0x17 : bus == 3 && address == 0x67 ? (byte)0 : (byte)0x15;
        var output = new StringWriter();

        It930xProbe.ScanChips(new It930xBridge(usb, _ => { }), It930x.Family.First(model => model.Product == 0x084E), output, _ => { });

        var lines = output.ToString().ReplaceLineEndings("\n").Split('\n');
        int At(string label) => Array.FindIndex(lines, line => line.StartsWith(label, StringComparison.Ordinal));
        Assert.Contains("応答 なし。ほかは 状態 0x17 が 3 個。バスが動いていないとみて途中でやめました", lines[At("電源を切ったまま") + 3]);
        Assert.Contains("応答 0x67", lines[At("開くときの手順で電源を入れる") + 3]);
        Assert.Contains("応答 なし。ほかは 状態 0x15 が 112 個", lines[At("開くときの手順で電源を入れる") + 1]);
        Assert.AreEqual("W D8C3=01", PowerLines(usb)[^1]);
        Assert.AreEqual(It930xBridge.I2cSpeed, usb.Registers[It930xBridge.OneCycleCounterTuner]);
        Assert.AreEqual((byte)0, usb.Registers[It930xBridge.GpioOutput(3) + 1]);
        lock (usb.Log) Assert.IsFalse(usb.Log.Contains("W D8D3=01"));
    }

    [TestMethod]
    public void 初期化できた受信機があれば_ほかの受信機が応答しなくても電源とリセットに触らない()
    {
        var (usb, _, _) = Fake();
        // 受信機 0 の T (バス 3 の 0x65) だけが応答しない。X には 12 回書けて、13 番目で失敗する
        usb.I2cStatus = (bus, address) => bus == 3 && address == 0x65 ? (byte)0x17 : (byte)0;
        var device = Open(usb, "9-64", new FakeClock());
        try
        {
            device.Frontend(1);
            // 使い終えて、開いている受信機が無くなっても同じ
            device.Rest(1);
            var lines = PowerLines(usb).Count;
            var error = Assert.Throws<IOException>(() => device.Frontend(0));
            Assert.Contains("[I2C の 13 番目: バス 3、アドレス 0x65、", error.Message);
            Assert.AreEqual(lines, PowerLines(usb).Count);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-64", TimeSpan.Zero);
        }
    }

    [TestMethod]
    public void 中身の無い_I2C_の書き込みは_送らずに断る()
    {
        var usb = new FakeIt930x { I2cStatus = (_, _) => 0x17 };
        var bus = new It930xI2cBus(new It930xBridge(usb, _ => { }), 1);
        Assert.ThrowsExactly<ArgumentOutOfRangeException>(() => bus.Write(0x6C, []));
        Assert.IsEmpty(usb.Log);
    }

    [TestMethod]
    public void I2C_の読み出しの失敗にも_バスとアドレスと番号を添える()
    {
        var usb = new FakeIt930x { I2cStatus = (_, _) => 0x17 };
        var bus = new It930xI2cBus(new It930xBridge(usb, _ => { }), 1);
        Assert.Throws<It930xException>(() => bus.Write(0x6C, [0xFD]));
        var error = Assert.Throws<It930xException>(() => bus.Read(0x6C, new byte[1]));
        Assert.Contains("[I2C の 2 番目: バス 1、アドレス 0x6C、1 バイトの読み出し]", error.Message);
        // ファームウェアの確認などが見る値は変えない
        Assert.AreEqual(It930xFailure.Status, error.Failure);
        Assert.AreEqual((ushort)0x002A, error.Command);
        Assert.AreEqual((byte)0x17, error.Status);
    }

    [TestMethod]
    public void 開くと_EP_0x84_の転送要求を出し_最初の受信機が流し始めるときに入力を全部開け_閉じるときは入力を閉じてから読み出しを止める()
    {
        var (usb, _, _) = Fake();
        var device = Open(usb, "9-27", new FakeClock());
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        // TS の経路の設定は入力を閉じたところから (ConfigureTs)。電源を入れてから転送要求を出す (TS 65536 64)
        var configured = log.IndexOf("W DA7C=67");
        var reading = log.IndexOf($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}");
        Assert.IsLessThan(configured, log.IndexOf("W DA4C=00"));
        Assert.IsGreaterThan(configured, reading);
        Assert.IsGreaterThan(log.LastIndexOf("W D8B7=01"), reading);
        // 転送要求を出す前に、受信の始めの手順 (IT930x の仕様書 6.4): 0xDA1D の bit0 ← 1、EP 0x84 を読む、bit0 ← 0、EP 0x84 のリセット
        Assert.AreSequenceEqual(new[] { "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00", "CLEAR_HALT 84" }, log.Skip(log.LastIndexOf("W D8B7=01") + 1).Take(reading - log.LastIndexOf("W D8B7=01") - 1), SequenceOrder.InAnyOrder);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-27")).ToList();
        Assert.IsTrue(lines.Any(text => text.Contains("受信の始めに、ブリッジの TS のバッファを捨てました (EP 0x84 から 512 バイト)")));
        // 機材を開いただけでは入力を開けない (電源を入れただけで初期化していない復調器の入力が溢れたため)
        Assert.DoesNotContain("W DA4C=01", log);
        // 受信機を開いただけでも開けない (選局してから流し始めるまでの間に、入力に TS を入れない)
        device.Frontend(0);
        lock (usb.Log) log = [.. usb.Log];
        Assert.DoesNotContain("W DA4C=01", log);
        // 最初の受信機が流し始めるときに、入力 0〜4 を全部開ける
        device.Attach(0, new It930xTsOutput());
        lock (usb.Log) log = [.. usb.Log];
        var opened = log.IndexOf("W DA4C=01");
        Assert.IsGreaterThan(reading, opened);
        Assert.AreSequenceEqual(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" }, log.Skip(opened).Take(6), SequenceOrder.InAnyOrder);
        // 2 つ目の受信機では開け直さない
        device.Frontend(1);
        device.Attach(1, new It930xTsOutput());
        lock (usb.Log) log = [.. usb.Log];
        Assert.AreEqual(1, log.Count(line => line == "W DA4C=01"));
        device.Release();
        It930xDevice.CloseIfIdle("9-27", TimeSpan.Zero);
        lock (usb.Log) log = [.. usb.Log];
        // 閉じるときは、入力を全部閉じて EP 0x84 をリセットし (DRV_ResetRxPort)、読み出しを止めてから電源を切る
        var disabled = log.LastIndexOf("W DA4C=00");
        Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, log.Skip(disabled).Take(7), SequenceOrder.InAnyOrder);
        Assert.IsGreaterThan(disabled, log.IndexOf("TS 閉じる"));
        Assert.AreEqual("W D8C3=01", log[^1]);
    }

    [TestMethod]
    public void EP_0x84_の読み出しを始められなければ_入力を開けずに開くのを失敗にする()
    {
        var (usb, _, _) = Fake();
        usb.TsOpenFails = true;
        var error = Assert.Throws<IOException>(() => Open(usb, "9-28", new FakeClock()));
        Assert.Contains("読み出しを始められませんでした", error.Message);
        Assert.DoesNotContain("W DA4C=01", usb.Log);
    }

    [TestMethod]
    public void 開くときに溢れが立っていれば_SDK_の順で_TS_の経路をリセットし直してから転送要求を出す()
    {
        var (usb, _, _) = Fake();
        // 全体の溢れと入力 2 の溢れ (PX-MLT5PE の受信機 2)。偽物では書いても下りない (実機と同じ)
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        usb.Registers[It930xBridge.TsOverflow1 + 1] = 1;
        var device = Open(usb, "9-40", new FakeClock());
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        device.Release();
        It930xDevice.CloseIfIdle("9-40", TimeSpan.Zero);
        // TS の入力の設定と、NULL パケットを落とす表 (最後は入力 4 の PID のオフセット。IT930x の仕様書 6.2) を書いたあと
        var configured = log.IndexOf("W DA89=00");
        string[] overflow = ["R DA39 1", "R DA57 1", "R DA8B 4"];
        // 溢れを読み、記録に添える TS の経路の状態を読む (読むだけ)
        Assert.AreSequenceEqual(overflow, log.Skip(configured + 1).Take(overflow.Length), SequenceOrder.InAnyOrder);
        var reset = log.IndexOf("W DA4C=00", configured);
        Assert.IsGreaterThan(configured + overflow.Length + 1, reset);
        Assert.IsTrue(log.Skip(configured + 1 + overflow.Length).Take(reset - configured - 1 - overflow.Length).All(line => line.StartsWith("R ", StringComparison.Ordinal)));
        string[] expected =
        [
            // DRV_ResetRxPort の閉じる側: 入力を全部閉じる → 10 ms → 0xDA1D に 1、0
            "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00",
            // init_work_queue の「Clean PSB buffer」: 0xDA05 に 1
            "W DA05=01",
            // IT9300_configOutput (0xDA05 を 0 に戻す)
            "R DA1D 1", "W DA1D=01",
            "R DD11 1", "W DD11=00",
            "R DD13 1", "W DD13=00",
            "R DD11 1", "W DD11=20",
            "W DD88=E43F", "W DD0C=80",
            "R DA05 1", "W DA05=00",
            "R DA06 1", "W DA06=00",
            "R DA1D 1", "W DA1D=00",
            "W D920=00",
            // 下りたかを読み直す
            .. overflow,
        ];
        Assert.AreSequenceEqual(expected, log.Skip(reset).Take(expected.Length), SequenceOrder.InAnyOrder);
        // リセットし直してから電源を入れ、EP 0x84 の転送要求を出す
        Assert.IsGreaterThan(reset + expected.Length, log.IndexOf($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}"));
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-40")).ToList();
        Assert.IsTrue(lines.Any(text => text.Contains("開いたときに TS のバッファが溢れていました") && text.Contains("入力ごとの溢れ (0xDA57・0xDA8B〜) 0 0 1 0 0、受信機 2")));
        // 溢れていた行には、前のファームウェアが動いていたかと、TS の経路の状態 (残りのバッファ・落ちたパケット・EP 0x84) を添える
        var opened = lines.Single(text => text.Contains("開いたときに TS のバッファが溢れていました"));
        Assert.Contains("開いたとき、ファームウェアは動いていませんでした", opened);
        Assert.Contains("ブリッジ: 残りのバッファ", opened);
        Assert.Contains("落ちたパケット (0xDA21)", opened);
        Assert.Contains("EP 0x84 (bit 5)", opened);
        Assert.IsTrue(lines.Any(text => text.Contains("リセットしても溢れたままです") && text.Contains("次の選局で、ロックしたあとに TS が届くかを確かめます")));
    }

    /// <summary>
    /// **開いたときに前のファームウェアが動いていて溢れていたら、その行に「REBOOT した」と添える** (PX-W3PE4。#1578)。
    /// 前のドライバーかプロセスがファームウェアを動かしたまま離れたのかを、エージェントの回で溢れたのかと分けて読むため
    /// </summary>
    [TestMethod]
    public void 開いたときに前のファームウェアが動いていて溢れていれば_そう添える()
    {
        var (usb, _, _) = Fake();
        usb.Running = FakeIt930x.BootVersion;
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(usb, "9-81", new FakeClock());
        device.Release();
        It930xDevice.CloseIfIdle("9-81", TimeSpan.Zero);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-81")).ToList();
        var opened = lines.Single(text => text.Contains("開いたときに TS のバッファが溢れていました"));
        Assert.Contains("開いたとき、前のファームウェアが動いていました (REBOOT した)", opened);
        Assert.Contains("ブリッジ: 残りのバッファ", opened);
    }

    /// <summary>
    /// **溢れの記録には、その前に溢れを読んだときの操作と、そこからの時間と、そのときの値を添える。** 溢れは選局や止めるときにしか読まないので、
    /// 初めて立ったのがどの操作のあとからどの操作までの間かを、記録から分けるため。閉じて開き直しても、このプロセスで前に読んだものと比べる
    /// </summary>
    [TestMethod]
    public void 溢れの記録には前に溢れを読んだときの操作と値を添える()
    {
        var clock = new FakeClock();
        var (usb, _, _) = Fake();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-82", clock), () => It930xDevice.CloseIfIdle("9-82", TimeSpan.Zero));
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            // 流している間に全体の溢れが立つ。TS を止めるときに読む
            usb.Registers[It930xBridge.SysBufOverflow] = 1;
        }
        finally
        {
            tuner.Dispose();
        }
        // 電源を入れ直さずに開き直す
        var (again, _, _) = Fake();
        again.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(again, "9-82", clock);
        device.Release();
        It930xDevice.CloseIfIdle("9-82", TimeSpan.Zero);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-82")).ToList();
        // 流している受信機が無くなったので、止めるときに入力も閉じる
        var stopped = lines.Single(text => text.Contains("受信機 0 の TS を止め、TS の入力を閉じたときに TS のバッファが溢れていました"));
        Assert.Contains("ms 前 (受信機 0 の TS を流し始めるとき) で、そのときは溢れていませんでした", stopped);
        var opened = lines.Single(text => text.Contains("開いたときに TS のバッファが溢れていました"));
        Assert.Contains("ms 前 (閉じるとき) で、そのときは全体の溢れ (0xDA39) 1、入力ごとの溢れ (0xDA57・0xDA8B〜) 0 0 0 0 0 でした", opened);
    }

    [TestMethod]
    public void 開いたときの溢れは_機材ごとに_1_回だけ_denpa_に送る()
    {
        var sent = new List<string>();
        Action<string> capture = text =>
        {
            if (text.Contains("9-80")) lock (sent) sent.Add(text);
        };
        Log.Faulted += capture;
        try
        {
            // 溢れたままの機材を、使う側がいなくなって閉じたあとに開き直す。3 回目は電源を入れ直して戻ったところ、4 回目はまた溢れたところ
            foreach (var overflowed in new[] { true, true, false, true })
            {
                var (usb, _, _) = Fake();
                if (overflowed) usb.Registers[It930xBridge.SysBufOverflow] = 1;
                var device = Open(usb, "9-80", new FakeClock());
                device.Release();
                It930xDevice.CloseIfIdle("9-80", TimeSpan.Zero);
            }
        }
        finally
        {
            Log.Faulted -= capture;
        }
        var opened = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-80") && text.Contains("開いたときに TS のバッファが溢れていました")).ToList();
        // 記録には開くたびに出し、denpa に送るのは溢れたままの間は 1 回だけ。戻ったあとにまた溢れたら送り直す
        Assert.AreEqual(3, opened.Count);
        Assert.AreEqual(2, sent.Count(text => text.Contains("開いたときに TS のバッファが溢れていました")));
    }

    [TestMethod]
    public void 開くときに溢れていなければ読むだけでリセットし直さない()
    {
        var (usb, _, _) = Fake();
        var device = Open(usb, "9-41", new FakeClock());
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        device.Release();
        It930xDevice.CloseIfIdle("9-41", TimeSpan.Zero);
        // TS の入力の設定と、NULL パケットを落とす表 (最後は入力 4 の PID のオフセット。IT930x の仕様書 6.2) を書いたあと
        var configured = log.IndexOf("W DA89=00");
        Assert.AreSequenceEqual(new[] { "R DA39 1", "R DA57 1", "R DA8B 4", "W D8C3=00" }, log.Skip(configured + 1).Take(4), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 溢れが下りれば記録に出して続ける()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.TsOverflow0] = 1;
        // TS の経路をリセットし直すと下りる偽物
        usb.OnNote = line =>
        {
            if (line == "W DA05=01") usb.Registers[It930xBridge.TsOverflow0] = 0;
        };
        var device = Open(usb, "9-42", new FakeClock());
        device.Release();
        It930xDevice.CloseIfIdle("9-42", TimeSpan.Zero);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-42")).ToList();
        Assert.IsTrue(lines.Any(text => text.Contains("溢れが下りました")));
        Assert.IsFalse(lines.Any(text => text.Contains("リセットしても溢れたまま")));
    }

    /// <summary>
    /// **全体の溢れが立ったままで、ロックしても TS が届かなければ選局を断り、そのあとは受信機に触らずに断る** (PX-MLT8PE。2026-11-12)。
    /// 30 秒待たせずにほかのチューナーへ回させる。断った受信機は閉じる。機材は、カードなどほかに使っている側がいる間は開いたままで、閉じるまで断り続ける
    /// </summary>
    [TestMethod]
    public void 全体の溢れが立ったままでロックしても_TS_が届かなければ選局を断り_そのあとは受信機に触らずに断る()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var clock = new FakeClock();
        // カードの代わりに機材を取っておく (選局が機材を返しても閉じない)
        var card = Open(usb, "9-50", clock);
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-50", clock), () => It930xDevice.CloseIfIdle("9-50", TimeSpan.Zero)) { TsProbeMs = 50 };
        var other = new It930xTuner("test 1", 1, () => Open(usb, "9-50", clock), () => It930xDevice.CloseIfIdle("9-50", TimeSpan.Zero)) { TsProbeMs = 50 };
        try
        {
            var error = Assert.Throws<TunerUnusableException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("全体の溢れ (0xDA39) 1", error.Message);
            Assert.Contains("電源を抜いて入れ直してください", error.Message);
            Assert.IsFalse(tuner.Tuned);
            Assert.IsNotNull(card.Jammed);
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-50")).ToList();
            Assert.IsTrue(lines.Any(text => text.Contains("次の選局で、ロックしたあとに TS が届くかを確かめます")));
            Assert.IsTrue(lines.Any(text => text.Contains("受信機 0 がロックしてから") && text.Contains("TS が届きませんでした") && text.Contains("この機材の受信機では選局しません")));
            // 断る前に、受信を 1 回だけやり直した (開いたときと合わせて、EP 0x84 のリセットは 2 回)
            Assert.AreEqual(1, lines.Count(text => text.Contains("受信をやり直します")));
            int resets;
            lock (usb.Log) resets = usb.Log.Count(line => line == "CLEAR_HALT 84");
            Assert.AreEqual(2, resets);

            // 確かめたあとは、ほかの受信機も触らずに断る
            int before;
            lock (usb.Log) before = usb.Log.Count;
            Assert.Throws<TunerUnusableException>(() => other.Tune(ChannelTable.Parse("T27")!));
            List<string> after;
            lock (usb.Log) after = [.. usb.Log.Skip(before)];
            Assert.IsFalse(after.Any(line => line.StartsWith("I2C", StringComparison.Ordinal)));
        }
        finally
        {
            tuner.Dispose();
            other.Dispose();
            card.Release();
            It930xDevice.CloseIfIdle("9-50", TimeSpan.Zero);
        }
        // 最後は機材を閉じた (電源を切る書き込みが最後)
        Assert.AreEqual("W D8C3=01", usb.Log[^1]);
    }

    /// <summary>
    /// **全体の溢れが立ったままでも、ロックしたあとに TS が届けば、その機材を使い続ける** (PX-W3PE5。2026-11-15。開いたときに全体の溢れだけが立ち、入力ごとの溢れは 0 だった)。
    /// 確かめるのは溢れが変わるまでの 1 回で、次の選局は待たずに流す
    /// </summary>
    [TestMethod]
    public void 全体の溢れが立ったままでも_TS_が届けば使い続ける()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        byte[] packet = [It930xBridge.SyncBytes[0], 0x01, 0x00, 0x10, .. new byte[184]];
        usb.TsSource = () => packet;
        var clock = new FakeClock();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-53", clock), () => It930xDevice.CloseIfIdle("9-53", TimeSpan.Zero)) { TsProbeMs = 5000, TsLossMs = 200 };
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.IsNull(tuner.Device!.Jammed);
            Assert.IsNull(tuner.Device!.Unconfirmed);
            var buffer = new byte[188];
            var got = 0;
            while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);
            Assert.AreEqual((byte)0x47, buffer[0]);

            tuner.Tune(ChannelTable.Parse("T22")!);
            Assert.IsTrue(tuner.Tuned);
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-53")).ToList();
            Assert.AreEqual(1, lines.Count(text => text.Contains("TS が届きました (") && text.Contains("連続性の飛び 0 回") && text.Contains("。この機材の受信機で選局を続けます")));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>
    /// **全体の溢れが立ったままで TS が届かなければ、断る前に受信を 1 回やり直す** (IT930x の仕様書 6.4 の受信の始めの手順。仕様書 6.5 はブリッジの側で戻す操作をこれだけと書く)。
    /// 入力を閉じ、転送要求を取り消してから、バッファを捨て、EP 0x84 をリセットして出し直し、入力を開け直す。やり直したあとに届けば、その機材を使い続ける
    /// </summary>
    [TestMethod]
    public void 全体の溢れが立ったままで_TS_が届かなければ受信をやり直し_届けば使い続ける()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        byte[] packet = [It930xBridge.SyncBytes[0], 0x01, 0x00, 0x10, .. new byte[184]];
        // 開いたときの 1 回目の EP 0x84 のリセットのあとは TS が出ず、やり直した 2 回目のあとから出る偽物
        var resets = 0;
        usb.OnNote = line =>
        {
            if (line == "CLEAR_HALT 84") Interlocked.Increment(ref resets);
        };
        usb.TsSource = () => Volatile.Read(ref resets) >= 2 ? packet : null;
        var clock = new FakeClock();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-55", clock), () => It930xDevice.CloseIfIdle("9-55", TimeSpan.Zero)) { TsProbeMs = 500, TsLossMs = 200 };
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.IsNull(tuner.Device!.Jammed);
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            // 入力を閉じてから転送要求を取り消し (TS 閉じる)、バッファを捨て、EP 0x84 をリセットして出し直し、入力を開け直す
            var opened = log.IndexOf("W DA5A=1F");
            var stopped = log.FindIndex(opened, line => line == "TS 閉じる");
            Assert.IsGreaterThan(-1, stopped);
            Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, log.Skip(opened + 1).Take(stopped - opened - 1).Where(TsRouteWrite), SequenceOrder.InAnyOrder);
            Assert.AreSequenceEqual(new[]
            {
                "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00", "CLEAR_HALT 84", $"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}",
            }, log.Skip(stopped + 1).Take(8), SequenceOrder.InAnyOrder);
            Assert.AreSequenceEqual(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" }, log.Skip(stopped + 9).Where(TsRouteWrite).Take(6), SequenceOrder.InAnyOrder);
            var buffer = new byte[188];
            var got = 0;
            while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);
            Assert.AreEqual((byte)0x47, buffer[0]);
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-55")).ToList();
            Assert.IsTrue(lines.Any(text => text.Contains("受信をやり直します")));
            Assert.IsTrue(lines.Any(text => text.Contains("TS が届きました (") && text.Contains("この機材の受信機で選局を続けます")));
        }
        finally
        {
            usb.OnNote = null;
            tuner.Dispose();
        }
    }

    /// <summary>
    /// **全体の溢れが立ったままで、届いた TS が欠けていれば、届かないときと同じに扱う** (PX-W3PE4。#1578。欠けた地上波でライブの ffmpeg が止まった)。
    /// 受信を 1 回やり直し、それでも欠けていれば、この機材の受信機では選局しない。記録には数えた欠けを添える
    /// </summary>
    [TestMethod]
    public void 全体の溢れが立ったままで_TS_が欠けて届けば届かないときと同じに断る()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        // continuity_counter が 2 つずつ進む (1 パケットおきに落ちている) TS。transport_error_indicator は 0
        var counter = 0;
        usb.TsSource = () =>
        {
            var next = Interlocked.Add(ref counter, 2);
            return [It930xBridge.SyncBytes[0], 0x01, 0x00, (byte)(0x10 | (next & 0x0F)), .. new byte[184]];
        };
        var clock = new FakeClock();
        var card = Open(usb, "9-58", clock);
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-58", clock), () => It930xDevice.CloseIfIdle("9-58", TimeSpan.Zero)) { TsProbeMs = 500, TsLossMs = 2000 };
        try
        {
            var error = Assert.Throws<TunerUnusableException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("TS が届かないか欠けています", error.Message);
            Assert.IsFalse(tuner.Tuned);
            Assert.IsNotNull(card.Jammed);
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-58")).ToList();
            Assert.AreEqual(1, lines.Count(text => text.Contains("TS が欠けて届くため") && text.Contains("受信をやり直します")));
            Assert.IsTrue(lines.Any(text => text.Contains("TS が欠けて届きました (") && text.Contains("この機材の受信機では選局しません")));
            Assert.IsFalse(lines.Any(text => text.Contains("TS が届きました")));
        }
        finally
        {
            usb.TsSource = null;
            tuner.Dispose();
            card.Release();
            It930xDevice.CloseIfIdle("9-58", TimeSpan.Zero);
        }
    }

    /// <summary>
    /// **欠けを数えている間に、並べて確かめているほかの受信機が受信をやり直したら、そこから数え直す**。
    /// やり直しの間の飛びと前の選局とのつなぎ目で 2 区間になり、欠けていない受信機まで断らないため
    /// </summary>
    [TestMethod]
    public async Task 欠けを数えている間にほかの受信機が受信をやり直したら数え直す()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var resets = 0;
        usb.OnNote = line =>
        {
            if (line == "CLEAR_HALT 84") Interlocked.Increment(ref resets);
        };
        // 受信機 0 の出口ができてから 50 個目のパケットで 1 回飛び (前の選局とのつなぎ目)、80 個目でほかの受信機の代わりに受信をやり直し、やり直したあとの最初のパケットでもう 1 回飛ぶ TS。
        // 遅い機械で 50 個目が数え始める前に来ても、テストは落ちずに確かめが弱まるだけ。80 個目は数える 2 秒 (TsLossMs) のうちに来る (偽物は 1 ms ごとに 1 個。CI の Windows では 2 秒で 157 個のことがあった)
        It930xTuner? tuner = null;
        var sent = 0;
        var counter = 0;
        var jumped = false;
        using var restart = new ManualResetEventSlim();
        usb.TsSource = () =>
        {
            var attached = false;
            try
            {
                attached = Volatile.Read(ref tuner)?.Output is not null;
            }
            catch (InvalidOperationException)
            {
                // まだ選局していない
            }
            var index = attached ? Interlocked.Increment(ref sent) : 0;
            var step = index == 50 ? 5 : 1;
            if (index == 80) restart.Set();
            if (Volatile.Read(ref resets) >= 2 && !Volatile.Read(ref jumped))
            {
                Volatile.Write(ref jumped, true);
                step = 5;
            }
            var next = Interlocked.Add(ref counter, step);
            return [It930xBridge.SyncBytes[0], 0x01, 0x00, (byte)(0x10 | (next & 0x0F)), .. new byte[184]];
        };
        var clock = new FakeClock();
        var card = Open(usb, "9-59", clock);
        // 読み出しのスレッドの中では受信をやり直せない (読み出しが止まるのを待つ) ので、ほかのスレッドから
        var other = Task.Run(() =>
        {
            restart.Wait(TimeSpan.FromSeconds(10), TestContext.CancellationToken);
            card.RestartStream("ほかの受信機の TS が届かないため");
        }, TestContext.CancellationToken);
        tuner = new It930xTuner("test", 0, () => Open(usb, "9-59", clock), () => It930xDevice.CloseIfIdle("9-59", TimeSpan.Zero)) { TsProbeMs = 500, TsLossMs = 2000 };
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            await other;
            Assert.IsTrue(tuner.Tuned);
            Assert.IsNull(card.Jammed);
            Assert.IsTrue(Volatile.Read(ref jumped));
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-59")).ToList();
            Assert.AreEqual(1, lines.Count(text => text.Contains("受信をやり直します")));
            Assert.IsFalse(lines.Any(text => text.Contains("TS が欠けて届く")));
        }
        finally
        {
            usb.TsSource = null;
            tuner.Dispose();
            card.Release();
            It930xDevice.CloseIfIdle("9-59", TimeSpan.Zero);
        }
    }

    /// <summary>
    /// **並べて選局した受信機のどれかに TS が届いていれば、同じ溢れのまま別の受信機で届かなくても、機材の選局は断らない** (その受信機だけの失敗にする)
    /// </summary>
    [TestMethod]
    public void ほかの受信機に_TS_が届いていれば_届かなかった受信機だけの失敗にする()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(usb, "9-54", new FakeClock());
        try
        {
            var suspect = device.Unconfirmed!;
            Assert.IsFalse(device.Confirm(0, suspect, flowing: true, 10));
            Assert.IsFalse(device.Confirm(1, suspect, flowing: false, 1000));
            Assert.IsNull(device.Jammed);
            Assert.IsNull(device.Unconfirmed);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-54", TimeSpan.Zero);
        }
    }

    /// <summary>
    /// **先に別の受信機で届かないと確かめて断るようにしても、並べて確かめていた受信機に同じ溢れのまま TS が届けば、断るのをやめる** (確かめ終わる順が逆のとき)
    /// </summary>
    [TestMethod]
    public void あとから_TS_が届いた受信機があれば_断るのをやめる()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(usb, "9-57", new FakeClock());
        try
        {
            var suspect = device.Unconfirmed!;
            Assert.IsTrue(device.Confirm(1, suspect, flowing: false, 1000));
            Assert.IsNotNull(device.Jammed);
            Assert.IsFalse(device.Confirm(0, suspect, flowing: true, 1000));
            Assert.IsNull(device.Jammed);
            Assert.IsNull(device.Unconfirmed);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-57", TimeSpan.Zero);
        }
    }

    /// <summary>
    /// **流している間に全体の溢れが立ち、次の選局を断るときは、前の選局で開いた受信機を閉じて LNB の給電を切ってから機材を返す** (捨てるときと同じ手順)。
    /// ほかの受信機が流していて機材が開いたままでも、断った受信機のために給電を入れたままにしない
    /// </summary>
    [TestMethod]
    public void 溢れで選局を断るときは前に開いた受信機を閉じ_給電を切ってから機材を返す()
    {
        var (usb, _, bus3) = Fake();
        var clock = new FakeClock();
        var satellite = new It930xTuner("test 0", 0, () => Open(usb, "9-52", clock), () => It930xDevice.CloseIfIdle("9-52", TimeSpan.Zero), "15v") { TsProbeMs = 50 };
        var terrestrial = new It930xTuner("test 1", 1, () => Open(usb, "9-52", clock), () => It930xDevice.CloseIfIdle("9-52", TimeSpan.Zero));
        try
        {
            satellite.Tune(ChannelTable.Parse("BS15:16625")!);
            terrestrial.Tune(ChannelTable.Parse("T27")!);
            Assert.AreSequenceEqual(new[] { "W D8D3=01" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
            var sleepsBefore = bus3.Log.Count(line => line == "65 X 28=13");
            var powerOffsBefore = usb.Log.Count(line => line == "W D8C3=01");
            // 流している間に全体の溢れが立つ。次の選局で TS を止めるときに読み、ロックしたあとに TS が届かないので断る
            usb.Registers[It930xBridge.SysBufOverflow] = 1;
            var error = Assert.Throws<TunerUnusableException>(() => satellite.Tune(ChannelTable.Parse("BS01:16400")!));
            Assert.Contains("全体の溢れ (0xDA39) 1", error.Message);
            // 受信機 0 をスリープにし、給電を切った。受信機 1 が使っているので、機材は開いたまま
            Assert.IsGreaterThan(sleepsBefore, bus3.Log.Count(line => line == "65 X 28=13"));
            Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
            Assert.AreEqual(0, terrestrial.Device!.LnbUsers);
            Assert.AreEqual(powerOffsBefore, usb.Log.Count(line => line == "W D8C3=01"));
        }
        finally
        {
            satellite.Dispose();
            terrestrial.Dispose();
        }
    }

    /// <summary>
    /// **受信機が流しているまま機材を閉じても (エージェントを止めるとき)、入力を閉じて EP 0x84 をリセットしてから読み出しを止め、そのあと受信機をスリープにして電源を切る。**
    /// 読む側がいないまま、入力に TS を入れない (読み出しを先に止めると、ブリッジのバッファが溢れて電源を抜くまで戻らない)
    /// </summary>
    [TestMethod]
    public void 流しているまま閉じても_入力を閉じてから読み出しを止め_そのあと受信機をスリープにする()
    {
        var (usb, _, _) = Fake();
        byte[] packet = [It930xBridge.SyncBytes[0], 0x01, 0x00, 0x10, .. new byte[184]];
        usb.TsSource = () => packet;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-51", new FakeClock()), () => It930xDevice.CloseIfIdle("9-51", TimeSpan.Zero));
        tuner.Tune(ChannelTable.Parse("T27")!);
        var buffer = new byte[188];
        var got = 0;
        while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);

        // エージェントを止めるとき (Program.cs の ApplicationStopped) と同じく、選局を返さないまま全部閉じる
        It930xDevice.CloseAll(port => port == "9-51");
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        var disabled = log.LastIndexOf("W DA4C=00");
        var stopped = log.IndexOf("TS 閉じる");
        Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, log.Skip(disabled).Take(7), SequenceOrder.InAnyOrder);
        Assert.IsGreaterThan(disabled, stopped);
        // 入力を閉じたあとは、読み出しを止めるまで入力を開け直さない
        Assert.DoesNotContain("W DA4C=01", log.Skip(disabled).Take(stopped - disabled));
        // 受信機のスリープ (I2C) と電源を切るのは、読み出しを止めたあと
        var slept = log.FindIndex(stopped, line => line.StartsWith("I2C W", StringComparison.Ordinal));
        Assert.IsGreaterThan(stopped, slept);
        Assert.AreEqual("W D8C3=01", log[^1]);
        // 流していた出口は終わる (読み出し側は残りを読んだら 0 を返す)
        var drained = new byte[4096];
        while (tuner.Output.Read(drained, 0, drained.Length) > 0) { }
    }

    /// <summary>
    /// **エージェントを止めるとき (It930xDevice.Shutdown) は、選局を離すより先に、入力を閉じてから読み出しを止める。** 閉じたときの溢れを記録に出し、
    /// それからは開かない。あとで選局を離しても (TunerPool.CloseAll)、閉じた機材には書かない
    /// </summary>
    [TestMethod]
    public void 止めるときは選局を離す前に入力を閉じてから読み出しを止め_それからは開かない()
    {
        var (usb, _, _) = Fake();
        byte[] packet = [It930xBridge.SyncBytes[0], 0x01, 0x00, 0x10, .. new byte[184]];
        usb.TsSource = () => packet;
        var opens = 0;
        var tuner = new It930xTuner("test", 0, () =>
        {
            opens++;
            return Open(usb, "9-60", new FakeClock());
        }, () => It930xDevice.CloseIfIdle("9-60", TimeSpan.Zero));
        tuner.Tune(ChannelTable.Parse("T27")!);
        var buffer = new byte[188];
        var got = 0;
        while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);

        // Program.cs の ApplicationStopping と同じく、選局を返さないまま止める
        It930xDevice.Shutdown(port => port == "9-60");
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        var disabled = log.LastIndexOf("W DA4C=00");
        var stopped = log.IndexOf("TS 閉じる");
        Assert.IsGreaterThan(-1, disabled);
        Assert.IsGreaterThan(disabled, stopped);
        Assert.DoesNotContain("W DA4C=01", log.Skip(disabled).Take(stopped - disabled));
        Assert.AreEqual("W D8C3=01", log[^1]);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-60")).ToList();
        Assert.IsTrue(lines.Any(text => text.Contains("TS の入力を閉じました (全体の溢れ (0xDA39) 0、入力ごとの溢れ (0xDA57・0xDA8B〜) 0 0 0 0 0)")));

        // あとで選局を離しても、閉じた機材の受信機には書かない
        tuner.Dispose();
        int written;
        lock (usb.Log) written = usb.Log.Count;
        Assert.AreEqual(log.Count, written);
        // 止めたあとは開き直さない
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
        Assert.Contains("エージェントを止めている", error.Message);
        Assert.AreEqual(2, opens);
        lock (usb.Log) written = usb.Log.Count;
        Assert.AreEqual(log.Count, written);
    }

    /// <summary>
    /// **閉じるときに入力を閉じられなかったら、受信機をスリープにして電源を切ってから読み出しを止める。** 入力が開いたままなら、TS が入らなくなるまで読み続ける
    /// </summary>
    [TestMethod]
    public void 入力を閉じられなければ_受信機をスリープにして電源を切ってから読み出しを止める()
    {
        var (usb, _, _) = Fake();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-61", new FakeClock()), () => It930xDevice.CloseIfIdle("9-61", TimeSpan.Zero));
        tuner.Tune(ChannelTable.Parse("T27")!);
        int before;
        lock (usb.Log) before = usb.Log.Count;
        // 入力 0 を閉じる書き込みに応答しない (It930xException)
        usb.OnNote = line =>
        {
            if (line == "W DA4C=00") usb.Silent = 1;
        };
        It930xDevice.Shutdown(port => port == "9-61");
        List<string> log;
        lock (usb.Log) log = [.. usb.Log.Skip(before)];
        var stopped = log.IndexOf("TS 閉じる");
        var slept = log.FindIndex(line => line.StartsWith("I2C W", StringComparison.Ordinal));
        var powerOff = log.IndexOf("W D8C3=01");
        Assert.IsGreaterThan(-1, slept);
        Assert.IsGreaterThan(slept, powerOff);
        Assert.IsGreaterThan(powerOff, stopped);
        // 読み出しを止めたあとには書かない (スリープと電源は済んでいる)
        Assert.IsFalse(log.Skip(stopped + 1).Any(line => line.StartsWith('W') || line.StartsWith("I2C", StringComparison.Ordinal)));
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-61")).ToList();
        Assert.IsTrue(lines.Any(text => text.Contains("TS の入力を閉じられなかったので")));
        tuner.Dispose();
    }

    /// <summary>
    /// **EP 0x84 の読み出しが IOException でない例外で終わっても、入力を全部閉じる** (スレッドごと落ちて、入力を開けたまま読む側がいなくならない)
    /// </summary>
    [TestMethod]
    public void EP_0x84_の読み出しが_IOException_でない例外で終わっても入力を全部閉じる()
    {
        var (usb, _, _) = Fake();
        using var fail = new ManualResetEventSlim();
        usb.TsSource = () => fail.IsSet ? throw new InvalidOperationException("分ける処理の不具合") : null;
        var device = Open(usb, "9-62", new FakeClock());
        try
        {
            Stream(device, 0);
            int opened;
            lock (usb.Log) opened = usb.Log.LastIndexOf("W DA5A=1F");
            fail.Set();
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
            List<string> after;
            do
            {
                Thread.Sleep(5);
                lock (usb.Log) after = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
            }
            while (after.Count < 7 && DateTime.UtcNow < deadline);
            Assert.IsTrue(device.Faulted);
            Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, after, SequenceOrder.InAnyOrder);

            // 読み出しが失敗した機材では、受信をやり直さない (--tune)。読む側がいないので、転送要求も入力も出し直さない
            Assert.IsFalse(device.RestartStream("テスト"));
            lock (usb.Log) after = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
            Assert.DoesNotContain("W DA4C=01", after);
            Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, after, SequenceOrder.InAnyOrder);
        }
        finally
        {
            device.Release();
        }
    }

    [TestMethod]
    public void EP_0x84_の読み出しが失敗したら_返されるのを待たずに入力を全部閉じる()
    {
        var (usb, _, _) = Fake();
        using var fail = new ManualResetEventSlim();
        usb.TsSource = () => fail.IsSet ? throw new IOException("fake-it930x の EP 0x84 の読み出しが失敗しました") : null;
        var device = Open(usb, "9-43", new FakeClock());
        try
        {
            Stream(device, 0);
            int opened;
            lock (usb.Log) opened = usb.Log.LastIndexOf("W DA5A=1F");
            fail.Set();
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
            while (!device.Faulted && DateTime.UtcNow < deadline) Thread.Sleep(5);
            Assert.IsTrue(device.Faulted);
            // 使っている側はまだ返していないが、読む側のいない入力を開けたままにしない
            List<string> after;
            do
            {
                Thread.Sleep(5);
                lock (usb.Log) after = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
            }
            while (after.Count < 7 && DateTime.UtcNow < deadline);
            Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, after, SequenceOrder.InAnyOrder);
        }
        finally
        {
            device.Release();
        }
    }

    /// <summary>受信機を開いて、出口を付ける (TS を流している受信機に入るので、最初の 1 つなら入力を開ける)</summary>
    internal static It930xTsOutput Stream(It930xDevice device, int receiver)
    {
        device.Frontend(receiver);
        var output = new It930xTsOutput();
        device.Attach(receiver, output);
        return output;
    }

    /// <summary>TS の経路のレジスタ (5 つの入力で共有するもの) への書き込み</summary>
    internal static bool TsRouteWrite(string line)
    {
        if (!line.StartsWith('W') || line.Length < 6 || !uint.TryParse(line.AsSpan(2, 4), System.Globalization.NumberStyles.HexNumber, null, out var address)) return false;
        return address is (>= 0xDA00 and <= 0xDAFF) or (>= 0xDD00 and <= 0xDDFF);
    }

    [TestMethod]
    public void 選局しても捨ててもブリッジの_TS_の経路には書かず_その受信機の出口だけを付け外しする()
    {
        var (usb, bus1, _) = Fake();
        var clock = new FakeClock();
        var u = It930x.Find(0x0511, 0x084E)!;
        // PX-MLT5U の受信機 2 は TS 入力 1 (仕様書 1.2)。入力 1 のパケットだけがこの受信機に届く
        byte[] packet = [It930xBridge.SyncBytes[1], 0x01, 0x00, 0x10, .. new byte[184]];
        byte[] other = [It930xBridge.SyncBytes[0], 0x01, 0x00, 0x10, .. new byte[184]];
        usb.TsSource = () => [.. packet, .. other, .. packet, .. other];
        var tuner = new It930xTuner("test", 2, () => Open(usb, "9-3", clock, u), () => It930xDevice.CloseIfIdle("9-3", TimeSpan.Zero));
        tuner.Tune(ChannelTable.Parse("T27")!);
        int opened;
        lock (usb.Log) opened = usb.Log.LastIndexOf("W DA5A=1F");
        Assert.IsTrue(tuner.Tuned);
        Assert.Contains("64 X 17=06", bus1.Log);
        Assert.IsTrue(tuner.Signal()!.Locked);
        var buffer = new byte[188];
        var got = 0;
        while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);
        Assert.AreEqual((byte)0x47, buffer[0]);
        // 選局の間、ブリッジの TS の経路には書かない (入力は開いたときから全部開いている)
        List<string> during;
        lock (usb.Log) during = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
        Assert.IsEmpty(during);
        tuner.Dispose();
        // スリープの最後 (仕様書 2.4) と、入力を全部閉じてから読み出しを止め、電源を切って閉じる
        Assert.Contains("64 X 17=01", bus1.Log);
        Assert.IsGreaterThan(usb.Log.LastIndexOf("W DA1D=00"), usb.Log.IndexOf("TS 閉じる"));
        Assert.AreEqual("W D8C3=01", usb.Log[^1]);
    }

    [TestMethod]
    public void ロックしなければ同期しなかった文で失敗にする()
    {
        var (usb, _, bus3) = Fake();
        bus3[0x65].Status = _ => 0x10;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-4", new FakeClock()), () => It930xDevice.CloseIfIdle("9-4", TimeSpan.Zero));
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.AreEqual(ITuneDevice.SyncFailed, error.Message);
            Assert.IsFalse(tuner.Tuned);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>LNB の給電 (GPIOH11 の値。IT930x の仕様書 7.2・8) の書き込みを、開いたときの設定のあとから取り出す</summary>
    private static List<string> LnbWrites(FakeIt930x usb)
    {
        lock (usb.Log)
        {
            var setup = usb.Log.IndexOf("W D8D5=01");
            return [.. usb.Log.Skip(setup + 2).Where(line => line.StartsWith("W D8D3=", StringComparison.Ordinal))];
        }
    }

    [TestMethod]
    public void 衛星は_TSID_で選局し_15V_なら_LNB_の給電を入れる()
    {
        var (usb, _, bus3) = Fake();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-7", new FakeClock()), () => It930xDevice.CloseIfIdle("9-7", TimeSpan.Zero), "15v");
        tuner.Tune(ChannelTable.Parse("BS15:16625")!);
        Assert.IsTrue(tuner.Tuned);
        // 給電を入れてから選局する (GPIOH11 ← 1。IT930x の仕様書 8)
        Assert.AreSequenceEqual(new[] { "W D8D3=01" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        Assert.Contains("65 T E9=40F100", bus3.Log);
        Assert.Contains("65 X 17=0C", bus3.Log);
        Assert.IsTrue(tuner.Signal()!.Locked);
        Assert.IsNotNull(tuner.SatelliteStreams());
        tuner.Dispose();
        // 受信機を閉じるときは給電を求めない (仕様書 10.3 の手順 4)。そのあと電源を切る
        Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        Assert.Contains("65 X 28=13", bus3.Log);
        Assert.AreEqual("W D8C3=01", usb.Log[^1]);
    }

    [TestMethod]
    public void LNB_の給電は求める受信機が_0_と_1_の間で変わるときだけ書く()
    {
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var tuners = new[] { 0, 1 }.Select(receiver =>
            new It930xTuner($"test {receiver}", receiver, () => Open(usb, "9-8", clock), () => It930xDevice.CloseIfIdle("9-8", TimeSpan.Zero), "15v")).ToList();
        try
        {
            tuners[0].Tune(ChannelTable.Parse("BS15:16625")!);
            tuners[1].Tune(ChannelTable.Parse("BS01:16400")!);
            // 2 つ目の受信機が求めても書かない (給電は 5 つの受信機で 1 つ。IT930x の仕様書 8)
            Assert.AreSequenceEqual(new[] { "W D8D3=01" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
            Assert.AreEqual(2, tuners[0].Device!.LnbUsers);
            // 1 つ目が地上波に替わっても、2 つ目が求めているので切らない
            tuners[0].Tune(ChannelTable.Parse("T27")!);
            Assert.AreSequenceEqual(new[] { "W D8D3=01" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
            // 最後の 1 つが求めなくなったら切る
            tuners[1].Dispose();
            Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        }
        finally
        {
            foreach (var tuner in tuners) tuner.Dispose();
        }
    }

    [TestMethod]
    public void LNB_を設定していなければ衛星でも給電しない()
    {
        var (usb, _, _) = Fake();
        var tuner = new It930xTuner("test", 2, () => Open(usb, "9-9", new FakeClock()), () => It930xDevice.CloseIfIdle("9-9", TimeSpan.Zero), "");
        try
        {
            tuner.Tune(ChannelTable.Parse("CS4")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.IsEmpty(LnbWrites(usb));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 衛星を選局できなければ給電の要求を取り下げる()
    {
        var (usb, _, bus3) = Fake();
        bus3[0x65].SatelliteStatus = _ => 0x00;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-11", new FakeClock()), () => It930xDevice.CloseIfIdle("9-11", TimeSpan.Zero), "15v");
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15:16625")!));
            Assert.AreEqual(ITuneDevice.SyncFailed, error.Message);
            Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>
    /// 給電を入れたあとの最初の書き込みで <paramref name="act"/> を呼ぶ (選局の途中で、止めるために機材を閉じる形を作る)。
    /// <c>Shutdown</c> は選局が終わるのを待たないので、実機では別のスレッドから割り込む。偽物では同じスレッドで呼ぶ (ブリッジのロックは入れ直せる)
    /// </summary>
    private static void AfterLnbOn(FakeIt930x usb, Action act)
    {
        // 選局しているスレッドの書き込みだけを見る (EP 0x84 の読み出しのスレッドの読み書きは飛ばす)
        var tuning = Environment.CurrentManagedThreadId;
        var on = false;
        usb.OnNote = line =>
        {
            if (Environment.CurrentManagedThreadId != tuning) return;
            if (line == "W D8D3=01")
            {
                on = true;
                return;
            }
            // 選局の書き込み (I2C) から。給電を入れたあとに溢れを読むのは、読めなくても続ける
            if (!on || !line.StartsWith("I2C", StringComparison.Ordinal)) return;
            usb.OnNote = null;
            act();
        };
    }

    /// <summary>
    /// **選局が失敗したのと同じころに止めるために閉じられても、元の失敗を返し、閉じた機材には書かない**。
    /// 閉じるときに給電を切れず、給電の要求が残っていると、選局の失敗の後始末が閉じた USB に給電の取り下げを書き、ObjectDisposedException で元の失敗が消えていた
    /// </summary>
    [TestMethod]
    public void 選局の失敗と同じころに止めるために閉じられても_元の失敗を返し_閉じた機材には書かない()
    {
        var (usb, _, _) = Fake(disposedThrows: true);
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-70", new FakeClock()), () => It930xDevice.CloseIfIdle("9-70", TimeSpan.Zero), "15v");
        AfterLnbOn(usb, () =>
        {
            // 閉じるときに給電を切る書き込みに応答しない。給電の要求は残ったまま閉じる
            usb.OnNote = line =>
            {
                if (line == "W D8D3=00") usb.Silent = 1;
            };
            It930xDevice.Shutdown(port => port == "9-70");
            throw new IOException("選局の途中で応答がありません (偽物)");
        });
        // 閉じた USB に書けば ObjectDisposedException になる (偽物も UsbFsDevice と同じ)。元の失敗のまま返る
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15:16625")!));
        Assert.AreEqual("選局の途中で応答がありません (偽物)", error.Message);
        Assert.IsTrue(usb.Disposed);
        Assert.AreEqual(1, tuner.Device!.LnbUsers);
        // 給電を切ろうとしたのは閉じたときの 1 回だけ
        Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        tuner.Dispose();
    }

    /// <summary>
    /// **選局の途中で止めるために閉じられたら、閉じた USB に書いた失敗は止めたことが分かる文で返す** (ObjectDisposedException のまま返さない)。閉じた機材には書かない
    /// </summary>
    [TestMethod]
    public void 選局の途中で止めるために閉じられたら_止めたことが分かる失敗を返す()
    {
        var (usb, _, _) = Fake(disposedThrows: true);
        var opens = 0;
        var tuner = new It930xTuner("test", 0, () =>
        {
            opens++;
            return Open(usb, "9-71", new FakeClock());
        }, () => It930xDevice.CloseIfIdle("9-71", TimeSpan.Zero), "15v");
        AfterLnbOn(usb, () => It930xDevice.Shutdown(port => port == "9-71"));
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15:16625")!));
        Assert.AreEqual("止めるので、選局の途中で PLEX PX-MLT5PE (9-71) を閉じました", error.Message);
        Assert.IsExactInstanceOfType<ObjectDisposedException>(error.InnerException);
        // 止めるために閉じたときは、開き直して選局し直さない
        Assert.AreEqual(1, opens);
        Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        tuner.Dispose();
    }

    [TestMethod]
    public void LNB_の_11V_は機材を開かずに断る()
    {
        var tuner = new It930xTuner("test", 0, () => throw new InvalidOperationException("開かない"), lnb: "11v");
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15")!));
        Assert.Contains("15V だけ", error.Message);
    }

    [TestMethod]
    public void 同じ受信機で地上波と衛星を切り替える()
    {
        var (usb, _, bus3) = Fake();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-10", new FakeClock()), () => It930xDevice.CloseIfIdle("9-10", TimeSpan.Zero), "15v");
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            tuner.Tune(ChannelTable.Parse("BS15:16625")!);
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            // ISDB-T → ISDB-S → ISDB-T の起動 (仕様書 10.1)。間にそれぞれのスリープ
            var log = bus3.Log;
            var modes = log.Where(line => line.StartsWith("65 X 17=", StringComparison.Ordinal)).ToList();
            Assert.AreSequenceEqual(new[] { "65 X 17=01", "65 X 17=06", "65 X 17=01", "65 X 17=0C", "65 X 17=01", "65 X 17=06" }, modes, SequenceOrder.InAnyOrder);
            // 地上波に戻ったら給電を切る
            Assert.AreSequenceEqual(new[] { "W D8D3=01", "W D8D3=00" }, LnbWrites(usb), SequenceOrder.InAnyOrder);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void J83B_は_SKY_の名前で選局し_初めてのときに全受信機を整合を保つ設定にする()
    {
        var (usb, bus1, bus3) = Fake();
        var clock = new FakeClock();
        var ground = new It930xTuner("test 1", 1, () => Open(usb, "9-12", clock), () => It930xDevice.CloseIfIdle("9-12", TimeSpan.Zero));
        var cable = new It930xTuner("test 0", 0, () => Open(usb, "9-12", clock), () => It930xDevice.CloseIfIdle("9-12", TimeSpan.Zero), "15v");
        try
        {
            // 受信機 1 は地上波で動作中
            ground.Tune(ChannelTable.Parse("T27")!);
            cable.Tune(ChannelTable.Parse("H40")!);
            Assert.IsTrue(cable.Tuned);
            Assert.AreEqual(346_750_000u, cable.CableFrequency);
            Assert.Contains("65 X 17=08", bus3.Log);
            Assert.IsTrue(cable.Signal()!.Locked);
            // J.83B は衛星ではないので、LNB の給電は要求しない
            Assert.IsEmpty(LnbWrites(usb));

            // まだ使っていない受信機 2・3・4 は、整合を保つ設定で初期化して待機させる (仕様書 4.8。初期化の手順 2 が 02)
            Assert.Contains("64 U 67=02", bus1.Log);
            Assert.Contains("6C U 67=02", bus3.Log);
            Assert.Contains("64 U 67=02", bus3.Log);
            // 選局する受信機 0 と、動作中の受信機 1 は初期化し直さない
            Assert.AreEqual(1, bus3.Log.Count(line => line == "65 X 10=01"));
            Assert.AreEqual(1, bus1.Log.Count(line => line == "6C X 10=01"));
            // 動作中の受信機 1 は、止めるときに 67 の bit1 を立てる (仕様書 4.7)
            ground.Dispose();
            var stop = bus1.Log.LastIndexOf("6C U 74=02");
            Assert.AreSequenceEqual(new[] { "6C U 74=02", "6C U 67?", "6C U 67=02" }, bus1.Log.Skip(stop).Take(3), SequenceOrder.InAnyOrder);

            // 2 回目からは、ほかの受信機に触らない
            var bus1Lines = bus1.Log.Count;
            cable.Tune(ChannelTable.Parse("H41")!);
            Assert.AreEqual(bus1Lines, bus1.Log.Count);
            Assert.AreEqual(3, bus3.Log.Count(line => line.EndsWith(" X 10=01", StringComparison.Ordinal)));
        }
        finally
        {
            ground.Dispose();
            cable.Dispose();
        }
    }

    [TestMethod]
    public void ずらして送られることがあるチャンネルは両方の周波数を試し_次はロックしたほうを先にする()
    {
        var (usb, _, bus3) = Fake();
        var demod = bus3[0x65];
        // H44 は 372750 kHz。ずらした 374950 kHz (+2.2 MHz) でだけロックする (仕様書 7.1)
        demod.CableStatus = _ =>
        {
            var khz = demod.Tuner.GetValueOrDefault((byte)0x70) | (demod.Tuner.GetValueOrDefault((byte)0x71) << 8) | ((demod.Tuner.GetValueOrDefault((byte)0x72) & 0x0F) << 16);
            return khz == 374950 ? (byte)0x01 : (byte)0x00;
        };
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-13", new FakeClock()), () => It930xDevice.CloseIfIdle("9-13", TimeSpan.Zero));
        try
        {
            tuner.Tune(ChannelTable.Parse("H44")!);
            Assert.AreEqual(374_950_000u, tuner.CableFrequency);
            Assert.AreEqual(2, bus3.Log.Count(line => line.StartsWith("65 U 68=", StringComparison.Ordinal)));
            // 次は、前にロックしたずらした周波数から試す
            bus3.Log.Clear();
            tuner.Tune(ChannelTable.Parse("H44")!);
            Assert.AreEqual(1, bus3.Log.Count(line => line.StartsWith("65 U 68=", StringComparison.Ordinal)));
            Assert.AreEqual(374_950_000u, tuner.CableFrequency);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void J83B_がどちらの周波数でもロックしなければ同期しなかった文で失敗にする()
    {
        var (usb, _, bus3) = Fake();
        bus3[0x65].CableStatus = _ => 0x00;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-14", new FakeClock()), () => It930xDevice.CloseIfIdle("9-14", TimeSpan.Zero));
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("H11")!));
            Assert.AreEqual(ITuneDevice.SyncFailed, error.Message);
            Assert.IsNull(tuner.CableFrequency);
            Assert.AreEqual(2, bus3.Log.Count(line => line.StartsWith("65 U 68=", StringComparison.Ordinal)));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    public void 設定の_it930x_の受信機は地上波と衛星と_CATV_と_SKY_を受けられる()
    {
        Assert.AreSequenceEqual(new[] { "GR", "BS", "CS", "CATV", "SKY" }, DeviceProbe.Receivable("it930x:4-12.1:0"), SequenceOrder.InAnyOrder);
        // 形式が違えば it930x: の受信機として扱わない
        Assert.IsNull(DeviceProbe.Receivable("it930x:4-12.1:9"));
    }

    [TestMethod]
    public void 周波数は_kHz_に丸めて渡す()
    {
        // T13 は 473,142,857 Hz → 473,143 kHz (仕様書 5.1 の 473143 + (N - 13) × 6000)
        Assert.AreEqual(473143u, ChannelTable.Khz(ChannelTable.Parse("T13")!.Frequency));
        Assert.AreEqual(473143u + 49 * 6000, ChannelTable.Khz(ChannelTable.Parse("T62")!.Frequency));
    }

    // ---------------------------------------------------------------------
    // 設定の device と自動検出
    // ---------------------------------------------------------------------

    [TestMethod]
    public void 設定の_device_は_it930x_ポート_受信機()
    {
        Assert.AreEqual(("1-2.3", 4), It930x.Parse("it930x:1-2.3:4"));
        Assert.AreEqual("it930x:1-2.3:4", It930x.Device("1-2.3", 4));
        Assert.IsNull(It930x.Parse("it930x:1-2.3:5"));
        Assert.IsNull(It930x.Parse("it930x:1-2.3"));
        Assert.IsNull(It930x.Parse("it930x:foo:0"));
        Assert.IsNull(It930x.Parse("asicen:1-2:0"));
    }

    [TestMethod]
    public void 挿さっている機材は受信機_5_つを_it930x_のチューナーとして挙げる()
    {
        var found = It930x.Specs([("1-2", Pe), ("4-12.1", It930x.Find(0x0511, 0x084E)!)]);

        Assert.AreSequenceEqual(new string?[]
            {
                "it930x:1-2:0", "it930x:1-2:1", "it930x:1-2:2", "it930x:1-2:3", "it930x:1-2:4",
                "it930x:4-12.1:0", "it930x:4-12.1:1", "it930x:4-12.1:2", "it930x:4-12.1:3", "it930x:4-12.1:4",
            }, found.Select(spec => spec.Device));
        Assert.AreEqual("PLEX PX-MLT5PE 1-2 #0", found[0].Name);
        Assert.AreEqual("PLEX PX-MLT5U 4-12.1 #4", found[9].Name);
        // 最初に選ぶ種別は地上波・BS・CS (CATV と SKY は受けられるが、最初からは選ばない)。「使う」で並ぶ
        Assert.IsTrue(found.All(spec => spec.Types.SequenceEqual(["GR", "BS", "CS"]) && !spec.Disabled));
        // 名前は重ならない (チューナーを名前で見分ける)
        Assert.AreEqual(10, found.Select(spec => spec.Name).Distinct().Count());
        Assert.IsEmpty(It930x.Specs([]));
    }

    [TestMethod]
    public void sysfs_の_MLT5_系を自動検出の形式で挙げる()
    {
        // sysfs は Linux だけ (It930xTests の sysfs のテストと同じ)
        if (OperatingSystem.IsWindows()) return;
        var dir = Directory.CreateTempSubdirectory("it930xdetect");
        try
        {
            void Usb(string name, string vendor, string product)
            {
                var at = Directory.CreateDirectory(Path.Combine(dir.FullName, name)).FullName;
                File.WriteAllText(Path.Combine(at, "idVendor"), vendor + "\n");
                File.WriteAllText(Path.Combine(at, "idProduct"), product + "\n");
            }
            Usb("3-1", "0511", "024e");
            Usb("3-2", "0511", "0051");
            var found = It930x.Specs(It930x.Found(new SysfsUsbHost(dir.FullName), null));
            Assert.AreEqual(5, found.Count);
            Assert.AreEqual("it930x:3-1:4", found[4].Device);
            // 受けられる種別も返す (設定の画面が SKY を選ばせる)
            Assert.AreSequenceEqual(new[] { "GR", "BS", "CS", "CATV", "SKY" }, DeviceProbe.Receivable("it930x:3-1:4")!, SequenceOrder.InAnyOrder);
        }
        finally
        {
            dir.Delete(true);
        }
    }

    // ---------------------------------------------------------------------
    // スリープからの復帰 (#3522)。開いたままの機材のファームウェアが止まったら、次に使うときに開き直す
    // ---------------------------------------------------------------------

    /// <summary>PX-MLT5PE の偽の受信機につなぐポート。開くたびに新しい偽のブリッジを返す</summary>
    private static FakeIt930xPort Port() => new((1, new FakeCxdBus(0x6C, 0x64)), (3, new FakeCxdBus(0x65, 0x6C, 0x64)));

    private static It930xDevice Open(FakeIt930xPort port, string name, FakeClock clock) =>
        It930xDevice.Acquire(name, () => (port.Open(), Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code);

    private static It930xTuner Tuner(FakeIt930xPort port, string name, FakeClock clock, int receiver = 0) =>
        new($"test {receiver}", receiver, () => Open(port, name, clock), () => It930xDevice.CloseIfIdle(name, TimeSpan.Zero));

    private static List<string> Lines(string port) => [.. Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains(port))];

    private static List<string> Snapshot(FakeIt930x usb)
    {
        lock (usb.Log) return [.. usb.Log];
    }

    /// <summary>
    /// **開いたままの機材のファームウェアが止まっていたら (スリープからの復帰で初期化された)、1 回の選局の中で開き直して選局し直す。**
    /// 選局の I2C が失敗したら QUERYINFO で確かめ、止まっていれば機材を返す。止まった機材を閉じるときは、入力を閉じて電源を切るだけで受信機には書かない
    /// </summary>
    [TestMethod]
    public void ファームウェアが止まっていたら_1_回の選局の中で開き直して選局する()
    {
        var port = Port();
        var tuner = Tuner(port, "22-1", new FakeClock());
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            var before = tuner.Device!;
            var old = port.Last;
            old.PowerLoss();
            tuner.Tune(ChannelTable.Parse("T27")!);

            Assert.IsTrue(tuner.Tuned);
            Assert.AreEqual(2, port.Opens);
            Assert.IsTrue(before.Lost);
            Assert.IsTrue(before.Closed);
            Assert.AreNotSame(before, tuner.Device);
            var log = Snapshot(old);
            // 選局の I2C に状態 0xFF が返り、QUERYINFO で確かめる (0 が返る)
            var failed = log.FindIndex(line => line.StartsWith("0xFF 0x002", StringComparison.Ordinal));
            var check = log.LastIndexOf("QUERYINFO");
            Assert.IsGreaterThan(-1, failed);
            Assert.IsGreaterThan(failed, check);
            // 閉じるときは入力を閉じ、受信機 (I2C) には書かずに電源を切る
            var closing = log.Skip(check + 1).ToList();
            Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, closing.Take(7), SequenceOrder.InAnyOrder);
            Assert.IsFalse(closing.Any(line => line.StartsWith("I2C", StringComparison.Ordinal) || line.StartsWith("0xFF", StringComparison.Ordinal)));
            Assert.AreEqual("W D8C3=01", closing[^1]);
            Assert.IsTrue(old.Disposed);
            // 開き直した機材は、ファームウェアを読み込み直して起動した
            var reopened = Snapshot(port.Last);
            Assert.Contains("BOOT", reopened);
            Assert.IsTrue(reopened.Any(line => line.StartsWith("SCATTER", StringComparison.Ordinal)));
            var lines = Lines("22-1");
            Assert.IsTrue(lines.Any(text => text.Contains("ファームウェアが止まっています (開いたときのバージョン 1.4.0.0。QUERYINFO のバージョンが 0 です)")));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>**止まった機材を閉じるとき、入力を閉じられなければ、ほかには何も書かない** (電源を切る書き込みも送らない)</summary>
    [TestMethod]
    public void ファームウェアが止まった機材の入力を閉じられなければ_ほかには何も書かずに閉じる()
    {
        var port = Port();
        var tuner = Tuner(port, "22-2", new FakeClock());
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            var old = port.Last;
            old.PowerLoss();
            // 入力 0 を閉じる書き込みに応答しない
            old.OnNote = line =>
            {
                if (line == "W DA4C=00") old.Silent = 1;
            };
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            var log = Snapshot(old);
            var tried = log.LastIndexOf("W DA4C=00");
            Assert.IsGreaterThan(log.LastIndexOf("QUERYINFO"), tried);
            Assert.IsFalse(log.Skip(tried + 1).Any(line => line.StartsWith('W') || line.StartsWith("I2C", StringComparison.Ordinal)));
            Assert.IsTrue(Lines("22-2").Any(text => text.Contains("TS の入力も閉じられなかったので、ほかには何も書かずに閉じます")));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>
    /// **コマンドが一時的に時間切れになっても、ファームウェアが動いていれば開き直さない。** その受信機の失敗のままにし、ほかの受信機は流し続ける。
    /// 遅れて届いた応答は、QUERYINFO の前に捨てる
    /// </summary>
    [TestMethod]
    public void 一時的な時間切れでもファームウェアが動いていれば開き直さず_ほかの受信機は流し続ける()
    {
        byte[] packet = [It930xBridge.SyncBytes[0], 0x01, 0x00, 0x10, .. new byte[184]];
        var port = Port();
        port.TsSource = () => packet;
        port.Prepare = usb => usb.KeepLate = true;
        var clock = new FakeClock();
        var streaming = Tuner(port, "22-3", clock);
        var other = Tuner(port, "22-3", clock, 1);
        try
        {
            streaming.Tune(ChannelTable.Parse("T27")!);
            var usb = port.Last;
            // 受信機 1 の最初の I2C に応答しない (応答は次の読み出しで遅れて届く)
            var armed = 1;
            usb.OnNote = line =>
            {
                if (line.StartsWith("I2C", StringComparison.Ordinal) && Interlocked.Exchange(ref armed, 0) == 1) usb.Silent = 1;
            };
            var error = Assert.Throws<IOException>(() => other.Tune(ChannelTable.Parse("T22")!));
            Assert.Contains("応答がありません", error.Message);
            Assert.AreEqual(1, port.Opens);
            Assert.IsFalse(streaming.Device!.Faulted);
            // I2C の時間切れのあとに QUERYINFO で確かめた
            var log = Snapshot(usb);
            Assert.IsGreaterThan(log.FindIndex(line => line.StartsWith("I2C", StringComparison.Ordinal)), log.LastIndexOf("QUERYINFO"));
            // 流している受信機の TS は届き続ける (終わっていれば 0 が返る)
            var buffer = new byte[188 * 4];
            var got = 0;
            while (got < buffer.Length)
            {
                var read = streaming.Output.Read(buffer, got, buffer.Length - got);
                Assert.IsGreaterThan(0, read);
                got += read;
            }
            Assert.IsTrue(streaming.Tuned);
            // 次の選局は同じ機材のまま通る
            other.Tune(ChannelTable.Parse("T22")!);
            Assert.AreEqual(1, port.Opens);
        }
        finally
        {
            streaming.Dispose();
            other.Dispose();
        }
    }

    /// <summary>
    /// **ファームウェアが止まっていて開き直しても起動しなければ、1 回の選局で開くのは 1 回 (USB を開き直してのやり直しを含めて 2 回) だけ。**
    /// そのあとの数秒は開き直さずに、前の失敗を返す (電源のオン/オフを続けない)
    /// </summary>
    [TestMethod]
    // 断る期限と止まった時刻はプロセスで 1 つの表にあり、ファームウェアが止まったと確かめた機材は、自分の時計で期限を過ぎたほかのポートの項目を消す。
    // 偽の時計はテストごとに進み方が違うので、並べて流すと、ほかのテストがこのテストの期限を消すことがある。ほかのテストと並べない
    [DoNotParallelize]
    public async Task 開き直しても起動しなければ_1_回の選局で開くのは_1_回で_しばらくは開き直さない()
    {
        var port = Port();
        var clock = new FakeClock();
        var tuner = Tuner(port, "22-4", clock);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            port.Last.PowerLoss();
            port.Prepare = usb => usb.BootFails = true;
            var error = Assert.Throws<It930xException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("起動しませんでした", error.Message);
            // 最初に開いたものと、開き直した 1 回 (USB を開き直してのやり直しで 2 つ)
            Assert.AreEqual(3, port.Opens);
            Assert.IsTrue(port[1].Disposed);
            Assert.IsTrue(port[2].Disposed);

            var held = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains($"{It930xDevice.OpenFailureHoldMs / 1000} 秒は開き直しません", held.Message);
            Assert.AreEqual(3, port.Opens);

            clock.Sleep(It930xDevice.OpenFailureHoldMs);
            Assert.Throws<It930xException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.AreEqual(5, port.Opens);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>
    /// **開くときに EP 0x81 に残っている応答は、最初のコマンドの前に捨てる。** 前のハンドルの応答 (データの無い 5 バイト) を、QUERYINFO の応答と取り違えない
    /// </summary>
    [TestMethod]
    public void 開くときに残っている応答は最初のコマンドの前に捨てる()
    {
        var port = Port();
        port.Prepare = usb =>
        {
            byte[] stale = [0x04, 0x05, 0xFF, 0x00, 0x00];
            var checksum = FakeIt930x.Sum(stale.AsSpan(1, 2));
            stale[^2] = (byte)(checksum >> 8);
            stale[^1] = (byte)checksum;
            usb.Late(stale);
        };
        var device = Open(port, "22-5", new FakeClock());
        try
        {
            Assert.AreEqual(1, port.Opens);
            Assert.IsFalse(device.Faulted);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("22-5", TimeSpan.Zero);
        }
    }

    /// <summary>
    /// **開く途中でブリッジのコマンドが失敗したら、USB を閉じて開き直し、1 回だけやり直す。** やり直すときは、最初のコマンドの前に EP 0x02 と EP 0x81 のストールをクリアする。
    /// REBOOT は送らない
    /// </summary>
    [TestMethod]
    public void 開く途中でコマンドが失敗したら_USB_から開き直して_1_回だけやり直す()
    {
        var port = Port();
        // 1 つ目の偽物は、次の段の I2C の設定の最初の書き込みに状態 0xFF を返す (#3522 の「コマンド 0x0001、状態 0xFF」)
        port.Prepare = usb =>
        {
            if (port.Opens > 0) return;
            usb.OnNote = line =>
            {
                if (line == "W F6A7=07") usb.StatusNext = 0xFF;
            };
        };
        var clock = new FakeClock();
        var device = Open(port, "22-6", clock);
        try
        {
            Assert.AreEqual(2, port.Opens);
            Assert.IsTrue(port[0].Disposed);
            Assert.DoesNotContain("CLEAR_HALT 02", Snapshot(port[0]));
            var log = Snapshot(port[1]);
            Assert.AreSequenceEqual(new[] { "CLEAR_HALT 02", "CLEAR_HALT 81", "QUERYINFO" }, log.Take(3), SequenceOrder.InAnyOrder);
            Assert.DoesNotContain("REBOOT", log);
            Assert.Contains(It930xDevice.OpenRetryWaitMs, clock.Sleeps);
            Assert.IsTrue(Lines("22-6").Any(text => text.Contains("コマンド 0x0001") && text.Contains("状態 0xFF") && text.Contains("USB から開き直してもう一度試します")));
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("22-6", TimeSpan.Zero);
        }
    }

    [TestMethod]
    public void やり直しても開けなければ_開くのは_2_回で_どちらの_USB_も閉じる()
    {
        var port = Port();
        port.Prepare = usb => usb.OnNote = line =>
        {
            if (line == "W F6A7=07") usb.StatusNext = 0xFF;
        };
        var error = Assert.Throws<It930xException>(() => Open(port, "22-7", new FakeClock()));
        Assert.Contains("状態 0xFF", error.Message);
        Assert.AreEqual(2, port.Opens);
        Assert.IsTrue(port[0].Disposed);
        Assert.IsTrue(port[1].Disposed);
    }

    /// <summary>
    /// **開き直した機材のファームウェアが、前に止まってから 30 秒のうちにまた止まったら、開き直さずに断る。** 30 秒たてば開き直す
    /// </summary>
    [TestMethod]
    // 断る期限と止まった時刻を、ほかのテストが自分の時計で消さないように並べない (開き直しても起動しなければ〜 と同じ)
    [DoNotParallelize]
    public async Task ファームウェアが_30_秒のうちにまた止まったら開き直さない()
    {
        var port = Port();
        var clock = new FakeClock();
        var tuner = Tuner(port, "22-8", clock);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            port.Last.PowerLoss();
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.AreEqual(2, port.Opens);

            port.Last.PowerLoss();
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("また止まりました", error.Message);
            Assert.Contains("エージェントを再起動するか、PC の電源を入れ直してください", error.Message);
            Assert.AreEqual(2, port.Opens);

            clock.Sleep(It930xDevice.LostReopenWindowMs);
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.AreEqual(3, port.Opens);

            // 開き直してから 5 秒でまた止まっても、開き直すのは前に開き直してから 30 秒たってから
            clock.Sleep(5000);
            port.Last.PowerLoss();
            Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.AreEqual(3, port.Opens);
            clock.Sleep(It930xDevice.LostReopenWindowMs);
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.AreEqual(4, port.Opens);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>**閉じた機材のチューナーから信号や TMCC を読んでも、例外にせずに空を返す** (閉じた USB の ObjectDisposedException を外に出さない)</summary>
    [TestMethod]
    public void 閉じた機材のチューナーの読み値は例外にしない()
    {
        var port = Port();
        var tuner = Tuner(port, "22-9", new FakeClock());
        tuner.Tune(ChannelTable.Parse("T27")!);
        It930xDevice.CloseAll(name => name == "22-9");
        Assert.IsNull(tuner.Signal());
        Assert.IsNull(tuner.SatelliteStreams());
        Assert.IsEmpty(tuner.Notes());
        Assert.IsEmpty(tuner.Diagnose());
        tuner.Dispose();
    }

    /// <summary>CPU の復帰遅延の上限を記録し、取り下げをテストの時計で進める機材を開く</summary>
    private static It930xDevice Open(FakeIt930x usb, string port, FakeClock clock, StepClock latency, List<(bool On, bool UsbClosed)> calls, It930xModel? model = null)
    {
        var device = It930xDevice.Acquire(port, () => (usb, model ?? Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code,
            latency: on => calls.Add((on, usb.Disposed)));
        device.LatencyClock = latency;
        return device;
    }

    [TestMethod]
    [DataRow(0x024E)]
    [DataRow(0x084E)]
    public void 受信を始めたら上限を要求し_機材を閉じると取り下げる(int product)
    {
        var port = $"9-latency-{product:X4}";
        var model = It930x.Find(0x0511, product)!;
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var latency = new StepClock();
        var calls = new List<(bool On, bool UsbClosed)>();
        var device = Open(usb, port, clock, latency, calls, model);
        try
        {
            _ = Stream(device, 0);
            Assert.AreSequenceEqual(new[] { (true, false) }, calls, SequenceOrder.InAnyOrder);
            _ = Stream(device, 1);
            device.Detach(1);
            device.Detach(0);
            Assert.AreSequenceEqual(new[] { (true, false) }, calls, SequenceOrder.InAnyOrder);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        Assert.AreSequenceEqual(new[] { (true, false), (false, true) }, calls, SequenceOrder.InAnyOrder);
        // 閉じるときに待っていた取り下げはやめる (あとから 2 回目を取り下げない)
        latency.Advance(TimeSpan.FromMinutes(1));
        Assert.AreSequenceEqual(new[] { (true, false), (false, true) }, calls, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void TS_を流していない機材では上限を要求しない()
    {
        const string port = "9-latency-idle";
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var latency = new StepClock();
        var calls = new List<(bool On, bool UsbClosed)>();
        // カードだけを使うときも機材は開いたままになるが、TS は流れない
        var device = Open(usb, port, clock, latency, calls);
        try
        {
            latency.Advance(TimeSpan.FromMinutes(1));
            Assert.IsEmpty(calls);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        Assert.IsEmpty(calls);
    }

    [TestMethod]
    public void 最後の_TS_が終わって_30_秒たつと_機材を開いたままでも上限を取り下げる()
    {
        const string port = "9-latency-grace";
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var latency = new StepClock();
        var calls = new List<(bool On, bool UsbClosed)>();
        var device = Open(usb, port, clock, latency, calls);
        try
        {
            _ = Stream(device, 0);
            _ = Stream(device, 1);
            // 最後の受信機が終わるまでは取り下げない
            device.Detach(0);
            latency.Advance(TimeSpan.FromMinutes(1));
            Assert.AreSequenceEqual(new[] { (true, false) }, calls, SequenceOrder.InAnyOrder);
            device.Detach(1);
            latency.Advance(TimeSpan.FromSeconds(29));
            Assert.AreSequenceEqual(new[] { (true, false) }, calls, SequenceOrder.InAnyOrder);
            latency.Advance(TimeSpan.FromSeconds(1));
            // 機材はカードのために開いたまま (usb.Disposed は false) でも取り下げる
            Assert.AreSequenceEqual(new[] { (true, false), (false, false) }, calls, SequenceOrder.InAnyOrder);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        latency.Advance(TimeSpan.FromMinutes(1));
        Assert.AreSequenceEqual(new[] { (true, false), (false, false) }, calls, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 取り下げを待つ間に流し直すと_要求を残したまま新しい_30_秒を数える()
    {
        const string port = "9-latency-restart";
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var latency = new StepClock();
        var calls = new List<(bool On, bool UsbClosed)>();
        var device = Open(usb, port, clock, latency, calls);
        try
        {
            _ = Stream(device, 0);
            device.Detach(0);
            latency.Advance(TimeSpan.FromSeconds(10));
            _ = Stream(device, 0);
            // 前の 30 秒が来ても取り下げない
            latency.Advance(TimeSpan.FromSeconds(20));
            Assert.AreSequenceEqual(new[] { (true, false) }, calls, SequenceOrder.InAnyOrder);
            device.Detach(0);
            latency.Advance(TimeSpan.FromSeconds(29));
            Assert.AreSequenceEqual(new[] { (true, false) }, calls, SequenceOrder.InAnyOrder);
            latency.Advance(TimeSpan.FromSeconds(1));
            Assert.AreSequenceEqual(new[] { (true, false), (false, false) }, calls, SequenceOrder.InAnyOrder);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        Assert.AreSequenceEqual(new[] { (true, false), (false, false) }, calls, SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 上限を要求したあとに例外が出ても_30_秒後に要求を取り下げる()
    {
        const string port = "9-latency-fault";
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var latency = new StepClock();
        var requested = false;
        var device = It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code,
            latency: on =>
            {
                requested = on;
                if (on) throw new IOException("ログを書けませんでした");
            });
        device.LatencyClock = latency;
        try
        {
            Assert.Throws<IOException>(() => Stream(device, 0));
            Assert.IsTrue(requested);
            latency.Advance(TimeSpan.FromSeconds(30));
            Assert.IsFalse(requested);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        Assert.IsFalse(requested);
    }

    public TestContext TestContext { get; set; }
}
