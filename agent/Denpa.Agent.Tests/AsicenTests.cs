namespace Denpa.Agent.Tests;

/*
 * asicen-userland の機材 (Asicen.cs / AsicenChild.cs / AsicenTuner.cs)。
 *
 * 機材は無い。AsicenTests は機材の見つけ方 (一覧の JSON の読み方、筐体の名前、開く引数) を確かめる。
 * AsicenChildTests は、偽の機材で組んだ子プロセス (agent/asicen/build.sh --mock。ASICEN_CHILD で渡す) を起動し、
 * 選局から TS を受け取って止めるまでと、子プロセスが落ちたときを通す。エンジンと HardwareStreamService は本物で、USB の部分だけが偽物。
 */
[TestClass]
public class AsicenTests
{
    /// <summary>テストで置く空のファームウェアの SHA-256 (本物の中身は持たない)</summary>
    private const string EmptySha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    /// <summary>
    /// 機材をつないだときの一覧の JSON。**観察したものではない。** dtv-userland-core の docs/json-discovery.md の例の形式で組んだ
    /// </summary>
    private static string Discovery(string enclosures, string ungrouped = "", string version = "1.0.0") =>
        $$"""{"schema":{"name":"userland.discovery","major":1,"minor":0},"producer":{"product":"asicen","version":"{{version}}"},"scan":{"complete":true,"issues":[]},"enclosures":[{{enclosures}}],"ungrouped_usb_devices":[{{ungrouped}}]}""";

    /// <summary>配布物の <c>asicend --list-json</c> の出力 (機材をつないでいないとき)</summary>
    private const string Empty =
        """{"schema":{"name":"userland.discovery","major":1,"minor":0},"producer":{"product":"asicen","version":"1.0.0"},"scan":{"complete":true,"issues":[]},"enclosures":[],"ungrouped_usb_devices":[]}""";

    private const string W3u3 =
        """{"id":1,"model":"PX-W3U3","serial":null,"serial_unique":null,"status":"ready","lnb_15v_supported":true,"readers":[{"reader":0,"device":2}],"devices":[{"id":2,"usb":"0b06:0005","serial":null,"bus":1,"address":29,"port":"1-2.1","receivers":[{"receiver":0,"device":2,"local":0,"systems":["ISDB-S"]},{"receiver":1,"device":2,"local":1,"systems":["ISDB-T"]}]},{"id":3,"usb":"0b06:0005","serial":null,"bus":1,"address":30,"port":"1-2.2","receivers":[{"receiver":2,"device":3,"local":0,"systems":["ISDB-S"]},{"receiver":3,"device":3,"local":1,"systems":["ISDB-T"]}]}],"candidates":[]}""";

    private const string S3u =
        """{"id":4,"model":"PX-S3U","serial":null,"serial_unique":null,"status":"ready","lnb_15v_supported":null,"devices":[{"id":5,"usb":"0b06:0001","serial":null,"bus":3,"address":7,"port":"3-1.4","receivers":[{"receiver":0,"device":5,"local":0,"systems":["ISDB-T","ISDB-S"]}]}],"candidates":[]}""";

    private static void Usb(DirectoryInfo root, string port, string vid, string pid)
    {
        var dir = Directory.CreateDirectory(Path.Combine(root.FullName, port)).FullName;
        File.WriteAllText(Path.Combine(dir, "idVendor"), vid + "\n");
        File.WriteAllText(Path.Combine(dir, "idProduct"), pid + "\n");
    }

    [TestMethod]
    public void 機材が無いときの一覧は空()
    {
        var warnings = new List<string>();
        Assert.IsEmpty(AsicenUserland.ParseDiscovery(Empty, warnings.Add));
        Assert.IsEmpty(warnings);
    }

    [TestMethod]
    public void 一覧の筐体を読む_USB_機能が_2_つなら内蔵ハブのポートが名前になる()
    {
        var warnings = new List<string>();
        var enclosures = AsicenUserland.ParseDiscovery(Discovery($"{W3u3},{S3u}"), warnings.Add);

        Assert.IsEmpty(warnings);
        Assert.AreSequenceEqual(new[] { "1-2 PX-W3U3 1-2.1,1-2.2", "3-1.4 PX-S3U 3-1.4" }, enclosures.Select(enclosure => $"{enclosure.Id} {enclosure.Model} {string.Join(",", enclosure.Ports)}").ToArray());
        // 既存の設定 (asicen:1-2:1) がそのまま使える
        var specs = AsicenUserland.Specs(enclosures);
        Assert.AreSequenceEqual(new[]
        {
            "asicen:1-2:0 BS/CS", "asicen:1-2:1 GR", "asicen:1-2:2 BS/CS", "asicen:1-2:3 GR", "asicen:3-1.4:0 GR/BS/CS",
        }, specs.Select(spec => $"{spec.Device} {string.Join("/", spec.Types)}").ToArray());
        // 給電できるのは PX-W3U2・PX-W3U3・PX-W3U3 V2 だけ
        Assert.AreSequenceEqual(new[] { true, false }, enclosures.Select(enclosure => AsicenUserland.PowersLnb(enclosure.Model)).ToArray());
    }

    [TestMethod]
    public void 一覧に受信機が無ければ機種の表の並びを使う()
    {
        const string bare =
            """{"id":1,"model":null,"serial":null,"status":"ready","devices":[{"id":2,"usb":"0b06:0003","port":"2-1"}],"candidates":[]}""";
        var enclosures = AsicenUserland.ParseDiscovery(Discovery(bare), _ => { });

        Assert.AreEqual("PX-S3U2", enclosures[0].Model);
        Assert.AreSequenceEqual(new[] { "BS/CS", "GR" }, enclosures[0].Receivers.Select(receiver => string.Join("/", receiver.Types)).ToArray());
    }

    [TestMethod]
    public void バージョンが違う一覧は使わずに理由を残す()
    {
        var warnings = new List<string>();
        Assert.IsEmpty(AsicenUserland.ParseDiscovery(Discovery(W3u3, version: "1.0.1"), warnings.Add));
        Assert.Contains("asicen 1.0.1", warnings[0]);
    }

    [TestMethod]
    public void 使えない筐体は理由と_USB_のポートを残す()
    {
        var warnings = new List<string>();
        var enclosures = AsicenUserland.ParseDiscovery(
            Discovery(
                W3u3.Replace("\"ready\"", "\"incomplete\"") + "," + S3u.Replace("PX-S3U", "PX-X9"),
                """{"usb":"0b06:0005","model":"PX-W3U3","port":"4-1","status":"open_failed"},{"usb":"1738:5211","model":null,"port":"4-2","status":"unsupported"}"""),
            warnings.Add);

        Assert.IsEmpty(enclosures);
        Assert.AreEqual(3, warnings.Count);
        Assert.Contains("状態: incomplete", warnings[0]);
        Assert.Contains("1-2.1 / 1-2.2", warnings[0]);
        Assert.Contains("PX-X9", warnings[1]);
        Assert.Contains("open_failed", warnings[2]);
        Assert.Contains("4-1", warnings[2]);
    }

    [TestMethod]
    public void 筐体の名前はポートの形式だけ()
    {
        Assert.AreEqual(("1-2", 1), AsicenUserland.Parse("asicen:1-2:1"));
        Assert.AreEqual(("3-1.4", 0), AsicenUserland.Parse("asicen:3-1.4:0"));
        Assert.IsNull(AsicenUserland.Parse("asicen:../x:0"));
        Assert.IsNull(AsicenUserland.Parse("siano:1-2"));
        Assert.AreEqual("1-2", AsicenUserland.IdOf(["1-2.1", "1-2.2"]));
        Assert.AreEqual("1-3", AsicenUserland.IdOf(["1-3"]));
        // 別々のハブの USB 機能は 1 つの筐体にしない
        Assert.IsNull(AsicenUserland.IdOf(["1-2.1", "1-4.2"]));
    }

    [TestMethod]
    public void sysfs_からファームウェア待ちの機材を見つけて子プロセスに渡す組にまとめる()
    {
        var root = Directory.CreateTempSubdirectory("sysfs");
        try
        {
            Usb(root, "1-2.1", "0b06", "0005");
            Usb(root, "1-2.2", "1738", "5211");
            Usb(root, "1-5", "1738", "5216");
            Usb(root, "1-3", "3275", "0080");     // PX-S1UD (siano)
            Usb(root, "usb1", "1d6b", "0002");    // ルートハブ

            var found = AsicenUserland.Scan(new SysfsUsbHost(root.FullName));
            Assert.AreSequenceEqual(new[] { "1-2.1 0b06:0005 False", "1-2.2 1738:5211 True", "1-5 1738:5216 True" }, found.Select(function => $"{function.Port} {function.Usb} {function.Loader}").ToArray());

            var waiting = AsicenUserland.Waiting(found);
            Assert.AreSequenceEqual(new[] { "1-2=1-2.1,1-2.2", "1-5=1-5" }, waiting.Select(enclosure => $"{enclosure.Id}={string.Join(",", enclosure.Ports)}").ToArray());
            Assert.IsEmpty(AsicenUserland.Scan(new SysfsUsbHost(Path.Combine(root.FullName, "none"))));
        }
        finally
        {
            root.Delete(true);
        }
    }

    [TestMethod]
    public void 開く引数は_device_と_firmware_で_給電の許可は給電できる機種だけ()
    {
        var firmware = Path.GetTempFileName();
        try
        {
            var w3u3 = new AsicenUserland.Enclosure("1-2", "PX-W3U3", ["1-2.1", "1-2.2"], []);
            var s3u2 = new AsicenUserland.Enclosure("1-3", "PX-S3U2", ["1-3"], []);

            var selected = AsicenEnclosure.Hardware("1-2", firmware, () => [w3u3, s3u2], null, EmptySha256);
            Assert.AreSequenceEqual(new[] { "--device", "usb:1-2.1,1-2.2", "--firmware", firmware, "--allow-lnb-power" }, selected.Args);
            Assert.IsTrue(selected.AllowLnb);
            // PX-S3U2 は上流が給電の制御を未解明としているので許可しない
            Assert.AreSequenceEqual(new[] { "--device", "usb:1-3", "--firmware", firmware }, AsicenEnclosure.Hardware("1-3", firmware, () => [w3u3, s3u2], null, EmptySha256).Args);

            var gone = Assert.Throws<IOException>(() => AsicenEnclosure.Hardware("9-9", firmware, () => [w3u3], null, EmptySha256));
            Assert.Contains("見つかりません", gone!.Message);
            var missing = Assert.Throws<IOException>(() => AsicenEnclosure.Hardware("1-2", firmware + ".none", () => [w3u3], null, EmptySha256));
            Assert.Contains("ファームウェアがありません", missing!.Message);
            // 置いたファイルが確かめたものと違えば開かない
            File.WriteAllBytes(firmware, [1, 2, 3]);
            var wrong = Assert.Throws<IOException>(() => AsicenEnclosure.Hardware("1-2", firmware, () => [w3u3], null, EmptySha256));
            Assert.Contains("確かめたファームウェアと違います", wrong!.Message);
        }
        finally
        {
            File.Delete(firmware);
        }
    }

    [TestMethod]
    // fcntl は可変長引数で、macOS (arm64) では引数の渡し方が違う。fd を渡すのは Android (Linux) だけ
    [OSCondition(OperatingSystems.Linux)]
    public async Task Android_では_USB_機能の_fd_の複製をポートの順に作り_device_の代わりに_fd_を渡す()
    {
        var firmware = Path.GetTempFileName();
        try
        {
            using var file = File.OpenHandle(firmware);
            var fd = (int)file.DangerousGetHandle();
            var w3u3 = new AsicenUserland.Enclosure("1-2", "PX-W3U3", ["1-2.1", "1-2.2"], []);
            var lent = new List<string>();
            InheritedFds Lend(IReadOnlyList<string> ports)
            {
                lent.AddRange(ports);
                return InheritedFds.Duplicate([.. ports.Select(port => (fd, port))]);
            }

            var selection = AsicenEnclosure.Hardware("1-2", firmware, () => [w3u3], Lend, EmptySha256);
            // 複製を作るのは起動する直前。選んだだけでは作らない
            Assert.IsEmpty(lent);
            Assert.AreSequenceEqual(new[] { "--firmware", firmware, "--allow-lnb-power" }, selection.Args);
            using var fds = selection.Lend!();
            Assert.AreSequenceEqual(new[] { "1-2.1", "1-2.2" }, lent);
            Assert.AreEqual(2, fds.Numbers.Count);
            Assert.IsTrue(fds.Numbers.All(number => number != fd));
            var (first, second) = (fds.Numbers[0].ToString(), fds.Numbers[1].ToString());
            Assert.AreSequenceEqual(new[] { "--fd", first, "--fd", second }, AsicenEnclosure.FdOptions(fds.Numbers));
        }
        finally
        {
            File.Delete(firmware);
        }
    }

    [TestMethod]
    public void Android_では受け取った機材の_ID_とポートから筐体を組む()
    {
        var warnings = new List<string>();
        AsicenUserland.Function Runtime(string usb, string port) => new(usb, port, false);
        var found = AsicenUserland.Group(
        [
            Runtime("0b06:0005", "1-2.1"), Runtime("0b06:0005", "1-2.2"),
            Runtime("0b06:0003", "1-3"),
            // 内蔵ハブの片方だけ
            Runtime("0b06:0006", "2-1.1"),
            // ポートの名前を作れないカーネル (名前から作った 001-004) では内蔵ハブが分からない
            Runtime("0b06:0004", "001-004"), Runtime("0b06:0004", "001-005"),
            // ファームウェア待ちは Boot が扱う
            new("1738:5211", "1-4", true),
        ], warnings.Add);

        Assert.AreSequenceEqual(new[] { "1-2 PX-W3U3 1-2.1,1-2.2", "1-3 PX-S3U2 1-3" }, found.Select(enclosure => $"{enclosure.Id} {enclosure.Model} {string.Join(",", enclosure.Ports)}").ToArray());
        Assert.AreEqual("BS/CS GR BS/CS GR", string.Join(" ", found[0].Receivers.Select(receiver => string.Join("/", receiver.Types))));
        Assert.AreSequenceEqual(new[] { 0, 1 }, found[1].Receivers.Select(receiver => receiver.Index).ToArray());
        Assert.AreEqual(2, warnings.Count);
        Assert.IsTrue(warnings.Any(warning => warning.Contains("PX-W3U3 V2 (USB 2-1.1)")));
        Assert.IsTrue(warnings.Any(warning => warning.Contains("PX-W3U2 (USB 001-004 / 001-005)")));
    }

    [TestMethod]
    public void 選局の周波数は_Hz_で_衛星は_TSID_か_スロット_0_で選ぶ()
    {
        var t27 = ChannelTable.Parse("T27")!;
        Assert.AreEqual((ulong)t27.Frequency, AsicenTuner.FrequencyHz(t27));
        Assert.AreEqual(((ushort)0xffff, (ushort)0xffff), AsicenTuner.Selection(t27));

        var bs = ChannelTable.Parse("BS15:16625")!;
        Assert.AreEqual((ulong)bs.Frequency * 1000, AsicenTuner.FrequencyHz(bs));
        Assert.AreEqual(((ushort)16625, (ushort)0xffff), AsicenTuner.Selection(bs));

        var cs = ChannelTable.Parse("CS2")!;
        Assert.AreEqual(((ushort)0xffff, (ushort)0), AsicenTuner.Selection(cs));
    }

    [TestMethod]
    public void バージョンの確認は_時間切れのときだけもう_1_回起動する()
    {
        var answers = new Queue<(int, string)>([(-1, "10 秒で終わらないので止めました"), (0, "denpa-asicen 1"), (0, "呼ばない")]);
        Assert.AreEqual((0, "denpa-asicen 1"), AsicenChild.Again(answers.Dequeue));
        Assert.HasCount(1, answers);

        // 合わないバージョンや失敗の終了コードは、もう一度起動しても変わらない
        var refused = new Queue<(int, string)>([(1, "駄目"), (0, "呼ばない")]);
        Assert.AreEqual((1, "駄目"), AsicenChild.Again(refused.Dequeue));
        Assert.HasCount(1, refused);
    }

    [TestMethod]
    public void 子プロセスが無ければ何も挙げない()
    {
        if (Environment.GetEnvironmentVariable("ASICEN_CHILD") is not null) return;
        Assert.IsFalse(AsicenUserland.Installed);
        Assert.IsNotNull(AsicenChild.Problem);
        Assert.IsEmpty(AsicenUserland.Detect());
    }
}

/// <summary>
/// 偽の機材で組んだ子プロセス (<c>agent/asicen/build.sh --mock</c>) を起動して通す。**ASICEN_CHILD に組んだものがあるときだけ**
/// (CI の agent-asicen-mock・agent-asicen-windows・agent-macos、または手元のコンテナ)。偽の TS は CC を進めた null パケット。**偽の機材は実機ではない。**
/// </summary>
[TestClass]
public class AsicenChildTests
{
    public TestContext TestContext { get; set; } = null!;

    /// <summary>指してあるのに読めなければ失敗にする (CI で気づかないまま飛ばさない)</summary>
    private static bool Ready()
    {
        if (Environment.GetEnvironmentVariable("ASICEN_CHILD") is null)
        {
            Assert.Inconclusive("ASICEN_CHILD が指されていません");
            return false;
        }
        if (!AsicenChild.Available) throw new InvalidOperationException(AsicenChild.Problem);
        return true;
    }

    private static AsicenEnclosure Mock(string id, int receivers = 4) =>
        new(id, () => new([]), _ => AsicenChild.OpenMock($"asicen {id}", receivers));

    private static async Task Stream(AsicenTuner tuner, string channel, CancellationToken cancel)
    {
        tuner.Tune(ChannelTable.Parse(channel)!);
        var packets = new byte[188 * 32];
        await Task.Run(() => tuner.Output.ReadExactly(packets), cancel).WaitAsync(TimeSpan.FromSeconds(10), cancel);
        for (var at = 0; at < packets.Length; at += 188) Assert.AreEqual((byte)0x47, packets[at]);
        Assert.IsTrue(tuner.Tuned);
        Assert.IsTrue(tuner.Signal()!.Locked);
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public void 起動してプロトコルと上流のバージョンを確かめる()
    {
        if (!Ready()) return;
        Assert.IsTrue(AsicenUserland.Installed);
        Assert.AreEqual("TIMEOUT", AsicenChild.ErrorName(AsicenChild.Timeout));
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public void 機材が無ければ並べた一覧は空()
    {
        if (!Ready()) return;
        Assert.IsEmpty(AsicenUserland.ParseDiscovery(AsicenChild.ListJson(), _ => { }));
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public void エージェントが組む開く引数を子プロセスが受け付け_機材が無いことで失敗する()
    {
        if (!Ready()) return;
        var firmware = Path.GetTempFileName();
        try
        {
            // 上流の引数の読み方は --device に --instance を求める。エージェントは渡さないので、子プロセスが補う (#3653)
            var error = Assert.Throws<AsicenError>(() => AsicenChild.Open("asicen 9-9", AsicenEnclosure.Arguments(["9-9"], firmware, false)));
            Assert.DoesNotContain("argument error", error!.Message);
            Assert.AreNotEqual(AsicenChild.InvalidArgument, error.Code);
            // --instance を足すラッパーを挟んでいても、重ねて渡さない
            var wrapped = Assert.Throws<AsicenError>(() => AsicenChild.Open("asicen 9-9", ["--instance", "9-9", .. AsicenEnclosure.Arguments(["9-9"], firmware, false)]));
            Assert.DoesNotContain("argument error", wrapped!.Message);
        }
        finally
        {
            File.Delete(firmware);
        }
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public async Task 開いて受信機を問い合わせ_選局して_TS_を受け取り_選局し直す()
    {
        var cancel = TestContext.CancellationToken;
        if (!Ready()) return;
        var enclosure = Mock("8-1");
        try
        {
            enclosure.Open();
            Assert.AreEqual("mock", enclosure.Listed!.Model);
            Assert.AreEqual("BS/CS GR BS/CS GR", string.Join(" ", enclosure.Listed.Receivers.Select(receiver => string.Join("/", receiver.Types))));
            Assert.IsTrue(enclosure.Listed.Lnb);

            using var terrestrial = new AsicenTuner(enclosure, 1, null);
            using var satellite = new AsicenTuner(enclosure, 0, "15v");
            await Stream(terrestrial, "T27", cancel);
            // 同じ受信機で選局し直す (ストリームを止めて受信機を返し、取り直す)
            await Stream(terrestrial, "T28", cancel);
            // 衛星は TSID で、LNB 15V を載せて。2 つの受信機を同時に流す
            await Stream(satellite, "BS15:16625", cancel);
            await Stream(satellite, "CS2", cancel);
            Assert.IsTrue(terrestrial.Tuned);
            Assert.IsNull(TunerNotice.Get("asicen:8-1:0"));
        }
        finally
        {
            enclosure.Close();
        }
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public void 受信機と方式が合わなければ子プロセスに渡す前に断る()
    {
        if (!Ready()) return;
        var enclosure = Mock("8-2");
        try
        {
            using var tuner = new AsicenTuner(enclosure, 1, null);
            var error = Assert.Throws<IOException>(() => tuner.Tune(ChannelTable.Parse("BS15:16625")!));
            Assert.Contains("GR 用", error!.Message);
            using var missing = new AsicenTuner(enclosure, 7, null);
            var gone = Assert.Throws<IOException>(() => missing.Tune(ChannelTable.Parse("T27")!));
            Assert.Contains("受信機 7 はありません", gone!.Message);
            Assert.IsFalse(tuner.Tuned);
        }
        finally
        {
            enclosure.Close();
        }
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public async Task 流している間に筐体を閉じても_TS_は送られ続け_止めたときに後片付けを終える()
    {
        var cancel = TestContext.CancellationToken;
        if (!Ready()) return;
        var enclosure = Mock("8-3");
        var tuner = new AsicenTuner(enclosure, 3, null);
        await Stream(tuner, "T27", cancel);
        enclosure.Close();
        Assert.IsFalse(enclosure.Opened);
        var packet = new byte[188];
        await Task.Run(() => tuner.Output.ReadExactly(packet), cancel).WaitAsync(TimeSpan.FromSeconds(10), cancel);
        Assert.AreEqual((byte)0x47, packet[0]);
        tuner.Dispose();
        Assert.IsFalse(tuner.Tuned);

        // 次の選局で開き直す
        using var again = new AsicenTuner(enclosure, 3, null);
        await Stream(again, "T27", cancel);
        Assert.IsTrue(enclosure.Opened);
        again.Dispose();
        enclosure.Close();
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public void 使う受信機が無くなった筐体は閉じ_戻したら開き直す()
    {
        if (!Ready()) return;
        var tag = Guid.NewGuid().ToString("N")[..4];
        AsicenEnclosure Enclosure(string id) => AsicenEnclosure.For(id, () => Mock(id));
        string[] both = [$"9-{tag}1", $"9-{tag}2"];
        var a = Enclosure(both[0]);
        var b = Enclosure(both[1]);
        try
        {
            AsicenEnclosure.Prepare(both, Enclosure);
            Assert.IsTrue(a.Opened && b.Opened);

            AsicenEnclosure.Prepare([both[0]], Enclosure);
            Assert.IsTrue(a.Opened);
            Assert.IsFalse(b.Opened);

            AsicenEnclosure.Prepare([], Enclosure);
            Assert.IsFalse(a.Opened);

            AsicenEnclosure.Prepare(both, Enclosure);
            Assert.IsTrue(a.Opened && b.Opened);
        }
        finally
        {
            a.Close();
            b.Close();
        }
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public async Task 抜けた印のある筐体は次に要ったときに開き直す()
    {
        var cancel = TestContext.CancellationToken;
        if (!Ready()) return;
        var opened = 0;
        var enclosure = new AsicenEnclosure("8-4", () => new([]), _ =>
        {
            Interlocked.Increment(ref opened);
            return AsicenChild.OpenMock("asicen 8-4", 1);
        });
        try
        {
            using var tuner = new AsicenTuner(enclosure, 0, null);
            await Stream(tuner, "T27", cancel);
            enclosure.MarkLost();
            await Stream(tuner, "BS15:16625", cancel);
            Assert.AreEqual(2, opened);
        }
        finally
        {
            enclosure.Close();
        }
    }

    [TestMethod]
    [Timeout(120_000, CooperativeCancellation = true)]
    public async Task 子プロセスが落ちたら_TS_が終わり_次の選局で起動し直す()
    {
        var cancel = TestContext.CancellationToken;
        if (!Ready()) return;
        AsicenChild? last = null;
        var opened = 0;
        var enclosure = new AsicenEnclosure("8-5", () => new([]), _ =>
        {
            Interlocked.Increment(ref opened);
            return last = AsicenChild.OpenMock("asicen 8-5", 1);
        });
        try
        {
            using var tuner = new AsicenTuner(enclosure, 0, null);
            await Stream(tuner, "T27", cancel);
            last!.Kill();
            // 読み出し側には終わりが届く (エージェントは落ちない)
            var buffer = new byte[188 * 1024];
            await Task.Run(() =>
            {
                try
                {
                    while (tuner.Output.Read(buffer) > 0)
                    {
                    }
                }
                catch (IOException)
                {
                }
            }, cancel).WaitAsync(TimeSpan.FromSeconds(15), cancel);
            Assert.IsFalse(tuner.Tuned);
            Assert.IsFalse(enclosure.Opened);
            await Stream(tuner, "T28", cancel);
            Assert.AreEqual(2, opened);
        }
        finally
        {
            enclosure.Close();
        }
    }
}
