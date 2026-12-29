using System.Text.Json;
using System.Text.Json.Nodes;

namespace Denpa.Agent;

/// <summary>
/// 繋いである機材 1 台ぶん。
///
/// <para>
/// **選局コマンドそのものは持たない。** 画面から書き換えられるようにした以上、
/// 自由な文字列を受けると「denpa に入れた人がチューナー側で好きなコマンドを
/// 走らせられる」ことになる (しかもあちらは機材に触れる。Helm では privileged)。持つのは
/// **デバイスと種別と LNB** だけ。選局は自分でやる (Tuning.cs)。
/// </para>
/// </summary>
public sealed record TunerSpec(
    string Name,
    string[] Types,
    bool Disabled,
    string? Device = null,
    string? Lnb = null)
{
    public JsonObject ToJson()
    {
        var node = new JsonObject
        {
            ["name"] = Name,
            ["types"] = Json.Strings(Types),
            ["disabled"] = Disabled,
            ["device"] = Device,
        };
        if (!string.IsNullOrEmpty(Lnb)) node["lnb"] = Lnb;
        return node;
    }

    /// <summary>
    /// 1 台ぶんを読む。名前が無ければ null。**型が違えば <see cref="FormatException"/>** (どの項目かを添える)
    /// </summary>
    public static TunerSpec? FromJson(JsonNode? node)
    {
        if (node is not JsonObject item) return null;
        var name = Text(item["name"], "name") ?? "";
        if (name.Length == 0) return null;

        string[] types = item["types"] switch
        {
            null => [],
            JsonArray list => [.. list.Select(entry => Text(entry, $"{name}: types の中身")).OfType<string>().Where(type => type.Length > 0)],
            _ => throw new FormatException($"{name}: types は文字列の配列にします"),
        };
        return new TunerSpec(
            name,
            types,
            Flag(item["disabled"], $"{name}: disabled") ?? false,
            Text(item["device"], $"{name}: device"),
            Text(item["lnb"], $"{name}: lnb"));
    }

    private static string? Text(JsonNode? node, string what) => node switch
    {
        null => null,
        JsonValue value when value.TryGetValue<string>(out var text) => text,
        _ => throw new FormatException($"{what} は文字列にします"),
    };

    private static bool? Flag(JsonNode? node, string what) => node switch
    {
        null => null,
        JsonValue value when value.TryGetValue<bool>(out var flag) => flag,
        _ => throw new FormatException($"{what} は true か false にします"),
    };
}

/// <summary>
/// 設定ファイル 2 つ。**どちらも JSON。** channels.json は denpa が書き、tuners.json は denpa の画面と、挿した機材を書き足すエージェントが書く。
///
/// <list type="bullet">
/// <item><c>tuners.json</c> … 繋いである機材。画面から編集する</item>
/// <item><c>channels.json</c> … スキャンで分かったこと</item>
/// </list>
///
/// <para>
/// **YAML ではなく JSON。** 画面から書き換えるので、コメントを残すより書き戻せて壊れにくいほうがいい。
/// </para>
///
/// <para>
/// channels.json の中身を作るのはこちらではない。総当たりの選局こそ任されるが、NIT も
/// SDT も解析しないので「何があったか」は分からない。それでも控えを持つのはこちら側
/// にする。アンテナに何が映るかも、何台挿さっているかも、機材ごとの話だから。
/// </para>
/// </summary>
public sealed class Config(string tunersFile, string channelsFile)
{
    public string TunersFile { get; } = tunersFile;
    public string ChannelsFile { get; } = channelsFile;

    /// <summary>CECH-ZD1 J がチャンネルごとに記録したロックの値 (tuners.json の隣。消してよい。Zd1j.cs の <see cref="Zd1jLocks"/>)</summary>
    public string Zd1jLocksFile => Path.Combine(Dir, "zd1j-locks.json");

    /// <summary>CXD2856ER の地上波のプリセットに使う、周波数ごとの TMCC の 13 バイト (tuners.json の隣。消してよい。<see cref="TmccPresets"/>)</summary>
    public string TmccPresetsFile => Path.Combine(Dir, "tmcc-presets.json");

    /// <summary>使わないカードリーダーの名前 (tuners.json の隣。画面から書く。<see cref="CardChoice"/>)</summary>
    public string CardsFile => Path.Combine(Dir, "cards.json");

    /// <summary>自分の鍵と証明書・合言葉・組んだ denpa の置き場 (tuners.json の隣の tls/。<see cref="AgentTls"/>)</summary>
    public string TlsDir => Path.Combine(Dir, "tls");

    /// <summary>tuners.json のあるディレクトリ。機材のデータ・記録した値・鍵はここに置く</summary>
    public string Dir => Path.GetDirectoryName(Path.GetFullPath(TunersFile))!;

    public static Config FromEnvironment() => new(
        Given("TUNERS_FILE") ?? Path.Combine(DefaultDir(), "tuners.json"),
        Given("CHANNELS_FILE") ?? Path.Combine(DefaultDir(), "channels.json"));

    /// <summary>環境変数 (<see cref="Present"/>)</summary>
    internal static string? Given(string name) => Present(Environment.GetEnvironmentVariable(name));

    /// <summary>
    /// 環境変数の値。**空か空白だけなら書いていないのと同じにし、前後の空白は落とす** (空のパスは開けず、起動ごと落ちる。
    /// .env や values の行末の空白で読めない値にしない)。<see cref="CardLanPolicy.Parse"/> も同じ扱いで読む
    /// </summary>
    internal static string? Present(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    /// <summary>止められたときに録画が終わるまで待つ上限の既定 (ms。6 時間。denpa の <c>SHUTDOWN_WAIT</c> と同じ)</summary>
    internal const long DefaultShutdownWaitMs = 6 * 60 * 60 * 1000;

    /// <summary>
    /// <c>SHUTDOWN_WAIT</c> (ms) を読む。書いていなければ <see cref="DefaultShutdownWaitMs"/>。
    /// 0 以上の整数でなければ false (呼ぶ側は既定に戻さずに止まる。<c>AGENT_PORT</c> と同じ)
    /// </summary>
    internal static bool TryShutdownWait(string? text, out long ms)
    {
        if (text is null)
        {
            ms = DefaultShutdownWaitMs;
            return true;
        }
        return long.TryParse(text, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out ms);
    }

    /// <summary>
    /// 変数が無いときの置き場。Linux はコンテナの <c>/config</c>。Mac と Windows はインストーラと同じ
    /// <c>DENPA_HOME</c> (既定 <c>~/denpa</c>) の <c>config</c>。常駐を止めて手で <c>--tune</c> などを流したときに、
    /// 書けない <c>/config</c> は使わず、常駐と同じファイルを使う。Android (アプリから USB を受け取っている Linux) も、アプリが渡す
    /// <c>DENPA_HOME</c> の <c>config</c> にする (手で <c>--pair</c> を流したときに、常駐と同じ鍵を使う)
    /// </summary>
    private static string DefaultDir() => OperatingSystem.IsLinux() && !UsbHost.Brokered
        ? "/config"
        : Path.Combine(
            Given("DENPA_HOME")
                ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "denpa"),
            "config");

    /// <summary>配列を読む。ファイルが無ければ空、あるのに読めなければ理由をログに出して null</summary>
    private static JsonArray? ReadArray(string path, string? key)
    {
        try
        {
            return ParseArray(path, key);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // ログを残さずに自動検出に戻ると人が気づけないので、ログに書く
            Log.Write($"{path} を読めませんでした: {error.Message}");
            return null;
        }
    }

    /// <summary>配列を読む。ファイルが無ければ空、JSON や形式が違えば理由をログに出して null。**ファイルそのものを読めなければ例外のまま送出する**</summary>
    private static JsonArray? ParseArray(string path, string? key)
    {
        // まだ無い。空でよい (画面が「まだありません」と出す)
        if (!File.Exists(path)) return [];
        try
        {
            var parsed = JsonNode.Parse(File.ReadAllText(path));
            var found = key is null ? parsed : (parsed as JsonObject)?[key];
            if (found is JsonArray list) return list;
            Log.Write($"{path} の形式が違うので読みませんでした ({(key is null ? "配列" : $"{key} の配列")}が必要です)");
            return null;
        }
        catch (JsonException error)
        {
            // ログを残さずに自動検出に戻ると人が気づけないので、ログに書く
            Log.Write($"{path} を読めませんでした: {error.Message}");
            return null;
        }
    }

    internal static void WriteAtomic(string path, JsonNode body)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        // 書きかけを読ませない。GET /denpa/channels などは、書いている最中にもこのファイルを読む
        var working = $"{path}.writing";
        File.WriteAllText(working, body.ToJsonString(Json.Pretty));
        File.Move(working, path, overwrite: true);
    }

    /// <summary>書いてある定義。読めなければ空、書き損じた 1 台は飛ばす (起動できないよりは、読めたぶんで続ける)</summary>
    public List<TunerSpec> LoadTuners() => ReadTuners().Tuners;

    /// <summary>書いてある定義。ファイルが無ければ空、**1 台でも読めなければ null** (手で書き換えている途中・ほかのソフトが開いているなど)</summary>
    public List<TunerSpec>? LoadWholeTuners()
    {
        var (tuners, whole) = ReadTuners();
        return whole ? tuners : null;
    }

    private (List<TunerSpec> Tuners, bool Whole) ReadTuners()
    {
        var tuners = new List<TunerSpec>();
        if (ReadArray(TunersFile, "tuners") is not { } items) return (tuners, false);
        var whole = true;
        foreach (var item in items)
        {
            try
            {
                if (TunerSpec.FromJson(item) is { } tuner) tuners.Add(tuner);
            }
            catch (FormatException error)
            {
                // 1 台の書き損じで全部を捨てない
                whole = false;
                Log.Write($"{TunersFile} の 1 台を飛ばしました: {error.Message}");
            }
        }
        return (tuners, whole);
    }

    /// <summary>
    /// 画面から預かった機材で置き換える。
    ///
    /// <para>
    /// **空を渡すと設定そのものを消す。** そのまま「自動検出に戻す」になる。
    /// 1 台も無い状態を書き込めるようにしておくより、無い状態=自分で探す、の
    /// ほうが後で困らない。
    /// </para>
    /// </summary>
    public void SaveTuners(List<TunerSpec> tuners)
    {
        if (tuners.Count == 0)
        {
            if (File.Exists(TunersFile)) File.Delete(TunersFile);
            Log.Write("チューナーの定義を消しました (次からは自動検出)");
            return;
        }

        WriteAtomic(TunersFile, new JsonObject { ["tuners"] = new JsonArray([.. tuners.Select(tuner => (JsonNode)tuner.ToJson())]) });
        Log.Write($"チューナーの定義を保存しました: {tuners.Count} 台");
    }

    /// <summary>
    /// 挿した機材のうち、定義に足すもの。**前に探したときに無かった (いま挿された) 機材だけ**を足す。
    /// 挿したままの機材を定義から消したら、挿し直すまで戻さない (消したのに勝手に戻ると、消せない)。
    /// 名前は定義の中で重ならないようにする (チューナーを名前で見分ける。TunerPool.Replace)
    /// </summary>
    public static List<TunerSpec> Additions(IReadOnlyList<TunerSpec> written, IReadOnlyList<TunerSpec> found, IReadOnlySet<string?> seen)
    {
        var known = written.Select(tuner => tuner.Device).ToHashSet();
        var names = written.Select(tuner => tuner.Name).ToHashSet();
        var added = new List<TunerSpec>();
        foreach (var tuner in found.Where(tuner => !seen.Contains(tuner.Device) && !known.Contains(tuner.Device)))
        {
            var name = tuner.Name;
            for (var n = 2; names.Contains(name); n++) name = $"{tuner.Name} ({n})";
            names.Add(name);
            added.Add(tuner with { Name = name });
        }
        return added;
    }

    /// <summary>
    /// 挿した機材 (<see cref="Additions"/>) を定義の末尾に足して保存し、足したものを返す。<paramref name="seen"/> は見つけた機材で置き換える。
    /// **保存できなければ例外のまま送出し、<paramref name="seen"/> は前のまま残す。** 置き換えると、次に探したときに挿したままの機材とみなして、挿し直すまで足さない
    /// </summary>
    public List<TunerSpec> SaveAdditions(IReadOnlyList<TunerSpec> written, IReadOnlyList<TunerSpec> found, ref HashSet<string?> seen)
    {
        var added = Additions(written, found, seen);
        if (added.Count > 0) SaveTuners([.. written, .. added]);
        seen = [.. found.Select(tuner => tuner.Device)];
        return added;
    }

    /// <summary>
    /// 定義を書いていないときに探し直した機材の並び。**いまある機材の順を保ち、増えた機材は末尾に足す。**
    /// チューナーは番号で見分ける (<see cref="TunerPool.Replace"/>) ので、見つけた順のまま渡すと、
    /// 挿した機材が前に入ったときに、後ろの機材の番号がずれて録画が切れる
    /// </summary>
    public static List<TunerSpec> KeepOrder(IReadOnlyList<TunerSpec> current, IReadOnlyList<TunerSpec> found)
    {
        var order = current.Select(tuner => tuner.Device).ToList();
        return [.. found.OrderBy(tuner => order.IndexOf(tuner.Device) is var at and >= 0 ? at : int.MaxValue)];
    }

    /// <summary>
    /// 機材を決める。**書いてあればそれ、無ければ自分で見つける。**
    ///
    /// <para>
    /// 自動で分かるのは「挿さっているデバイスと、それが受けられる方式」だけ。
    /// LNB を足したい・1 台だけ止めたい、は人にしか決められないので、そのときは画面から書く。
    /// </para>
    /// </summary>
    public (List<TunerSpec> Tuners, bool Detected) ResolveTuners()
    {
        var written = LoadTuners();
        if (written.Count > 0) return (written, false);

        var found = DeviceProbe.Detect();
        Log.Write(found.Count == 0
            ? $"チューナーが見つかりません ({TunersFile} に書けば、そちらを使います)"
            : $"{TunersFile} に定義が無いので、挿さっている機材 {found.Count} 台を使います");
        foreach (var tuner in found) Log.Write($"  {tuner.Name} [{string.Join(", ", tuner.Types)}] {tuner.Device}");
        return (found, true);
    }

    /// <summary>並べ替えの順。決まっていない種別は後ろに送る</summary>
    private static int TypeOrder(JsonNode entry) => entry["type"]?.GetValue<string>() switch
    {
        "GR" => 0,
        "BS" => 1,
        "CS" => 2,
        ChannelTable.Catv => 3,
        ChannelTable.Sky => 4,
        _ => 9,
    };

    /// <summary>預かっているチャンネル。読めなければ空 (起動したときに件数を記録に出すため)。denpa に返すのは <see cref="ReadChannels"/></summary>
    public JsonArray LoadChannels() => ReadArray(ChannelsFile, null) ?? [];

    /// <summary>
    /// 預かっているチャンネル。まだ無いか、中身が壊れていれば空。**ファイルそのものを読めなければ (ほかのソフトが開いているなど) 例外を送出する。**
    /// 空を返すと、denpa がこのエージェントの局を全部外す
    /// </summary>
    public JsonArray ReadChannels()
    {
        // 書き込みと重ねない (Windows では、読んでいる間のファイルを置き換えられず、保存が失敗する)
        lock (ChannelsGate)
        {
            var entries = ParseArray(ChannelsFile, null) ?? [];
            // 手で書き換えて壊れた項目は、保存のときに例外になり、本文の無い 500 を返すので外す (スキャンし直せば戻る)
            return [.. entries.OfType<JsonObject>().Where(entry => JsonText.IsText(entry["type"]) && JsonText.IsText(entry["channel"])).Select(entry => entry.DeepClone())];
        }
    }

    /// <summary>
    /// 預かった顔ぶれで差し替える。
    ///
    /// <para>
    /// **探した種別だけ**を入れ替え、他はそのまま残す。地上波だけスキャンした
    /// ときに全部を置き換えると、BS と CS が設定から消える (実際に消して、
    /// BS の予約が録れなくなった)。
    /// </para>
    ///
    /// <para>
    /// 読んでから書くまでを 1 つのロックで囲む。地上波のスキャンと BS・CS の書き込みが重なると、
    /// 先に書いたほうの結果が消える (書きかけのファイルの名前も同じなので、書き込みも失敗する)
    /// </para>
    ///
    /// <para>
    /// **前のファイルを読めなければ、書かずに例外を送出する** (<see cref="ReadChannels"/>)。空とみなして書くと、探していない種別が消える。
    /// 中身が壊れたファイルは、残せるものが無いので置き換える (スキャンし直せば戻せるように)
    /// </para>
    /// </summary>
    public JsonArray SaveChannels(JsonArray found, HashSet<string> scanned)
    {
        lock (ChannelsGate) return MergeChannels(found, scanned);
    }

    private static readonly Lock ChannelsGate = new();

    private JsonArray MergeChannels(JsonArray found, HashSet<string> scanned)
    {
        var entries = ReadChannels().OfType<JsonNode>()
            .Where(kept => !scanned.Contains(kept["type"]?.GetValue<string>() ?? ""))
            .Concat(found.OfType<JsonNode>())
            .Select(entry => entry.DeepClone())
            // 種別ごとにまとまっているほうが読みやすい (画面もこの順で出る)
            .OrderBy(TypeOrder)
            .ThenBy(entry => entry["channel"]?.GetValue<string>() ?? "", StringComparer.Ordinal);
        JsonArray merged = [.. entries];
        WriteAtomic(ChannelsFile, merged);
        return merged;
    }
}
