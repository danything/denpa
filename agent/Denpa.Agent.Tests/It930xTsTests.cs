using System.IO.Pipelines;

namespace Denpa.Agent.Tests;

/*
 * IT930x の TS の経路 (It930xBridge.ConfigureTs・EnableTsInputs・DisableTsInputs・ReadTsStatus)、分け方 (It930xTsDemux)、受信機ごとの出口 (It930xTsOutput)、
 * --it930x-probe --ts。レジスタの並びは ITE の SDK と照らし、期待値に SDK の関数名を添える。同期バイトの値はこちらで決めたもの。
 */
[TestClass]
public class It930xTsTests
{
    // ---------------------------------------------------------------------
    // TS の経路の設定
    // ---------------------------------------------------------------------

    [TestMethod]
    public void TS_の経路は_SDK_と同じ順と値で設定する()
    {
        var usb = new FakeIt930x();
        var bridge = new It930xBridge(usb, _ => { });
        var (before, after) = bridge.ConfigureTs(new bool[5]);
        Assert.IsTrue(before.Empty);
        Assert.IsTrue(after.Empty);
        Assert.AreSequenceEqual(new[]
        {
            // 入力 0〜4 を閉じる (IT9300_disableTsPort。前のプロセスが開けたままでも、閉じた状態から設定する)
            "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00",
            // IT9300_initialize: p_br_mp2if_ignore_sync_byte
            "W DA1A=00",
            // IT9300_setOutTsType: dvbt_inten (bit 2) を 1、mpeg_full_speed を 0、dvbt_en を 1 (IT9300_writeRegisterBits は読んでから書く)
            "R F41F 1", "W F41F=04",
            "R DA10 1", "W DA10=00",
            "R F41A 1", "W F41A=01",
            // IT9300_configOutput (IT930x の仕様書 6.4 の表の 3〜11): リセット → EP4 を止める → NAK を外す → 有効 → 転送の大きさ (65,424 / 4 = 0x3FE4) → 最大パケット長 (512 / 4)
            "R DA1D 1", "W DA1D=01",
            "R DD11 1", "W DD11=00",
            "R DD13 1", "W DD13=00",
            "R DD11 1", "W DD11=20",
            "W DD88=E43F",
            "W DD0C=80",
            // シリアル・パラレルの出力を止める → リセットを外す → p_br_reg_top_host_reverse
            "R DA05 1", "W DA05=00",
            "R DA06 1", "W DA06=00",
            "R DA1D 1", "W DA1D=00",
            "W D920=00",
            // IT9300_initialize: 残っている TS のバッファの数 (0xDA99 → 0xDA98)。0 なので捨てない。捨てたあとももう 1 度読む
            "R DA99 1", "R DA98 1",
            "R DA99 1", "R DA98 1",
            // IT9300_setInTsType (入力 0・1 だけ。シリアルは 0)
            "W DA58=00", "W DA59=00",
            // IT9300_setSyncByteMode (入力ごとに aggre_mode を 1、同期バイトはこちらで決めた値)
            "W DA73=01", "W DA78=17",
            "W DA74=01", "W DA79=27",
            "W DA75=01", "W DA7A=37",
            "W DA76=01", "W DA7B=57",
            "W DA77=01", "W DA7C=67",
        }, usb.Log, SequenceOrder.InAnyOrder);
        // 入力はまだ開けない (誤りのあるパケットを通す設定も、入力を開けるときに書く)
        Assert.DoesNotContain("W DA4C=01", usb.Log);
        Assert.DoesNotContain("W DA5A=1F", usb.Log);
    }

    [TestMethod]
    public void ビットだけ書き換えるときはほかのビットを残す()
    {
        var usb = new FakeIt930x();
        usb.Registers[It930xBridge.Ep4Enable] = 0x81;
        usb.Registers[It930xBridge.DvbtInterrupt] = 0xF0;
        new It930xBridge(usb, _ => { }).ConfigureTs(new bool[5]);
        // EP4 の有効 (bit 5) は、いったん 0 にしてから 1 にする
        Assert.AreEqual((byte)0xA1, usb.Registers[It930xBridge.Ep4Enable]);
        Assert.AreEqual((byte)0xF4, usb.Registers[It930xBridge.DvbtInterrupt]);
    }

    [TestMethod]
    public void ブリッジに_TS_が残っていれば捨てる()
    {
        var usb = new FakeIt930x();
        usb.Registers[0xDA99] = 2;
        var (before, _) = new It930xBridge(usb, _ => { }).ConfigureTs(new bool[5]);
        Assert.AreEqual(new It930xPsb(0, 2), before);
        // IT9300_initialize: 0xDA05 に 1 を書いてから 0 を書き、もう 1 度読む
        var at = usb.Log.IndexOf("W DA05=01");
        Assert.AreSequenceEqual(new[] { "W DA05=01", "W DA05=00", "R DA99 1", "R DA98 1" }, usb.Log.Skip(at).Take(4), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 入力の形は入力_0_と_1_だけ設定する()
    {
        var usb = new FakeIt930x();
        var bridge = new It930xBridge(usb, _ => { });
        bridge.ConfigureTs([true, false, true, true, true]);
        Assert.AreSequenceEqual(new[] { "W DA58=01", "W DA59=00" }, usb.Log.Where(line => line.StartsWith("W DA58", StringComparison.Ordinal) || line.StartsWith("W DA59", StringComparison.Ordinal)), SequenceOrder.InAnyOrder);
        Assert.Throws<ArgumentException>(() => bridge.ConfigureTs(new bool[4]));
    }

    [TestMethod]
    public void 入力は全部まとめて開け_閉じるときは_10_ms_待って_EP_0x84_をリセットする()
    {
        var usb = new FakeIt930x();
        var sleeps = new List<int>();
        var bridge = new It930xBridge(usb, sleeps.Add);
        bridge.EnableTsInputs();
        // IT930x_probe の「Enable TsPort」: IT9300_enableTsPort を入力ごと (p_br_reg_ts0_en + 入力) → IT9300_setIgnoreFail
        Assert.AreSequenceEqual(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" }, usb.Log, SequenceOrder.InAnyOrder);
        usb.Log.Clear();
        bridge.DisableTsInputs();
        // DRV_ResetRxPort の閉じる側: IT9300_disableTsPort を入力ごと → mdelay(10) → 0xDA1D に 1、0
        Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, usb.Log, SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { It930xBridge.InputsOffSettleMs }, sleeps, SequenceOrder.InAnyOrder);
        Assert.AreEqual(10, It930xBridge.InputsOffSettleMs);
    }

    [TestMethod]
    public void TS_の経路の状態は読むだけで書かない()
    {
        var usb = new FakeIt930x();
        usb.Registers[0xDA99] = 1;
        usb.Registers[It930xBridge.TsEnable + 2] = 1;
        usb.Registers[It930xBridge.TsOverflow1 + 1] = 1;
        usb.Registers[It930xBridge.LostPackets] = 0x34;
        usb.Registers[It930xBridge.LostPackets + 1] = 0x12;
        usb.Registers[It930xBridge.Ep4Stall] = 0x20;
        var status = new It930xBridge(usb, _ => { }).ReadTsStatus();
        Assert.IsFalse(usb.Log.Any(line => line.StartsWith('W')));
        Assert.AreEqual(new It930xPsb(0, 1), status.Psb);
        Assert.AreSequenceEqual(new byte[] { 0, 0, 1, 0, 0 }, status.Enabled, SequenceOrder.InAnyOrder);
        // 入力 0 は 0xDA57、入力 1〜4 は 0xDA8B から
        Assert.AreSequenceEqual(new byte[] { 0, 0, 1, 0, 0 }, status.Overflow, SequenceOrder.InAnyOrder);
        Assert.AreEqual((ushort)0x1234, status.LostPackets);
        var text = status.Describe();
        Assert.Contains("入力の開閉 (0xDA4C〜) 0 0 1 0 0", text);
        Assert.Contains("ストール 1", text);
        Assert.Contains("0xF53A = 00", text);
    }

    [TestMethod]
    public void EP_0x84_の転送は始まりの遅れが短い大きさで_転送要求は最大パケット長の倍数にして公開の実装より多く出す()
    {
        // ブリッジの転送 (0xDD88) は 188 × 348 = 65,424 バイト (0x3FE4)。地上波 1 本 (16.85 Mbps) で埋まるのは約 31 ms (153,408 バイトなら約 73 ms)
        Assert.AreEqual(188 * 348, It930xBridge.TsTransferSize);
        Assert.AreEqual(0, It930xBridge.TsTransferSize % 188);
        Assert.AreEqual(0x3FE4, It930xBridge.TsTransferSize / 4);
        Assert.IsLessThan(40.0, It930xBridge.TsTransferSize * 8.0 / 16.85e6 * 1000);
        // ホストの転送要求は 512 の倍数に切り上げた 65,536 バイト (RAW_IO の決まり)
        Assert.AreEqual(65_536, It930xBridge.TsRequestSize);
        Assert.AreEqual(0, It930xBridge.TsRequestSize % It930xBridge.TsMaxPacket);
        // 公開の実装の 6〜8 本より多く出し、前と同じく約 4 MB を受けておく。Linux の usbfs の既定 (16 MB) に IT930x の機材 3 台が収まる
        Assert.IsGreaterThanOrEqualTo(8, It930xBridge.TsDepth);
        Assert.IsGreaterThan(3_900_000L, (long)It930xBridge.TsRequestSize * It930xBridge.TsDepth);
        Assert.IsLessThanOrEqualTo(4_200_000L, (long)It930xBridge.TsRequestSize * It930xBridge.TsDepth);
        Assert.IsLessThan(16L * 1024 * 1024, 3L * It930xBridge.TsRequestSize * It930xBridge.TsDepth);
    }

    [TestMethod]
    public void 受信の始めにバッファを捨てる読み出しは_512_バイトが届けば_2000_ms_を待たずに終える()
    {
        // 届かなければ時間切れまで本当に待つ偽物。仕様書 6.4 が書くふつうの場合 (512 バイトのあと時間切れ) でも、受信の始めを 2 秒遅らせない
        var usb = new FakeIt930x { PurgeWaits = true };
        var bridge = new It930xBridge(usb, _ => { });
        var clock = System.Diagnostics.Stopwatch.StartNew();
        Assert.AreEqual(512, bridge.PurgeTs());
        Assert.IsLessThan(1500L, clock.ElapsedMilliseconds);
    }

    [TestMethod]
    public void 受信の始めにバッファを捨てるときは_0xDA1D_の_bit0_を立てて_EP_0x84_を読み_戻す()
    {
        // 仕様書 6.4 の「受信の始め」の 1。0xDA1D の bit0 だけを書き換え、512 バイトずつ 1,024 バイトまで読む。512 バイトのあとの時間切れで終える
        var usb = new FakeIt930x();
        var bridge = new It930xBridge(usb, _ => { });
        Assert.AreEqual(512, bridge.PurgeTs());
        Assert.AreSequenceEqual(new[] { "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00" }, usb.Log, SequenceOrder.InAnyOrder);

        // 1,024 バイト届けば、そこで終える
        usb.Log.Clear();
        usb.PurgeBytes = 2048;
        Assert.AreEqual(1024, bridge.PurgeTs());
        Assert.AreSequenceEqual(new[] { "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 512", "R DA1D 1", "W DA1D=00" }, usb.Log, SequenceOrder.InAnyOrder);

        // 読み出しが失敗しても 0xDA1D の bit0 は戻す
        usb.Log.Clear();
        usb.PurgeReadFails = true;
        Assert.Throws<IOException>(() => bridge.PurgeTs());
        Assert.AreSequenceEqual(new[] { "R DA1D 1", "W DA1D=01", "R DA1D 1", "W DA1D=00" }, usb.Log, SequenceOrder.InAnyOrder);

        // 512 バイトのあとは短く待つ (ふつうの場合に 2000 ms 待たない)
        Assert.AreSequenceEqual(new[] { It930xBridge.PurgeTimeoutMs, It930xBridge.PurgeRestTimeoutMs }, usb.PurgeTimeouts.Take(2), SequenceOrder.InAnyOrder);
        Assert.IsLessThanOrEqualTo(20, It930xBridge.PurgeRestTimeoutMs);

        // EP 0x84 のリセットは、ストールをクリアする要求 (デバイスとホストの両方)
        usb.Log.Clear();
        bridge.ResetTsEndpoint();
        Assert.AreSequenceEqual(new[] { "CLEAR_HALT 84" }, usb.Log, SequenceOrder.InAnyOrder);
    }

    // ---------------------------------------------------------------------
    // 分け方
    // ---------------------------------------------------------------------

    /// <summary>入力 <paramref name="input"/> の <paramref name="number"/> 番目のパケット (ブリッジが同期バイトを付け替えた形)</summary>
    private static byte[] Packet(int input, int number, byte? sync = null)
    {
        var packet = new byte[188];
        Array.Fill(packet, (byte)0xFF);
        packet[0] = sync ?? It930xBridge.SyncBytes[input];
        packet[1] = (byte)input;
        packet[2] = (byte)number;
        return packet;
    }

    /// <summary>入力 0〜4 のパケットを 1 つずつ順に混ぜたもの (<paramref name="rounds"/> 回)</summary>
    private static byte[] Mixed(int rounds) =>
        [.. Enumerable.Range(0, rounds).SelectMany(number => Enumerable.Range(0, 5).SelectMany(input => Packet(input, number)))];

    private static Pipe SmallPipe(int pause = 1 << 20, int resume = 1 << 19) => new(new PipeOptions(
        pauseWriterThreshold: pause,
        resumeWriterThreshold: resume,
        readerScheduler: PipeScheduler.Inline,
        writerScheduler: PipeScheduler.Inline,
        useSynchronizationContext: false));

    /// <summary>入力ごとの出口を付けた It930xTsDemux と、出口の読み出し側</summary>
    private static (It930xTsDemux Demux, Pipe[] Pipes) Demux()
    {
        var demux = new It930xTsDemux(It930xBridge.SyncBytes);
        var pipes = new Pipe[5];
        for (var input = 0; input < 5; input++)
        {
            pipes[input] = SmallPipe();
            demux.Attach(input, new It930xTsOutput(pipes[input]));
        }
        return (demux, pipes);
    }

    /// <summary>出口に渡ったパケットの (入力, 番号)。どれも先頭が 0x47 に戻っていること</summary>
    private static List<(int Input, int Number)> Received(Pipe pipe)
    {
        var got = new List<(int, int)>();
        if (!pipe.Reader.TryRead(out var result)) return got;
        var bytes = System.Buffers.BuffersExtensions.ToArray(result.Buffer);
        pipe.Reader.AdvanceTo(result.Buffer.End);
        if (bytes.Length % 188 != 0) throw new InvalidOperationException($"188 バイトの倍数でない ({bytes.Length})");
        for (var at = 0; at < bytes.Length; at += 188)
        {
            if (bytes[at] != 0x47) throw new InvalidOperationException($"先頭が 0x{bytes[at]:X2}");
            got.Add((bytes[at + 1], bytes[at + 2]));
        }
        return got;
    }

    [TestMethod]
    public void 混ざった_5_本を入力ごとに分けて同期バイトを_0x47_に戻す()
    {
        var (demux, pipes) = Demux();
        demux.Push(Mixed(10));
        for (var input = 0; input < 5; input++)
        {
            Assert.AreSequenceEqual(Enumerable.Range(0, 10).Select(number => (input, number)).ToList(), Received(pipes[input]), SequenceOrder.InAnyOrder);
            Assert.AreEqual(10L, demux.Packets[input]);
        }
        Assert.AreEqual(0L, demux.Skipped + demux.Unknown + demux.Lost);
    }

    [TestMethod]
    [DataRow(1)]
    [DataRow(7)]
    [DataRow(187)]
    [DataRow(188)]
    [DataRow(189)]
    [DataRow(1000)]
    public void 境目で切れた塊も同じに分ける(int size)
    {
        var (demux, pipes) = Demux();
        var data = Mixed(10);
        for (var at = 0; at < data.Length; at += size) demux.Push(data.AsSpan(at, Math.Min(size, data.Length - at)));
        for (var input = 0; input < 5; input++)
        {
            Assert.AreSequenceEqual(Enumerable.Range(0, 10).Select(number => (input, number)).ToList(), Received(pipes[input]), SequenceOrder.InAnyOrder);
        }
        Assert.AreEqual(0L, demux.Skipped + demux.Unknown + demux.Lost);
    }

    [TestMethod]
    public void 未知の同期バイトのパケットは捨てて数える()
    {
        var (demux, pipes) = Demux();
        // 揃ったあとに、書き換えていないパケット (0x47) と、決めていない値 (0x99) が間に入る
        demux.Push([.. Packet(0, 0), .. Packet(0, 1), .. Packet(1, 0, 0x47), .. Packet(0, 2), .. Packet(2, 0, 0x99), .. Packet(0, 3)]);
        Assert.AreSequenceEqual(new List<(int, int)> { (0, 0), (0, 1), (0, 2), (0, 3) }, Received(pipes[0]), SequenceOrder.InAnyOrder);
        Assert.IsEmpty(Received(pipes[1]));
        Assert.AreEqual(2L, demux.Unknown);
        Assert.AreEqual(0L, demux.Skipped + demux.Lost);
    }

    [TestMethod]
    public void 揃っていない先頭は飛ばして数える()
    {
        var (demux, pipes) = Demux();
        // 100 バイトの半端。途中に同期バイトと同じ値があっても、188 バイト先が同期バイトでなければ揃えない
        var head = new byte[100];
        head[30] = 0x17;
        demux.Push([.. head, .. Mixed(3)]);
        Assert.AreEqual(100L, demux.Skipped);
        Assert.AreEqual(0L, demux.Lost);
        for (var input = 0; input < 5; input++) Assert.AreEqual(3, Received(pipes[input]).Count);
    }

    [TestMethod]
    public void 途中で欠けたら揃え直す()
    {
        var (demux, pipes) = Demux();
        // 入力 0 の 4 番目のパケットの 10 バイト目から 50 バイトが抜けた
        var packets = Enumerable.Range(0, 10).Select(number => Packet(0, number)).ToList();
        packets[4] = [.. packets[4].Take(10), .. packets[4].Skip(60)];
        demux.Push([.. packets.SelectMany(packet => packet)]);
        // 4 番目は次のパケットの先頭 50 バイトまでを含めて渡る (欠けを見分けられない)。5 番目の残り 138 バイトを飛ばして、6 番目から揃え直す
        var got = Received(pipes[0]);
        Assert.AreSequenceEqual(new[] { 0, 1, 2, 3, 4, 6, 7, 8, 9 }, got.Select(item => item.Number), SequenceOrder.InAnyOrder);
        Assert.AreEqual(1L, demux.Lost);
        Assert.AreEqual(138L, demux.Skipped);
    }

    [TestMethod]
    [DataRow(1)]
    [DataRow(100)]
    [DataRow(188)]
    [DataRow(189)]
    [DataRow(500)]
    public void 未知の同期バイトと揃え直しは境目で切れても同じに数える(int size)
    {
        var (demux, pipes) = Demux();
        var packets = Enumerable.Range(0, 10).Select(number => Packet(0, number)).ToList();
        packets[2] = Packet(1, 0, 0x47);
        packets[6] = [.. packets[6].Take(10), .. packets[6].Skip(60)];
        var data = packets.SelectMany(packet => packet).ToArray();
        for (var at = 0; at < data.Length; at += size) demux.Push(data.AsSpan(at, Math.Min(size, data.Length - at)));
        Assert.AreSequenceEqual(new[] { 0, 1, 3, 4, 5, 6, 8, 9 }, Received(pipes[0]).Select(item => item.Number), SequenceOrder.InAnyOrder);
        Assert.AreEqual(1L, demux.Unknown);
        Assert.AreEqual(1L, demux.Lost);
        Assert.AreEqual(138L, demux.Skipped);
    }

    [TestMethod]
    public void 出口を付け替えたら前の選局のパケットは新しい出口に入らない()
    {
        var demux = new It930xTsDemux(It930xBridge.SyncBytes);
        var first = SmallPipe();
        demux.Attach(0, new It930xTsOutput(first));
        demux.Push([.. Packet(0, 0), .. Packet(0, 1)]);
        var second = SmallPipe();
        var old = demux.Attach(0, new It930xTsOutput(second));
        old!.Complete();
        demux.Push([.. Packet(0, 2), .. Packet(0, 3)]);
        Assert.AreSequenceEqual(new[] { 0, 1 }, Received(first).Select(item => item.Number), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { 2, 3 }, Received(second).Select(item => item.Number), SequenceOrder.InAnyOrder);
        // 出口が無い入力も数える
        demux.Detach(0)!.Complete();
        demux.Push([.. Packet(0, 4), .. Packet(0, 5)]);
        Assert.AreEqual(6L, demux.Packets[0]);
    }

    [TestMethod]
    public async Task 同期バイトに重なった値は使えない()
    {
        Assert.Throws<ArgumentException>(() => new It930xTsDemux([0x17, 0x17]));
        await Task.CompletedTask;
    }

    [TestMethod]
    public void Q3_W3_系の同期バイトは入力_1_から_4_に分け_使わない入力_0_には渡さない()
    {
        // TC90522 の仕様書 1.2: 受信機 0〜3 は TS 入力 1〜4 で、同期バイトは 0x17・0x27・0x37・0x47。入力 0 は使わない (0)
        var sync = It930x.Find(0x0511, 0x024A)!.SyncBytes;
        Assert.AreSequenceEqual(new byte[] { 0x00, 0x17, 0x27, 0x37, 0x47 }, sync, SequenceOrder.InAnyOrder);
        var demux = new It930xTsDemux(sync);
        var pipes = new Pipe[5];
        for (var input = 0; input < 5; input++)
        {
            pipes[input] = SmallPipe();
            demux.Attach(input, new It930xTsOutput(pipes[input]));
        }
        // 受信機 3 (入力 4) のパケットは 0x47 のまま届く。bit7 が立った先頭 (0x97) は同期バイトとみなさない (IT930x の仕様書 6.1)
        demux.Push([.. Packet(1, 0, 0x17), .. Packet(4, 0, 0x47), .. Packet(2, 0, 0x27), .. Packet(3, 0, 0x97), .. Packet(3, 1, 0x37), .. Packet(4, 1, 0x47), .. Packet(1, 1, 0x17)]);
        Assert.AreSequenceEqual(new[] { (1, 0), (1, 1) }, Received(pipes[1]), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { (2, 0) }, Received(pipes[2]), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { (3, 1) }, Received(pipes[3]), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { (4, 0), (4, 1) }, Received(pipes[4]), SequenceOrder.InAnyOrder);
        Assert.IsEmpty(Received(pipes[0]));
        Assert.AreEqual(1L, demux.Unknown);
    }

    [TestMethod]
    public void 受信機が_1_つの機種は_0x47_のままのパケットをその入力に渡す()
    {
        // IT930x の仕様書 5.5・6.1: TS 入力 0、同期バイト 0x47 (振り分け無し)。5.6 の DTV03A-1TU は TS 入力 4
        var demux = new It930xTsDemux(It930x.Find(0x0511, 0x0854)!.SyncBytes);
        var pipe = SmallPipe();
        demux.Attach(0, new It930xTsOutput(pipe));
        demux.Push([.. Packet(0, 0, 0x47), .. Packet(0, 1, 0x47), .. Packet(0, 2, 0x47)]);
        Assert.AreSequenceEqual(new[] { (0, 0), (0, 1), (0, 2) }, Received(pipe), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new byte[] { 0, 0, 0, 0, 0x47 }, It930x.Find(0x0511, 0x0052)!.SyncBytes, SequenceOrder.InAnyOrder);
    }

    // ---------------------------------------------------------------------
    // 受信機ごとの出口
    // ---------------------------------------------------------------------

    [TestMethod]
    public void 読む側が詰まったらその受信機のパケットだけを捨てて数え_追いついたらまた詰める()
    {
        var pipe = SmallPipe(pause: 188 * 4, resume: 188 * 2);
        var output = new It930xTsOutput(pipe);
        for (var i = 0; i < 5; i++) output.Write(Packet(0, i));
        output.Commit();
        // 溢れている間は待たずに捨てる
        for (var i = 5; i < 8; i++) output.Write(Packet(0, i));
        output.Commit();
        Assert.AreEqual(5L, output.Packets);
        Assert.AreEqual(3L, output.Dropped);
        Assert.IsTrue(pipe.Reader.TryRead(out var first));
        Assert.AreEqual(188L * 5, first.Buffer.Length);
        pipe.Reader.AdvanceTo(first.Buffer.End);
        // 読む側が追いついたら、また詰める
        output.Write(Packet(0, 8));
        output.Commit();
        Assert.AreEqual(6L, output.Packets);
        Assert.IsTrue(pipe.Reader.TryRead(out var second));
        Assert.AreEqual(188L, second.Buffer.Length);
    }

    [TestMethod]
    public void 読む側が閉じたら詰めるのをやめる()
    {
        var pipe = SmallPipe();
        var output = new It930xTsOutput(pipe);
        pipe.Reader.Complete();
        output.Write(Packet(0, 0));
        output.Commit();
        Assert.IsTrue(output.Closed);
        output.Write(Packet(0, 1));
        output.Commit();
        Assert.AreEqual(1L, output.Packets);
        Assert.AreEqual(0L, output.Dropped);
    }

    [TestMethod]
    public void 出口の読み出し側は詰めたパケットを読んでから尽きる()
    {
        var output = new It930xTsOutput();
        output.Write(Packet(0, 0));
        output.Write(Packet(0, 1));
        output.Commit();
        output.Complete();
        var read = new MemoryStream();
        var buffer = new byte[4096];
        int got;
        while ((got = output.Output.Read(buffer, 0, buffer.Length)) > 0) read.Write(buffer, 0, got);
        Assert.AreEqual(188L * 2, read.Length);
        output.Output.Dispose();
    }

    // ---------------------------------------------------------------------
    // --it930x-probe --ts
    // ---------------------------------------------------------------------

    [TestMethod]
    public void probe_の_ts_は秒数を整数で受ける()
    {
        Assert.AreEqual(TimeSpan.FromSeconds(10), It930xProbe.Parse(["--it930x-probe", "--ts", "10"])!.Ts);
        Assert.AreEqual(new It930xProbe.Options("1-2", true, TimeSpan.FromSeconds(3)), It930xProbe.Parse(["--it930x-probe", "--port", "1-2", "--ts", "3", "--trace"]));
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe"])!.Ts);
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe", "--ts"]));
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe", "--ts", "0"]));
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe", "--ts", "1.5"]));
        Assert.IsNull(It930xProbe.Parse(["--it930x-probe", "--ts", "601"]));
    }

    [TestMethod]
    public void probe_の_ts_は経路を設定して_EP_0x84_を読み入力ごとの数を出す()
    {
        var usb = new FakeIt930x();
        usb.Ts.Enqueue([.. Packet(0, 0), .. Packet(4, 0), .. Packet(0, 1)]);
        usb.Ts.Enqueue([.. Packet(1, 0, 0x47), .. Packet(0, 2), .. Packet(4, 1)]);
        var output = new StringWriter();
        var code = It930xProbe.Execute(() => usb, () => It930xFirmware.Code, output, _ => { }, null, TimeSpan.FromMilliseconds(100));
        var text = output.ToString();
        Assert.AreEqual(0, code);
        Assert.Contains("TS の経路: 設定しました", text);
        Assert.Contains("2 回で 1128 バイト", text);
        Assert.Contains("入力ごとのパケット: 0 (0x17) 3、1 (0x27) 0、2 (0x37) 0、3 (0x57) 0、4 (0x67) 2", text);
        Assert.Contains("飛ばした 0 バイト、未知の同期バイトのパケット 1 個、揃いが外れた 0 回", text);
        // バッファを捨て、転送要求を出してから入力を開け、終わったら入力を閉じて EP 0x84 をリセットしてから読み出しを閉じる。そのあと REBOOT する
        var log = usb.Log;
        var opened = log.IndexOf($"TS {It930xBridge.TsRequestSize} {It930xBridge.TsDepth}");
        Assert.IsGreaterThan(log.IndexOf("W DA7C=67"), opened);
        // 転送要求を出す前に、受信の始めと同じくバッファを捨てて EP 0x84 をリセットする (IT930x の仕様書 6.4)
        Assert.AreSequenceEqual(new[] { "R DA1D 1", "W DA1D=01", "TS R 512", "TS R 0", "R DA1D 1", "W DA1D=00", "CLEAR_HALT 84" }, log.Skip(opened - 7).Take(7), SequenceOrder.InAnyOrder);
        Assert.Contains("EP 0x84 から 512 バイト届きました", text);
        Assert.AreSequenceEqual(new[] { "W DA4C=01", "W DA4D=01", "W DA4E=01", "W DA4F=01", "W DA50=01", "W DA5A=1F" }, log.Skip(opened + 1).Take(6), SequenceOrder.InAnyOrder);
        var closed = log.IndexOf("TS 閉じる");
        Assert.AreSequenceEqual(new[] { "W DA4C=00", "W DA4D=00", "W DA4E=00", "W DA4F=00", "W DA50=00", "W DA1D=01", "W DA1D=00" }, log.Skip(closed - 7).Take(7), SequenceOrder.InAnyOrder);
        Assert.IsGreaterThan(closed, log.IndexOf("REBOOT"));
        // 閉じたあとにブリッジの TS の経路の状態を出す
        Assert.Contains("ブリッジ: 残りのバッファ", text);
    }

    // ---------------------------------------------------------------------
    // --tune --steps
    // ---------------------------------------------------------------------

    [TestMethod]
    public void steps_は受信機の数を増えていく並びで書く()
    {
        Assert.AreSequenceEqual(new[] { 2, 3, 5 }, It930xSteps.ParseSteps("2,3,5", 5), SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { 1 }, It930xSteps.ParseSteps("1", 1), SequenceOrder.InAnyOrder);
        Assert.IsNull(It930xSteps.ParseSteps("2,2", 5));
        Assert.IsNull(It930xSteps.ParseSteps("3,2", 5));
        Assert.IsNull(It930xSteps.ParseSteps("2,6", 5));
        Assert.IsNull(It930xSteps.ParseSteps("0,2", 5));
        Assert.IsNull(It930xSteps.ParseSteps("2,x", 5));
        Assert.IsNull(It930xSteps.ParseSteps(null, 5));
    }

    // ---------------------------------------------------------------------
    // 欠けを数える (It930xTsLoss)
    // ---------------------------------------------------------------------

    /// <summary>PID <paramref name="pid"/>・continuity_counter <paramref name="counter"/> のパケット。<paramref name="error"/> なら transport_error_indicator を 1 にする</summary>
    private static byte[] CountedPacket(int pid, int counter, bool error = false) =>
        [0x47, (byte)((error ? 0x80 : 0) | (pid >> 8)), (byte)pid, (byte)(0x10 | (counter & 0x0F)), .. new byte[184]];

    [TestMethod]
    public void 欠けは_100_ms_ごとの区間で数え_つなぎ目の_1_回は_1_区間で済む()
    {
        var loss = new It930xTsLoss();
        // 前の選局のパケットのあとに、この選局のパケット (PID 0x100 と 0x200 が同じところで飛ぶ)
        loss.Push(CountedPacket(0x100, 3), 1000);
        loss.Push(CountedPacket(0x200, 7), 1000);
        loss.Push(CountedPacket(0x100, 9), 1001);
        loss.Push(CountedPacket(0x200, 0), 1001);
        for (var i = 0; i < 50; i++)
        {
            loss.Push(CountedPacket(0x100, 10 + i), 1002 + 10 * i);
            loss.Push(CountedPacket(0x200, 1 + i), 1002 + 10 * i);
        }
        Assert.AreEqual(2, loss.Jumps);
        Assert.AreEqual(1, loss.Slots);
        Assert.AreEqual(500, loss.Span(1500));

        // 間を置いてもう一度欠ける
        loss.Push(CountedPacket(0x100, 5), 1600);
        Assert.AreEqual(3, loss.Jumps);
        Assert.AreEqual(2, loss.Slots);
        Assert.Contains("連続性の飛び 3 回 (100 ms ごとに区切って 2 区間)", loss.Describe(600));
    }

    [TestMethod]
    public void transport_error_indicator_が_1_のパケットのあとの飛びは電波の誤りとして欠けに数えない()
    {
        var loss = new It930xTsLoss();
        loss.Push(CountedPacket(0x100, 0), 0);
        // 誤りの印のパケット (数を比べない) のあと、同じ PID の次のパケットは飛んで見える
        loss.Push(CountedPacket(0x100, 1, error: true), 10);
        loss.Push(CountedPacket(0x100, 2), 20);
        loss.Push(CountedPacket(0x100, 3), 30);
        Assert.AreEqual(0, loss.Jumps);
        Assert.AreEqual(1, loss.Excused);
        Assert.AreEqual(1, loss.Errors);
        // 誤りの印の無い飛びは数える
        loss.Push(CountedPacket(0x100, 5), 400);
        Assert.AreEqual(1, loss.Jumps);
        Assert.AreEqual(1, loss.Slots);
    }

    [TestMethod]
    public void ほかの_PID_の誤りでは飛びを許さない()
    {
        var loss = new It930xTsLoss();
        loss.Push(CountedPacket(0x100, 0), 0);
        loss.Push(CountedPacket(0x200, 0), 0);
        // PID 0x200 の誤りのあと、PID 0x100 が飛ぶ (間隔の長い PID の本当の欠け)
        loss.Push(CountedPacket(0x200, 1, error: true), 10);
        loss.Push(CountedPacket(0x100, 3), 20);
        Assert.AreEqual(1, loss.Jumps);
        Assert.AreEqual(0, loss.Excused);
        // 印は PID 0x200 に残っていて、その PID の次の飛びだけを許す
        loss.Push(CountedPacket(0x200, 3), 30);
        Assert.AreEqual(1, loss.Excused);
    }
}
