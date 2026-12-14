namespace Denpa.Agent.Tests;

/*
 * IT930x の機材 (It930xDevice.cs)、ブリッジの I2C と GPIO (It930xBridge.cs)、設定の device の形と自動検出 (It930x.cs)。
 * 偽のブリッジ (It930xFakes.cs) の I2C を、偽の復調器とチューナー (Cxd2856Fakes.cs) につなぐ。
 * ブリッジのレジスタのアドレスは ITE の SDK (brRegister.h・brVariable.h) のもの、値と順は仕様書 (denpa-spec の cxd2856/spec.md) の節。
 */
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

    [Test]
    public async Task 機種ごとの受信機の割り当ては仕様書_1_2_の表()
    {
        var u = It930x.Find(0x0511, 0x084E)!;
        var dtv = It930x.Find(0x0511, 0x924E)!;
        await Assert.That(Pe.Receivers.Select(r => (r.I2cBus, r.DemodAddress, r.TsInput))).IsEquivalentTo(new (byte, byte, int)[]
        {
            (3, 0x65, 0), (1, 0x6C, 1), (1, 0x64, 2), (3, 0x6C, 3), (3, 0x64, 4),
        });
        await Assert.That(u.Receivers.Select(r => r.TsInput)).IsEquivalentTo(new[] { 4, 3, 1, 2, 0 });
        await Assert.That(u.Receivers.Select(r => (r.I2cBus, r.DemodAddress))).IsEquivalentTo(Pe.Receivers.Select(r => (r.I2cBus, r.DemodAddress)));
        await Assert.That(dtv.Receivers).IsEquivalentTo(Pe.Receivers);
    }

    [Test]
    public async Task I2C_は_GENERIC_WRITE_と_GENERIC_READ_で_8_ビットのアドレスを渡す()
    {
        var (usb, _, bus3) = Fake();
        var bridge = new It930xBridge(usb, _ => { });
        bridge.I2cWrite(3, 0x65, [0x00, 0x00]);
        bridge.I2cWrite(3, 0x65, [0xFD]);
        var read = bridge.I2cRead(3, 0x65, 1);
        await Assert.That(read).IsEquivalentTo(new byte[] { 0x90 });
        // 偽のブリッジは 8 ビットのアドレス (0xCA) を受けて 7 ビット (0x65) に戻して控える
        await Assert.That(usb.Log).IsEquivalentTo(new[] { "I2C W 3 65 0000", "I2C W 3 65 FD", "I2C R 3 65 1" });
        await Assert.That(bus3.Log).IsEquivalentTo(new[] { "65 T 00=00", "65 T FD?" });
        Assert.Throws<ArgumentOutOfRangeException>(() => bridge.I2cWrite(3, 0x65, new byte[It930xBridge.MaxI2cWrite + 1]));
        Assert.Throws<ArgumentOutOfRangeException>(() => bridge.I2cRead(3, 0x65, It930xBridge.MaxI2cRead + 1));
    }

    [Test]
    public async Task 次の段の_I2C_の欄は受信機の番号で並ぶ()
    {
        var usb = new FakeIt930x();
        var bridge = new It930xBridge(usb, _ => { });
        usb.Registers[It930xBridge.EepromValid] = 1;
        var valid = bridge.ConfigureReceivers(Pe.Receivers);
        await Assert.That(valid).IsEqualTo((byte)1);
        await Assert.That(usb.Log).IsEquivalentTo(new[]
        {
            // I2C の速さ (IT930x の仕様書 4.2)
            "W F6A7=07", "W F103=07",
            // 端子の駆動の強さ (IT9300_initialize)
            "W D833=01", "W D830=00", "W D831=01", "W D832=00",
            // 受信機 0〜4 の T の 8 ビットのアドレスとバス (IT930x の仕様書 4.2・5.1)
            "W 4975=CA", "W 4971=03", "W 4974=D8", "W 4970=01", "W 4973=C8", "W 496F=01", "W 4972=D8", "W 496E=03", "W 4964=C8", "W 4963=03",
            "R 4979 1",
        });
    }

    [Test]
    public async Task 開くとファームウェアのあとに_GPIO_を設定して電源を入れる()
    {
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var device = Open(usb, "9-1", clock);
        try
        {
            var log = usb.Log.Where(line => line.StartsWith("W D8", StringComparison.Ordinal)).ToList();
            await Assert.That(log).IsEquivalentTo(new[]
            {
                "W D833=01", "W D830=00", "W D831=01", "W D832=00",
                // 開いたとき (IT930x の仕様書 7.2): GPIOH7 = 1 (電源を切る)、GPIOH2 = 0 (リセット中)、GPIOH11 = 0 (LNB を切る)。出力にする・有効・値の順
                "W D8C4=01", "W D8C5=01", "W D8C3=01",
                "W D8B8=01", "W D8B9=01", "W D8B7=00",
                "W D8D4=01", "W D8D5=01", "W D8D3=00",
                // 電源を入れる: GPIOH7 ← 0、80 ms、GPIOH2 ← 1、20 ms
                "W D8C3=00", "W D8B7=01",
            });
            // BOOT のあと 20 ms (SDK)、GPIO のあと 20 ms (仕様書 11)、電源の 80 ms と 20 ms (IT930x の仕様書 7.2)
            await Assert.That(clock.Sleeps).IsEquivalentTo(new[] { 20, 20, 80, 20 });
            // 受信機には、使うまで触らない
            await Assert.That(usb.Log.Any(line => line.StartsWith("I2C", StringComparison.Ordinal))).IsFalse();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-1", TimeSpan.Zero);
        }
        // 閉じると電源を切る (IT930x の仕様書 7.2: GPIOH2 ← 0、GPIOH7 ← 1)
        await Assert.That(usb.Log.Where(line => line.StartsWith("W D8", StringComparison.Ordinal)).TakeLast(2)).IsEquivalentTo(new[] { "W D8B7=00", "W D8C3=01" });
    }

    [Test]
    public async Task 閉じ終えるまで同じポートを開き直さない()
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
            if (!reached.Wait(TimeSpan.FromSeconds(10))) throw new InvalidOperationException("開き直すスレッドが Acquire に入らなかった");
            if (!SpinWait.SpinUntil(() => opened.IsSet || (reopening.ThreadState & ThreadState.WaitSleepJoin) != 0, TimeSpan.FromSeconds(10)))
            {
                throw new InvalidOperationException("開き直すスレッドがロックで止まらず、USB も開かなかった");
            }
        };
        try
        {
            It930xDevice.CloseIfIdle("9-6", TimeSpan.Zero);
            await Assert.That(started).IsEqualTo(1);
            await Assert.That(reopening.Join(TimeSpan.FromSeconds(10))).IsTrue();
            await Assert.That(failure).IsNull();
            // 開き直した側が USB を開いたのは、古いほうの電源断 (GPIOH7 ← 1) のあと
            await Assert.That(openedAfterPowerOff).IsTrue();
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            await Assert.That(log.Last(line => line.StartsWith("W D8C3=", StringComparison.Ordinal))).IsEqualTo("W D8C3=00");
            await Assert.That(log.Last(line => line.StartsWith("W D8B7=", StringComparison.Ordinal))).IsEqualTo("W D8B7=01");
        }
        finally
        {
            usb.OnNote = null;
            second?.Release();
            It930xDevice.CloseIfIdle("9-6", TimeSpan.Zero);
        }
    }

    [Test]
    public async Task 受信機の一部が初期化できなくてもほかの受信機は使える()
    {
        var (usb, bus1, _) = Fake();
        bus1[0x64].ChipId = 0x00;
        var device = Open(usb, "9-2", new FakeClock());
        try
        {
            var error = Assert.Throws<IOException>(() => device.Frontend(2));
            await Assert.That(error.Message).Contains("受信機 2 を初期化できません");
            await Assert.That(((CxdReceiver)device.Frontend(1)).Chip.ChipId).IsEqualTo((byte)0x90);
            // 失敗した受信機は、次にもう一度試す
            bus1[0x64].ChipId = 0x91;
            await Assert.That(((CxdReceiver)device.Frontend(2)).Chip.ChipId).IsEqualTo((byte)0x91);
            await Assert.That(device.Faulted).IsFalse();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("9-2", TimeSpan.Zero);
        }
    }

    [Test]
    public async Task 開くと_EP_0x84_の転送要求を出し_最初の受信機が流し始めるときに入力を全部開け_閉じるときは入力を閉じてから読み出しを止める()
    {
        var (usb, _, _) = Fake();
        var device = Open(usb, "9-27", new FakeClock());
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        // TS の経路の設定は入力を閉じたところから (ConfigureTs)。電源を入れてから転送要求を出す (TS 65536 64)
        var configured = log.IndexOf("W DA7C=67");
        var reading = log.IndexOf($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}");
        await Assert.That(log.IndexOf("W DA4C=00")).IsLessThan(configured);
        await Assert.That(reading).IsGreaterThan(configured);
        await Assert.That(reading).IsGreaterThan(log.LastIndexOf("W D8B7=01"));
        // 転送要求を出す前に、受信の始めの手順 (IT930x の仕様書 6.4): 0xDA1D の bit0 ← 1、EP 0x84 を読む、bit0 ← 0、EP 0x84 のリセット
        await Assert.That(log.Skip(log.LastIndexOf("W D8B7=01") + 1).Take(reading - log.LastIndexOf("W D8B7=01") - 1))
            .IsEquivalentTo(new[] { "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00", "CLEAR_HALT 84" });
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-27")).ToList();
        await Assert.That(lines.Any(text => text.Contains("受信の始めに、ブリッジの TS のバッファを捨てました (EP 0x84 から 512 バイト)"))).IsTrue();
        // 機材を開いただけでは入力を開けない (電源を入れただけで初期化していない復調器の入力が溢れたため)
        await Assert.That(log).DoesNotContain("W DA4C=01");
        // 受信機を開いただけでも開けない (選局してから流し始めるまでの間に、入力に TS を入れない)
        device.Frontend(0);
        lock (usb.Log) log = [.. usb.Log];
        await Assert.That(log).DoesNotContain("W DA4C=01");
        // 最初の受信機が流し始めるときに、入力 0〜4 を全部開ける
        device.Attach(0, new It930xTsOutput());
        lock (usb.Log) log = [.. usb.Log];
        var opened = log.IndexOf("W DA4C=01");
        await Assert.That(opened).IsGreaterThan(reading);
        await Assert.That(log.Skip(opened).Take(6)).IsEquivalentTo(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" });
        // 2 つ目の受信機では開け直さない
        device.Frontend(1);
        device.Attach(1, new It930xTsOutput());
        lock (usb.Log) log = [.. usb.Log];
        await Assert.That(log.Count(line => line == "W DA4C=01")).IsEqualTo(1);
        device.Release();
        It930xDevice.CloseIfIdle("9-27", TimeSpan.Zero);
        lock (usb.Log) log = [.. usb.Log];
        // 閉じるときは、入力を全部閉じて EP 0x84 をリセットし (DRV_ResetRxPort)、読み出しを止めてから電源を切る
        var disabled = log.LastIndexOf("W DA4C=00");
        await Assert.That(log.Skip(disabled).Take(7)).IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });
        await Assert.That(log.IndexOf("TS 閉じる")).IsGreaterThan(disabled);
        await Assert.That(log[^1]).IsEqualTo("W D8C3=01");
    }

    [Test]
    public async Task EP_0x84_の読み出しを始められなければ_入力を開けずに開くのを失敗にする()
    {
        var (usb, _, _) = Fake();
        usb.TsOpenFails = true;
        var error = Assert.Throws<IOException>(() => Open(usb, "9-28", new FakeClock()));
        await Assert.That(error.Message).Contains("読み出しを始められませんでした");
        await Assert.That(usb.Log).DoesNotContain("W DA4C=01");
    }

    [Test]
    public async Task 開くときに溢れが立っていれば_SDK_の順で_TS_の経路をリセットし直してから転送要求を出す()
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
        await Assert.That(log.Skip(configured + 1).Take(overflow.Length)).IsEquivalentTo(overflow);
        var reset = log.IndexOf("W DA4C=00", configured);
        await Assert.That(reset).IsGreaterThan(configured + overflow.Length + 1);
        await Assert.That(log.Skip(configured + 1 + overflow.Length).Take(reset - configured - 1 - overflow.Length).All(line => line.StartsWith("R ", StringComparison.Ordinal))).IsTrue();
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
        await Assert.That(log.Skip(reset).Take(expected.Length)).IsEquivalentTo(expected);
        // リセットし直してから電源を入れ、EP 0x84 の転送要求を出す
        await Assert.That(log.IndexOf($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}")).IsGreaterThan(reset + expected.Length);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-40")).ToList();
        await Assert.That(lines.Any(text => text.Contains("開いたときに TS のバッファが溢れていました") && text.Contains("入力ごとの溢れ (0xDA57・0xDA8B〜) 0 0 1 0 0、受信機 2"))).IsTrue();
        // 溢れていた行には、前のファームウェアが動いていたかと、TS の経路の状態 (残りのバッファ・落ちたパケット・EP 0x84) を添える
        var opened = lines.Single(text => text.Contains("開いたときに TS のバッファが溢れていました"));
        await Assert.That(opened).Contains("開いたとき、ファームウェアは動いていませんでした");
        await Assert.That(opened).Contains("ブリッジ: 残りのバッファ");
        await Assert.That(opened).Contains("落ちたパケット (0xDA21)");
        await Assert.That(opened).Contains("EP 0x84 (bit 5)");
        await Assert.That(lines.Any(text => text.Contains("リセットしても溢れたままです") && text.Contains("次の選局で、ロックしたあとに TS が届くかを確かめます"))).IsTrue();
    }

    /// <summary>
    /// **開いたときに前のファームウェアが動いていて溢れていたら、その行に「REBOOT した」と添える** (PX-W3PE4。#1578)。
    /// 前のドライバーかプロセスがファームウェアを動かしたまま離れたのかを、エージェントの回で溢れたのかと分けて読むため
    /// </summary>
    [Test]
    public async Task 開いたときに前のファームウェアが動いていて溢れていれば_そう添える()
    {
        var (usb, _, _) = Fake();
        usb.Running = FakeIt930x.BootVersion;
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(usb, "9-81", new FakeClock());
        device.Release();
        It930xDevice.CloseIfIdle("9-81", TimeSpan.Zero);
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-81")).ToList();
        var opened = lines.Single(text => text.Contains("開いたときに TS のバッファが溢れていました"));
        await Assert.That(opened).Contains("開いたとき、前のファームウェアが動いていました (REBOOT した)");
        await Assert.That(opened).Contains("ブリッジ: 残りのバッファ");
    }

    /// <summary>
    /// **溢れの記録には、その前に溢れを読んだときの操作と、そこからの時間と、そのときの値を添える。** 溢れは選局や止めるときにしか読まないので、
    /// 初めて立ったのがどの操作のあとからどの操作までの間かを、記録から分けるため。閉じて開き直しても、このプロセスで前に読んだものと比べる
    /// </summary>
    [Test]
    public async Task 溢れの記録には前に溢れを読んだときの操作と値を添える()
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
        await Assert.That(stopped).Contains("ms 前 (受信機 0 の TS を流し始めるとき) で、そのときは溢れていませんでした");
        var opened = lines.Single(text => text.Contains("開いたときに TS のバッファが溢れていました"));
        await Assert.That(opened).Contains("ms 前 (閉じるとき) で、そのときは全体の溢れ (0xDA39) 1、入力ごとの溢れ (0xDA57・0xDA8B〜) 0 0 0 0 0 でした");
    }

    [Test]
    public async Task 開いたときの溢れは_機材ごとに_1_回だけ_denpa_に送る()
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
        await Assert.That(opened.Count).IsEqualTo(3);
        await Assert.That(sent.Count(text => text.Contains("開いたときに TS のバッファが溢れていました"))).IsEqualTo(2);
    }

    [Test]
    public async Task 開くときに溢れていなければ読むだけでリセットし直さない()
    {
        var (usb, _, _) = Fake();
        var device = Open(usb, "9-41", new FakeClock());
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        device.Release();
        It930xDevice.CloseIfIdle("9-41", TimeSpan.Zero);
        // TS の入力の設定と、NULL パケットを落とす表 (最後は入力 4 の PID のオフセット。IT930x の仕様書 6.2) を書いたあと
        var configured = log.IndexOf("W DA89=00");
        await Assert.That(log.Skip(configured + 1).Take(4)).IsEquivalentTo(new[] { "R DA39 1", "R DA57 1", "R DA8B 4", "W D8C3=00" });
    }

    [Test]
    public async Task 溢れが下りれば記録に出して続ける()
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
        await Assert.That(lines.Any(text => text.Contains("溢れが下りました"))).IsTrue();
        await Assert.That(lines.Any(text => text.Contains("リセットしても溢れたまま"))).IsFalse();
    }

    /// <summary>
    /// **全体の溢れが立ったままで、ロックしても TS が届かなければ選局を断り、そのあとは受信機に触らずに断る** (PX-MLT8PE。2026-11-12)。
    /// 30 秒待たせずにほかのチューナーへ回させる。断った受信機は閉じる。機材は、カードなどほかに使っている側がいる間は開いたままで、閉じるまで断り続ける
    /// </summary>
    [Test]
    public async Task 全体の溢れが立ったままでロックしても_TS_が届かなければ選局を断り_そのあとは受信機に触らずに断る()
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
            await Assert.That(error.Message).Contains("全体の溢れ (0xDA39) 1");
            await Assert.That(error.Message).Contains("電源を抜いて入れ直してください");
            await Assert.That(tuner.Tuned).IsFalse();
            await Assert.That(card.Jammed).IsNotNull();
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-50")).ToList();
            await Assert.That(lines.Any(text => text.Contains("次の選局で、ロックしたあとに TS が届くかを確かめます"))).IsTrue();
            await Assert.That(lines.Any(text => text.Contains("受信機 0 がロックしてから") && text.Contains("TS が届きませんでした") && text.Contains("この機材の受信機では選局しません"))).IsTrue();
            // 断る前に、受信を 1 回だけやり直した (開いたときと合わせて、EP 0x84 のリセットは 2 回)
            await Assert.That(lines.Count(text => text.Contains("受信をやり直します"))).IsEqualTo(1);
            int resets;
            lock (usb.Log) resets = usb.Log.Count(line => line == "CLEAR_HALT 84");
            await Assert.That(resets).IsEqualTo(2);

            // 確かめたあとは、ほかの受信機も触らずに断る
            int before;
            lock (usb.Log) before = usb.Log.Count;
            Assert.Throws<TunerUnusableException>(() => other.Tune(ChannelTable.Parse("T27")!));
            List<string> after;
            lock (usb.Log) after = [.. usb.Log.Skip(before)];
            await Assert.That(after.Any(line => line.StartsWith("I2C", StringComparison.Ordinal))).IsFalse();
        }
        finally
        {
            tuner.Dispose();
            other.Dispose();
            card.Release();
            It930xDevice.CloseIfIdle("9-50", TimeSpan.Zero);
        }
        // 最後は機材を閉じた (電源を切る書き込みが最後)
        await Assert.That(usb.Log[^1]).IsEqualTo("W D8C3=01");
    }

    /// <summary>
    /// **全体の溢れが立ったままでも、ロックしたあとに TS が届けば、その機材を使い続ける** (PX-W3PE5。2026-11-15。開いたときに全体の溢れだけが立ち、入力ごとの溢れは 0 だった)。
    /// 確かめるのは溢れが変わるまでの 1 回で、次の選局は待たずに流す
    /// </summary>
    [Test]
    public async Task 全体の溢れが立ったままでも_TS_が届けば使い続ける()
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
            await Assert.That(tuner.Tuned).IsTrue();
            await Assert.That(tuner.Device!.Jammed).IsNull();
            await Assert.That(tuner.Device!.Unconfirmed).IsNull();
            var buffer = new byte[188];
            var got = 0;
            while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);
            await Assert.That(buffer[0]).IsEqualTo((byte)0x47);

            tuner.Tune(ChannelTable.Parse("T22")!);
            await Assert.That(tuner.Tuned).IsTrue();
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-53")).ToList();
            await Assert.That(lines.Count(text => text.Contains("TS が届きました (") && text.Contains("連続性の飛び 0 回") && text.Contains("。この機材の受信機で選局を続けます"))).IsEqualTo(1);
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
    [Test]
    public async Task 全体の溢れが立ったままで_TS_が届かなければ受信をやり直し_届けば使い続ける()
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
            await Assert.That(tuner.Tuned).IsTrue();
            await Assert.That(tuner.Device!.Jammed).IsNull();
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            // 入力を閉じてから転送要求を取り消し (TS 閉じる)、バッファを捨て、EP 0x84 をリセットして出し直し、入力を開け直す
            var opened = log.IndexOf("W DA5A=1F");
            var stopped = log.FindIndex(opened, line => line == "TS 閉じる");
            await Assert.That(stopped).IsGreaterThan(-1);
            await Assert.That(log.Skip(opened + 1).Take(stopped - opened - 1).Where(TsRouteWrite))
                .IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });
            await Assert.That(log.Skip(stopped + 1).Take(8)).IsEquivalentTo(new[]
            {
                "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00", "CLEAR_HALT 84", $"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}",
            });
            await Assert.That(log.Skip(stopped + 9).Where(TsRouteWrite).Take(6))
                .IsEquivalentTo(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" });
            var buffer = new byte[188];
            var got = 0;
            while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);
            await Assert.That(buffer[0]).IsEqualTo((byte)0x47);
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-55")).ToList();
            await Assert.That(lines.Any(text => text.Contains("受信をやり直します"))).IsTrue();
            await Assert.That(lines.Any(text => text.Contains("TS が届きました (") && text.Contains("この機材の受信機で選局を続けます"))).IsTrue();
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
    [Test]
    public async Task 全体の溢れが立ったままで_TS_が欠けて届けば届かないときと同じに断る()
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
            await Assert.That(error.Message).Contains("TS が届かないか欠けています");
            await Assert.That(tuner.Tuned).IsFalse();
            await Assert.That(card.Jammed).IsNotNull();
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-58")).ToList();
            await Assert.That(lines.Count(text => text.Contains("TS が欠けて届くため") && text.Contains("受信をやり直します"))).IsEqualTo(1);
            await Assert.That(lines.Any(text => text.Contains("TS が欠けて届きました (") && text.Contains("この機材の受信機では選局しません"))).IsTrue();
            await Assert.That(lines.Any(text => text.Contains("TS が届きました"))).IsFalse();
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
    [Test]
    public async Task 欠けを数えている間にほかの受信機が受信をやり直したら数え直す()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var resets = 0;
        usb.OnNote = line =>
        {
            if (line == "CLEAR_HALT 84") Interlocked.Increment(ref resets);
        };
        // 受信機 0 の出口ができてから 50 個目のパケットで 1 回飛び (前の選局とのつなぎ目)、300 個目でほかの受信機の代わりに受信をやり直し、やり直したあとの最初のパケットでもう 1 回飛ぶ TS。
        // 遅い機械で 50 個目が数え始める前に来ても、テストは落ちずに確かめが弱まるだけ。300 個目は数える 2 秒 (TsLossMs) のうちに来る (偽物は 1 ms ごとに 1 個)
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
            if (index == 300) restart.Set();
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
            restart.Wait(TimeSpan.FromSeconds(10));
            card.RestartStream("ほかの受信機の TS が届かないため");
        });
        tuner = new It930xTuner("test", 0, () => Open(usb, "9-59", clock), () => It930xDevice.CloseIfIdle("9-59", TimeSpan.Zero)) { TsProbeMs = 500, TsLossMs = 2000 };
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            await other;
            await Assert.That(tuner.Tuned).IsTrue();
            await Assert.That(card.Jammed).IsNull();
            await Assert.That(Volatile.Read(ref jumped)).IsTrue();
            var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-59")).ToList();
            await Assert.That(lines.Count(text => text.Contains("受信をやり直します"))).IsEqualTo(1);
            await Assert.That(lines.Any(text => text.Contains("TS が欠けて届く"))).IsFalse();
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
    [Test]
    public async Task ほかの受信機に_TS_が届いていれば_届かなかった受信機だけの失敗にする()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(usb, "9-54", new FakeClock());
        try
        {
            var suspect = device.Unconfirmed!;
            await Assert.That(device.Confirm(0, suspect, flowing: true, 10)).IsFalse();
            await Assert.That(device.Confirm(1, suspect, flowing: false, 1000)).IsFalse();
            await Assert.That(device.Jammed).IsNull();
            await Assert.That(device.Unconfirmed).IsNull();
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
    [Test]
    public async Task あとから_TS_が届いた受信機があれば_断るのをやめる()
    {
        var (usb, _, _) = Fake();
        usb.Registers[It930xBridge.SysBufOverflow] = 1;
        var device = Open(usb, "9-57", new FakeClock());
        try
        {
            var suspect = device.Unconfirmed!;
            await Assert.That(device.Confirm(1, suspect, flowing: false, 1000)).IsTrue();
            await Assert.That(device.Jammed).IsNotNull();
            await Assert.That(device.Confirm(0, suspect, flowing: true, 1000)).IsFalse();
            await Assert.That(device.Jammed).IsNull();
            await Assert.That(device.Unconfirmed).IsNull();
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
    [Test]
    public async Task 溢れで選局を断るときは前に開いた受信機を閉じ_給電を切ってから機材を返す()
    {
        var (usb, _, bus3) = Fake();
        var clock = new FakeClock();
        var satellite = new It930xTuner("test 0", 0, () => Open(usb, "9-52", clock), () => It930xDevice.CloseIfIdle("9-52", TimeSpan.Zero), "15v") { TsProbeMs = 50 };
        var terrestrial = new It930xTuner("test 1", 1, () => Open(usb, "9-52", clock), () => It930xDevice.CloseIfIdle("9-52", TimeSpan.Zero));
        try
        {
            satellite.Tune(ChannelTable.Parse("BS15:16625")!);
            terrestrial.Tune(ChannelTable.Parse("T27")!);
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01" });
            var sleepsBefore = bus3.Log.Count(line => line == "65 X 28=13");
            var powerOffsBefore = usb.Log.Count(line => line == "W D8C3=01");
            // 流している間に全体の溢れが立つ。次の選局で TS を止めるときに読み、ロックしたあとに TS が届かないので断る
            usb.Registers[It930xBridge.SysBufOverflow] = 1;
            var error = Assert.Throws<TunerUnusableException>(() => satellite.Tune(ChannelTable.Parse("BS01:16400")!));
            await Assert.That(error.Message).Contains("全体の溢れ (0xDA39) 1");
            // 受信機 0 をスリープにし、給電を切った。受信機 1 が使っているので、機材は開いたまま
            await Assert.That(bus3.Log.Count(line => line == "65 X 28=13")).IsGreaterThan(sleepsBefore);
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
            await Assert.That(terrestrial.Device!.LnbUsers).IsEqualTo(0);
            await Assert.That(usb.Log.Count(line => line == "W D8C3=01")).IsEqualTo(powerOffsBefore);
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
    [Test]
    public async Task 流しているまま閉じても_入力を閉じてから読み出しを止め_そのあと受信機をスリープにする()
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
        await Assert.That(log.Skip(disabled).Take(7)).IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });
        await Assert.That(stopped).IsGreaterThan(disabled);
        // 入力を閉じたあとは、読み出しを止めるまで入力を開け直さない
        await Assert.That(log.Skip(disabled).Take(stopped - disabled)).DoesNotContain("W DA4C=01");
        // 受信機のスリープ (I2C) と電源を切るのは、読み出しを止めたあと
        var slept = log.FindIndex(stopped, line => line.StartsWith("I2C W", StringComparison.Ordinal));
        await Assert.That(slept).IsGreaterThan(stopped);
        await Assert.That(log[^1]).IsEqualTo("W D8C3=01");
        // 流していた出口は終わる (読み出し側は残りを読んだら 0 を返す)
        var drained = new byte[4096];
        while (tuner.Output.Read(drained, 0, drained.Length) > 0) { }
    }

    /// <summary>
    /// **エージェントを止めるとき (It930xDevice.Shutdown) は、選局を離すより先に、入力を閉じてから読み出しを止める。** 閉じたときの溢れを記録に出し、
    /// それからは開かない。あとで選局を離しても (TunerPool.CloseAll)、閉じた機材には書かない
    /// </summary>
    [Test]
    public async Task 止めるときは選局を離す前に入力を閉じてから読み出しを止め_それからは開かない()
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
        await Assert.That(disabled).IsGreaterThan(-1);
        await Assert.That(stopped).IsGreaterThan(disabled);
        await Assert.That(log.Skip(disabled).Take(stopped - disabled)).DoesNotContain("W DA4C=01");
        await Assert.That(log[^1]).IsEqualTo("W D8C3=01");
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-60")).ToList();
        await Assert.That(lines.Any(text => text.Contains("TS の入力を閉じました (全体の溢れ (0xDA39) 0、入力ごとの溢れ (0xDA57・0xDA8B〜) 0 0 0 0 0)"))).IsTrue();

        // あとで選局を離しても、閉じた機材の受信機には書かない
        tuner.Dispose();
        int written;
        lock (usb.Log) written = usb.Log.Count;
        await Assert.That(written).IsEqualTo(log.Count);
        // 止めたあとは開き直さない
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
        await Assert.That(error.Message).Contains("エージェントを止めている");
        await Assert.That(opens).IsEqualTo(2);
        lock (usb.Log) written = usb.Log.Count;
        await Assert.That(written).IsEqualTo(log.Count);
    }

    /// <summary>
    /// **閉じるときに入力を閉じられなかったら、受信機をスリープにして電源を切ってから読み出しを止める。** 入力が開いたままなら、TS が入らなくなるまで読み続ける
    /// </summary>
    [Test]
    public async Task 入力を閉じられなければ_受信機をスリープにして電源を切ってから読み出しを止める()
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
        await Assert.That(slept).IsGreaterThan(-1);
        await Assert.That(powerOff).IsGreaterThan(slept);
        await Assert.That(stopped).IsGreaterThan(powerOff);
        // 読み出しを止めたあとには書かない (スリープと電源は済んでいる)
        await Assert.That(log.Skip(stopped + 1).Any(line => line.StartsWith('W') || line.StartsWith("I2C", StringComparison.Ordinal))).IsFalse();
        var lines = Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains("9-61")).ToList();
        await Assert.That(lines.Any(text => text.Contains("TS の入力を閉じられなかったので"))).IsTrue();
        tuner.Dispose();
    }

    /// <summary>
    /// **EP 0x84 の読み出しが IOException でない例外で終わっても、入力を全部閉じる** (スレッドごと落ちて、入力を開けたまま読む側がいなくならない)
    /// </summary>
    [Test]
    public async Task EP_0x84_の読み出しが_IOException_でない例外で終わっても入力を全部閉じる()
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
            await Assert.That(device.Faulted).IsTrue();
            await Assert.That(after).IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });

            // 読み出しが失敗した機材では、受信をやり直さない (--tune)。読む側がいないので、転送要求も入力も出し直さない
            await Assert.That(device.RestartStream("テスト")).IsFalse();
            lock (usb.Log) after = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
            await Assert.That(after).DoesNotContain("W DA4C=01");
            await Assert.That(after).IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });
        }
        finally
        {
            device.Release();
        }
    }

    [Test]
    public async Task EP_0x84_の読み出しが失敗したら_返されるのを待たずに入力を全部閉じる()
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
            await Assert.That(device.Faulted).IsTrue();
            // 使っている側はまだ返していないが、読む側のいない入力を開けたままにしない
            List<string> after;
            do
            {
                Thread.Sleep(5);
                lock (usb.Log) after = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
            }
            while (after.Count < 7 && DateTime.UtcNow < deadline);
            await Assert.That(after).IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });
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

    [Test]
    public async Task 選局しても捨ててもブリッジの_TS_の経路には書かず_その受信機の出口だけを付け外しする()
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
        await Assert.That(tuner.Tuned).IsTrue();
        await Assert.That(bus1.Log).Contains("64 X 17=06");
        await Assert.That(tuner.Signal()!.Locked).IsTrue();
        var buffer = new byte[188];
        var got = 0;
        while (got < buffer.Length) got += tuner.Output.Read(buffer, got, buffer.Length - got);
        await Assert.That(buffer[0]).IsEqualTo((byte)0x47);
        // 選局の間、ブリッジの TS の経路には書かない (入力は開いたときから全部開いている)
        List<string> during;
        lock (usb.Log) during = [.. usb.Log.Skip(opened + 1).Where(TsRouteWrite)];
        await Assert.That(during).IsEmpty();
        tuner.Dispose();
        // スリープの最後 (仕様書 2.4) と、入力を全部閉じてから読み出しを止め、電源を切って閉じる
        await Assert.That(bus1.Log).Contains("64 X 17=01");
        await Assert.That(usb.Log.IndexOf("TS 閉じる")).IsGreaterThan(usb.Log.LastIndexOf("W DA1D=00"));
        await Assert.That(usb.Log[^1]).IsEqualTo("W D8C3=01");
    }

    [Test]
    public async Task ロックしなければ同期しなかった文で失敗にする()
    {
        var (usb, _, bus3) = Fake();
        bus3[0x65].Status = _ => 0x10;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-4", new FakeClock()), () => It930xDevice.CloseIfIdle("9-4", TimeSpan.Zero));
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            await Assert.That(error.Message).IsEqualTo(ITuneDevice.SyncFailed);
            await Assert.That(tuner.Tuned).IsFalse();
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

    [Test]
    public async Task 衛星は_TSID_で選局し_15V_なら_LNB_の給電を入れる()
    {
        var (usb, _, bus3) = Fake();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-7", new FakeClock()), () => It930xDevice.CloseIfIdle("9-7", TimeSpan.Zero), "15v");
        tuner.Tune(ChannelTable.Parse("BS15:16625")!);
        await Assert.That(tuner.Tuned).IsTrue();
        // 給電を入れてから選局する (GPIOH11 ← 1。IT930x の仕様書 8)
        await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01" });
        await Assert.That(bus3.Log).Contains("65 T E9=40F100");
        await Assert.That(bus3.Log).Contains("65 X 17=0C");
        await Assert.That(tuner.Signal()!.Locked).IsTrue();
        await Assert.That(tuner.SatelliteStreams()).IsNotNull();
        tuner.Dispose();
        // 受信機を閉じるときは給電を求めない (仕様書 10.3 の手順 4)。そのあと電源を切る
        await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
        await Assert.That(bus3.Log).Contains("65 X 28=13");
        await Assert.That(usb.Log[^1]).IsEqualTo("W D8C3=01");
    }

    [Test]
    public async Task LNB_の給電は求める受信機が_0_と_1_の間で変わるときだけ書く()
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
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01" });
            await Assert.That(tuners[0].Device!.LnbUsers).IsEqualTo(2);
            // 1 つ目が地上波に替わっても、2 つ目が求めているので切らない
            tuners[0].Tune(ChannelTable.Parse("T27")!);
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01" });
            // 最後の 1 つが求めなくなったら切る
            tuners[1].Dispose();
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
        }
        finally
        {
            foreach (var tuner in tuners) tuner.Dispose();
        }
    }

    [Test]
    public async Task LNB_を設定していなければ衛星でも給電しない()
    {
        var (usb, _, _) = Fake();
        var tuner = new It930xTuner("test", 2, () => Open(usb, "9-9", new FakeClock()), () => It930xDevice.CloseIfIdle("9-9", TimeSpan.Zero), "");
        try
        {
            tuner.Tune(ChannelTable.Parse("CS4")!);
            await Assert.That(tuner.Tuned).IsTrue();
            await Assert.That(LnbWrites(usb)).IsEmpty();
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [Test]
    public async Task 衛星を選局できなければ給電の要求を取り下げる()
    {
        var (usb, _, bus3) = Fake();
        bus3[0x65].SatelliteStatus = _ => 0x00;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-11", new FakeClock()), () => It930xDevice.CloseIfIdle("9-11", TimeSpan.Zero), "15v");
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15:16625")!));
            await Assert.That(error.Message).IsEqualTo(ITuneDevice.SyncFailed);
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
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
    [Test]
    public async Task 選局の失敗と同じころに止めるために閉じられても_元の失敗を返し_閉じた機材には書かない()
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
        await Assert.That(error.Message).IsEqualTo("選局の途中で応答がありません (偽物)");
        await Assert.That(usb.Disposed).IsTrue();
        await Assert.That(tuner.Device!.LnbUsers).IsEqualTo(1);
        // 給電を切ろうとしたのは閉じたときの 1 回だけ
        await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
        tuner.Dispose();
    }

    /// <summary>
    /// **選局の途中で止めるために閉じられたら、閉じた USB に書いた失敗は止めたことが分かる文で返す** (ObjectDisposedException のまま返さない)。閉じた機材には書かない
    /// </summary>
    [Test]
    public async Task 選局の途中で止めるために閉じられたら_止めたことが分かる失敗を返す()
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
        await Assert.That(error.Message).IsEqualTo("止めるので、選局の途中で PLEX PX-MLT5PE (9-71) を閉じました");
        await Assert.That(error.InnerException).IsTypeOf<ObjectDisposedException>();
        // 止めるために閉じたときは、開き直して選局し直さない
        await Assert.That(opens).IsEqualTo(1);
        await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
        tuner.Dispose();
    }

    [Test]
    public async Task LNB_の_11V_は機材を開かずに断る()
    {
        var tuner = new It930xTuner("test", 0, () => throw new InvalidOperationException("開かない"), lnb: "11v");
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15")!));
        await Assert.That(error.Message).Contains("15V だけ");
    }

    [Test]
    public async Task 同じ受信機で地上波と衛星を切り替える()
    {
        var (usb, _, bus3) = Fake();
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-10", new FakeClock()), () => It930xDevice.CloseIfIdle("9-10", TimeSpan.Zero), "15v");
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            tuner.Tune(ChannelTable.Parse("BS15:16625")!);
            tuner.Tune(ChannelTable.Parse("T27")!);
            await Assert.That(tuner.Tuned).IsTrue();
            // ISDB-T → ISDB-S → ISDB-T の起動 (仕様書 10.1)。間にそれぞれのスリープ
            var log = bus3.Log;
            var modes = log.Where(line => line.StartsWith("65 X 17=", StringComparison.Ordinal)).ToList();
            await Assert.That(modes).IsEquivalentTo(new[] { "65 X 17=01", "65 X 17=06", "65 X 17=01", "65 X 17=0C", "65 X 17=01", "65 X 17=06" });
            // 地上波に戻ったら給電を切る
            await Assert.That(LnbWrites(usb)).IsEquivalentTo(new[] { "W D8D3=01", "W D8D3=00" });
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [Test]
    public async Task J83B_は_SKY_の名前で選局し_初めてのときに全受信機を整合を保つ設定にする()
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
            await Assert.That(cable.Tuned).IsTrue();
            await Assert.That(cable.CableFrequency).IsEqualTo(346_750_000u);
            await Assert.That(bus3.Log).Contains("65 X 17=08");
            await Assert.That(cable.Signal()!.Locked).IsTrue();
            // J.83B は衛星ではないので、LNB の給電は要求しない
            await Assert.That(LnbWrites(usb)).IsEmpty();

            // まだ使っていない受信機 2・3・4 は、整合を保つ設定で初期化して待機させる (仕様書 4.8。初期化の手順 2 が 02)
            await Assert.That(bus1.Log).Contains("64 U 67=02");
            await Assert.That(bus3.Log).Contains("6C U 67=02");
            await Assert.That(bus3.Log).Contains("64 U 67=02");
            // 選局する受信機 0 と、動作中の受信機 1 は初期化し直さない
            await Assert.That(bus3.Log.Count(line => line == "65 X 10=01")).IsEqualTo(1);
            await Assert.That(bus1.Log.Count(line => line == "6C X 10=01")).IsEqualTo(1);
            // 動作中の受信機 1 は、止めるときに 67 の bit1 を立てる (仕様書 4.7)
            ground.Dispose();
            var stop = bus1.Log.LastIndexOf("6C U 74=02");
            await Assert.That(bus1.Log.Skip(stop).Take(3)).IsEquivalentTo(new[] { "6C U 74=02", "6C U 67?", "6C U 67=02" });

            // 2 回目からは、ほかの受信機に触らない
            var bus1Lines = bus1.Log.Count;
            cable.Tune(ChannelTable.Parse("H41")!);
            await Assert.That(bus1.Log.Count).IsEqualTo(bus1Lines);
            await Assert.That(bus3.Log.Count(line => line.EndsWith(" X 10=01", StringComparison.Ordinal))).IsEqualTo(3);
        }
        finally
        {
            ground.Dispose();
            cable.Dispose();
        }
    }

    [Test]
    public async Task ずらして送られることがあるチャンネルは両方の周波数を試し_次はロックしたほうを先にする()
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
            await Assert.That(tuner.CableFrequency).IsEqualTo(374_950_000u);
            await Assert.That(bus3.Log.Count(line => line.StartsWith("65 U 68=", StringComparison.Ordinal))).IsEqualTo(2);
            // 次は、前にロックしたずらした周波数から試す
            bus3.Log.Clear();
            tuner.Tune(ChannelTable.Parse("H44")!);
            await Assert.That(bus3.Log.Count(line => line.StartsWith("65 U 68=", StringComparison.Ordinal))).IsEqualTo(1);
            await Assert.That(tuner.CableFrequency).IsEqualTo(374_950_000u);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [Test]
    public async Task J83B_がどちらの周波数でもロックしなければ同期しなかった文で失敗にする()
    {
        var (usb, _, bus3) = Fake();
        bus3[0x65].CableStatus = _ => 0x00;
        var tuner = new It930xTuner("test", 0, () => Open(usb, "9-14", new FakeClock()), () => It930xDevice.CloseIfIdle("9-14", TimeSpan.Zero));
        try
        {
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("H11")!));
            await Assert.That(error.Message).IsEqualTo(ITuneDevice.SyncFailed);
            await Assert.That(tuner.CableFrequency).IsNull();
            await Assert.That(bus3.Log.Count(line => line.StartsWith("65 U 68=", StringComparison.Ordinal))).IsEqualTo(2);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [Test]
    public async Task 設定の_it930x_の受信機は地上波と衛星と_CATV_と_SKY_を受けられる()
    {
        await Assert.That(DeviceProbe.Receivable("it930x:4-12.1:0")).IsEquivalentTo(new[] { "GR", "BS", "CS", "CATV", "SKY" });
        // 形式が違えば it930x: の受信機として扱わない
        await Assert.That(DeviceProbe.Receivable("it930x:4-12.1:9")).IsNull();
    }

    [Test]
    public async Task 周波数は_kHz_に丸めて渡す()
    {
        // T13 は 473,142,857 Hz → 473,143 kHz (仕様書 5.1 の 473143 + (N - 13) × 6000)
        await Assert.That(ChannelTable.Khz(ChannelTable.Parse("T13")!.Frequency)).IsEqualTo(473143u);
        await Assert.That(ChannelTable.Khz(ChannelTable.Parse("T62")!.Frequency)).IsEqualTo(473143u + 49 * 6000);
    }

    // ---------------------------------------------------------------------
    // 設定の device と自動検出
    // ---------------------------------------------------------------------

    [Test]
    public async Task 設定の_device_は_it930x_ポート_受信機()
    {
        await Assert.That(It930x.Parse("it930x:1-2.3:4")).IsEqualTo(("1-2.3", 4));
        await Assert.That(It930x.Device("1-2.3", 4)).IsEqualTo("it930x:1-2.3:4");
        await Assert.That(It930x.Parse("it930x:1-2.3:5")).IsNull();
        await Assert.That(It930x.Parse("it930x:1-2.3")).IsNull();
        await Assert.That(It930x.Parse("it930x:foo:0")).IsNull();
        await Assert.That(It930x.Parse("asicen:1-2:0")).IsNull();
    }

    [Test]
    public async Task 挿さっている機材は受信機_5_つを_it930x_のチューナーとして挙げる()
    {
        var found = It930x.Specs([("1-2", Pe), ("4-12.1", It930x.Find(0x0511, 0x084E)!)]);

        await Assert.That(found.Select(spec => spec.Device)).IsEquivalentTo(
            new string?[]
            {
                "it930x:1-2:0", "it930x:1-2:1", "it930x:1-2:2", "it930x:1-2:3", "it930x:1-2:4",
                "it930x:4-12.1:0", "it930x:4-12.1:1", "it930x:4-12.1:2", "it930x:4-12.1:3", "it930x:4-12.1:4",
            },
            TUnit.Assertions.Enums.CollectionOrdering.Matching);
        await Assert.That(found[0].Name).IsEqualTo("PLEX PX-MLT5PE 1-2 #0");
        await Assert.That(found[9].Name).IsEqualTo("PLEX PX-MLT5U 4-12.1 #4");
        // 最初に選ぶ種別は地上波・BS・CS (CATV と SKY は受けられるが、最初からは選ばない)。「使う」で並ぶ
        await Assert.That(found.All(spec => spec.Types.SequenceEqual(["GR", "BS", "CS"]) && !spec.Disabled)).IsTrue();
        // 名前は重ならない (チューナーを名前で見分ける)
        await Assert.That(found.Select(spec => spec.Name).Distinct().Count()).IsEqualTo(10);
        await Assert.That(It930x.Specs([])).IsEmpty();
    }

    [Test]
    public async Task sysfs_の_MLT5_系を自動検出の形式で挙げる()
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
            await Assert.That(found.Count).IsEqualTo(5);
            await Assert.That(found[4].Device).IsEqualTo("it930x:3-1:4");
            // 受けられる種別も返す (設定の画面が SKY を選ばせる)
            await Assert.That(DeviceProbe.Receivable("it930x:3-1:4")!).IsEquivalentTo(new[] { "GR", "BS", "CS", "CATV", "SKY" });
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
    [Test]
    public async Task ファームウェアが止まっていたら_1_回の選局の中で開き直して選局する()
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

            await Assert.That(tuner.Tuned).IsTrue();
            await Assert.That(port.Opens).IsEqualTo(2);
            await Assert.That(before.Lost).IsTrue();
            await Assert.That(before.Closed).IsTrue();
            await Assert.That(tuner.Device).IsNotSameReferenceAs(before);
            var log = Snapshot(old);
            // 選局の I2C に状態 0xFF が返り、QUERYINFO で確かめる (0 が返る)
            var failed = log.FindIndex(line => line.StartsWith("0xFF 0x002", StringComparison.Ordinal));
            var check = log.LastIndexOf("QUERYINFO");
            await Assert.That(failed).IsGreaterThan(-1);
            await Assert.That(check).IsGreaterThan(failed);
            // 閉じるときは入力を閉じ、受信機 (I2C) には書かずに電源を切る
            var closing = log.Skip(check + 1).ToList();
            await Assert.That(closing.Take(7)).IsEquivalentTo(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" });
            await Assert.That(closing.Any(line => line.StartsWith("I2C", StringComparison.Ordinal) || line.StartsWith("0xFF", StringComparison.Ordinal))).IsFalse();
            await Assert.That(closing[^1]).IsEqualTo("W D8C3=01");
            await Assert.That(old.Disposed).IsTrue();
            // 開き直した機材は、ファームウェアを読み込み直して起動した
            var reopened = Snapshot(port.Last);
            await Assert.That(reopened).Contains("BOOT");
            await Assert.That(reopened.Any(line => line.StartsWith("SCATTER", StringComparison.Ordinal))).IsTrue();
            var lines = Lines("22-1");
            await Assert.That(lines.Any(text => text.Contains("ファームウェアが止まっています (開いたときのバージョン 1.4.0.0。QUERYINFO のバージョンが 0 です)"))).IsTrue();
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>**止まった機材を閉じるとき、入力を閉じられなければ、ほかには何も書かない** (電源を切る書き込みも送らない)</summary>
    [Test]
    public async Task ファームウェアが止まった機材の入力を閉じられなければ_ほかには何も書かずに閉じる()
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
            await Assert.That(tuner.Tuned).IsTrue();
            var log = Snapshot(old);
            var tried = log.LastIndexOf("W DA4C=00");
            await Assert.That(tried).IsGreaterThan(log.LastIndexOf("QUERYINFO"));
            await Assert.That(log.Skip(tried + 1).Any(line => line.StartsWith('W') || line.StartsWith("I2C", StringComparison.Ordinal))).IsFalse();
            await Assert.That(Lines("22-2").Any(text => text.Contains("TS の入力も閉じられなかったので、ほかには何も書かずに閉じます"))).IsTrue();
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
    [Test]
    public async Task 一時的な時間切れでもファームウェアが動いていれば開き直さず_ほかの受信機は流し続ける()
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
            await Assert.That(error.Message).Contains("応答がありません");
            await Assert.That(port.Opens).IsEqualTo(1);
            await Assert.That(streaming.Device!.Faulted).IsFalse();
            // I2C の時間切れのあとに QUERYINFO で確かめた
            var log = Snapshot(usb);
            await Assert.That(log.LastIndexOf("QUERYINFO")).IsGreaterThan(log.FindIndex(line => line.StartsWith("I2C", StringComparison.Ordinal)));
            // 流している受信機の TS は届き続ける (終わっていれば 0 が返る)
            var buffer = new byte[188 * 4];
            var got = 0;
            while (got < buffer.Length)
            {
                var read = streaming.Output.Read(buffer, got, buffer.Length - got);
                await Assert.That(read).IsGreaterThan(0);
                got += read;
            }
            await Assert.That(streaming.Tuned).IsTrue();
            // 次の選局は同じ機材のまま通る
            other.Tune(ChannelTable.Parse("T22")!);
            await Assert.That(port.Opens).IsEqualTo(1);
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
    [Test]
    // 断る期限と止まった時刻はプロセスで 1 つの表にあり、ファームウェアが止まったと確かめた機材は、自分の時計で期限を過ぎたほかのポートの項目を消す。
    // 偽の時計はテストごとに進み方が違うので、並べて流すと、ほかのテストがこのテストの期限を消すことがある。ほかのテストと並べない
    [NotInParallel]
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
            await Assert.That(error.Message).Contains("起動しませんでした");
            // 最初に開いたものと、開き直した 1 回 (USB を開き直してのやり直しで 2 つ)
            await Assert.That(port.Opens).IsEqualTo(3);
            await Assert.That(port[1].Disposed).IsTrue();
            await Assert.That(port[2].Disposed).IsTrue();

            var held = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            await Assert.That(held.Message).Contains($"{It930xDevice.OpenFailureHoldMs / 1000} 秒は開き直しません");
            await Assert.That(port.Opens).IsEqualTo(3);

            clock.Sleep(It930xDevice.OpenFailureHoldMs);
            Assert.Throws<It930xException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            await Assert.That(port.Opens).IsEqualTo(5);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>
    /// **開くときに EP 0x81 に残っている応答は、最初のコマンドの前に捨てる。** 前のハンドルの応答 (データの無い 5 バイト) を、QUERYINFO の応答と取り違えない
    /// </summary>
    [Test]
    public async Task 開くときに残っている応答は最初のコマンドの前に捨てる()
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
            await Assert.That(port.Opens).IsEqualTo(1);
            await Assert.That(device.Faulted).IsFalse();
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
    [Test]
    public async Task 開く途中でコマンドが失敗したら_USB_から開き直して_1_回だけやり直す()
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
            await Assert.That(port.Opens).IsEqualTo(2);
            await Assert.That(port[0].Disposed).IsTrue();
            await Assert.That(Snapshot(port[0])).DoesNotContain("CLEAR_HALT 02");
            var log = Snapshot(port[1]);
            await Assert.That(log.Take(3)).IsEquivalentTo(new[] { "CLEAR_HALT 02", "CLEAR_HALT 81", "QUERYINFO" });
            await Assert.That(log).DoesNotContain("REBOOT");
            await Assert.That(clock.Sleeps).Contains(It930xDevice.OpenRetryWaitMs);
            await Assert.That(Lines("22-6").Any(text => text.Contains("コマンド 0x0001") && text.Contains("状態 0xFF") && text.Contains("USB から開き直してもう一度試します"))).IsTrue();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("22-6", TimeSpan.Zero);
        }
    }

    [Test]
    public async Task やり直しても開けなければ_開くのは_2_回で_どちらの_USB_も閉じる()
    {
        var port = Port();
        port.Prepare = usb => usb.OnNote = line =>
        {
            if (line == "W F6A7=07") usb.StatusNext = 0xFF;
        };
        var error = Assert.Throws<It930xException>(() => Open(port, "22-7", new FakeClock()));
        await Assert.That(error.Message).Contains("状態 0xFF");
        await Assert.That(port.Opens).IsEqualTo(2);
        await Assert.That(port[0].Disposed).IsTrue();
        await Assert.That(port[1].Disposed).IsTrue();
    }

    /// <summary>
    /// **開き直した機材のファームウェアが、前に止まってから 30 秒のうちにまた止まったら、開き直さずに断る。** 30 秒たてば開き直す
    /// </summary>
    [Test]
    // 断る期限と止まった時刻を、ほかのテストが自分の時計で消さないように並べない (開き直しても起動しなければ〜 と同じ)
    [NotInParallel]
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
            await Assert.That(port.Opens).IsEqualTo(2);

            port.Last.PowerLoss();
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            await Assert.That(error.Message).Contains("また止まりました");
            await Assert.That(error.Message).Contains("エージェントを再起動するか、PC の電源を入れ直してください");
            await Assert.That(port.Opens).IsEqualTo(2);

            clock.Sleep(It930xDevice.LostReopenWindowMs);
            tuner.Tune(ChannelTable.Parse("T27")!);
            await Assert.That(tuner.Tuned).IsTrue();
            await Assert.That(port.Opens).IsEqualTo(3);

            // 開き直してから 5 秒でまた止まっても、開き直すのは前に開き直してから 30 秒たってから
            clock.Sleep(5000);
            port.Last.PowerLoss();
            Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            await Assert.That(port.Opens).IsEqualTo(3);
            clock.Sleep(It930xDevice.LostReopenWindowMs);
            tuner.Tune(ChannelTable.Parse("T27")!);
            await Assert.That(port.Opens).IsEqualTo(4);
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>**閉じた機材のチューナーから信号や TMCC を読んでも、例外にせずに空を返す** (閉じた USB の ObjectDisposedException を外に出さない)</summary>
    [Test]
    public async Task 閉じた機材のチューナーの読み値は例外にしない()
    {
        var port = Port();
        var tuner = Tuner(port, "22-9", new FakeClock());
        tuner.Tune(ChannelTable.Parse("T27")!);
        It930xDevice.CloseAll(name => name == "22-9");
        await Assert.That(tuner.Signal()).IsNull();
        await Assert.That(tuner.SatelliteStreams()).IsNull();
        await Assert.That(tuner.Notes()).IsEmpty();
        await Assert.That(tuner.Diagnose()).IsEmpty();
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

    [Test]
    [Arguments(0x024E)]
    [Arguments(0x084E)]
    public async Task 受信を始めたら上限を要求し_機材を閉じると取り下げる(int product)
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
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false) });
            _ = Stream(device, 1);
            device.Detach(1);
            device.Detach(0);
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false) });
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        await Assert.That(calls).IsEquivalentTo(new[] { (true, false), (false, true) });
        // 閉じるときに待っていた取り下げはやめる (あとから 2 回目を取り下げない)
        latency.Advance(TimeSpan.FromMinutes(1));
        await Assert.That(calls).IsEquivalentTo(new[] { (true, false), (false, true) });
    }

    [Test]
    public async Task TS_を流していない機材では上限を要求しない()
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
            await Assert.That(calls).IsEmpty();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        await Assert.That(calls).IsEmpty();
    }

    [Test]
    public async Task 最後の_TS_が終わって_30_秒たつと_機材を開いたままでも上限を取り下げる()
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
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false) });
            device.Detach(1);
            latency.Advance(TimeSpan.FromSeconds(29));
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false) });
            latency.Advance(TimeSpan.FromSeconds(1));
            // 機材はカードのために開いたまま (usb.Disposed は false) でも取り下げる
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false), (false, false) });
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        latency.Advance(TimeSpan.FromMinutes(1));
        await Assert.That(calls).IsEquivalentTo(new[] { (true, false), (false, false) });
    }

    [Test]
    public async Task 取り下げを待つ間に流し直すと_要求を残したまま新しい_30_秒を数える()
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
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false) });
            device.Detach(0);
            latency.Advance(TimeSpan.FromSeconds(29));
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false) });
            latency.Advance(TimeSpan.FromSeconds(1));
            await Assert.That(calls).IsEquivalentTo(new[] { (true, false), (false, false) });
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        await Assert.That(calls).IsEquivalentTo(new[] { (true, false), (false, false) });
    }

    [Test]
    public async Task 上限を要求したあとに例外が出ても_30_秒後に要求を取り下げる()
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
            await Assert.That(requested).IsTrue();
            latency.Advance(TimeSpan.FromSeconds(30));
            await Assert.That(requested).IsFalse();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        }
        await Assert.That(requested).IsFalse();
    }
}
