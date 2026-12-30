using System.Text.Json.Nodes;

namespace Denpa.Agent.Tests;

/*
 * 取り合いと HTTP の API は `agent/conformance.test.ts` が本物を起動して確かめている。
 * こちらで見るのは、そこからは届きにくいところで、
 * **設定の読み書き**と、チューナー自動検出の値の読み取り。
 */

[TestClass]
public class TunerSpecTests
{
    /// <summary>使い捨ての置き場に向けた設定 (ChannelStoreTests も使う)</summary>
    internal static Config Fresh()
    {
        var work = Directory.CreateTempSubdirectory();
        return new Config(
            Path.Combine(work.FullName, "tuners.json"), Path.Combine(work.FullName, "channels.json"));
    }

    [TestMethod]
    public void 書いて読み直すと同じものになる()
    {
        var config = Fresh();
        config.SaveTuners([
            new TunerSpec("adapter0", ["BS", "CS"], false, "/dev/dvb/adapter0/frontend0", "15v"),
            new TunerSpec("adapter1", ["GR"], true, "/dev/dvb/adapter1/frontend0"),
        ]);

        var read = config.LoadTuners();
        Assert.AreEqual(2, read.Count);
        Assert.AreSequenceEqual(["BS", "CS"], read[0].Types);
        Assert.AreEqual("15v", read[0].Lnb);
        Assert.AreEqual("/dev/dvb/adapter0/frontend0", read[0].Device);
        Assert.IsTrue(read[1].Disabled);
    }

    [TestMethod]
    public void 空を渡すと定義を消す()
    {
        // 「1 台も無い」を書き込むより、**無い=自分で探す**のほうが後で困らない
        var config = Fresh();
        config.SaveTuners([new TunerSpec("a", ["GR"], false, "/dev/null")]);
        Assert.IsTrue(File.Exists(config.TunersFile));

        config.SaveTuners([]);

        Assert.IsFalse(File.Exists(config.TunersFile));
        Assert.IsEmpty(config.LoadTuners());
    }

    [TestMethod]
    public void 壊れたファイルは空として扱う()
    {
        // 起動できないよりは、画面に「チューナーがありません」と出したほうがいい
        var config = Fresh();
        File.WriteAllText(config.TunersFile, "{ これは JSON ではない");

        Assert.IsEmpty(config.LoadTuners());
    }

    [TestMethod]
    public void 名前の無いものは受け取らない()
    {
        Assert.IsNull(TunerSpec.FromJson(new JsonObject { ["types"] = new JsonArray() }));
    }

    [TestMethod]
    public void 型の違う値はどの項目かを添えて断る()
    {
        // PUT /denpa/tuners はこれを 400 で返す
        var wrong = JsonNode.Parse("""{ "name": "a", "types": ["GR"], "disabled": "yes" }""");
        Assert.Contains("disabled", Assert.Throws<FormatException>(() => TunerSpec.FromJson(wrong)).Message);
        var types = JsonNode.Parse("""{ "name": "a", "types": "GR" }""");
        Assert.Contains("types", Assert.Throws<FormatException>(() => TunerSpec.FromJson(types)).Message);
        var entry = JsonNode.Parse("""{ "name": "a", "types": [1] }""");
        Assert.Contains("types", Assert.Throws<FormatException>(() => TunerSpec.FromJson(entry)).Message);
    }

    [TestMethod]
    public void ファイルの中の書き損じは_1_台だけ飛ばす()
    {
        var config = Fresh();
        File.WriteAllText(config.TunersFile, """
            { "tuners": [
              { "name": "a", "types": ["GR"], "disabled": "yes" },
              { "name": "b", "types": ["GR"], "device": "/dev/null" }
            ] }
            """);

        var read = config.LoadTuners();
        Assert.AreEqual(1, read.Count);
        Assert.AreEqual("b", read[0].Name);
    }

    /// <summary>抜き差しを受け取ったときは、読めないファイルを「書いていない」と取り違えると、使っているチューナーが見つけたもので置き換わる</summary>
    [TestMethod]
    public void 読めないファイルと_1_台でも書き損じたファイルは_無いファイルと区別できる()
    {
        var config = Fresh();
        Assert.IsEmpty(config.LoadWholeTuners()!);

        File.WriteAllText(config.TunersFile, "{ これは JSON ではない");
        Assert.IsNull(config.LoadWholeTuners());
        File.WriteAllText(config.TunersFile, """{ "tuners": [{ "name": "a", "disabled": "yes" }, { "name": "b" }] }""");
        Assert.IsNull(config.LoadWholeTuners());

        File.WriteAllText(config.TunersFile, """{ "tuners": [{ "name": "b" }] }""");
        Assert.AreEqual("b", config.LoadWholeTuners()!.Single().Name);
    }

    /// <summary>自動で見つけているときに機材を挿すと、見つけた順では前に入ることがある。番号がずれると、後ろの機材の録画が切れる (TunerPool.Replace)</summary>
    [TestMethod]
    public void 探し直しても_いまある機材の順を保ち_増えた機材は末尾に足す()
    {
        static TunerSpec Spec(string device) => new(device, ["GR"], false, device);
        var current = new[] { Spec("dt295:2-1"), Spec("it930x:3-1:0") };

        var added = Config.KeepOrder(current, [Spec("siano:1-1"), Spec("dt295:2-1"), Spec("it930x:3-1:0"), Spec("xbox:4-1")]);
        Assert.AreSequenceEqual(["dt295:2-1", "it930x:3-1:0", "siano:1-1", "xbox:4-1"], added.Select(tuner => tuner.Device!));

        var removed = Config.KeepOrder(current, [Spec("it930x:3-1:0")]);
        Assert.AreSequenceEqual(["it930x:3-1:0"], removed.Select(tuner => tuner.Device!));
    }

    [TestMethod]
    public void 挿した機材を保存できなければ_次に探したときに足す()
    {
        static TunerSpec Spec(string device) => new(device, ["GR"], false, device);
        // 置き場の親がファイルなので、書けない
        var file = Path.GetTempFileName();
        var broken = new Config(Path.Combine(file, "tuners.json"), Path.Combine(file, "channels.json"));
        var written = new[] { Spec("dt295:2-1") };
        var found = new[] { Spec("dt295:2-1"), Spec("siano:1-1") };
        HashSet<string?> seen = ["dt295:2-1"];

        Assert.Throws<IOException>(() => broken.SaveAdditions(written, found, ref seen));

        var config = Fresh();
        Assert.AreEqual("siano:1-1", config.SaveAdditions(written, found, ref seen).Single().Device);
        Assert.AreSequenceEqual(["dt295:2-1", "siano:1-1"], config.LoadTuners().Select(tuner => tuner.Device!));
        // 足し終えたら、定義から消しても、挿したままの間は戻さない
        Assert.IsEmpty(config.SaveAdditions(written, found, ref seen));
    }

    [TestMethod]
    public void 形式の違うファイルは空として扱う()
    {
        var config = Fresh();
        File.WriteAllText(config.TunersFile, """[{ "name": "a" }]""");
        Assert.IsEmpty(config.LoadTuners());
        File.WriteAllText(config.ChannelsFile, """{ "channels": [] }""");
        Assert.IsEmpty(config.LoadChannels());
    }
}

[TestClass]
public class ChannelStoreTests
{
    private static Config Fresh() => TunerSpecTests.Fresh();

    private static JsonArray Entries(params (string Type, string Channel)[] items)
    {
        var list = new JsonArray();
        foreach (var (type, channel) in items)
        {
            list.Add((JsonNode)new JsonObject { ["type"] = type, ["channel"] = channel });
        }
        return list;
    }

    [TestMethod]
    public void 探した種別だけ差し替える()
    {
        // 地上波だけ探したときに全部を置き換えると BS と CS が設定から消える
        // (実際に消して、BS の予約が録れなくなった)
        var config = Fresh();
        config.SaveChannels(Entries(("GR", "T16"), ("BS", "BS11:18000")), ["GR", "BS"]);

        var merged = config.SaveChannels(Entries(("GR", "T21")), ["GR"]);

        Assert.AreSequenceEqual(["T21", "BS11:18000"], merged.Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void 前のファイルを読めなければ_書かずに断る()
    {
        // 空とみなして書くと、探していない種別 (BS) が消えていた
        var config = Fresh();
        config.SaveChannels(Entries(("GR", "T16"), ("BS", "BS11:18000")), ["GR", "BS"]);

        using (new FileStream(config.ChannelsFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            Assert.Throws<IOException>(() => config.SaveChannels(Entries(("GR", "T21")), ["GR"]));
            // GET /denpa/channels も、空ではなく失敗で返す
            Assert.Throws<IOException>(() => config.ReadChannels());
        }

        Assert.AreSequenceEqual(["T16", "BS11:18000"], config.ReadChannels().Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void 中身が壊れたファイルは_スキャンし直せば置き換わる()
    {
        var config = Fresh();
        File.WriteAllText(config.ChannelsFile, "[ これは JSON ではない");

        var merged = config.SaveChannels(Entries(("GR", "T21")), ["GR"]);

        Assert.AreSequenceEqual(["T21"], merged.Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void 壊れた項目があるファイルは_その項目だけを外して読み書きする()
    {
        // 例外になり、PUT /denpa/channels が本文の無い 500 を返していた
        var config = Fresh();
        File.WriteAllText(config.ChannelsFile, """["T16", 1, null, {"type": 1, "channel": "T17"}, {"type": "BS", "channel": 2}, {"type": "BS", "channel": "BS11:18000"}]""");

        Assert.AreSequenceEqual(["BS11:18000"], config.ReadChannels().Select(entry => entry!["channel"]!.GetValue<string>()));
        var merged = config.SaveChannels(Entries(("GR", "T21")), ["GR"]);

        Assert.AreSequenceEqual(["T21", "BS11:18000"], merged.Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void 空の結果で_その種別のチャンネルだけを消せる()
    {
        // DELETE /denpa/channels?type=CATV が使う (設定の画面の「局を削除」。スキャンし直しても消えない種別)
        var config = Fresh();
        config.SaveChannels(Entries(("GR", "T16"), ("CATV", "QC30")), ["GR", "CATV"]);

        var merged = config.SaveChannels([], ["CATV"]);

        Assert.AreSequenceEqual(["T16"], merged.Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void 種別ごとにまとめて並べる()
    {
        var config = Fresh();
        var merged = config.SaveChannels(
            Entries(("CS", "CS02:24608"), ("BS", "BS11:18000"), ("GR", "T21"), ("GR", "T16"), ("BS", "BS03:16432")),
            ["GR", "BS", "CS"]);

        Assert.AreSequenceEqual(["T16", "T21", "BS03:16432", "BS11:18000", "CS02:24608"], merged.Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void ケーブルは_CS_のあと_スカパー_プレミアムの前に並べる()
    {
        var config = Fresh();
        var merged = config.SaveChannels(
            Entries(("SKY", "H01"), ("CATV", "QC51"), ("CS", "CS02:24608"), ("CATV", "QC30:1"), ("GR", "T21"), ("BS", "BS03:16432")),
            ["GR", "BS", "CS", "CATV", "SKY"]);

        Assert.AreSequenceEqual(["T21", "BS03:16432", "CS02:24608", "QC30:1", "QC51", "H01"], merged.Select(entry => entry!["channel"]!.GetValue<string>()));
    }

    [TestMethod]
    public void 局名はエスケープせずそのまま書く()
    {
        /*
         * `channels.json` は人が開いて確かめるもの。既定のエンコーダは非 ASCII を
         * 全部エスケープするので、局名が 1 つも読めなくなる。
         *
         * **全角空白 (U+3000) だけはエスケープされたままになる。** .NET のどのエンコーダも
         * ASCII でない空白は必ずエスケープする作りで、`JSON.stringify` と揃わない。
         * JSON としては同じものなので、ここは合わせにいかない
         */
        var config = Fresh();
        var entry = new JsonObject { ["type"] = "GR", ["channel"] = "T16", ["name"] = "ＴＯＫＹＯ　ＭＸ" };
        config.SaveChannels([entry], ["GR"]);

        var written = File.ReadAllText(config.ChannelsFile);
        Assert.Contains("ＴＯＫＹＯ", written);
        Assert.Contains("ＭＸ", written);
    }

    [TestMethod]
    public void まだ_1_度も預かっていなければ空()
    {
        Assert.IsEmpty(Fresh().LoadChannels());
    }
}

/*
 * チューナーの自動検出。
 *
 * ioctl そのものは実機でしか試せないので、ここで見るのは**返ってきた値の
 * 読み取り**。数と並びは実機の PT3 で測ってあり (DeviceProbe の冒頭のコメント)、
 * ここに置いてあるのはそのとき出た値そのもの。
 */
[TestClass]
public class DeviceProbeTests
{
    [TestMethod]
    public void 地上波と衛星を方式から分ける()
    {
        // 実機の PT3。adapter0/2 が ISDB-S(9)、adapter1/3 が ISDB-T(8)
        Assert.AreSequenceEqual(["GR"], DeviceProbe.TypesFor([8]));
        Assert.AreSequenceEqual(["BS", "CS"], DeviceProbe.TypesFor([9]));
        // 1 台でどちらも受けられるものもある
        Assert.AreSequenceEqual(["GR", "BS", "CS"], DeviceProbe.TypesFor([8, 9]));
    }

    [TestMethod]
    public void 対応していない方式は種別にしない()
    {
        // DVB-T や ATSC が出てきても、日本の放送には使わない
        Assert.IsEmpty(DeviceProbe.TypesFor([3, 11]));
    }

    [TestMethod]
    public void frontend_info_から名前を読む()
    {
        var info = new byte[168];
        System.Text.Encoding.UTF8.GetBytes("Toshiba TC90522 ISDB-S module").CopyTo(info, 0);

        Assert.AreEqual("Toshiba TC90522 ISDB-S module", DeviceProbe.ParseName(info));
    }

    [TestMethod]
    public void 方式を返さないドライバは名前から推定する()
    {
        Assert.AreSequenceEqual(["BS", "CS"], DeviceProbe.TypesFromName("Toshiba TC90522 ISDB-S module"));
        Assert.AreSequenceEqual(["GR"], DeviceProbe.TypesFromName("Toshiba TC90522 ISDB-T module"));
        // 名前に方式が入っていないものは当てにいかない (間違った種別を出すより、出さない)
        Assert.IsEmpty(DeviceProbe.TypesFromName("Some Generic Frontend"));
    }

    [TestMethod]
    public void dtv_property_から方式の並びを取り出す()
    {
        var property = new byte[76];
        BitConverter.TryWriteBytes(property.AsSpan(48), 2u);  // u.buffer.len
        property[16] = 8;                                     // u.buffer.data[0] = ISDB-T
        property[17] = 9;                                     // u.buffer.data[1] = ISDB-S

        Assert.AreSequenceEqual([8, 9], DeviceProbe.ParseDelivery(property));
    }

    [TestMethod]
    public void 何も入っていなければ空()
    {
        Assert.IsEmpty(DeviceProbe.ParseDelivery(new byte[76]));
    }
}

[DoNotParallelize]
[TestClass]
public class ConfigEnvironmentTests
{
    [TestMethod]
    public void 空の_TUNERS_FILE_と_CHANNELS_FILE_は書いていないのと同じ()
    {
        var tuners = Environment.GetEnvironmentVariable("TUNERS_FILE");
        var channels = Environment.GetEnvironmentVariable("CHANNELS_FILE");
        try
        {
            Environment.SetEnvironmentVariable("TUNERS_FILE", "");
            Environment.SetEnvironmentVariable("CHANNELS_FILE", "");
            var config = Config.FromEnvironment();
            // 空のパスのままだと Dir (Path.GetFullPath) が例外になり、起動ごと落ちていた
            Assert.AreEqual("tuners.json", Path.GetFileName(config.TunersFile));
            Assert.AreEqual("channels.json", Path.GetFileName(config.ChannelsFile));
            Assert.IsGreaterThan(0, config.Dir.Length);
        }
        finally
        {
            Environment.SetEnvironmentVariable("TUNERS_FILE", tuners);
            Environment.SetEnvironmentVariable("CHANNELS_FILE", channels);
        }
    }
}

[TestClass]
public class EnvironmentValueTests
{
    /// <summary>**空か空白だけの値は書いていないのと同じにし、前後の空白は落とす** (エージェントのどの変数も、CARD_* も同じ)</summary>
    [TestMethod]
    [DataRow(null, null)]
    [DataRow("", null)]
    [DataRow("  ", null)]
    [DataRow(" 25252 ", "25252")]
    [DataRow("/config/tuners.json", "/config/tuners.json")]
    public void 空白だけの値は書いていないのと同じ(string? value, string? expected)
    {
        Assert.AreEqual(expected, Config.Present(value));
    }

    [TestMethod]
    public void 空白だけの_CARD_の値も既定のまま()
    {
        var policy = CardLanPolicy.Parse(name => name == "CARD_TTL" ? "  " : null);
        Assert.AreEqual(1, policy.Hops);
    }

    /// <summary>**SHUTDOWN_WAIT は書いていなければ 6 時間、0 以上の整数でなければ読めない** (呼ぶ側は AGENT_PORT と同じく止まる)</summary>
    [TestMethod]
    [DataRow(null, true, Config.DefaultShutdownWaitMs)]
    [DataRow("0", true, 0L)]
    [DataRow("60000", true, 60000L)]
    [DataRow("-1", false, 0L)]
    [DataRow("6h", false, 0L)]
    [DataRow("1.5", false, 0L)]
    public void SHUTDOWN_WAIT_は読めない値を既定に戻さない(string? text, bool ok, long expected)
    {
        var read = Config.TryShutdownWait(text, out var ms);
        Assert.AreEqual(ok, read);
        if (ok) Assert.AreEqual(expected, ms);
    }
}
