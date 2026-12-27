using System.Collections.Concurrent;

namespace Denpa.Agent.Tests;

/*
 * Xbox One Digital TV Tuner (XboxOne.cs・Dib0700.cs・Mn88472.cs・Tda18250.cs)。本物の機材は無い。
 * 仕様書の計算 (PLL の分周・C/N・ロック・IF・AGC) と、偽の USB (下の FakeXbox) の上で、初期化・選局・TS の取り出しの制御転送の並びを確かめる。
 */
[TestClass]
public class XboxOneTests
{
    /// <summary>
    /// 偽の機材。ブリッジの制御転送を仕様書の形式で受け、I2C のレジスタを覚える (復調のバンク 0・1・2 とチューナー)。
    /// バンク 0 の 0xF6 はアドレスが進まないレジスタとして、書かれたバイトを <see cref="DemodFirmware"/> に溜める
    /// </summary>
    private sealed class FakeXbox : IUsbDevice
    {
        private readonly Dictionary<byte, byte[]> _registers = [];
        private readonly Dictionary<byte, byte> _pointer = [];

        public string Name => "usb 1-2";

        /// <summary>起きたことの順。制御転送の OUT はデータの 16 進 (<c>out 0C08C0</c>)、IN は <c>in 15</c>・<c>in 12</c></summary>
        public List<string> Log { get; } = [];

        /// <summary>I2C の書き込み (7 ビットアドレスと、レジスタから始まるバイト列)</summary>
        public List<(byte Address, byte[] Data)> Writes { get; } = [];

        public List<byte[]> Bulk { get; } = [];
        public List<byte> DemodFirmware { get; } = [];
        public List<UsbPipe> Endpoints { get; set; } = [new(0x01, 2, 512), new(0x81, 2, 64), new(0x82, 2, 512)];

        /// <summary>ブリッジのファームウェアが動いていない。動かす要求を bulk で受けると false になる</summary>
        public bool Cold { get; set; } = true;

        public uint Ram { get; set; } = 0x00010201;
        public bool Disposed { get; private set; }

        /// <summary>この OUT のデータ (16 進) を失敗させる</summary>
        public Func<string, bool>? FailOut { get; set; }

        /// <summary>USB がつながり直して、前のハンドルが使えなくなった状態を再現する</summary>
        public bool Gone { get; set; }

        private void Alive()
        {
            if (Gone) throw new UsbGoneException($"{Name} が抜かれました");
        }

        /// <summary>偽の TS (null パケット) を流す</summary>
        public BlockingCollection<byte[]> Ts { get; } = [];

        public FakeXbox()
        {
            Set(Mn88472.Bank2, 0xFF, 0x02);
            Set(Mn88472.Bank0, 0xF5, 0x01); // 復調のファームウェアが動いていない
            Set(Mn88472.Bank1, 0x84, 0x08); // ロック
            Set(Mn88472.Bank1, 0xA1, 0x10, 0x00, 0x02, 0x00); // S = 0x1000、N = 0x0200
            Set(Tda18250.Address, 0x00, 0xC7, 0x4A, 0x21);
            Set(Tda18250.Address, 0x08, 0xFF); // 割り込みは全部立っている
            Set(Tda18250.Address, 0x34, 0x1D); // e = 1、s = 13
        }

        public byte[] Bank(byte address) => _registers.TryGetValue(address, out var bank) ? bank : _registers[address] = new byte[256];

        public void Set(byte address, byte register, params byte[] values) => values.CopyTo(Bank(address), register);

        public int ControlIn(byte requestType, byte request, ushort value, ushort index, Span<byte> data, int timeoutMs)
        {
            Alive();
            Log.Add($"in {request:X2}");
            if (request == 0x15)
            {
                if (Cold) throw new IOException("stall");
                data.Clear();
                System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(data[8..], Ram);
                return 16;
            }
            var address = (byte)((value & 0xFF) >> 1);
            var length = (value >> 8) & 0x3F;
            Bank(address).AsSpan(_pointer.GetValueOrDefault(address), length).CopyTo(data);
            return length;
        }

        public void ControlOut(byte requestType, byte request, ushort value, ushort index, ReadOnlySpan<byte> data, int timeoutMs)
        {
            Alive();
            Log.Add($"out {Convert.ToHexString(data)}");
            if (FailOut?.Invoke(Convert.ToHexString(data)) == true) throw new IOException("stall");
            if (request != 0x13) return;
            var address = (byte)(data[1] >> 1);
            var payload = data[4..].ToArray();
            if ((data[2] & 0x40) == 0)
            {
                _pointer[address] = payload[0];
                return;
            }
            Writes.Add((address, payload));
            if (address == Mn88472.Bank0 && payload[0] == 0xF6)
            {
                DemodFirmware.AddRange(payload[1..]);
                return;
            }
            payload.AsSpan(1).CopyTo(Bank(address).AsSpan(payload[0]));
        }

        public void BulkWrite(byte endpoint, ReadOnlySpan<byte> data, int timeoutMs)
        {
            Bulk.Add(data.ToArray());
            if (data.SequenceEqual(Dib0700.RunRequest)) Cold = false;
        }

        public int Read(byte endpoint, Span<byte> buffer, int timeoutMs) => 0;

        public IUsbInStream OpenInStream(byte endpoint, int transferSize, int depth)
        {
            Log.Add($"stream {endpoint:X2} {transferSize}x{depth}");
            return new Stream(this);
        }

        public IReadOnlyList<UsbPipe> Pipes() => Endpoints;

        public void ClearHalt(byte endpoint) => Log.Add($"clear {endpoint:X2}");

        public void Dispose() => Disposed = true;

        private sealed class Stream(FakeXbox owner) : IUsbInStream
        {
            public int Read(Span<byte> buffer, int timeoutMs)
            {
                if (!owner.Ts.TryTake(out var chunk, timeoutMs)) return 0;
                chunk.CopyTo(buffer);
                return chunk.Length;
            }

            public void Dispose() => owner.Log.Add("stream stop");
        }
    }

    private static readonly byte[] DemodCode = [.. Enumerable.Range(0, Mn88472.FirmwareSize).Select(i => (byte)i)];

    private static XboxOneDevice Started(FakeXbox usb, List<string>? log = null)
    {
        var device = new XboxOneDevice(usb, "Xbox 1-2", _ => { }, (log ?? []).Add);
        device.Start(XboxOne.BridgeFirmware, () => DemodCode);
        return device;
    }

    // ---- 計算 ----

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    [DataRow((byte)0x1D, 500_000u, 2, 0, 5)]  // p = 1 (e = 1)、s = 13: 6,551,350
    [DataRow((byte)0x1D, 512_000u, 2, 0, 6)]  // 13 × 515,950 = 6,707,350
    [DataRow((byte)0x27, 500_000u, 3, 1, 2)]  // p = 2 (e = 2)、s = 7: 7,055,300
    [DataRow((byte)0x0D, 500_000u, 2, 0, 5)]  // e = 0 は p = 1
    [DataRow((byte)0x6D, 500_000u, 2, 0, 5)]  // e = 6 は p = 1
    [DataRow((byte)0x5D, 200_000u, 3, 1, 2)]  // e = 5 は p = 16: 16 × 13 × 203,950
    public void PLL_の分周は_fvco_の表のとおり(byte status, uint khz, int r, int n, int c)
    {
        Assert.AreEqual((r, n, c), Tda18250.Divider(status, khz));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void C_N_は_10_log10_8S_N_で_S_か_N_が_0_なら_0_dB()
    {
        Assert.AreEqual(10 * Math.Log10(8), Mn88472.CnDb(1000, 1000));
        Assert.AreEqual(Math.Round(10 * Math.Log10(64), 6), Math.Round(Mn88472.CnDb(0x1000, 0x0200), 6));
        Assert.AreEqual(0, Mn88472.CnDb(0, 100));
        Assert.AreEqual(0, Mn88472.CnDb(100, 0));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void ロックは_0x84_の下位_4_ビットが_8_以上()
    {
        Assert.IsFalse(Mn88472.IsLocked(0x07));
        Assert.IsFalse(Mn88472.IsLocked(0xF7));
        Assert.IsTrue(Mn88472.IsLocked(0x08));
        Assert.IsTrue(Mn88472.IsLocked(0x0F));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void IF_の値は仕様書の例のとおり()
    {
        Assert.AreEqual(0x3153ABu, Mn88472.IfValue(3_950_000));
        Assert.AreEqual((byte)0x4F, Tda18250.IfRegister(Tda18250.IfKhz));
        var rows = Mn88472.Rows(0x3153AB).ToList();
        Assert.AreSequenceEqual([(byte)0x31, (byte)0x53, (byte)0xAB], rows.Skip(5).Take(3).Select(row => row.Value));
        Assert.AreEqual((Mn88472.Bank2, (byte)0xF8, (byte)0x9F), rows[^1]);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void AGC_は周波数の境目で値を替える()
    {
        static byte Value(uint hertz, byte register, byte mask) =>
            Tda18250.AgcRows(hertz).First(row => row.Register == register && row.Mask == mask).Value;
        Assert.AreEqual((byte)2, Value(99_000_000, 0x0C, 0x07));
        Assert.AreEqual((byte)3, Value(100_000_000, 0x0C, 0x07));
        Assert.AreEqual((byte)26, Value(319_000_000, 0x58, 0x1F));
        Assert.AreEqual((byte)28, Value(320_000_000, 0x58, 0x1F));
        Assert.AreEqual((byte)0x04, Value(320_000_000, 0x20, 0x06));
        Assert.AreEqual((byte)0x02, Value(321_000_000, 0x20, 0x06));
        Assert.AreEqual((byte)0x04, Value(600_000_000, 0x20, 0x06));
        Assert.AreEqual((byte)3, Value(600_000_000, 0x16, 0x03));
        Assert.AreEqual((byte)0x20, Value(800_000_000, 0x12, 0x60));
        Assert.AreEqual((byte)0x40, Value(801_000_000, 0x12, 0x60));
    }

    // ---- ファームウェア ----

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void ファームウェアのレコードはアドレスの_2_バイトを入れ替えて送る()
    {
        byte[] file = [0x03, 0x34, 0x12, 0x00, 0xAA, 0xBB, 0xCC, 0x5E, 0x00, 0x00, 0x00, 0x01, 0xFF];
        var records = Dib0700.Records(file);
        Assert.AreEqual(2, records.Count);
        Assert.AreEqual("031234" + "00AABBCC5E", Convert.ToHexString(records[0]));
        Assert.AreEqual("00000001FF", Convert.ToHexString(records[1]));
        Assert.Throws<InvalidDataException>(() => Dib0700.Records(file.AsSpan(0, 6)));
        Assert.Throws<InvalidDataException>(() => Dib0700.Records(file.AsSpan(0, 8)));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void 同梱のブリッジのファームウェアは拡張アドレスで始まり終わりのレコードで終わる()
    {
        var code = XboxOne.BridgeFirmware();
        Assert.AreEqual(33_768, code.Length);
        var records = Dib0700.Records(code);
        Assert.AreEqual("020000047000", Convert.ToHexString(records[0].AsSpan(0, 6)));
        Assert.AreEqual("00000001FF", Convert.ToHexString(records[^1]));
        Assert.AreEqual(code.Length, records.Sum(record => record.Length));
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public async Task 復調のファームウェアが無ければ置く場所を理由に出す()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"xbox-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            var missing = Assert.Throws<IOException>(() => XboxOne.DemodFirmware([dir, "/nowhere"]));
            Assert.Contains(Mn88472.FirmwareName, missing!.Message);
            Assert.Contains(dir, missing!.Message);
            Assert.Contains("/nowhere", missing!.Message);
            // Android はエージェントの置き場に利用者が書けないので、アプリが写す元の場所を出す
            var android = Assert.Throws<IOException>(() => XboxOne.DemodFirmware([dir], XboxOne.AndroidPlace));
            Assert.Contains("Android/data/io.github.danything.denpa/files/firmware/", android!.Message);
            Assert.DoesNotContain(dir, android!.Message);
            await File.WriteAllBytesAsync(Path.Combine(dir, Mn88472.FirmwareName), new byte[10], TestContext.CancellationToken);
            var wrong = Assert.Throws<IOException>(() => XboxOne.DemodFirmware([dir]));
            Assert.Contains("10 バイト", wrong!.Message);
            Assert.Contains("SHA-256", Mn88472.CheckFirmware(DemodCode)!);
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    // ---- 初期化・選局・TS の制御転送の並び ----

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void コールドの機材はファームウェアを送ってから電源を入れて初期化する()
    {
        var usb = new FakeXbox();
        using var device = Started(usb);

        var records = Dib0700.Records(XboxOne.BridgeFirmware());
        Assert.AreEqual(records.Count + 1, usb.Bulk.Count);
        Assert.AreSequenceEqual(records[0], usb.Bulk[0]);
        Assert.AreSequenceEqual(Dib0700.RunRequest, usb.Bulk[^1]);
        // バージョン (失敗) → バージョン → GPIO6 を 0・1、GPIO10 を 1・0・1
        var gpio = usb.Log.Where(line => line.StartsWith("out 0C", StringComparison.Ordinal)).ToList();
        Assert.AreSequenceEqual(["out 0C0880", "out 0C08C0", "out 0C0FC0", "out 0C0F80", "out 0C0FC0"], gpio);
        Assert.AreSequenceEqual(["in 15", "in 15"], usb.Log.Take(2));
        Assert.IsGreaterThan(1, usb.Log.IndexOf("out 0C0880"));

        // 復調のファームウェアは 21 バイトずつ、最後は残り
        Assert.AreSequenceEqual(DemodCode, usb.DemodFirmware);
        var chunks = usb.Writes.Where(write => write.Address == Mn88472.Bank0 && write.Data[0] == 0xF6).ToList();
        Assert.AreEqual(96, chunks.Count);
        Assert.AreEqual(1 + 2_012 - 95 * 21, chunks[^1].Data.Length);
        // 復調の初期化の終わりとチューナーの水晶の値
        Assert.AreEqual((byte)0x00, usb.Bank(Mn88472.Bank2)[0x08]);
        Assert.AreEqual((byte)0xE1, usb.Bank(Mn88472.Bank0)[0xD9]);
        Assert.Contains(write => write.Address == Tda18250.Address && Convert.ToHexString(write.Data) == "4D69788D801B", usb.Writes);
        // 復調、チューナーの順
        var demodFirst = usb.Writes.FindIndex(write => write.Address == Mn88472.Bank0 && write.Data[0] == 0xF6);
        var tunerInit = usb.Writes.FindIndex(write => write.Address == Tda18250.Address && write.Data[0] == 0x4D);
        Assert.IsLessThan(tunerInit, demodFirst);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void ウォームの機材と動いている復調にはファームウェアを送らない()
    {
        var usb = new FakeXbox { Cold = false };
        usb.Set(Mn88472.Bank0, 0xF5, 0x00);
        using var device = Started(usb);
        Assert.IsEmpty(usb.Bulk);
        Assert.IsEmpty(usb.DemodFirmware);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void 選局はチューナーを合わせてから復調を始め_周波数を_kHz_で書く()
    {
        var usb = new FakeXbox();
        using var device = Started(usb);
        usb.Writes.Clear();
        Assert.IsTrue(device.Tune(557_000_000));

        var frequency = usb.Writes.FindIndex(write => write.Address == Tda18250.Address && Convert.ToHexString(write.Data) == "27087FC8");
        var ifWrite = usb.Writes.FindIndex(write => write.Address == Tda18250.Address && Convert.ToHexString(write.Data) == "264F");
        var demod = usb.Writes.FindIndex(write => write.Address == Mn88472.Bank2 && Convert.ToHexString(write.Data) == "0066");
        Assert.IsGreaterThanOrEqualTo(0, ifWrite);
        Assert.IsGreaterThan(ifWrite, frequency);
        Assert.IsGreaterThan(frequency, demod);
        Assert.AreEqual("F89F", Convert.ToHexString(usb.Writes[^1].Data));
        // e = 1、s = 13 で 13 × (557,000 + 3,950) = 7,292,350 なので r = 3、n = 1、c = 2
        Assert.AreEqual(0xE0, usb.Bank(Tda18250.Address)[0x4F] & 0xE0);
        Assert.AreEqual(2, usb.Bank(Tda18250.Address)[0x46] & 0x07);
        Assert.IsTrue(device.Signal().Locked);

        // 2 回目は同じ IF を書かない
        usb.Writes.Clear();
        device.Tune(557_000_000);
        Assert.DoesNotContain(write => write.Address == Tda18250.Address && write.Data[0] == 0x26, usb.Writes);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void ロックしなければ_false()
    {
        var usb = new FakeXbox();
        using var device = Started(usb);
        usb.Set(Mn88472.Bank1, 0x84, 0x07);
        Assert.IsFalse(device.Tune(557_000_000));
        Assert.AreEqual((false, (double?)null), device.Signal());
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void TS_は転送の長さと出力を送ってから読み_止めるときは読み出しを取り消してから出力を止める()
    {
        var usb = new FakeXbox();
        using var device = Started(usb);
        usb.Log.Clear();
        device.StartTs();
        device.StopTs();
        Assert.AreSequenceEqual(["out 000015", "out 0F100100", "clear 82", "stream 82 3948x16", "stream stop", "out 0F000000"], usb.Log);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void 古いファームウェアは転送の長さを送らず_wMaxPacketSize_の倍数で読む()
    {
        var usb = new FakeXbox { Ram = 0x00010200 };
        using var device = Started(usb);
        usb.Log.Clear();
        device.StartTs();
        Assert.AreSequenceEqual(["out 0F100100", "clear 82", "stream 82 3584x16"], usb.Log);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void TS_の端点が記述子に無ければ開かない()
    {
        var usb = new FakeXbox { Endpoints = [new(0x01, 2, 512), new(0x81, 2, 64)] };
        var device = new XboxOneDevice(usb, "Xbox 1-2", _ => { }, _ => { });
        var error = Assert.Throws<IOException>(() => device.Start(XboxOne.BridgeFirmware, () => DemodCode));
        Assert.Contains("0x82", error!.Message);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void 閉じるときは_TS_を止められなくてもチューナーと復調をスリープにする()
    {
        var usb = new FakeXbox();
        var device = Started(usb);
        device.StartTs();
        usb.FailOut = hex => hex == "0F000000";
        device.Dispose();
        Assert.AreEqual((byte)0x30, usb.Bank(Mn88472.Bank2)[0x0C]);
        Assert.AreEqual(0x80, usb.Bank(Tda18250.Address)[0x25] & 0xC0);
        Assert.IsTrue(usb.Disposed);
    }

    // ---- チューナー ----

    private static byte[] NullPackets(int count)
    {
        var data = new byte[188 * count];
        for (var i = 0; i < count; i++)
        {
            data[i * 188] = 0x47;
            data[i * 188 + 1] = 0x1F;
            data[i * 188 + 2] = 0xFF;
            data[i * 188 + 3] = (byte)(0x10 | (i & 0x0F));
        }
        return data;
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void チューナーはケーブルだけを受け_ロックしたら_TS_を流す()
    {
        var usb = new FakeXbox();
        for (var i = 0; i < 200; i++) usb.Ts.Add(NullPackets(21), TestContext.CancellationToken);
        using var tuner = new XboxOneTuner("Xbox 1-2", () => Started(usb));
        Assert.IsFalse(tuner.Accepts(ChannelTable.Parse("T27")!));

        tuner.Tune(ChannelTable.Parse("QC13")!);
        Assert.AreEqual(TsmfDecision.Passthrough, tuner.Tsmf!.Decision);
        Assert.IsTrue(tuner.Tuned);
        var read = new byte[188];
        Assert.IsGreaterThan(0, tuner.Output.Read(read, 0, read.Length));
        Assert.AreEqual((byte)0x47, read[0]);
        Assert.IsNotNull(tuner.Signal()!.Cn);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void ロックしなければ同期しなかったと返し_機材は閉じない()
    {
        var usb = new FakeXbox();
        usb.Set(Mn88472.Bank1, 0x84, 0x00);
        var opened = 0;
        using var tuner = new XboxOneTuner("Xbox 1-2", () =>
        {
            opened++;
            return Started(usb);
        });
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC13")!));
        Assert.AreEqual(ITuneDevice.SyncFailed, error!.Message);
        Assert.IsFalse(usb.Disposed);
        Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC14")!));
        Assert.AreEqual(1, opened);
    }

    [TestMethod]
    [Timeout(60_000, CooperativeCancellation = true)]
    public void 開いたままの機材の_USB_がつながり直していたら_開き直すのは_1_回だけ()
    {
        // ロックしないので、開いたままになる
        var before = new FakeXbox();
        before.Set(Mn88472.Bank1, 0x84, 0x00);
        var after = new FakeXbox();
        for (var i = 0; i < 200; i++) after.Ts.Add(NullPackets(21), TestContext.CancellationToken);
        var opened = new Queue<FakeXbox>([before, after]);
        using var tuner = new XboxOneTuner("Xbox 1-2", () => opened.TryDequeue(out var usb) ? Started(usb) : throw new IOException("見当たりません"));
        Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC13")!));

        before.Gone = true;
        tuner.Tune(ChannelTable.Parse("QC13")!);
        Assert.IsTrue(tuner.Tuned);
        Assert.IsTrue(before.Disposed);

        // 開き直しても見当たらなければ、その理由を返す
        after.Gone = true;
        var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("QC13")!));
        Assert.AreEqual("見当たりません", error!.Message);
    }

    public TestContext TestContext { get; set; }
}
