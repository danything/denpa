using System.Text.RegularExpressions;

namespace Denpa.Agent.Tests;

/*
 * IT930x の受信機を同時に選局する (It930xDevice.cs・Cxd2856.cs)。常駐のエージェントは、スキャンで 5 つの受信機を並べて選局する。
 * 偽のブリッジ (It930xFakes.cs) が受けた I2C を、バスごとの順で読み直し、1 つの受信機を操作している途中に、ほかの受信機の I2C が入っていないかを確かめる。
 *
 * **固まったら失敗にする。** 各テストは最初に `await Task.Yield()` し、スレッドは時間を決めて待つ (ロックの順が逆だと止まる)
 */
[TestClass]
public partial class It930xConcurrencyTests
{
    private static readonly It930xModel Pe = It930x.Find(0x0511, 0x024E)!;

    /// <summary>入力を全部閉じて EP 0x84 をリセットする書き込み (DRV_ResetRxPort の閉じる側。It930xBridge.DisableTsInputs)</summary>
    private static readonly string[] InputsClosed = ["W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00"];

    /// <summary>スレッドを待つ長さ。これを過ぎたら固まったとみなす</summary>
    private static readonly TimeSpan Stuck = TimeSpan.FromSeconds(30);

    private static (FakeIt930x Usb, FakeCxdBus Bus1, FakeCxdBus Bus3) Fake()
    {
        var usb = new FakeIt930x();
        var bus1 = new FakeCxdBus(0x6C, 0x64);
        var bus3 = new FakeCxdBus(0x65, 0x6C, 0x64);
        usb.I2c[1] = bus1;
        usb.I2c[3] = bus3;
        return (usb, bus1, bus3);
    }

    /// <summary>いくつものスレッドから進める時計。待つたびにほかのスレッドに順を譲り、操作が交わる機会を作る</summary>
    private sealed class SharedClock
    {
        private long _now;

        public long Now => Interlocked.Read(ref _now);

        public void Sleep(int ms)
        {
            Interlocked.Add(ref _now, ms);
            OnSleep?.Invoke();
            Thread.Yield();
        }

        /// <summary>待つたびに呼ぶ (テストが割り込みの機会を作る)</summary>
        public Action? OnSleep { get; set; }
    }

    private static It930xTuner Tuner(FakeIt930x usb, string port, SharedClock clock, int receiver) =>
        new($"test {receiver}", receiver,
            () => It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code),
            () => It930xDevice.CloseIfIdle(port, TimeSpan.Zero));

    /// <summary>受信機ごとのスレッドを、そろって始めて走らせる。どれかが送出した例外を返す (固まったら失敗)</summary>
    private static List<Exception> Together(int count, Action<int> body)
    {
        var errors = new List<Exception>();
        using var start = new Barrier(count);
        var threads = Enumerable.Range(0, count).Select(index => new Thread(() =>
        {
            try
            {
                start.SignalAndWait();
                body(index);
            }
            catch (Exception error)
            {
                lock (errors) errors.Add(error);
            }
        })
        { IsBackground = true }).ToList();
        threads.ForEach(thread => thread.Start());
        foreach (var thread in threads)
        {
            if (!thread.Join(Stuck)) throw new TimeoutException("スレッドが終わりません (ロックの順が逆で止まった)");
        }
        return errors;
    }

    [GeneratedRegex("^I2C ([WR]) (\\d) ([0-9A-F]{2}) ?([0-9A-F]*)$")]
    private static partial Regex I2cLine();

    /// <summary>
    /// 偽のブリッジが受けた I2C を、バスごとの順で確かめる。見つけた食い違いを返す (無ければ空)。
    /// <list type="bullet">
    /// <item>中継を開けてから (X <c>08</c> ← <c>01</c>) 閉じるまで、同じバスのほかの復調器 (T・X) に届いていない (チューナーは同じアドレス 0x60 なので、中継の区切りは交えない。CXD2856 の仕様書 1.4)</item>
    /// <item>読むアドレスを書いた (1 バイトの書き込み) 次の同じバスの I2C は、同じ相手からの読み出し (IT930x の仕様書 4.1)</item>
    /// </list>
    /// </summary>
    private static List<string> Interleaving(FakeIt930x usb, It930xModel model)
    {
        List<string> lines;
        lock (usb.Log) lines = [.. usb.Log];
        var problems = new List<string>();
        var demods = model.Receivers.ToDictionary(receiver => (receiver.I2cBus, receiver.DemodAddress), receiver => receiver.Index);
        foreach (var bus in model.Receivers.Select(receiver => receiver.I2cBus).Distinct())
        {
            // 中継を開けている受信機 (復調器の T のアドレス)。開けていなければ null
            byte? relay = null;
            (byte Address, int Line)? select = null;
            for (var at = 0; at < lines.Count; at++)
            {
                var match = I2cLine().Match(lines[at]);
                if (!match.Success || byte.Parse(match.Groups[2].Value) != bus) continue;
                var write = match.Groups[1].Value == "W";
                var address = Convert.ToByte(match.Groups[3].Value, 16);
                var data = match.Groups[4].Value;
                // 復調器の T のアドレスに直す (X は T + 2。チューナーは 0x60)
                byte? demod = address == Cxd2858.Address ? null
                    : demods.ContainsKey((bus, address)) ? address
                    : demods.ContainsKey((bus, (byte)(address - 2))) ? (byte)(address - 2)
                    : throw new InvalidOperationException($"知らないアドレス 0x{address:X2}");

                if (select is { } pending)
                {
                    if (write || address != pending.Address) problems.Add($"{at}: 0x{pending.Address:X2} の読むアドレスを書いた ({pending.Line}) あとに、{lines[at]} が入った");
                    select = null;
                }
                if (relay is { } open && demod is { } other && other != open) problems.Add($"{at}: 0x{open:X2} の中継を開けている間に {lines[at]} が入った");
                if (relay is null && demod is null) problems.Add($"{at}: 中継が開いていないのにチューナーに届いた ({lines[at]})");

                if (write && data.Length == 2) select = (address, at);
                if (write && demod is { } x && address == x + 2 && data.StartsWith("08", StringComparison.Ordinal) && data.Length == 4)
                {
                    if (data == "0801") relay = x;
                    else if (relay == x) relay = null;
                }
            }
        }
        return problems;
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 偽のブリッジの控えで_中継の区切りに入ったほかの受信機を見つけられる()
    {
        await Task.Yield();
        var usb = new FakeIt930x();
        lock (usb.Log)
        {
            // バス 1 の受信機 1 (0x6C) が中継を開けている間に、受信機 2 (0x64) の T に届いた
            usb.Log.AddRange(["I2C W 1 6E 0801", "I2C W 1 60 0100", "I2C W 1 64 0000", "I2C W 1 6E 0800"]);
            // 読むアドレスを書いたあと、別の受信機の読み出しが入った
            usb.Log.AddRange(["I2C W 1 6C FD", "I2C R 1 64 1"]);
        }
        var problems = Interleaving(usb, Pe);
        Assert.AreEqual(2, problems.Count);
        Assert.Contains("0x6C の中継を開けている間に I2C W 1 64 0000", problems[0]);
        Assert.Contains("0x6C の読むアドレスを書いた", problems[1]);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 五つの受信機を同時に地上波で選局しても_同じバスの_I2C_は交わらない()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        /*
         * どの受信機も TS を流す。パケットが 1 つも届かないと、機材は NULL パケットを落とせているかを判定できず、別のスレッドで受信機の Signal を呼んでロックを読む
         * (It930xDevice.CheckLocked)。時計はほかの受信機の待ちでも進むので、判定は選局の途中でも終わる。
         * その Signal がチューナーのロックを持っている間にテストが Signal を呼ぶと null が返り、ロックしていないとみなして時々落ちていた
         */
        usb.TsSource = AllInputs();
        var clock = new SharedClock();
        var tuners = Pe.Receivers.Select(receiver => Tuner(usb, "11-1", clock, receiver.Index)).ToArray();
        try
        {
            // 常駐のスキャンと同じく、どの受信機もそろって選局し、続けてチャンネルを替える
            var errors = Together(tuners.Length, index =>
            {
                tuners[index].Tune(ChannelTable.Parse("T27")!);
                tuners[index].Tune(ChannelTable.Parse("T22")!);
            });
            Assert.IsEmpty(errors.Select(error => error.ToString()));
            Assert.IsTrue(tuners.All(tuner => tuner.Tuned));
            Assert.IsTrue(tuners.All(tuner => tuner.Signal() is { Locked: true }));
            Assert.IsEmpty(Interleaving(usb, Pe));
            // 機材は 1 回だけ開き、受信機はどれも 1 回だけ初期化する
            Assert.AreEqual(1, usb.Log.Count(line => line == "BOOT"));
            foreach (var receiver in Pe.Receivers)
            {
                var x = $"I2C W {receiver.I2cBus} {receiver.DemodAddress + 2:X2} 1001";
                Assert.AreEqual(1, usb.Log.Count(line => line == x));
            }
        }
        finally
        {
            foreach (var tuner in tuners) tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 最初の_J83B_の選局がほかの受信機の初期化や選局と重なっても_交わらず_動作中の受信機を初期化し直さない()
    {
        await Task.Yield();
        for (var round = 0; round < 10; round++)
        {
            var (usb, _, _) = Fake();
            // 上のテストと同じ理由で TS を流し、受信機の Signal を読むのをテストだけにする
            usb.TsSource = AllInputs();
            var clock = new SharedClock();
            var port = $"11-2-{round}";
            var tuners = Pe.Receivers.Select(receiver => Tuner(usb, port, clock, receiver.Index)).ToArray();
            try
            {
                /*
                 * 受信機 0 と 3 は J.83B (最初の選局で全受信機を整合を保つ設定にする。It930xDevice.KeepMatching)、ほかは地上波。
                 * どの受信機もそろって始めるので、整合を保つ設定は、ほかの受信機の初期化の途中・初期化の直後・選局の途中・選局のあとのどれかに重なる
                 */
                var errors = Together(tuners.Length, index =>
                {
                    var channel = index is 0 or 3 ? "H40" : "T27";
                    tuners[index].Tune(ChannelTable.Parse(channel)!);
                    tuners[index].Tune(ChannelTable.Parse(index is 0 or 3 ? "H41" : "T22")!);
                });
                Assert.IsEmpty(errors.Select(error => error.ToString()));
                Assert.IsEmpty(Interleaving(usb, Pe));
                // 整合を保つ設定が、動作中の受信機を初期化し直していない (し直すとスリープに戻り、ロックの状態を読めなくなる)
                Assert.IsTrue(tuners.All(tuner => tuner.Tuned));
                Assert.IsTrue(tuners.All(tuner => tuner.Signal() is { Locked: true }));
                // どの受信機も整合を保つ設定になった
                var device = tuners[0].Device!;
                foreach (var receiver in Pe.Receivers) Assert.IsTrue(device.Cxd(receiver.Index).KeepsMatching);
                // 初期化は受信機ごとに 2 回まで (設定の前に初期化した受信機を、待機させるためにもう一度初期化する。CXD2856 の仕様書 4.8)
                foreach (var receiver in Pe.Receivers)
                {
                    var x = $"I2C W {receiver.I2cBus} {receiver.DemodAddress + 2:X2} 1001";
                    Assert.IsLessThanOrEqualTo(2, usb.Log.Count(line => line == x));
                }
            }
            finally
            {
                foreach (var tuner in tuners) tuner.Dispose();
            }
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 整合を保つ設定で初期化した直後の受信機は_もう一度初期化しない()
    {
        await Task.Yield();
        var (usb, _, bus3) = Fake();
        var clock = new SharedClock();
        var cable = Tuner(usb, "11-3", clock, 0);
        var ground = Tuner(usb, "11-3", clock, 3);
        try
        {
            // 受信機 0 が J.83B で整合を保つ設定にしたあと、受信機 3 は設定の中で初期化されて待機している
            cable.Tune(ChannelTable.Parse("H40")!);
            Assert.AreEqual(1, bus3.Log.Count(line => line == "6C X 10=01"));
            // 初期化済みで待機中の受信機に、もう一度整合を保つ設定を求めても初期化し直さない
            cable.Device!.Cxd(3).KeepMatching(standby: true);
            Assert.AreEqual(1, bus3.Log.Count(line => line == "6C X 10=01"));
            ground.Tune(ChannelTable.Parse("T27")!);
            Assert.AreEqual(1, bus3.Log.Count(line => line == "6C X 10=01"));
        }
        finally
        {
            cable.Dispose();
            ground.Dispose();
        }
    }

    /// <summary>EP 0x84 に、入力 0〜4 のパケットを 1 つずつ混ぜて流し続ける (どの受信機も流している TS の代わり)</summary>
    private static Func<byte[]?> AllInputs()
    {
        var number = 0;
        return () =>
        {
            var chunk = new List<byte>();
            for (var i = 0; i < 20; i++, number++)
            {
                for (var input = 0; input < It930xBridge.TsInputs; input++)
                {
                    var packet = new byte[188];
                    packet[0] = It930xBridge.SyncBytes[input];
                    packet[1] = (byte)input;
                    packet[2] = (byte)number;
                    chunk.AddRange(packet);
                }
            }
            return [.. chunk];
        };
    }

    /// <summary>出口から 1 パケット読めるか (2 秒で打ち切る)</summary>
    private static bool Flowing(It930xTuner tuner)
    {
        var read = Task.Run(() =>
        {
            var buffer = new byte[188];
            var got = 0;
            while (got < buffer.Length)
            {
                var n = tuner.Output.Read(buffer, got, buffer.Length - got);
                if (n == 0) return false;
                got += n;
            }
            return buffer[0] == 0x47;
        });
        return read.Wait(TimeSpan.FromSeconds(2)) && read.Result;
    }

    /// <summary>TS の経路のレジスタ (5 つの入力で共有する 0xDA00〜0xDAFF と EP の 0xDD00〜0xDDFF) への書き込みを、<paramref name="from"/> 行目から並べる</summary>
    private static List<string> RouteWrites(FakeIt930x usb, int from)
    {
        lock (usb.Log) return [.. usb.Log.Skip(from).Where(It930xDeviceTests.TsRouteWrite)];
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 受信機を_1_つから_5_つまで足しても_捨てても_流している間はブリッジの_TS_の経路を書き換えない()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = AllInputs();
        var clock = new SharedClock();
        var tuners = Pe.Receivers.Select(receiver => Tuner(usb, "11-4", clock, receiver.Index)).ToArray();
        try
        {
            // 1 つ目の選局で機材を開く。入力 0〜4 はそのとき全部開ける
            tuners[0].Tune(ChannelTable.Parse("T27")!);
            int opened;
            lock (usb.Log) opened = usb.Log.LastIndexOf("W DA5A=1F") + 1;
            Assert.IsGreaterThan(0, opened);
            foreach (var receiver in Pe.Receivers)
            {
                Assert.AreEqual((byte)1, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable + (uint)receiver.TsInput));
            }
            Assert.IsTrue(Flowing(tuners[0]));
            // 2 つ目から 5 つ目を 1 つずつ足す。足すたびに、流している受信機はどれも流れ続け、TS の経路には書かない
            for (var count = 2; count <= tuners.Length; count++)
            {
                tuners[count - 1].Tune(ChannelTable.Parse(count % 2 == 0 ? "T22" : "T27")!);
                for (var index = 0; index < count; index++) Assert.IsTrue(Flowing(tuners[index]));
                Assert.IsEmpty(RouteWrites(usb, opened));
            }
            // 並べて選局し直しても、捨てても書かない (受信機 0 は使い続けて、機材を閉じない)
            var errors = Together(tuners.Length - 1, index =>
            {
                var tuner = tuners[index + 1];
                for (var i = 0; i < 3; i++) tuner.Tune(ChannelTable.Parse(i % 2 == 0 ? "T27" : "T22")!);
                tuner.Dispose();
            });
            Assert.IsEmpty(errors.Select(error => error.ToString()));
            Assert.IsEmpty(Interleaving(usb, Pe));
            Assert.IsEmpty(RouteWrites(usb, opened));
            Assert.IsTrue(tuners[0].Tuned);
            Assert.IsTrue(Flowing(tuners[0]));
        }
        finally
        {
            foreach (var tuner in tuners) tuner.Dispose();
        }
        // 最後の受信機の TS を止めるときに入力だけを閉じ (EP 0x84 はリセットしない)、機材を閉じるときに、もう一度入力を全部閉じて EP 0x84 をリセットする (DRV_ResetRxPort)。そのあと読み出しを止める
        var after = RouteWrites(usb, 0).SkipWhile(line => line != "W DA5A=1F").Skip(1).ToList();
        Assert.AreSequenceEqual(new[]
        {
            "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00",
            "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00",
        }, after, SequenceOrder.InAnyOrder);
        Assert.IsGreaterThan(usb.Log.LastIndexOf("W DA1D=00"), usb.Log.IndexOf("TS 閉じる"));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 受信機の_TS_を読む側が止まっても_EP_0x84_の読み出しは止まらずその受信機のパケットだけを捨てる()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        // 受信機 1 (PX-MLT5PE の入力 1) のパケットを、1 回の読み出しで 348 個 (65,424 バイト) ずつ流し続ける (転送の大きさによらない)
        var packet = new byte[188];
        packet[0] = It930xBridge.SyncBytes[1];
        var chunk = Enumerable.Repeat(packet, 348).SelectMany(bytes => bytes).ToArray();
        usb.TsSource = () => chunk;
        var tuner = Tuner(usb, "11-30", new SharedClock(), 1);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            var device = tuner.Device!;
            // 出口 (8 MB) を読まずに溢れさせる
            var deadline = DateTime.UtcNow + Stuck;
            while (tuner.Dropped == 0 && DateTime.UtcNow < deadline) Thread.Sleep(10);
            Assert.IsGreaterThan(0L, tuner.Dropped);
            // 溢れたあとも EP 0x84 の読み出しは進み、捨てた数が増え続ける
            var reads = device.TsReads;
            var dropped = tuner.Dropped;
            while ((device.TsReads < reads + 50 || tuner.Dropped <= dropped) && DateTime.UtcNow < deadline) Thread.Sleep(10);
            Assert.IsGreaterThanOrEqualTo(reads + 50, device.TsReads);
            Assert.IsGreaterThan(dropped, tuner.Dropped);
            // 読む側が読み始めれば、また届く
            Assert.IsTrue(Flowing(tuner));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>
    /// **受信をやり直すときは、入力を閉じてから転送要求を取り消し、受信の始めの手順のあとで入力を開け直す。**
    /// 前は入力を開けたまま転送要求を取り消し、受信機が TS を出している間に EP 0x84 を誰も読まない間ができた (PX-W3PE5。2026-11-22。#1578)
    /// </summary>
    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 受信をやり直すときは入力を閉じてから転送要求を取り消し_受信の始めの手順のあとで開け直す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = AllInputs();
        var clock = new SharedClock();
        var tuner = Tuner(usb, "11-12", clock, 1);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            int from;
            lock (usb.Log) from = usb.Log.Count;
            tuner.RestartStream();
            List<string> log;
            lock (usb.Log) log = [.. usb.Log.Skip(from)];
            var cancelled = log.IndexOf("TS 閉じる");
            var submitted = log.IndexOf($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}");
            // 転送要求を取り消す前に、入力を全部閉じて EP 0x84 をリセットした (DRV_ResetRxPort の閉じる側。機材を閉じるときと同じ順)
            Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, log.Take(cancelled).Where(It930xDeviceTests.TsRouteWrite), SequenceOrder.InAnyOrder);
            // IT930x の仕様書 6.4: 0xDA1D の bit0 ← 1、EP 0x84 を読む、bit0 ← 0 → EP 0x84 のリセット → 転送要求を出す
            Assert.AreSequenceEqual(new[]
            {
                "TS 閉じる", "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00", "CLEAR_HALT 84", $"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}",
            }, log.Skip(cancelled).Take(submitted - cancelled + 1), SequenceOrder.InAnyOrder);
            // 転送要求を出したあとで、使う入力を開け直した
            Assert.AreSequenceEqual(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" }, log.Skip(submitted + 1).Where(It930xDeviceTests.TsRouteWrite), SequenceOrder.InAnyOrder);
            Assert.IsTrue(Flowing(tuner));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 受信をやり直す途中でブリッジに書けなければ_読む側のいない入力を閉じて失敗を返す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var device = It930xDevice.Acquire("11-13", () => (usb, Pe), _ => { }, () => 0, () => It930xFirmware.Code);
        try
        {
            It930xDeviceTests.Stream(device, 0);
            int from;
            lock (usb.Log) from = usb.Log.Count;
            // 転送要求を取り消したあとの、0xDA1D を読む最初のコマンドに応答しない
            usb.OnNote = line =>
            {
                if (line == "TS 閉じる") usb.Silent = 1;
            };
            Assert.Throws<It930xException>(() => device.RestartStream("テスト"));
            usb.OnNote = null;
            Assert.IsTrue(device.Faulted);
            // やり直しの始めに入力を閉じ、失敗したあとも閉じ直した。転送要求も入力も出し直さない (読む側がいないまま入力に TS を入れない)
            List<string> log;
            lock (usb.Log) log = [.. usb.Log.Skip(from)];
            Assert.DoesNotContain($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}", log);
            Assert.AreSequenceEqual(InputsClosed.Concat(InputsClosed).ToArray(), log.Where(It930xDeviceTests.TsRouteWrite), SequenceOrder.InAnyOrder);
        }
        finally
        {
            usb.OnNote = null;
            device.Release();
            It930xDevice.CloseIfIdle("11-13", TimeSpan.Zero);
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 受信をやり直すときに読み出しのスレッドが止まらなければ_機材を使えないものにして入力を閉じる()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        using var stuck = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var entered = new ManualResetEventSlim();
        // 読み出しのスレッドが EP 0x84 の読み出しから戻らない偽物 (2 秒の Join を越える)
        usb.TsSource = () =>
        {
            if (stuck.IsSet)
            {
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(10), TestContext.CancellationToken);
            }
            return null;
        };
        var device = It930xDevice.Acquire("11-16", () => (usb, Pe), _ => { }, () => 0, () => It930xFirmware.Code);
        try
        {
            It930xDeviceTests.Stream(device, 0);
            int from;
            lock (usb.Log) from = usb.Log.Count;
            stuck.Set();
            Assert.IsTrue(entered.Wait(TimeSpan.FromSeconds(10), TestContext.CancellationToken));
            var error = Assert.Throws<IOException>(() => device.RestartStream("テスト"));
            Assert.Contains("止められませんでした", error.Message);
            Assert.IsTrue(device.Faulted);
            List<string> log;
            lock (usb.Log) log = [.. usb.Log.Skip(from)];
            // やり直しの始めに入力を閉じ、止まらなかったあとも閉じ直した。転送要求は出し直さず、入力も開け直さない。次のやり直しもしない
            Assert.DoesNotContain($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}", log);
            Assert.AreSequenceEqual(InputsClosed.Concat(InputsClosed).ToArray(), log.Where(It930xDeviceTests.TsRouteWrite), SequenceOrder.InAnyOrder);
            Assert.IsFalse(device.RestartStream("テスト"));
        }
        finally
        {
            release.Set();
            device.Release();
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 閉じた機材では受信をやり直さず_閉じた入力を開け直さない()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var device = It930xDevice.Acquire("11-14", () => (usb, Pe), _ => { }, () => 0, () => It930xFirmware.Code);
        device.Release();
        It930xDevice.CloseIfIdle("11-14", TimeSpan.Zero);
        int from;
        lock (usb.Log) from = usb.Log.Count;
        Assert.IsFalse(device.RestartStream("テスト"));
        int count;
        lock (usb.Log) count = usb.Log.Count;
        Assert.AreEqual(from, count);
        Assert.AreEqual((byte)0, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 受信をやり直すのと閉じるのが重なっても_閉じたあとに入力は開いていない()
    {
        await Task.Yield();
        for (var round = 0; round < 20; round++)
        {
            var (usb, _, _) = Fake();
            var port = $"11-15-{round}";
            var device = It930xDevice.Acquire(port, () => (usb, Pe), _ => { }, () => 0, () => It930xFirmware.Code);
            device.Release();
            var errors = Together(2, index =>
            {
                if (index == 0) device.RestartStream("テスト");
                else It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
            });
            Assert.IsEmpty(errors.Select(error => error.ToString()));
            // 最後に書いたのは閉じる処理で、入力はどれも閉じている
            foreach (var receiver in Pe.Receivers)
            {
                Assert.AreEqual((byte)0, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable + (uint)receiver.TsInput));
            }
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 電源を切ったあと_100_ms_待ってから_USB_を閉じる()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var clock = new FakeClock();
        var device = It930xDevice.Acquire("11-5", () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code);
        device.Release();
        var before = clock.Sleeps.Count;
        It930xDevice.CloseIfIdle("11-5", TimeSpan.Zero);
        // GPIOH2 ← 0、GPIOH7 ← 1 のあと 100 ms (IT930x の仕様書 7.2・10、CXD2856 の仕様書 10.3)。その前の 10 ms は、入力を全部閉じてから EP 0x84 をリセットするまでの待ち (DRV_ResetRxPort)
        Assert.AreSequenceEqual(new[] { "W D8B7=00", "W D8C3=01" }, usb.Log.TakeLast(2), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { It930xBridge.InputsOffSettleMs, It930xDevice.PowerOffSettleMs }, clock.Sleeps.Skip(before), SequenceOrder.InAnyOrder);
        Assert.AreEqual(100, It930xDevice.PowerOffSettleMs);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 開き直した機材では整合を保つ設定を使わないところから始める()
    {
        await Task.Yield();
        var (usb, _, bus3) = Fake();
        var clock = new FakeClock();
        var cable = new It930xTuner("test 0", 0,
            () => It930xDevice.Acquire("11-6", () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code), () => It930xDevice.CloseIfIdle("11-6", TimeSpan.Zero));
        cable.Tune(ChannelTable.Parse("H40")!);
        Assert.IsTrue(cable.Device!.Cxd(3).KeepsMatching);
        // 全部閉じて電源を切る。開き直すと (GPIOH7 ← 0)、整合を保つ設定は使わないところから (IT930x の仕様書 7.2)
        cable.Dispose();
        usb.ResetSequence();
        var ground = new It930xTuner("test 3", 3,
            () => It930xDevice.Acquire("11-6", () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code), () => It930xDevice.CloseIfIdle("11-6", TimeSpan.Zero));
        try
        {
            var lines = bus3.Log.Count;
            ground.Tune(ChannelTable.Parse("T27")!);
            Assert.IsFalse(ground.Device!.Cxd(3).KeepsMatching);
            // 初期化の手順 2 は 00 (CXD2856 の仕様書 4.2)
            Assert.Contains("6C U 67=00", bus3.Log.Skip(lines));
        }
        finally
        {
            ground.Dispose();
        }
    }

    /// <summary>電源の GPIOH7 の値の書き込み (IT930x の仕様書 7.2)。開いたときの設定のぶんも数える</summary>
    private static int PowerWrites(FakeIt930x usb)
    {
        lock (usb.Log) return usb.Log.Count(line => line.StartsWith("W D8C3=", StringComparison.Ordinal));
    }

    /// <summary>
    /// 機材を閉じ終えた (USB を閉じた)。読み出しのスレッドが残す「TS 閉じる」は、閉じる処理が電源を切るより前に出るので、
    /// それを待つと最後の書き込み (電源を切る) より先に確かめてしまう (Windows の CI で時々落ちていた)
    /// </summary>
    private static bool Closed(FakeIt930x usb) => usb.Disposed;

    private static It930xDevice OpenAt(FakeIt930x usb, string port) =>
        It930xDevice.Acquire(port, () => (usb, Pe), _ => { }, () => 0, () => It930xFirmware.Code);

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 返してから待つ間に取り直すと_電源を切らずに同じ機材を使う()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var first = OpenAt(usb, "11-8");
        try
        {
            var powered = PowerWrites(usb);
            // カードの状態を確かめるたびに、使っていない内蔵カードリーダーを開いて閉じるのと同じ
            for (var i = 0; i < 5; i++)
            {
                first.Release();
                It930xDevice.CloseIfIdle("11-8", TimeSpan.FromSeconds(30));
                Assert.AreSame(first, OpenAt(usb, "11-8"));
            }
            Assert.AreEqual(powered, PowerWrites(usb));
            Assert.AreEqual(1, usb.Log.Count(line => line == "BOOT"));
            Assert.AreEqual(TimeSpan.FromSeconds(30), It930xDevice.IdleGrace);
        }
        finally
        {
            first.Release();
            It930xDevice.CloseIfIdle("11-8", TimeSpan.Zero);
        }
        // 最後に書いたレジスタが電源を切る GPIOH7 (TS の読み出しを閉じた印は、読むスレッドが電源を切ったあとに残すことがある)
        Assert.AreEqual("W D8C3=01", usb.Log.Last(entry => entry.StartsWith("W ", StringComparison.Ordinal)));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 待つ間に取り直されなければ_そのあと閉じて電源を切る()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var device = OpenAt(usb, "11-9");
        device.Release();
        It930xDevice.CloseIfIdle("11-9", TimeSpan.FromMilliseconds(100));
        // まだ閉じていない
        Assert.IsFalse(Closed(usb));
        for (var i = 0; i < 100 && !Closed(usb); i++) await Task.Delay(50, TestContext.CancellationToken);
        Assert.IsTrue(Closed(usb));
        // 最後に書いたレジスタが電源を切る GPIOH7 (TS の読み出しを閉じた印は、読むスレッドが電源を切ったあとに残すことがある)
        Assert.AreEqual("W D8C3=01", usb.Log.Last(entry => entry.StartsWith("W ", StringComparison.Ordinal)));
        // 閉じた機材は使わず、次の Acquire は開き直す
        usb.ResetSequence();
        var again = OpenAt(usb, "11-9");
        try
        {
            Assert.AreNotSame(device, again);
        }
        finally
        {
            again.Release();
            It930xDevice.CloseIfIdle("11-9", TimeSpan.Zero);
        }
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task エージェントを止めるときは待たずに閉じる()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var device = OpenAt(usb, "11-10");
        device.Release();
        It930xDevice.CloseIfIdle("11-10", TimeSpan.FromSeconds(30));
        Assert.IsFalse(Closed(usb));
        // CloseAll と同じ処理を、このテストのポートだけに
        It930xDevice.CloseAll(port => port == "11-10");
        Assert.IsTrue(Closed(usb));
        // 最後に書いたレジスタが電源を切る GPIOH7 (TS の読み出しを閉じた印は、読むスレッドが電源を切ったあとに残すことがある)
        Assert.AreEqual("W D8C3=01", usb.Log.Last(entry => entry.StartsWith("W ", StringComparison.Ordinal)));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 初期化の前にチューナーの_62_を読む()
    {
        await Task.Yield();
        var (usb, _, bus3) = Fake();
        bus3[0x65].Tuner[0x62] = 0x10;
        var clock = new FakeClock();
        var device = It930xDevice.Acquire("11-7", () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code);
        try
        {
            var frontend = device.Cxd(0);
            Assert.AreEqual((byte)0x10, frontend.PowerProbe);
            // 中継を開けてすぐ、CXD2856 の仕様書 4.2 の手順 1 より前に読む (CXD2856 の仕様書 10.3)
            var open = bus3.Log.IndexOf("65 X 08=01");
            Assert.AreSequenceEqual(new[] { "65 X 08=01", "65 U 62?", "65 U 01=00" }, bus3.Log.Skip(open).Take(3), SequenceOrder.InAnyOrder);
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("11-7", TimeSpan.Zero);
        }
    }

    public TestContext TestContext { get; set; }
}

public partial class It930xConcurrencyTests
{
    // ---------------------------------------------------------------------
    // スリープからの復帰 (#3522)。ファームウェアが止まった機材を、並べて選局している受信機が開き直す
    // ---------------------------------------------------------------------

    /// <summary>PX-MLT5PE の偽の受信機につなぐポート。開くたびに新しい偽のブリッジを返す</summary>
    private static FakeIt930xPort Port() => new((1, new FakeCxdBus(0x6C, 0x64)), (3, new FakeCxdBus(0x65, 0x6C, 0x64)));

    private static It930xTuner Tuner(FakeIt930xPort port, string name, SharedClock clock, int receiver) =>
        new($"test {receiver}", receiver,
            () => It930xDevice.Acquire(name, () => (port.Open(), Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code),
            () => It930xDevice.CloseIfIdle(name, TimeSpan.Zero));

    /// <summary>
    /// **ファームウェアが止まった機材で、2 つの受信機がそろって選局に失敗しても、開き直すのは 1 回で、どちらも開き直した機材で選局する。**
    /// ファームウェアを確かめるのは 1 つずつで、あとの受信機は前の結果を使う
    /// </summary>
    [TestMethod]
    public async Task ファームウェアが止まった機材で_2_つの受信機がそろって失敗しても開き直すのは_1_回()
    {
        await Task.Yield();
        var port = Port();
        var clock = new SharedClock();
        var tuners = new[] { Tuner(port, "11-40", clock, 0), Tuner(port, "11-40", clock, 1) };
        try
        {
            foreach (var tuner in tuners) tuner.Tune(ChannelTable.Parse("T27")!);
            var old = port.Last;
            int opened;
            lock (old.Log) opened = old.Log.Count;
            old.PowerLoss();
            var errors = Together(tuners.Length, index => tuners[index].Tune(ChannelTable.Parse("T22")!));
            Assert.IsEmpty(errors.Select(error => error.ToString()));
            Assert.IsTrue(tuners.All(tuner => tuner.Tuned));
            Assert.AreEqual(2, port.Opens);
            Assert.AreSame(tuners[1].Device, tuners[0].Device);
            List<string> log;
            lock (old.Log) log = [.. old.Log.Skip(opened)];
            // ファームウェアを確かめた QUERYINFO は 1 回
            Assert.AreEqual(1, log.Count(line => line == "QUERYINFO"));
            Assert.IsTrue(old.Disposed);
        }
        finally
        {
            foreach (var tuner in tuners) tuner.Dispose();
        }
    }

    /// <summary>
    /// **選局の途中で、ほかの受信機が開き直すために機材を閉じたら、開き直した機材で 1 回だけ選局し直す。**
    /// 止めるために閉じたとき (「止めるので…」の失敗のまま返す) と分ける
    /// </summary>
    [TestMethod]
    public async Task 選局の途中でほかの受信機が開き直すために閉じたら_開き直した機材で選局し直す()
    {
        await Task.Yield();
        var port = Port();
        var clock = new SharedClock();
        var reopening = Tuner(port, "11-41", clock, 0);
        var tuning = Tuner(port, "11-41", clock, 1);
        try
        {
            reopening.Tune(ChannelTable.Parse("T27")!);
            tuning.Tune(ChannelTable.Parse("T27")!);
            var old = reopening.Device!;
            Exception? failure = null;
            var armed = 1;
            var testThread = Thread.CurrentThread;
            // 受信機 1 がロックを待っている間に (テストのスレッドで最初の待ち。地上波の選局でロックを確かめる間の待ちは、バスとブリッジのロックを持たない)、ファームウェアが止まり、受信機 0 が止まっていると確かめて開き直す
            clock.OnSleep = () =>
            {
                if (Thread.CurrentThread != testThread || Interlocked.Exchange(ref armed, 0) != 1) return;
                port.Last.PowerLoss();
                var other = new Thread(() =>
                {
                    try
                    {
                        reopening.Tune(ChannelTable.Parse("T22")!);
                    }
                    catch (Exception error)
                    {
                        failure = error;
                    }
                })
                { IsBackground = true };
                other.Start();
                if (!other.Join(Stuck)) throw new TimeoutException("開き直す選局が終わりません");
            };
            tuning.Tune(ChannelTable.Parse("T22")!);
            clock.OnSleep = null;
            Assert.AreEqual(0, armed);
            Assert.IsNull(failure);
            Assert.IsTrue(old.Lost);
            Assert.IsTrue(old.Closed);
            Assert.IsTrue(tuning.Tuned);
            Assert.IsTrue(reopening.Tuned);
            Assert.AreSame(reopening.Device, tuning.Device);
            Assert.AreEqual(2, port.Opens);
        }
        finally
        {
            clock.OnSleep = null;
            reopening.Dispose();
            tuning.Dispose();
        }
    }

    /// <summary>入力を全部閉じるだけの書き込み (It930xBridge.CloseTsInputs。EP 0x84 はリセットしない)</summary>
    private static readonly string[] InputsShut = ["W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00"];

    /// <summary>使う入力を全部開ける書き込み (It930xBridge.EnableTsInputs)</summary>
    private static readonly string[] InputsOpened = ["W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F"];

    /// <summary>この機材の記録の行</summary>
    private static List<string> Lines(string port) =>
        [.. Log.Recent.Snapshot().Select(line => line.Text).Where(text => text.Contains($"{Pe.Name} {port}]", StringComparison.Ordinal))];

    /// <summary>
    /// **使い終えた受信機の TS を止めると (流している受信機が無くなると)、入力だけを閉じる。** EP 0x84 のリセットも転送要求の取り消しもせず、機材を閉じたときの記録も出さない。
    /// 流し直すときは入力を開けるだけで、バッファを捨てる読み出しも転送要求の出し直しもしない (#3522)
    /// </summary>
    [TestMethod]
    public async Task 使い終えた受信機の_TS_を止めると入力だけを閉じ_流し直すときは開け直すだけ()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = AllInputs();
        var tuner = Tuner(usb, "11-50", new SharedClock(), 0);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            var device = tuner.Device!;
            int from;
            lock (usb.Log) from = usb.Log.Count;
            tuner.Pause();
            Assert.AreSequenceEqual(InputsShut, RouteWrites(usb, from));
            List<string> log;
            lock (usb.Log) log = [.. usb.Log.Skip(from)];
            Assert.DoesNotContain("TS 閉じる", log);
            Assert.IsFalse(device.Faulted);
            // 出口は付けたままなので、同じチャンネルは選局し直さずに使い回せる
            Assert.IsTrue(tuner.Tuned);
            Assert.IsFalse(Lines("11-50").Any(text => text.Contains("TS の入力を閉じました")));
            // もう一度止めても書かない
            tuner.Pause();
            Assert.AreEqual(InputsShut.Length, RouteWrites(usb, from).Count);

            lock (usb.Log) from = usb.Log.Count;
            tuner.Resume();
            Assert.AreSequenceEqual(InputsOpened, RouteWrites(usb, from));
            lock (usb.Log) log = [.. usb.Log.Skip(from)];
            Assert.IsEmpty(log.Where(line => line.StartsWith("TS ", StringComparison.Ordinal)));
            Assert.IsTrue(Flowing(tuner));
        }
        finally
        {
            tuner.Dispose();
        }
        // 機材を閉じるときは、いつもどおり入力を閉じて EP 0x84 をリセットし、記録を出す
        Assert.IsTrue(Lines("11-50").Any(text => text.Contains("TS の入力を閉じました")));
    }

    /// <summary>**入力を閉じるのは、流している受信機が無くなったときだけ。** 1 つでも流していれば書かない。止めた受信機を捨てるときも同じ</summary>
    [TestMethod]
    public async Task 入力を閉じるのは流している受信機が無くなったときだけ()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = AllInputs();
        var clock = new SharedClock();
        var first = Tuner(usb, "11-51", clock, 0);
        var second = Tuner(usb, "11-51", clock, 1);
        try
        {
            first.Tune(ChannelTable.Parse("T27")!);
            second.Tune(ChannelTable.Parse("T22")!);
            int from;
            lock (usb.Log) from = usb.Log.Count;
            first.Pause();
            Assert.IsEmpty(RouteWrites(usb, from));
            Assert.IsTrue(Flowing(second));
            second.Pause();
            Assert.AreSequenceEqual(InputsShut, RouteWrites(usb, from));

            lock (usb.Log) from = usb.Log.Count;
            first.Resume();
            second.Resume();
            Assert.AreSequenceEqual(InputsOpened, RouteWrites(usb, from));

            // 止めている受信機があっても、流している最後の受信機を捨てれば閉じる
            lock (usb.Log) from = usb.Log.Count;
            second.Pause();
            Assert.IsEmpty(RouteWrites(usb, from));
            first.Dispose();
            Assert.AreSequenceEqual(InputsShut, RouteWrites(usb, from));
            Assert.IsFalse(second.Device!.Closed);
        }
        finally
        {
            first.Dispose();
            second.Dispose();
        }
    }

    /// <summary>**受信をやり直したあとに入力を開け直すのは、流している受信機があるときだけ**</summary>
    [TestMethod]
    public async Task 流している受信機が無ければ_受信をやり直しても入力を開けない()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = AllInputs();
        var tuner = Tuner(usb, "11-52", new SharedClock(), 0);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            tuner.Pause();
            int from;
            lock (usb.Log) from = usb.Log.Count;
            tuner.RestartStream();
            List<string> log;
            lock (usb.Log) log = [.. usb.Log.Skip(from)];
            // 受信の始めの手順はする (転送要求を出し直す) が、閉じている入力には触らない
            Assert.Contains($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}", log);
            Assert.DoesNotContain("W DA4C=01", log);
            Assert.DoesNotContain("W DA4C=00", log);
            Assert.AreEqual((byte)0, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable));

            tuner.Resume();
            Assert.AreEqual((byte)1, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable));
            Assert.IsTrue(Flowing(tuner));
        }
        finally
        {
            tuner.Dispose();
        }
    }

    /// <summary>**入力を閉じたときの溢れを読んで記録に出す** (次に溢れを読んだときに、閉じたときと比べられるように)</summary>
    [TestMethod]
    public async Task 入力を閉じたときに溢れていれば記録に出す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var tuner = Tuner(usb, "11-53", new SharedClock(), 0);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            usb.Registers[It930xBridge.SysBufOverflow] = 1;
            tuner.Pause();
            Assert.IsTrue(Lines("11-53").Any(text => text.Contains("受信機 0 を使い終え、TS の入力を閉じたときに TS のバッファが溢れていました")));
        }
        finally
        {
            tuner.Dispose();
        }
        // 閉じるときの行は、入力を閉じたときに読んだ溢れと比べる
        var closing = Lines("11-53").Single(text => text.Contains("TS の入力を閉じました ("));
        Assert.Contains("全体の溢れ (0xDA39) 1", closing);
    }

    /// <summary>
    /// **止めるときに入力を閉じられなくても、例外にせず、開けたままとみなす。** 機材を閉じるときに、もう一度閉じる
    /// </summary>
    [TestMethod]
    public async Task 止めるときに入力を閉じられなければ_機材を閉じるときに閉じ直す()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        var tuner = Tuner(usb, "11-54", new SharedClock(), 0);
        try
        {
            tuner.Tune(ChannelTable.Parse("T27")!);
            var device = tuner.Device!;
            // 入力を閉じる最初の書き込みに応答しない
            usb.Silent = 1;
            tuner.Pause();
            Assert.IsTrue(Lines("11-54").Any(text => text.Contains("TS の入力を閉じられませんでした")));
            // ファームウェアは動いているので、機材は使い続ける
            Assert.IsFalse(device.Faulted);
            Assert.IsTrue(tuner.Tuned);
            // 途中まで閉じた入力を残さない。流し直すときは、開けたままとみなしていても全部開け直す
            usb.Registers[It930xBridge.TsEnable] = 0;
            int from;
            lock (usb.Log) from = usb.Log.Count;
            tuner.Resume();
            Assert.AreSequenceEqual(InputsOpened, RouteWrites(usb, from));
            foreach (var receiver in Pe.Receivers)
            {
                Assert.AreEqual((byte)1, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable + (uint)receiver.TsInput));
            }
        }
        finally
        {
            tuner.Dispose();
        }
        Assert.IsTrue(Lines("11-54").Any(text => text.Contains("TS の入力を閉じました (")));
        foreach (var receiver in Pe.Receivers)
        {
            Assert.AreEqual((byte)0, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable + (uint)receiver.TsInput));
        }
    }

    /// <summary>
    /// **並べて止めたり流し直したりしても、入力が開いているのは流している受信機があるときだけ。** 受信のやり直しが重なっても同じ
    /// </summary>
    [TestMethod]
    public async Task 並べて止めたり流し直したりしても_入力が開いているのは流している受信機があるときだけ()
    {
        await Task.Yield();
        var (usb, _, _) = Fake();
        usb.TsSource = AllInputs();
        var clock = new SharedClock();
        var tuners = Pe.Receivers.Select(receiver => Tuner(usb, "11-55", clock, receiver.Index)).ToArray();
        try
        {
            foreach (var tuner in tuners) tuner.Tune(ChannelTable.Parse("T27")!);
            var device = tuners[0].Device!;
            var errors = Together(tuners.Length + 1, index =>
            {
                if (index == tuners.Length)
                {
                    for (var i = 0; i < 3; i++) device.RestartStream("テスト");
                    return;
                }
                var tuner = tuners[index];
                for (var i = 0; i < 20; i++)
                {
                    tuner.Pause();
                    tuner.Resume();
                }
                tuner.Pause();
            });
            Assert.IsEmpty(errors.Select(error => error.ToString()));
            Assert.IsFalse(device.Faulted);
            foreach (var receiver in Pe.Receivers)
            {
                Assert.AreEqual((byte)0, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable + (uint)receiver.TsInput));
            }
            tuners[2].Resume();
            foreach (var receiver in Pe.Receivers)
            {
                Assert.AreEqual((byte)1, usb.Registers.GetValueOrDefault(It930xBridge.TsEnable + (uint)receiver.TsInput));
            }
            Assert.IsTrue(Flowing(tuners[2]));
        }
        finally
        {
            foreach (var tuner in tuners) tuner.Dispose();
        }
    }
}

/// <summary>CXD2856ER の機種の受信機のチップを取る (整合を保つ設定と初期化の前の <c>62</c> は、この機種のチップにしかない)</summary>
internal static class CxdFrontendExtensions
{
    public static Cxd2856Frontend Cxd(this It930xDevice device, int receiver) => ((CxdReceiver)device.Frontend(receiver)).Chip;
}
