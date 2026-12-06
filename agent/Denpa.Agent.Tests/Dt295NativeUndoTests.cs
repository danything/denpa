namespace Denpa.Agent.Tests;

/*
 * PIX-DT295 (dt295:) を閉じるときに設定を戻す処理 (Dt295NativeDevice.Undo) を、偽の機材 (Dt295Fake) で確かめる。
 * 時間切れは偽物が送出する IOException で、実機の WinUSB の時間切れ (ERROR_SEM_TIMEOUT) と同じ型。
 */
public class Dt295NativeUndoTests
{
    private const uint OriginalHook = 0xC46D02B0;

    private static string NewPort() => $"test-{Guid.NewGuid():N}";

    private static Dt295NativeDevice Open(Dt295Fake fake, string port, Action? powerCycle = null) =>
        Dt295NativeDevice.Acquire(port, () => fake, powerCycle, _ => { }, 2000);

    private static List<string> Logged(string port) =>
        [.. Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains(port))];

    /// <summary>閉じたあと、hook とチップの設定が起動直後の値で、同じ偽物をもう一度開ける (電源の入れ直しなし)</summary>
    private static async Task AssertReopens(Dt295Fake fake)
    {
        await Assert.That(fake.Get(Dt295NativePrograms.Hook, 4)).IsEqualTo(OriginalHook);
        await Assert.That(fake.Get(0x1600004, 4)).IsEqualTo(0x01000000u);
        await Assert.That(fake.Get(0x1600000, 4)).IsEqualTo(0x000200FFu);
        var port = NewPort();
        var cycled = 0;
        var again = Open(fake, port, () => cycled++);
        await Assert.That(again.Faulted).IsFalse();
        await Assert.That(cycled).IsEqualTo(0);
        again.Release();
        Dt295NativeDevice.CloseIfIdle(port);
    }

    [Test]
    public async Task 一時的な時間切れで使えなくなった機材も_閉じるときに設定を全部戻し_続けて開き直せる()
    {
        var fake = new Dt295Fake();
        var port = NewPort();
        var device = Open(fake, port);
        fake.FailControls = 1;
        Assert.Throws<IOException>(() => device.Link.Read32(0xFD8010));
        await Assert.That(device.Faulted).IsTrue();
        device.Release();
        await AssertReopens(fake);
        await Assert.That(Logged(port).Any(line => line.Contains("戻しきれません"))).IsFalse();
    }

    [Test]
    [Arguments(false)]
    [Arguments(true)]
    public async Task 設定を戻す途中で_1_回だけ時間切れになっても_再試行して全部戻し_そのことを_1_行で記録する(bool effective)
    {
        var fake = new Dt295Fake();
        var port = NewPort();
        var device = Open(fake, port);
        device.Release();
        // 次の制御転送 (閉じるときに最初に戻すもの) を 1 回だけ時間切れにする。effective なら書き込みは機材に効いている
        fake.FailControls = 1;
        fake.FailAfterEffect = effective;
        Dt295NativeDevice.CloseIfIdle(port);
        await AssertReopens(fake);
        var lines = Logged(port);
        await Assert.That(lines.Count(line => line.Contains("再試行"))).IsEqualTo(1);
        await Assert.That(lines.Any(line => line.Contains("戻しきれません"))).IsFalse();
    }

    [Test]
    public async Task ホストが動かす_I2C_の転送は_途中のどこで時間切れになっても_再試行すると同じ転送になる()
    {
        // 時間切れが無いときの 1 転送の制御転送の数
        var (clean, cleanI2c) = HostI2c();
        var before = clean.Controls;
        cleanI2c.Transfer(0x10, [0x01, 0x23], 0);
        var perTransfer = (int)(clean.Controls - before);

        for (var at = 0; at < perTransfer; at++)
        {
            var (fake, i2c) = HostI2c();
            fake.FailAfter = at;
            fake.FailControls = 1;
            Assert.Throws<IOException>(() => i2c.Transfer(0x10, [0x01, 0x23], 0));
            fake.I2cLog.Clear();
            i2c.Transfer(0x10, [0x01, 0x45], 0);
            await Assert.That(fake.I2cLog.LastOrDefault()).IsEqualTo("10 W 0145");
            await Assert.That(fake.Terrestrial.Regs[0x01]).IsEqualTo((byte)0x45);
        }
    }

    private static (Dt295Fake Fake, Dt295NativeI2c I2c) HostI2c()
    {
        var fake = new Dt295Fake();
        var link = new Dt295NativeLink(fake);
        foreach (var register in Dt295NativeI2c.ClockRegisters) link.AllowedCoreWrites.Add(register);
        var i2c = new Dt295NativeI2c(link) { UseSequencer = false };
        i2c.Prepare();
        return (fake, i2c);
    }

    [Test]
    public async Task 応答しない機材は_閉じるときの時間切れ_2_回で止め_hook_を残して_1_行で記録する()
    {
        var fake = new Dt295Fake();
        var port = NewPort();
        var device = Open(fake, port);
        fake.Wedged = true;
        Assert.Throws<IOException>(() => device.Link.Read32(0xFD8010));
        var controls = fake.Controls;
        device.Release();
        // 最初の戻しを 1 回と、その再試行を 1 回だけ
        await Assert.That(fake.Controls - controls).IsEqualTo(Dt295NativeDevice.UndoTransferFailures);
        await Assert.That(fake.Get(Dt295NativePrograms.Hook, 4)).IsNotEqualTo(OriginalHook);
        var lines = Logged(port).Where(line => line.Contains("戻しきれません")).ToList();
        await Assert.That(lines.Count).IsEqualTo(1);
        await Assert.That(lines[0]).Contains("機材が応答しないため");
        await Assert.That(lines[0]).Contains("hook を残した");
    }

    [Test]
    public async Task どの戻しも_1_回目だけ時間切れになる機材は_時間切れ_2_回で止める()
    {
        var fake = new Dt295Fake();
        var port = NewPort();
        var device = Open(fake, port);
        device.Release();
        // 1 つおきに時間切れにする (再試行は通るが、次に戻すものの 1 回目でまた時間切れになる)
        var controls = 0;
        var failures = 0;
        fake.FailWhen = () =>
        {
            if (++controls % 2 == 0) return false;
            failures++;
            return true;
        };
        Dt295NativeDevice.CloseIfIdle(port);
        await Assert.That(failures).IsLessThanOrEqualTo(Dt295NativeDevice.UndoTransferFailures);
        await Assert.That(Logged(port).Any(line => line.Contains("機材が応答しないため"))).IsTrue();
        await Assert.That(fake.Get(Dt295NativePrograms.Hook, 4)).IsNotEqualTo(OriginalHook);
    }

    [Test]
    public async Task 機材が初期化されていたら_閉じるときに制御転送を_1_つも出さない()
    {
        var fake = new Dt295Fake();
        var port = NewPort();
        var device = Open(fake, port);
        fake.Reboot();
        // 機材のプログラムへの要求で、初期化されたことに気付く
        Assert.Throws<Dt295NativeLostException>(() => device.Link.CardReceive(33));
        await Assert.That(device.Link.Lost).IsTrue();
        var controls = fake.Controls;
        device.Release();
        await Assert.That(fake.Controls).IsEqualTo(controls);
    }

    [Test]
    [Arguments(false)]
    [Arguments(true)]
    public async Task 開く途中のどこで_1_回だけ時間切れになっても_次は開けるか_hook_が残って起動直後でない機材として扱われる(bool effective)
    {
        // 時間切れが無いときに開くのにかかる制御転送の数
        var clean = new Dt295Fake();
        var cleanPort = NewPort();
        var opened = Open(clean, cleanPort);
        var total = (int)clean.Controls;
        opened.Release();
        Dt295NativeDevice.CloseIfIdle(cleanPort);

        for (var at = 0; at < total; at++)
        {
            var fake = new Dt295Fake { FailAfter = at, FailControls = 1, FailAfterEffect = effective };
            var port = NewPort();
            try
            {
                var device = Open(fake, port);
                device.Release();
                Dt295NativeDevice.CloseIfIdle(port);
            }
            catch (IOException)
            {
            }
            fake.FailControls = 0;
            // 次に開くときは、そのまま開けるか、hook が残っていて起動直後でない機材として断られる (Linux ならポートの電源を入れ直す)。
            // チップの設定だけが残った機材 (INITIALIZE の手順 4 で断られる) にはならない
            var next = NewPort();
            try
            {
                var again = Open(fake, next);
                again.Release();
                Dt295NativeDevice.CloseIfIdle(next);
            }
            catch (IOException error)
            {
                if (!error.Message.Contains("起動直後の状態ではありません")) Assert.Fail($"{at} 回目の制御転送の時間切れのあと、開けません: {error.Message}");
            }
        }
    }

    /// <summary>取り込みのリングに TS を詰めた偽物 (Dt295NativeTests と同じ)</summary>
    private static Dt295Fake Streaming()
    {
        var fake = new Dt295Fake();
        var ring = new List<byte>();
        for (var i = 0; i < 400; i++)
        {
            var record = new byte[192];
            record[0] = 0x47;
            record[1] = 0x01;
            record[3] = (byte)(0x10 | (i & 0xF));
            ring.AddRange(record);
        }
        fake.PutRing(0, ring.ToArray());
        fake.WpOnStart = (uint)ring.Count;
        return fake;
    }

    private static async Task WaitDead(Dt295NativeDevice device)
    {
        var giveUp = System.Diagnostics.Stopwatch.StartNew();
        while (!device.Link.Dead && giveUp.Elapsed < TimeSpan.FromSeconds(10)) await Task.Delay(10);
        await Assert.That(device.Link.Dead).IsTrue();
    }

    [Test]
    public async Task 流している途中で_1_回だけ時間切れになっても_取り込みの設定から順に全部戻し_続けて開き直せる()
    {
        var fake = Streaming();
        var r1900020 = fake.Get(0x1900020, 4);
        var port = NewPort();
        var tuner = new Dt295NativeTuner("test", () => Open(fake, port), () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            tuner.Tune(ChannelTable.Parse("T25")!);
            await Assert.That(fake.Get(0x1900020, 4)).IsEqualTo(0x22000200u);
            fake.FailControls = 1;
            await WaitDead(tuner.Device!);
        }
        finally
        {
            tuner.Dispose();
        }
        // 取り込みの設定も元の値に戻っている (0x1900020 は取り込みの設定で 0x22000200 にする)
        await Assert.That(fake.Get(0x1900020, 4)).IsEqualTo(r1900020);
        await Assert.That(fake.CaptureStarted).IsFalse();
        await Assert.That(Logged(port).Any(line => line.Contains("戻しきれません"))).IsFalse();
        await AssertReopens(fake);
    }

    [Test]
    public async Task 取り込みが止まらなかったら_hook_を残す()
    {
        var fake = Streaming();
        var port = NewPort();
        var tuner = new Dt295NativeTuner("test", () => Open(fake, port), () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            tuner.Tune(ChannelTable.Parse("T25")!);
            fake.CaptureStuck = true;
        }
        finally
        {
            tuner.Dispose();
        }
        await Assert.That(fake.Get(Dt295NativePrograms.Hook, 4)).IsNotEqualTo(OriginalHook);
        var lines = Logged(port);
        await Assert.That(lines.Any(line => line.Contains("取り込みの設定 (チューナーが戻しきれていないか") && line.Contains("hook を残した"))).IsTrue();
    }

    [Test]
    public async Task 取り込みの開始の書き込みが機材に効いたまま時間切れになったら_hook_を残す()
    {
        var fake = Streaming();
        var port = NewPort();
        var failed = 0;
        fake.FailAfterEffect = true;
        fake.FailWrite = (address, value) => address == 0x1902010 && value == 0x02000000 && Interlocked.Increment(ref failed) == 1;
        var tuner = new Dt295NativeTuner("test", () => Open(fake, port), () => Dt295NativeDevice.CloseIfIdle(port));
        try
        {
            Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T25")!));
        }
        finally
        {
            tuner.Dispose();
        }
        await Assert.That(failed).IsGreaterThanOrEqualTo(1);
        // 取り込みが動いたままかもしれないので、起動直後でない印を残す
        await Assert.That(fake.Get(Dt295NativePrograms.Hook, 4)).IsNotEqualTo(OriginalHook);
        await Assert.That(Logged(port).Any(line => line.Contains("取り込みの設定 (チューナーが戻しきれていないか"))).IsTrue();
    }

    [Test]
    public async Task 取り込みの設定を戻す前に機材を閉じたら_hook_を残す()
    {
        var fake = new Dt295Fake();
        var port = NewPort();
        var device = Open(fake, port);
        // チューナーが取り込みの設定を書き始めたまま、制御転送が 1 回失敗して使えなくなった
        device.CaptureArmed();
        fake.FailControls = 1;
        Assert.Throws<IOException>(() => device.Link.Read32(0xFD8010));
        // 同じポートを取り直す側 (カードなど) が、古い機材を閉じる
        var other = Open(new Dt295Fake(), port);
        await Assert.That(other).IsNotSameReferenceAs(device);
        other.Release();
        Dt295NativeDevice.CloseIfIdle(port);
        await Assert.That(fake.Get(Dt295NativePrograms.Hook, 4)).IsNotEqualTo(OriginalHook);
        // ほかの戻しは済んでいる
        await Assert.That(fake.Get(0x1600004, 4)).IsEqualTo(0x01000000u);
        var lines = Logged(port).Where(line => line.Contains("戻しきれません")).ToList();
        await Assert.That(lines.Count).IsEqualTo(1);
        await Assert.That(lines[0]).Contains("取り込みの設定 (チューナーが戻しきれていないか");
        await Assert.That(lines[0]).Contains("hook を残した");
    }

    [Test]
    public async Task 窓を通す読み書きは_別のスレッドと重なっても_それぞれのバンクに届く()
    {
        var fake = new Dt295Fake();
        fake.Put(0x1800004, 4, 0x11111111);
        fake.Put(0x1A40004, 4, 0x22222222);
        var link = new Dt295NativeLink(fake);
        var wrong = 0;
        void Loop(uint address, uint value)
        {
            for (var i = 0; i < 2000; i++)
            {
                if (link.Read32(address) != value) Interlocked.Increment(ref wrong);
            }
        }
        await Task.WhenAll(Task.Run(() => Loop(0x1800004, 0x11111111)), Task.Run(() => Loop(0x1A40004, 0x22222222)));
        await Assert.That(wrong).IsEqualTo(0);
    }
}
