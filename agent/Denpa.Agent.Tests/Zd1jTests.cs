using System.Buffers;
using System.Buffers.Binary;

namespace Denpa.Agent.Tests;

/*
 * CECH-ZD1 J のブリッジ (Mb86h47.cs) と、ボード・チューナー・カード (Zd1j.cs)。
 * 偽の USB (Zd1jFakes.cs) の上で、メモリ要求の順番と値を仕様書と照らす。
 */
[TestClass]
public class Zd1jTests
{
    private static Mb86h47 Started(FakeBridgeUsb usb)
    {
        var bridge = new Mb86h47(usb);
        bridge.Start();
        return bridge;
    }

    [TestMethod]
    public void メモリ要求の_wValue_と_wIndex()
    {
        // wValue の上位バイト = アドレスのビット 16〜23、下位バイト = ビット 24〜31
        Assert.AreEqual(((ushort)0x7A01, (ushort)0x3F00), Mb86h47.Setup(0x1700000 + 0xA3F00));
        Assert.AreEqual(((ushort)0x0800, (ushort)0x2008), Mb86h47.Setup(0x82008));
    }

    [TestMethod]
    public void 飛ぶ語は仕様書_4_2_の形()
    {
        // LDI:20 #0xE1000, R12 = 0x9B0C | (0xE << 4) の上位、0x1000 の下位。JMP @R12 と NOP
        Assert.AreEqual((0x9BEC1000u, 0x970C9FA0u), Mb86h47.Jump(0xE1000));
        var patch = Mb86h47.Patch(1);
        var routine = Mb86h47Programs.Addressing(1);
        Assert.AreEqual(0xE1800u, routine.Read);
        Assert.AreEqual(0x9BEC1800u, patch[0]);
        Assert.AreEqual(0x9BEC0000u | (routine.Write & 0xFFFF), patch[2]);
        Assert.AreEqual(0x970C9FA0u, patch[3]);
        // データ段の溜め方: 上位 16 ビットを NOP に
        Assert.AreEqual(0x9FA09F8Du, patch[4]);
    }

    [TestMethod]
    public void 電源投入のままでなければ開かない()
    {
        var usb = new FakeBridgeUsb();
        usb.Memory[0x82008] = 0x00010000;
        var error = Assert.Throws<IOException>(() => Started(usb));
        Assert.Contains("抜いて挿し直してください", error.Message);
    }

    [TestMethod]
    public void アドレスを広げる語はルーチンを置いてから書く()
    {
        var usb = new FakeBridgeUsb();
        Started(usb);
        var words = Mb86h47Programs.Addressing(0).Words;
        var routine = usb.Log.IndexOf($"W 000E1000={words[0]:X8}");
        var readBack = usb.Log.IndexOf($"R 000E1{(words.Length - 1) * 4:X3}");
        var patch = Mb86h47.Patch(0);
        string[] jumps = [.. new uint[] { 0xE9AC0, 0xE9AC4, 0xE9E0C, 0xE9E10, 0xE9D94 }.Select((address, i) => $"W {address:X8}={patch[i]:X8}")];
        var at = jumps.Select(line => usb.Log.IndexOf(line)).ToArray();
        Assert.IsGreaterThan(0, routine);
        Assert.IsGreaterThan(routine, readBack);
        Assert.IsGreaterThan(readBack, at[0]);
        for (var i = 1; i < at.Length; i++) Assert.IsGreaterThan(at[i - 1], at[i]);
        // 書き換える前は 1 語ずつ (ルーチンを置くところに 64 バイトの書き込みが無い)
        Assert.AreEqual(words.Length, usb.Log.Count(line => line.StartsWith("W 000E1", StringComparison.Ordinal)));
        // 1 語ずつ読み返す
        Assert.AreEqual(words.Length, usb.Log.Count(line => line.StartsWith("R 000E1", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void 別の中身のルーチンを指していれば使われていないほうのバンクに置く()
    {
        var usb = new FakeBridgeUsb();
        // 前の起動の残り: バンク 0 の別のルーチンに飛ぶ (データ段の語はもう NOP)
        var (first, second) = Mb86h47.Jump(0xE1000);
        var (writeFirst, _) = Mb86h47.Jump(0xE1040);
        usb.Memory[0xE9AC0] = first;
        usb.Memory[0xE9AC4] = second;
        usb.Memory[0xE9E0C] = writeFirst;
        usb.Memory[0xE9E10] = second;
        usb.Memory[0xE9D94] = 0x9FA09F8D;
        usb.Memory[0xE1000] = 0x12345678;
        Started(usb);
        var patch = Mb86h47.Patch(1);
        Assert.AreEqual(patch[0], usb.Memory[0xE9AC0]);
        Assert.AreEqual(patch[2], usb.Memory[0xE9E0C]);
        Assert.AreEqual(Mb86h47Programs.Addressing(1).Words[0], usb.Memory[0xE1800]);
        // 使われているバンク 0 には触らない
        Assert.IsFalse(usb.Log.Any(line => line.StartsWith("W 000E10", StringComparison.Ordinal)));
        Assert.AreEqual(0x12345678u, usb.Memory[0xE1000]);
    }

    [TestMethod]
    public void 自分が広げたブリッジはもう一度開いても書き換えない()
    {
        var usb = new FakeBridgeUsb();
        Started(usb);
        usb.Log.Clear();
        Started(usb);
        Assert.IsFalse(usb.Log.Any(line => line.StartsWith("W 000E1", StringComparison.Ordinal) || line.StartsWith("W 000E9", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void 想定外の中身の処理なら開かない()
    {
        var usb = new FakeBridgeUsb();
        usb.Memory[0xE9AC0] = 0x12345678;
        var error = Assert.Throws<IOException>(() => Started(usb));
        Assert.Contains("想定外の中身", error.Message);
    }

    [TestMethod]
    public void クロックと割り込みと_I2C_マスター()
    {
        var usb = new FakeBridgeUsb();
        Started(usb);
        var log = usb.Log;
        int Index(string line) => log.IndexOf(line);
        // 4.3: 16 ビットのレジスタは語の上位半分
        Assert.IsGreaterThan(0, Index("W 00F1010C=82010000"));
        // 4.3 の 4: 0x1000000 以上のアドレス (広げたあと)
        Assert.IsGreaterThan(Index("W 000E9D94=9FA09F8D"), Index("W 01700404=00040000"));
        // 4.4: 割り込みのレベルを 31 に
        Assert.IsGreaterThan(0, Index("W 00000440=1F1F1F1F"));
        // 4.5: 分周 0x08、クロック 0x3C、マスター有効
        Assert.IsLessThan(Index("W 00FD8FE8=0000003C"), Index("W 00FD8FF4=00000008"));
        Assert.IsGreaterThan(Index("W 00FD8FE8=0000003C"), Index("W 00FD8FE4=00000040"));
    }

    [TestMethod]
    public void 書き込みを溜めて_bulk_の塊で送る()
    {
        var usb = new FakeBridgeUsb();
        var bridge = Started(usb);
        // コア 1 を置いて走らせ、生存カウンタを 2 回読んだ。bulk の経路は空の塊で確かめた
        Assert.Contains("W 01700000=FFFCFFFF", usb.Log);
        Assert.AreEqual(2, usb.Log.Count(line => line == "R 017A3C7C"));
        Assert.Contains($"W 017A3C78={Mb86h47Programs.BulkEnable:X8}", usb.Log);
        Assert.AreEqual(1, usb.Packets.Count);

        usb.Dib.Demod[285] = 0x0021;
        bridge.Write(Dib8096.DemodAddress, [0x05, 0x07, 0x00, 0x03]);
        bridge.Write(Dib8096.TunerAddress, [0x24, 0x00, 0x22]);
        bridge.Modify16(Dib8096.DemodAddress, 285, 0xFF9F, 0x0060);
        // 応答を待たずに溜める (まだ送らない)
        Assert.AreEqual(1, usb.Packets.Count);
        bridge.Flush();
        Assert.AreEqual(2, usb.Packets.Count);
        var packet = usb.Packets[^1];
        uint Word(int at) => BinaryPrimitives.ReadUInt32BigEndian(packet.AsSpan(at));
        Assert.AreEqual(512, packet.Length);
        Assert.AreEqual(3u, Word(4));
        Assert.AreEqual(0x01120400u, Word(8));
        Assert.AreEqual(0x05070003u, Word(12));
        Assert.AreEqual(0x01C00300u, Word(16));
        Assert.AreEqual(0x24002200u, Word(20));
        Assert.AreEqual(0x0212011Du, Word(24));
        Assert.AreEqual(0xFF9F0060u, Word(28));
        Assert.AreEqual(Word(0), Word(508));
        Assert.AreEqual((ushort)3, usb.Dib.Demod[1287]);
        Assert.AreEqual((ushort)0x22, usb.Dib.Tuner[0x24]);
        Assert.AreEqual((ushort)0x0061, usb.Dib.Demod[285]);

        // 読み出しは塊をすぐ送り、応答に載った値を返す
        Span<byte> value = stackalloc byte[2];
        bridge.WriteRead(Dib8096.DemodAddress, [0x03, 0x80], value);
        Assert.AreEqual((ushort)0x01B3, BinaryPrimitives.ReadUInt16BigEndian(value));
    }

    [TestMethod]
    public void ACK_が無ければ_IOException_になる()
    {
        var usb = new FakeBridgeUsb();
        var bridge = Started(usb);
        bridge.Write(0x50, [0x00, 0x00, 0x00]);
        var error = Assert.Throws<IOException>(bridge.Flush);
        Assert.Contains("ACK", error.Message);
        // 応答は受けているので、ブリッジは使い続ける
        Assert.IsFalse(bridge.Dead);
    }

    [TestMethod]
    public void bulk_の塊の置き場を戻せなければ_使えない印を付ける()
    {
        var usb = new FakeBridgeUsb();
        var bridge = Started(usb);
        // 確認の塊が 1 個目なので、15 個目で置き場を戻す
        for (var i = 0; i < 14; i++) bridge.WriteRead(Dib8096.DemodAddress, [0x03, 0x80], new byte[2]);
        Assert.IsFalse(bridge.Dead);
        usb.FailWriteAt = 0xFD8508;
        Assert.Throws<IOException>(() => bridge.WriteRead(Dib8096.DemodAddress, [0x03, 0x80], new byte[2]));
        Assert.IsTrue(bridge.Dead);
    }

    [TestMethod]
    public void bulk_の塊を_16_個使ったら置き場を戻す()
    {
        var usb = new FakeBridgeUsb();
        var bridge = Started(usb);
        usb.Log.Clear();
        Span<byte> value = stackalloc byte[2];
        // 確認の塊が 1 個目なので、あと 15 個で 16 個
        for (var i = 0; i < 15; i++) bridge.WriteRead(Dib8096.DemodAddress, [0x03, 0x80], value);
        Assert.Contains("W 00FD8508=82100000", usb.Log);
        Assert.IsGreaterThan(usb.Log.IndexOf("W 00FD8508=82100000"), usb.Log.IndexOf("W 00FD8504=00000001"));
    }

    [TestMethod]
    public void コア_1_が_bulk_の塊に応答しなければ開かない()
    {
        var usb = new FakeBridgeUsb { Core1Bulk = false };
        var error = Assert.Throws<IOException>(() => Started(usb));
        Assert.Contains("bulk の塊に応答しません", error.Message);
    }

    [TestMethod]
    public void コア_1_が動いていなければ開かない()
    {
        var usb = new FakeBridgeUsb { Core1 = false };
        var error = Assert.Throws<IOException>(() => Started(usb));
        Assert.Contains("コア 1 が動いていません", error.Message);
    }

    [TestMethod]
    public void カードに送る手順は仕様書_13_6()
    {
        var usb = new FakeBridgeUsb();
        var bridge = Started(usb);
        usb.Log.Clear();
        bridge.CardWrite([0x00, 0xC1, 0x01, 0xFE, 0x3E]);
        Assert.AreEqual("W 00FEA03C=00000000 W 00FEA038=00000000 W 00FEA028=00000000 W 00FEA028=000000C1 W 00FEA028=00000001 "
            + "W 00FEA028=000000FE W 00FEA028=0000003E W 00FEA01C=000003FF W 00FEA010=00000200 W 00FEA00C=00000001", string.Join(" ", usb.Log));
    }

    [TestMethod]
    public void カードがあるかは割り込みの状態のビット_10()
    {
        var usb = new FakeBridgeUsb();
        var bridge = Started(usb);
        Assert.IsTrue(bridge.CardPresent());
        usb.Memory[0xFEA01C] = 1 << 10;
        Assert.IsFalse(bridge.CardPresent());
    }

    [TestMethod]
    public void B_CAS_の速さは_19200()
    {
        var atr = Atr.Parse(Convert.FromHexString("3BF01200FF9181B17C451F0399"));
        var (baud, control, cwt, bwt, rate) = CardUart.Speed(atr);
        Assert.AreEqual(0x5D5Du, baud);
        Assert.AreEqual(0x00010000u, control);
        Assert.AreEqual(107u, cwt);
        Assert.AreEqual(36559u, bwt);
        Assert.AreEqual(19200, rate);
        Assert.AreEqual(13, CardUart.AtrLength([.. Convert.FromHexString("3BF01200FF9181B17C451F0399")]));
        Assert.IsNull(CardUart.AtrLength([0x3B, 0xF0, 0x12]));
    }

    [TestMethod]
    public void 単位から取り出すときは_0x47_を_2_つ確かめて揃える()
    {
        static byte[] Unit(byte marker)
        {
            var unit = new byte[192];
            unit[4] = 0x47;
            unit[5] = marker;
            // 中身にも 0x47 を混ぜる (1 つだけでは単位の先頭とみなさない)
            if (marker == 0) unit[100] = 0x47;
            if (marker == 2) unit[150] = 0x47;
            return unit;
        }
        var stream = new List<byte>();
        // 流し始めは単位の途中から来る
        stream.AddRange(Unit(0)[96..]);
        for (byte i = 1; i <= 5; i++) stream.AddRange(Unit(i));
        var data = stream.ToArray();

        var framer = new Mb86h47Framer();
        var output = new ArrayBufferWriter<byte>();
        // 区切りは単位と揃わない
        framer.Feed(data.AsSpan(0, 300), output);
        framer.Feed(data.AsSpan(300), output);
        var packets = output.WrittenSpan.ToArray();
        Assert.AreEqual(5 * 188, packets.Length);
        for (var i = 0; i < 5; i++)
        {
            Assert.AreEqual((byte)0x47, packets[i * 188]);
            Assert.AreEqual((byte)(i + 1), packets[i * 188 + 1]);
        }
    }

    [TestMethod]
    public void device_の書き方()
    {
        Assert.AreEqual("4-12.1", Zd1j.Parse("zd1j:4-12.1"));
        Assert.IsNull(Zd1j.Parse("zd1j:4-12:1.0"));
        Assert.IsNull(Zd1j.Parse("siano:4-12"));
    }

    [TestMethod]
    public void 探すときはカーネルのドライバが使っているものを並べない()
    {
        // sysfs のインターフェースの名前 (1-4:1.0) は Windows ではファイル名にできない
        if (OperatingSystem.IsWindows()) return;
        var sysfs = Directory.CreateTempSubdirectory("zd1j-sysfs").FullName;
        try
        {
            void Device(string port, string vendor, string product)
            {
                Directory.CreateDirectory(Path.Combine(sysfs, port));
                File.WriteAllText(Path.Combine(sysfs, port, "idVendor"), vendor + "\n");
                File.WriteAllText(Path.Combine(sysfs, port, "idProduct"), product + "\n");
            }
            Device("1-2", "054c", "04b2");
            Device("1-3", "0511", "0045");
            Device("1-4", "054c", "04b2");
            Directory.CreateDirectory(Path.Combine(sysfs, "1-4:1.0", "driver"));
            Assert.AreEqual("1-2", string.Join(",", Zd1j.Ports(new SysfsUsbHost(sysfs))));
        }
        finally
        {
            Directory.Delete(sysfs, recursive: true);
        }
    }

    [TestMethod]
    public void 選局して_TS_を流し_捨てたら_LED_を緑に戻して閉じる()
    {
        const string port = "9-9";
        try
        {
            var usb = new FakeBridgeUsb();
            var tuner = new Zd1jTuner("test", () => Zd1jBoard.Acquire(port, () => usb), () => Zd1jBoard.CloseIfIdle(port));
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            // 流している間は赤 (GPIO 1 = 出力・High)
            Assert.AreEqual(0, usb.Dib.Demod[1029] & 2);
            Assert.AreEqual(2, usb.Dib.Demod[1030] & 2);
            // 流し始めのあとに転送要求を出す
            Assert.IsGreaterThan(usb.Log.IndexOf("W 00D02010=02000000"), usb.Log.IndexOf("S 81 64512x16"));

            var units = new byte[192 * 10];
            for (var i = 0; i < 10; i++) units[i * 192 + 4] = 0x47;
            lock (usb.Ts) usb.Ts.Enqueue(units);
            var buffer = new byte[188 * 10];
            var got = 0;
            var output = (DeviceStream)tuner.Output;
            while (got < buffer.Length)
            {
                var read = output.Read(buffer, got, buffer.Length - got, null);
                if (read <= 0) break;
                got += read;
            }
            Assert.AreEqual(188 * 10, got);
            Assert.AreEqual((byte)0x47, buffer[188]);
            Assert.IsGreaterThanOrEqualTo(0, tuner.Timings.FirstTsMs);

            tuner.Dispose();
            // 流し終わり (仕様書 9.5): コア 0 を止め、受信側と書き込み側を止め、出力をハイインピーダンスに
            Assert.Contains("S stop", usb.Log);
            Assert.Contains("W 00D02010=04000000", usb.Log);
            Assert.AreEqual((ushort)0, usb.Dib.Demod[1286]);
            Assert.AreEqual(2, usb.Dib.Demod[1029] & 2);
            // チューナーが捨てられたので、誰も使っていないボードは閉じる
            Assert.IsTrue(usb.Disposed);
            // 閉じる前にスリープさせた (DiB0090 のスリープ = GPIO 0 を High)
            Assert.AreEqual(1, usb.Dib.Demod[1030] & 1);
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 返してもボードは開いたまま()
    {
        const string port = "9-8";
        try
        {
            var usb = new FakeBridgeUsb();
            var board = Zd1jBoard.Acquire(port, () => usb);
            board.Release();
            // PT3 などのデバイスを TunerPool が開きっぱなしにするのと同じ扱い。次に使う側も同じボード (起動し直さない)
            Assert.IsFalse(usb.Disposed);
            var again = Zd1jBoard.Acquire(port, () => throw new InvalidOperationException());
            again.Release();
            Assert.AreSame(board, again);
        }
        finally
        {
            // CloseAll はほかのテストのボードも閉じるので使わない (テストは並んで走る)
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void ロックしなければ同期失敗の例外を送出してボードを返す()
    {
        var usb = new FakeBridgeUsb();
        usb.Dib.Signal = false;
        var board = new Zd1jBoard("1-2", usb);
        board.Bridge.Start();
        var tuner = new Zd1jTuner("test", () => board);
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
        Assert.AreEqual(ITuneDevice.SyncFailed, error.Message);
        Assert.IsFalse(tuner.Tuned);
        Assert.IsNull(tuner.Board);
    }

    [TestMethod]
    public void TS_の転送要求を出せなければ_ブリッジを止めて理由を返し_次の選局で受ける()
    {
        const string port = "9-21";
        try
        {
            var usb = new FakeBridgeUsb { InStreamFails = true };
            var tuner = new Zd1jTuner("test", () => Zd1jBoard.Acquire(port, () => usb), () => Zd1jBoard.CloseIfIdle(port));
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("TS の転送要求を出せません", error.Message);
            // 流し始め (02000000) のあとに、流し終わり (04000000) を書く
            Assert.IsGreaterThan(usb.Log.IndexOf("W 00D02010=02000000"), usb.Log.IndexOf("W 00D02010=04000000"));

            usb.InStreamFails = false;
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            tuner.Dispose();
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 選局の途中で_I2C_が失敗したら次の選局は初期化からやり直して_PLL_を書く()
    {
        const string port = "9-7";
        try
        {
            var usb = new FakeBridgeUsb();
            var tuner = new Zd1jTuner("test", () => Zd1jBoard.Acquire(port, () => usb), () => Zd1jBoard.CloseIfIdle(port));
            tuner.Tune(ChannelTable.Parse("T27")!);
            var t27 = usb.Dib.Tuner[0x15];
            tuner.Tune(ChannelTable.Parse("T21")!);
            Assert.AreNotEqual(t27, usb.Dib.Tuner[0x15]);

            // PLL の書き込みが届かないまま失敗する
            usb.Dib.FailTunerWrite = 0x15;
            Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T27")!));
            Assert.IsFalse(tuner.Tuned);
            Assert.AreNotEqual(t27, usb.Dib.Tuner.GetValueOrDefault(0x15));

            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.AreEqual(t27, usb.Dib.Tuner[0x15]);
            // 流している間は赤
            Assert.AreEqual(0, usb.Dib.Demod[1029] & 2);
            Assert.AreEqual(2, usb.Dib.Demod[1030] & 2);
            tuner.Dispose();
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 開いたままのボードの_USB_がつながり直していたら_開き直してその選局で受ける()
    {
        const string port = "9-17";
        try
        {
            var before = new FakeBridgeUsb();
            var after = new FakeBridgeUsb();
            var opened = new Queue<FakeBridgeUsb>([before, after]);
            // 誰も使っていない間 (PC のスリープなど) に USB がつながり直した
            Zd1jBoard.Acquire(port, opened.Dequeue).Release();
            before.Gone = true;

            var tuner = new Zd1jTuner("test", () => Zd1jBoard.Acquire(port, opened.Dequeue), () => Zd1jBoard.CloseIfIdle(port));
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.IsTrue(before.Disposed);
            Assert.AreSame(after, tuner.Board!.Usb);
            tuner.Dispose();
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void bulk_の塊を送れなくなったら_ボードを開き直してその選局で受ける()
    {
        const string port = "9-20";
        try
        {
            var before = new FakeBridgeUsb();
            var after = new FakeBridgeUsb();
            var opened = new Queue<FakeBridgeUsb>([before, after]);
            var tuner = new Zd1jTuner("test", () => Zd1jBoard.Acquire(port, opened.Dequeue), () => Zd1jBoard.CloseIfIdle(port));
            tuner.Tune(ChannelTable.Parse("T27")!);

            // USB は抜けていないので、前は同じボードを使い続けて、選局のたびに失敗していた
            before.BulkWriteFails = true;
            tuner.Tune(ChannelTable.Parse("T21")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.IsTrue(before.Disposed);
            Assert.AreSame(after, tuner.Board!.Usb);
            tuner.Dispose();
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 開き直しても抜けたままなら_1_回でやめて理由を返す()
    {
        const string port = "9-18";
        try
        {
            var opened = 0;
            var tuner = new Zd1jTuner("test", () => Zd1jBoard.Acquire(port, () =>
            {
                if (++opened > 1) throw new IOException("見当たりません");
                return new FakeBridgeUsb();
            }));
            tuner.Tune(ChannelTable.Parse("T27")!);
            ((FakeBridgeUsb)tuner.Board!.Usb).Gone = true;

            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("T21")!));
            Assert.AreEqual("見当たりません", error.Message);
            Assert.AreEqual(2, opened);
            Assert.IsNull(tuner.Board);
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 流している間に抜け_カードが先にボードを開き直しても_次の選局で受ける()
    {
        const string port = "9-19";
        try
        {
            var before = new FakeBridgeUsb();
            var after = new FakeBridgeUsb();
            var opened = new Queue<FakeBridgeUsb>([before, after]);
            Zd1jBoard Acquire() => Zd1jBoard.Acquire(port, opened.Dequeue);
            var tuner = new Zd1jTuner("test", Acquire, () => Zd1jBoard.CloseIfIdle(port));
            tuner.Tune(ChannelTable.Parse("T27")!);

            // カードの側が抜けたことに気付いて開き直すと、チューナーが持っているボードの USB は閉じられる
            before.Gone = true;
            tuner.Board!.Fail(new UsbGoneException("usb 1-2 が抜かれました"));
            Acquire().Release();
            Assert.IsTrue(before.Disposed);

            // 流し終わりの書き込みが ObjectDisposedException になり、選局が 2 回続けて失敗していた
            tuner.Tune(ChannelTable.Parse("T27")!);
            Assert.IsTrue(tuner.Tuned);
            Assert.AreSame(after, tuner.Board!.Usb);
            tuner.Dispose();
        }
        finally
        {
            Zd1jBoard.CloseIfIdle(port);
        }
    }

    [TestMethod]
    public void 一台だけなら挿し替えたポートに追従する()
    {
        // 設定のポートにあればそのまま
        Assert.AreEqual("2-1", Zd1j.Follow("2-1", ["2-1"]));
        // 抜いてほかのポートに挿した。1 台だけなのでそちらを使う
        Assert.AreEqual("2-2", Zd1j.Follow("2-1", ["2-2"]));
        // 1 台も無ければ設定のまま (開くときに「見当たりません」の例外になる)
        Assert.AreEqual("2-1", Zd1j.Follow("2-1", []));
        // 2 台以上はポートでしか見分けられないので、設定のまま
        Assert.AreEqual("2-1", Zd1j.Follow("2-1", ["2-2", "2-3"]));
        Assert.AreEqual("2-1", Zd1j.Follow("2-1", ["2-1", "2-3"]));
    }

    private static int Logged(string line) => Log.Recent.Snapshot().Count(entry => entry.Text == line);

    [TestMethod]
    public void 開けなければ_どこで止まったかを_1_行記録する()
    {
        // ポートはテストごとに変える (記録はプロセスで 1 つ。テストは並んで走る)
        var usbError = new IOException("usb 9-11 を開けません (見当たらないか、IOKit でプラグインを作れません)");
        Assert.Throws<IOException>(() => Zd1jBoard.Acquire("9-11", () => throw usbError));
        Assert.AreEqual(1, Logged($"[Sony CECH-ZD1 J 9-11] 開けません (USB を開くところで): {usbError.Message}"));

        var asleep = new FakeBridgeUsb { Core1 = false };
        var core1 = Assert.Throws<IOException>(() => Zd1jBoard.Acquire("9-12", () => asleep));
        Assert.AreEqual(1, Logged($"[Sony CECH-ZD1 J 9-12] 開けません (ブリッジを起動するところで): {core1.Message}"));
        Assert.IsTrue(asleep.Disposed);

        var silent = new FakeBridgeUsb { Core1Bulk = false };
        var bulk = Assert.Throws<IOException>(() => Zd1jBoard.Acquire("9-13", () => silent));
        Assert.AreEqual(1, Logged($"[Sony CECH-ZD1 J 9-13] 開けません (コア 1 との bulk の経路を用意するところで): {bulk.Message}"));
    }

    [TestMethod]
    public void 開けない理由が前と同じなら繰り返し記録しない()
    {
        var error = new IOException("usb 9-14 はほかのソフト (かドライバ) が使っています");
        Assert.Throws<IOException>(() => Zd1jBoard.Acquire("9-14", () => throw error));
        Assert.Throws<IOException>(() => Zd1jBoard.Acquire("9-14", () => throw error));
        Assert.AreEqual(1, Logged($"[Sony CECH-ZD1 J 9-14] 開けません (USB を開くところで): {error.Message}"));
    }

    [TestMethod]
    public void card_は_CECH_ZD1_J_が無くても_1_行出し_どんな失敗も行にする()
    {
        var none = new StringWriter();
        Zd1j.DescribeCards([], none);
        Assert.AreEqual("Sony CECH-ZD1 J: 見つかりません", none.ToString().Trim());

        var output = new StringWriter();
        Zd1j.DescribeCards(
        [
            new CardLinkCandidate("Sony CECH-ZD1 J 9-15 Internal Card Reader", () => throw new DllNotFoundException("IOKit を読み込めません")),
            new CardLinkCandidate("Sony CECH-ZD1 J 9-16 Internal Card Reader", () => throw new IOException("usb 9-16 を開けません")),
        ], output);
        var lines = output.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
        Assert.AreEqual(2, lines.Length);
        // IOException でないものは型の名前も付けて、次のリーダーへ進む
        Assert.StartsWith("内蔵 Sony CECH-ZD1 J 9-15 Internal Card Reader: DllNotFoundException: IOKit を読み込めません (", lines[0]);
        Assert.StartsWith("内蔵 Sony CECH-ZD1 J 9-16 Internal Card Reader: usb 9-16 を開けません (", lines[1]);
    }
}
