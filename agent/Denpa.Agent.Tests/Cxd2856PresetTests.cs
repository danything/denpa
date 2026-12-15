namespace Denpa.Agent.Tests;

/*
 * CXD2856ER の地上波の選局を速くする 2 つの手順 (Cxd2856.cs)。偽のバス (Cxd2856Fakes.cs) の上で、書く順番を仕様書と照らす。
 * - プリセット選局 (仕様書 5.8): ロックしたら TMCC の 13 バイトを周波数ごとに覚え、次の選局で選局を終える前に書く。覚えていない周波数では、ほかの周波数で最後にロックした値を書き、
 *   どの値も無ければ既定の値を書く
 * - 覚えた値のファイル (tmcc-presets.json。TmccPresets.cs)
 * - チューナーの手順 8 のあとの 50 ms (仕様書 4.3) を待たずに選局を終え、ロックを待つ間に手順 9〜10 を書く (仕様書 5.4)
 */
[TestClass]
public class Cxd2856PresetTests
{
    private const byte Demod = 0x65;

    private static readonly string Tmcc = "A0A1A2A3A4A5A6A7A8A9AAABAC";

    /// <summary>どの値も覚えていないときに書く既定の値 (仕様書 5.8)</summary>
    private const string DefaultTmcc = "3D258B4B3FFF258B4B3FFFFFFC";

    private static (Cxd2856Frontend Frontend, FakeCxdBus Bus, FakeClock Clock, TmccPresets Presets) Make(Action<FakeCxdReceiver>? setup = null, TmccPresets? presets = null)
    {
        var bus = new FakeCxdBus(Demod);
        var demod = bus[Demod];
        // TMCC の 13 バイト (バンク 60 の 32〜3E)
        for (byte at = 0; at < Cxd2856.TmccLength; at++) demod.T[(0x60, (byte)(0x32 + at))] = (byte)(0xA0 + at);
        setup?.Invoke(demod);
        var clock = new FakeClock();
        presets ??= new TmccPresets(null);
        return (new Cxd2856Frontend(bus, new Lock(), Demod, clock.Sleep, () => clock.Now, presets), bus, clock, presets);
    }

    /// <summary>プリセットを有効にした行 (バンク 60 の 59〜5A ← 01 01) を書いたあとか</summary>
    private static bool PresetOn(FakeCxdReceiver demod) => demod.T.GetValueOrDefault(((byte)0x60, (byte)0x59)) == 0x01;

    /// <summary>その周波数で覚えた値 (16 進)。無ければ null</summary>
    private static string? Own(TmccPresets presets, uint khz) =>
        presets.For(khz) is ({ } tmcc, TmccPresetSource.Own) ? Convert.ToHexString(tmcc) : null;

    private static string Temp() => Path.Combine(Directory.CreateTempSubdirectory("tmcc-presets").FullName, "tmcc-presets.json");

    [TestMethod]
    public void どの値も無ければ既定の値を書き_ロックしたら次の選局で覚えた_13_バイトを選局を終える前に書く()
    {
        const uint khz = 503143;
        var path = Temp();
        var (frontend, bus, _, presets) = Make(presets: new TmccPresets(path));
        Assert.AreEqual(TmccPresetSource.Default, presets.For(khz).Source);
        // 既定の値は覚えた値ではないので、ファイルに書かない
        Assert.IsFalse(File.Exists(path));
        frontend.Init();
        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(khz));
        var initial = bus.Log.IndexOf($"T 62={DefaultTmcc}");
        Assert.IsGreaterThan(0, initial);
        Assert.AreEqual("T 59=0101", bus.Log[initial - 1]);
        Assert.IsLessThan(bus.Log.IndexOf("T FE=01"), initial);
        Assert.AreEqual(1, bus.Log.Count(line => line == "T FE=01"));
        Assert.IsTrue(frontend.TuneLines().Any(line => line.Contains("プリセット 使った (既定の値 3D 25 8B", StringComparison.Ordinal)));
        // TS がロックしたら、値を固めて TMCC を読んで覚える (ファイルにあるのは読んだ値だけ)
        Assert.Contains($"\"{khz}\": \"{Tmcc}\"", File.ReadAllText(path));
        Assert.DoesNotContain(DefaultTmcc, File.ReadAllText(path));
        Assert.AreEqual(Tmcc, Own(presets, khz));

        bus.Log.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(khz));
        var preset = bus.Log.IndexOf($"T 62={Tmcc}");
        Assert.IsGreaterThan(0, preset);
        Assert.AreEqual("T 59=0101", bus.Log[preset - 1]);
        Assert.AreEqual("T 00=60", bus.Log[preset - 2]);
        Assert.IsLessThan(bus.Log.IndexOf("T FE=01"), preset);
        // 選局し直しは 1 回だけ
        Assert.AreEqual(1, bus.Log.Count(line => line == "T FE=01"));
        Assert.IsTrue(frontend.TuneLines().Any(line => line.Contains("プリセット 使った (A0 A1", StringComparison.Ordinal)));
    }

    [TestMethod]
    public void 覚えていない周波数では_ほかの周波数で最後にロックしたときの値を書き_ロックしたらその周波数の値として覚える()
    {
        const string older = "00000000000000000000000001", newer = "00000000000000000000000002";
        var (frontend, bus, _, presets) = Make();
        presets.Locked(503143, Convert.FromHexString(newer));
        presets.Locked(509143, Convert.FromHexString(older));
        // 503143 で最後にロックした
        presets.Locked(503143, Convert.FromHexString(newer));
        Assert.IsTrue(frontend.TuneIsdbt(515143));
        var preset = bus.Log.IndexOf($"T 62={newer}");
        Assert.IsGreaterThan(0, preset);
        Assert.AreEqual("T 59=0101", bus.Log[preset - 1]);
        Assert.AreEqual(1, bus.Log.Count(line => line == "T FE=01"));
        Assert.IsTrue(frontend.TuneLines().Any(line => line.Contains("プリセット 使った (ほかのチャンネルの値 00 00", StringComparison.Ordinal)));
        Assert.AreEqual(Tmcc, Own(presets, 515143));
    }

    [TestMethod]
    public void 代わりの値でロックしなければ外して選局し直し_その周波数では次から代わりの値を使わない()
    {
        const uint khz = 515143;
        // 放送の無いチャンネル。プリセットがあっても無くても「信号が無い」
        var (frontend, bus, _, presets) = Make(demod => demod.Status = _ => 0x10);
        presets.Locked(503143, Convert.FromHexString(Tmcc));
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.AreEqual(2, bus.Log.Count(line => line == "T FE=01"));
        Assert.Contains($"T 62={Tmcc}", bus.Log);
        Assert.IsGreaterThan(bus.Log.IndexOf($"T 62={Tmcc}"), bus.Log.LastIndexOf("T 59=0000"));
        Assert.IsTrue(frontend.TuneLines().Any(line => line.StartsWith("ほかのチャンネルの値のプリセットでロックしなかったため", StringComparison.Ordinal)));
        // ほかの周波数の値は消さない
        Assert.AreEqual(Tmcc, Own(presets, 503143));

        bus.Log.Clear();
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.DoesNotContain("T 59=0101", bus.Log);
        Assert.AreEqual(1, bus.Log.Count(line => line == "T FE=01"));
        // ほかの周波数では、まだ代わりの値を使う
        Assert.AreEqual(TmccPresetSource.Other, presets.For(521143).Source);
    }

    [TestMethod]
    public void 既定の値でロックしなければ外して選局し直し_その周波数では次から既定の値を使わない()
    {
        const uint khz = 515143;
        var path = Temp();
        // 放送の無いチャンネル。プリセットがあっても無くても「信号が無い」
        var (frontend, bus, _, presets) = Make(demod => demod.Status = _ => 0x10, new TmccPresets(path));
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.AreEqual(2, bus.Log.Count(line => line == "T FE=01"));
        Assert.Contains($"T 62={DefaultTmcc}", bus.Log);
        Assert.IsGreaterThan(bus.Log.IndexOf($"T 62={DefaultTmcc}"), bus.Log.LastIndexOf("T 59=0000"));
        Assert.IsTrue(frontend.TuneLines().Any(line => line.StartsWith("既定の値のプリセットでロックしなかったため", StringComparison.Ordinal)));
        Assert.IsFalse(File.Exists(path));

        bus.Log.Clear();
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.DoesNotContain("T 59=0101", bus.Log);
        Assert.AreEqual(1, bus.Log.Count(line => line == "T FE=01"));
        // ほかの周波数では、まだ既定の値を使う
        Assert.AreEqual(TmccPresetSource.Default, presets.For(521143).Source);
        // ほかの周波数でロックしても、この周波数ではその値も使わない
        presets.Locked(503143, Convert.FromHexString(Tmcc));
        Assert.IsNull(presets.For(khz).Tmcc);
    }

    [TestMethod]
    public void 書いたファイルを作り直したエージェントが読み_覚えた値をプリセットにする()
    {
        const uint khz = 503143;
        var path = Temp();
        var (frontend, _, _, _) = Make(presets: new TmccPresets(path));
        Assert.IsTrue(frontend.TuneIsdbt(khz));
        Assert.Contains($"\"{khz}\": \"{Tmcc}\"", File.ReadAllText(path));

        // 再起動した (ファイルから読む)
        var (again, bus, _, presets) = Make(presets: new TmccPresets(path));
        Assert.AreEqual(Tmcc, Own(presets, khz));
        Assert.IsTrue(again.TuneIsdbt(khz));
        Assert.Contains($"T 62={Tmcc}", bus.Log);

        // 覚えていない周波数は、読んだ値を代わりに使い、ロックしたらその周波数の値としてファイルに書く
        bus.Log.Clear();
        Assert.IsTrue(again.TuneIsdbt(509143));
        Assert.IsTrue(again.TuneLines().Any(line => line.Contains("プリセット 使った (ほかのチャンネルの値 A0", StringComparison.Ordinal)));
        Assert.AreEqual(Tmcc, Own(new TmccPresets(path), 509143));
    }

    [TestMethod]
    public void ファイルの後ろほど新しく_読み直しても最後にロックした値を代わりに使う()
    {
        var path = Temp();
        var presets = new TmccPresets(path);
        presets.Locked(509143, Convert.FromHexString("00000000000000000000000001"));
        presets.Locked(503143, Convert.FromHexString("00000000000000000000000002"));
        presets.Locked(509143, Convert.FromHexString("00000000000000000000000003"));
        Assert.AreEqual("00000000000000000000000003", Convert.ToHexString(new TmccPresets(path).For(515143).Tmcc!));
    }

    [TestMethod]
    public void 値が新しくなったときだけファイルに書く()
    {
        var path = Temp();
        var presets = new TmccPresets(path);
        presets.Locked(503143, Convert.FromHexString(Tmcc));
        File.Delete(path);
        presets.Locked(503143, Convert.FromHexString(Tmcc));
        Assert.IsFalse(File.Exists(path));
        presets.Locked(509143, Convert.FromHexString(Tmcc));
        Assert.IsTrue(File.Exists(path));
    }

    [TestMethod]
    [DataRow("{")]
    [DataRow("[]")]
    [DataRow("{\"version\": 2, \"tmcc\": {}}")]
    [DataRow("{\"version\": 1, \"tmcc\": {\"503143\": \"A0A1\"}}")]
    [DataRow("{\"version\": 1, \"tmcc\": {\"503143\": \"ZZ\"}}")]
    [DataRow("{\"version\": 1, \"tmcc\": {\"T21\": \"A0A1A2A3A4A5A6A7A8A9AAABAC\"}}")]
    [DataRow("{\"version\": 1, \"tmcc\": {\"503143\": 1}}")]
    [DataRow("{\"version\": 1, \"tmcc\": {\"503143\": \"A0A1A2A3A4A5A6A7A8A9AAABAC\", \"503143\": \"A0A1A2A3A4A5A6A7A8A9AAABAC\"}}")]
    public void 壊れたファイルは無視して空から始める(string body)
    {
        var path = Temp();
        File.WriteAllText(path, body);
        var (frontend, bus, _, presets) = Make(presets: new TmccPresets(path));
        Assert.AreEqual(TmccPresetSource.Default, presets.For(503143).Source);
        Assert.IsTrue(frontend.TuneIsdbt(503143));
        Assert.Contains($"T 62={DefaultTmcc}", bus.Log);
        // ロックしたら書き直す
        Assert.AreEqual(Tmcc, Own(new TmccPresets(path), 503143));
    }

    [TestMethod]
    public void プリセットでロックしなければ外して_1_回選局し直す()
    {
        const uint khz = 509143;
        // プリセットを有効にしている間は「信号が無い」(bit4)、外せばロックする
        var (frontend, bus, _, presets) = Make(demod =>
        {
            demod.Status = _ => PresetOn(demod) ? (byte)0x10 : (byte)0x03;
        });
        presets.Locked(khz, Convert.FromHexString("00000000000000000000000004"));
        Assert.IsTrue(frontend.TuneIsdbt(khz));
        Assert.AreEqual(2, bus.Log.Count(line => line == "T FE=01"));
        var spoiled = bus.Log.IndexOf("T 62=00000000000000000000000004");
        var second = bus.Log.LastIndexOf("T FE=01");
        // 2 回目の選局は、選局を終える前にプリセットを外す
        Assert.IsGreaterThan(spoiled, bus.Log.LastIndexOf("T 59=0000"));
        Assert.IsLessThan(second, bus.Log.LastIndexOf("T 59=0000"));
        // 2 回目でロックしたので、読んだ TMCC を覚え直す
        Assert.AreEqual(Tmcc, Own(presets, khz));
        Assert.Contains("プリセットを使った選局がロックしなかったため、プリセットを外して選局し直しました", frontend.TuneLines());
    }

    [TestMethod]
    public void プリセットを外してもロックしなければ覚えた値を消す()
    {
        const uint khz = 515143;
        var (frontend, bus, _, presets) = Make(demod => demod.Status = _ => 0x10);
        presets.Locked(khz, Convert.FromHexString(Tmcc));
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.AreEqual(2, bus.Log.Count(line => line == "T FE=01"));
        // 覚えた値が無くなったので、次の選局は代わりの値 (ここでは既定の値) を使う
        Assert.AreEqual(TmccPresetSource.Default, presets.For(khz).Source);
        bus.Log.Clear();
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.AreEqual(2, bus.Log.Count(line => line == "T FE=01"));
        // それも合わなかったので、その次はプリセットを使わず、選局し直しもしない
        bus.Log.Clear();
        Assert.IsFalse(frontend.TuneIsdbt(khz));
        Assert.Contains("T 59=0000", bus.Log);
        Assert.AreEqual(1, bus.Log.Count(line => line == "T FE=01"));
    }

    [TestMethod]
    public void 覚えた値を消したらファイルからも消し_再起動したあとに読み直さない()
    {
        const uint khz = 515143;
        var path = Temp();
        var (frontend, _, _, presets) = Make(demod => demod.Status = _ => 0x10, new TmccPresets(path));
        presets.Locked(503143, Convert.FromHexString("00000000000000000000000001"));
        presets.Locked(khz, Convert.FromHexString(Tmcc));
        Assert.IsFalse(frontend.TuneIsdbt(khz));

        // 再起動した (ファイルから読む)。消した周波数は覚えておらず、ほかの周波数の値はそのまま
        var again = new TmccPresets(path);
        Assert.IsNull(Own(again, khz));
        Assert.AreEqual(TmccPresetSource.Other, again.For(khz).Source);
        Assert.AreEqual("00000000000000000000000001", Own(again, 503143));
    }

    [TestMethod]
    public void 手順_8_のあとすぐ選局を終え_50_ms_たってからロックを確かめる読み出しの間に_88_と_87_を書く()
    {
        // 100 ms でロックする
        var (frontend, bus, clock, _) = Make(demod => demod.Status = read => read > 10 ? (byte)0x03 : (byte)0x00);
        frontend.Init();
        bus.Log.Clear();
        clock.Sleeps.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        var step8 = bus.Log.FindIndex(line => line.StartsWith("U 68=", StringComparison.Ordinal));
        var finish = bus.Log.IndexOf("T FE=01");
        var tail = bus.Log.IndexOf("U 88=00");
        Assert.AreEqual("X 08=00", bus.Log[step8 + 1]);
        Assert.IsGreaterThan(step8, finish);
        Assert.IsGreaterThan(finish, tail);
        Assert.AreSequenceEqual(new[] { "X 08=01", "U 88=00", "U 87=C0", "X 08=00" }, bus.Log.Skip(tail - 1).Take(4), SequenceOrder.InAnyOrder);
        // 選局の書き込みの中に 50 ms の待ちは無い。読み出しは 0・10・20・30・40 ms の 5 回、50 ms で手順 9〜10、続けて読む
        Assert.AreEqual(5, bus.Log.Take(tail).Count(line => line == "T 10?"));
        Assert.AreEqual("T 00=60", bus.Log[tail + 3]);
        Assert.AreEqual("T 10?", bus.Log[tail + 4]);
        Assert.IsTrue(clock.Sleeps.Take(10).All(ms => ms == Cxd2856Frontend.LockPollMs));
        Assert.AreEqual(1, bus.Log.Count(line => line == "U 88=00"));
        Assert.AreEqual(100, frontend.LockMs);
    }

    [TestMethod]
    public void ロックが_50_ms_より早ければ_50_ms_まで待ってから_88_と_87_を書き_350_ms_まで待ち足す()
    {
        // 20 ms でロックする
        var (frontend, bus, clock, _) = Make(demod => demod.Status = read => read > 2 ? (byte)0x03 : (byte)0x00);
        frontend.Init();
        bus.Log.Clear();
        clock.Sleeps.Clear();
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        Assert.AreEqual(20, frontend.LockMs);
        Assert.AreSequenceEqual(new[] { 10, 10, 30, 300 }, clock.Sleeps, SequenceOrder.InAnyOrder);
        Assert.AreSequenceEqual(new[] { "X 08=01", "U 88=00", "U 87=C0", "X 08=00" }, bus.Log.TakeLast(4), SequenceOrder.InAnyOrder);
    }

    [TestMethod]
    public void 選局の経過とモードとガードインターバルを出す()
    {
        var (frontend, bus, _, _) = Make(demod => demod.T[(0x60, 0x40)] = 0x06);
        Assert.IsTrue(frontend.TuneIsdbt(557143));
        bus.Log.Clear();
        var notes = frontend.IsdbtNotes();
        // 値を固めて読む (仕様書 2.3)
        Assert.AreSequenceEqual(new[] { "T 01=01", "T 00=60", "T 40?", "T 01=00" }, bus.Log, SequenceOrder.InAnyOrder);
        Assert.AreEqual("モード 3  ガードインターバル 1/8 (60 の 40 = 06)", notes[^1]);
        Assert.Contains("TMCC の 13 バイト (60 の 32〜3E) A0 A1 A2 A3 A4 A5 A6 A7 A8 A9 AA AB AC", notes);
    }
}
