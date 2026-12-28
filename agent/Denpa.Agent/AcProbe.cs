using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace Denpa.Agent;

/*
 * **AC (緊急地震速報) を置く復調器のレジスタを探す、一時的な計測** (docs/tuner-it930x.md「AC のレジスタを探す一時的な計測」)。
 *
 * 環境変数 DENPA_AC_PROBE=<チューナーの device>:<地上波のチャンネル> で動く。CXD2856ER の受信機 1 つを取り合いでいちばん先になる利用者として
 * 取り (ほかの利用者に譲らない)、そのチャンネルに合わせたまま、T のバンクのレジスタを読み続ける。
 * 書くのはバンクの選択 (T の 00) と、TMCC を読むときに値を固める書き込み (T の 01。CXD2856 の仕様書 2.3・5.8) だけ。
 * 探す形は denpa-spec の isdbt-ac/spec.md §5 から。レジスタが分かったら、この計測は消す。
 */

/// <summary>DENPA_AC_PROBE の値 (<c>&lt;device&gt;:&lt;チャンネル&gt;</c>)。device は <c>it930x:4-12.1:4</c> のようにコロンを含むので、最後のコロンで分ける</summary>
public sealed record AcProbeTarget(string Device, string Channel)
{
    public const string Variable = "DENPA_AC_PROBE";

    /// <summary>バンクの並びを変える環境変数 (<c>60,61-6F</c> のように 16 進とその範囲をカンマで並べる)</summary>
    public const string BanksVariable = "DENPA_AC_PROBE_BANKS";

    /// <summary>空なら null。形が違えば <see cref="FormatException"/></summary>
    public static AcProbeTarget? Parse(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var text = value.Trim();
        var cut = text.LastIndexOf(':');
        if (cut <= 0 || cut == text.Length - 1) throw new FormatException($"{Variable} は <device>:<チャンネル> の形式で書きます ({text})");
        var channel = text[(cut + 1)..];
        if (ChannelTable.Parse(channel) is not { Type: "GR" }) throw new FormatException($"{Variable} のチャンネルは地上波 (T13〜T62) です ({channel})");
        return new AcProbeTarget(text[..cut], channel);
    }

    /// <summary>
    /// 読むバンクの並び。空なら既定 (<see cref="AcProbe.DefaultBanks"/>)。<c>60,61-6F</c> の形式で、重なりは先に出たほうを残す
    /// </summary>
    public static IReadOnlyList<byte> ParseBanks(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return AcProbe.DefaultBanks;
        var banks = new List<byte>();
        foreach (var part in value.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var range = part.Split('-', 2);
            var first = ParseBank(range[0]);
            var last = range.Length == 2 ? ParseBank(range[1]) : first;
            if (last < first) throw new FormatException($"{BanksVariable} の範囲が逆です ({part})");
            for (var bank = first; bank <= last; bank++)
            {
                if (!banks.Contains((byte)bank)) banks.Add((byte)bank);
                if (bank == 0xFF) break;
            }
        }
        if (banks.Count == 0) throw new FormatException($"{BanksVariable} にバンクがありません ({value})");
        return banks;
    }

    // byte.Parse は FF を超える値で OverflowException を投げ、FormatException だけを受ける呼び出し側を抜けてしまう
    private static byte ParseBank(string text) =>
        byte.TryParse(text, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var bank)
            ? bank
            : throw new FormatException($"{BanksVariable} のバンクは 00〜FF の 16 進で書きます ({text})");
}

/// <summary>1 回読んだバンクの写し。<see cref="Ms"/> は計測を始めてからの時刻</summary>
public readonly record struct AcSample(long Ms, byte[] Data);

/// <summary>
/// 2 つの値を行き来するバイト。<see cref="IntervalMs"/> は値が変わる平均の間隔で、1 フレーム (モード 3・1/8 で 231 ms) ごとに変わるなら 231 に近い
/// </summary>
public sealed record AcAlternating(int Address, byte First, byte Second, double Share, int Changes, double IntervalMs)
{
    /// <summary>2 つの値の違うビット。同期信号のように反転を交互に送るバイトなら、同期信号が占めるビットが 1 になる</summary>
    public byte Xor => (byte)(First ^ Second);
}

/// <summary>写しの中で見つけた決まった形。<see cref="Bit"/> は <see cref="Address"/> のバイトの何ビット目から始まるか (並べ方の先頭から 0)</summary>
public sealed record AcPatternMatch(string Pattern, int Address, int Bit, bool LsbFirst, string? Detail = null)
{
    public string Describe() =>
        $"{Pattern} @{Address:X2}.{Bit} ({(LsbFirst ? "下位から" : "上位から")}){(Detail is null ? "" : $" {Detail}")}";
}

/// <summary>
/// 写しの並びを調べる (状態を持たない)。テストは作った写しで確かめる
/// </summary>
public static class AcAnalysis
{
    /// <summary>1 フレームの長さ (ms。モード 3・ガードインターバル 1/8。isdbt-ac の仕様書 §1)</summary>
    public const double FrameMs = 231.336;

    /// <summary>
    /// 2 つの値を行き来するバイトを探す (isdbt-ac の仕様書 §5.2)。上位 2 つの値で写しの <paramref name="minShare"/> 以上を占め、2 つ目の値も 2 割以上あり、
    /// 値の変わる平均の間隔が 1 フレームの 0.65〜1.45 倍のものを返す。値が 4 回より少なく変わるものは返さない
    /// </summary>
    public static IReadOnlyList<AcAlternating> Alternating(IReadOnlyList<AcSample> samples, double minShare = 0.9)
    {
        var found = new List<AcAlternating>();
        if (samples.Count < 8) return found;
        var length = samples.Min(sample => sample.Data.Length);
        var span = samples[^1].Ms - samples[0].Ms;
        var counts = new int[256];
        for (var address = 0; address < length; address++)
        {
            Array.Clear(counts);
            var changes = 0;
            for (var i = 0; i < samples.Count; i++)
            {
                var value = samples[i].Data[address];
                counts[value]++;
                if (i > 0 && value != samples[i - 1].Data[address]) changes++;
            }
            if (changes < 4) continue;
            var first = 0;
            for (var v = 1; v < 256; v++)
                if (counts[v] > counts[first]) first = v;
            var second = first == 0 ? 1 : 0;
            for (var v = 0; v < 256; v++)
                if (v != first && counts[v] > counts[second]) second = v;
            var share = (counts[first] + counts[second]) / (double)samples.Count;
            if (share < minShare || counts[second] < samples.Count * 0.2) continue;
            var interval = span / (double)changes;
            if (interval < FrameMs * 0.65 || interval > FrameMs * 1.45) continue;
            found.Add(new AcAlternating(address, (byte)first, (byte)second, share, changes, interval));
        }
        return found;
    }

    /// <summary>値が 1 回でも変わったアドレスと、そのアドレスに出た値の種類の数</summary>
    public static IReadOnlyList<(int Address, int Distinct)> Changing(IReadOnlyList<AcSample> samples)
    {
        var found = new List<(int, int)>();
        if (samples.Count == 0) return found;
        var length = samples.Min(sample => sample.Data.Length);
        for (var address = 0; address < length; address++)
        {
            var distinct = samples.Select(sample => sample.Data[address]).Distinct().Count();
            if (distinct > 1) found.Add((address, distinct));
        }
        return found;
    }

    /// <summary>TMCC の同期信号 (B1〜B16)。フレームごとに入れ替わる (isdbt-ac の仕様書 §2.1)</summary>
    private static readonly (string Name, sbyte[] Bits)[] Fixed =
    [
        ("TMCC の同期 35EE", Bits("0011010111101110")),
        ("TMCC の同期 CA11", Bits("1100101000010001")),
        // AC の B4〜B16 (構成の識別を別に置く場合。isdbt-ac の仕様書 §4.1)。13 ビットなので、関係の無い値にも 2^-13 の確率で当たる
        ("AC の同期 1010111101110", Bits("1010111101110")),
        ("AC の同期 0101000010001", Bits("0101000010001")),
        // TMCC 情報 B20〜B121 の東京の値 (isdbt-ac の仕様書 §2.4)。B26 (緊急警報放送の起動フラグ) は問わない
        ("TMCC 情報 (東京の値)", TmccTokyo()),
    ];

    /// <summary>B20〜B121 の 102 ビット (<c>3D 25 8B 4B 3F FF 25 8B 4B 3F FF FF FC</c> の上位から)。B26 は問わない (-1)</summary>
    private static sbyte[] TmccTokyo()
    {
        byte[] bytes = [0x3D, 0x25, 0x8B, 0x4B, 0x3F, 0xFF, 0x25, 0x8B, 0x4B, 0x3F, 0xFF, 0xFF, 0xFC];
        var bits = new sbyte[102];
        for (var i = 0; i < bits.Length; i++) bits[i] = (sbyte)((bytes[i / 8] >> (7 - i % 8)) & 1);
        bits[26 - 20] = -1;
        return bits;
    }

    private static sbyte[] Bits(string text) => [.. text.Select(c => (sbyte)(c - '0'))];

    /// <summary>AC の待機の形 (isdbt-ac の仕様書 §4.6) の、放送事業者の識別の前の 1 の数 (B17〜B55)</summary>
    private const int IdleOnesBefore = 39;

    /// <summary>放送事業者の識別のあとの 1 の数 (B67〜B111)</summary>
    private const int IdleOnesAfter = 45;

    /// <summary>放送事業者の識別のビット数 (B56〜B66)</summary>
    private const int IdleIdBits = 11;

    /// <summary>
    /// 写し 1 つから決まった形を探す (isdbt-ac の仕様書 §5.2)。バイトの中のビットを上位から並べた場合と下位から並べた場合の両方で、どのビットの位置からでも探す。
    /// AC の待機の形は、放送事業者の識別が全部 1 のもの (レジスタの既定の <c>FF</c> と見分けられない) を返さない。形ごとに <paramref name="limit"/> 個まで
    /// </summary>
    public static IReadOnlyList<AcPatternMatch> FindPatterns(byte[] data, int limit = 4)
    {
        var found = new List<AcPatternMatch>();
        foreach (var lsb in new[] { false, true })
        {
            var bits = new sbyte[data.Length * 8];
            for (var i = 0; i < bits.Length; i++)
            {
                var k = i % 8;
                bits[i] = (sbyte)((data[i / 8] >> (lsb ? k : 7 - k)) & 1);
            }
            foreach (var (name, pattern) in Fixed)
            {
                var count = 0;
                for (var at = 0; at + pattern.Length <= bits.Length && count < limit; at++)
                {
                    if (!Matches(bits, at, pattern)) continue;
                    found.Add(new AcPatternMatch(name, at / 8, at % 8, lsb));
                    count++;
                }
            }
            var idle = 0;
            var total = IdleOnesBefore + IdleIdBits + IdleOnesAfter;
            for (var at = 0; at + total <= bits.Length && idle < limit; at++)
            {
                if (!Ones(bits, at, IdleOnesBefore) || !Ones(bits, at + IdleOnesBefore + IdleIdBits, IdleOnesAfter)) continue;
                var id = 0;
                for (var i = 0; i < IdleIdBits; i++) id = (id << 1) | (bits[at + IdleOnesBefore + i] & 1);
                if (id == (1 << IdleIdBits) - 1) continue;
                // 識別の先頭が B56。形の先頭 (B17) の位置で返す
                found.Add(new AcPatternMatch("AC の待機の形", at / 8, at % 8, lsb, $"放送事業者の識別 {id:X3}"));
                idle++;
            }
        }
        return found;
    }

    private static bool Matches(sbyte[] bits, int at, sbyte[] pattern)
    {
        for (var i = 0; i < pattern.Length; i++)
        {
            if (pattern[i] >= 0 && bits[at + i] != pattern[i]) return false;
        }
        return true;
    }

    private static bool Ones(sbyte[] bits, int at, int count)
    {
        for (var i = 0; i < count; i++)
        {
            if (bits[at + i] != 1) return false;
        }
        return true;
    }

    /// <summary>TMCC 情報の Bn (n は 20〜121)。B20 が先頭のバイトの bit7 (CXD2856 の仕様書 5.8)</summary>
    public static int TmccBit(byte[] tmcc, int n)
    {
        var index = n - 20;
        return (tmcc[index / 8] >> (7 - index % 8)) & 1;
    }

    /// <summary>緊急警報放送の起動フラグ (B26。バンク 60 の 32 の bit1 と推定。isdbt-ac の仕様書 §5.1)</summary>
    public static bool Emergency(byte[] tmcc) => TmccBit(tmcc, 26) == 1;

    /// <summary>TMCC の 13 バイトを 1 行に (isdbt-ac の仕様書 §2.2・§2.3)</summary>
    public static string DescribeTmcc(byte[] tmcc)
    {
        string Field(int from, int count)
        {
            var text = new StringBuilder(count);
            for (var n = from; n < from + count; n++) text.Append(TmccBit(tmcc, n) == 1 ? '1' : '0');
            return text.ToString();
        }
        string Layer(int from) => $"{Field(from, 3)} {Field(from + 3, 3)} {Field(from + 6, 3)} {Field(from + 9, 4)}";
        return $"TMCC {Convert.ToHexString(tmcc)}  システム {Field(20, 2)}  切り替え {Field(22, 4)}  緊急警報放送 (B26) {Field(26, 1)}  部分受信 {Field(27, 1)}  "
            + $"A {Layer(28)}  B {Layer(41)}  C {Layer(54)}";
    }

    /// <summary>16 バイトずつの 16 進の行。先頭にアドレス</summary>
    public static IEnumerable<string> Hex(byte[] data)
    {
        for (var offset = 0; offset < data.Length; offset += 16)
        {
            var row = data.AsSpan(offset, Math.Min(16, data.Length - offset));
            yield return $"{offset:X2}: {Convert.ToHexString(row)}";
        }
    }
}

/// <summary>
/// 計測の本体。1 つのスレッドで、受信機を取り、バンクを 1 つずつ <see cref="WindowMs"/> の間 <see cref="IntervalMs"/> おきに読み、窓ごとに記録に出す
/// </summary>
public sealed class AcProbe(AcProbeTarget target, IReadOnlyList<byte> banks)
{
    /// <summary>
    /// 既定のバンクの並び。TMCC のあるバンク 60 の近く (61〜6F)、ISDB-T の起動で書くバンクの近く (10〜1F)、残り全部の順。
    /// バンク 60 は 1 つおきの窓で読む (<see cref="BankFor"/>)
    /// </summary>
    public static readonly IReadOnlyList<byte> DefaultBanks =
    [
        .. Enumerable.Range(0x61, 0x0F).Select(b => (byte)b),
        .. Enumerable.Range(0x10, 0x10).Select(b => (byte)b),
        .. Enumerable.Range(0x00, 0x10).Select(b => (byte)b),
        .. Enumerable.Range(0x20, 0x40).Select(b => (byte)b),
        .. Enumerable.Range(0x70, 0x90).Select(b => (byte)b),
    ];

    /// <summary>TMCC のあるバンク (CXD2856 の仕様書 5.8)</summary>
    public const byte TmccBank = 0x60;

    /// <summary>
    /// 読む間隔 (ms)。1 フレーム (231 ms) に 2 回以上読み、2 フレームで戻る値を見分ける。1 回に 256 バイトを 48 バイトずつ読み、
    /// 1 回読むごとに同じバスのロックを放す (同じ I2C のバスの受信機を長く待たせない)
    /// </summary>
    public const int IntervalMs = 100;

    /// <summary>1 つのバンクを読み続ける長さ (ms)。窓ごとに記録に出す</summary>
    public const int WindowMs = 60_000;

    /// <summary>1 回の I2C の読み出しのバイト数 (ブリッジの上限 58 バイトより小さく)</summary>
    public const int Chunk = 48;

    /// <summary>TMCC を読む間隔 (ms)</summary>
    public const int TmccEveryMs = 1000;

    /// <summary>受信機を取れなかった・取り上げられたときに、取り直すまでの待ち (ms)</summary>
    public const int RetryMs = 60_000;

    /// <summary>ほかの利用者が使っている間、空いたかを確かめる間隔 (ms)</summary>
    public const int FreeCheckMs = 10_000;

    /// <summary>取り合いの順 (どの利用者より先。ほかの利用者に譲らない)</summary>
    public const int Priority = int.MaxValue;

    /// <summary>名乗り。鍵を求めない (<see cref="Sink.WantsKeys"/>)</summary>
    public const string Use = "ac-probe";

    private const string Tag = "[ac-probe]";

    /// <summary>窓の番号 <paramref name="window"/> で読むバンク。偶数の窓はバンク 60、奇数の窓は並びを順に</summary>
    public static byte BankFor(int window, IReadOnlyList<byte> banks)
    {
        var others = banks.Where(bank => bank != TmccBank).ToList();
        if (others.Count == 0) return TmccBank;
        return window % 2 == 0 ? TmccBank : others[window / 2 % others.Count];
    }

    /// <summary>環境変数から。無ければ null。値が違えば記録に出して null</summary>
    public static AcProbe? FromEnvironment()
    {
        try
        {
            if (AcProbeTarget.Parse(Environment.GetEnvironmentVariable(AcProbeTarget.Variable)) is not { } target) return null;
            return new AcProbe(target, AcProbeTarget.ParseBanks(Environment.GetEnvironmentVariable(AcProbeTarget.BanksVariable)));
        }
        catch (FormatException error)
        {
            Log.Write($"{Tag} 計測を始めません: {error.Message}");
            return null;
        }
    }

    public void Start(TunerPool pool, CancellationToken stopping)
    {
        Log.Write($"{Tag} 計測を始めます: {target.Device} を {target.Channel} に合わせ、{IntervalMs} ms おきに {WindowMs / 1000} 秒ずつ読みます (バンク {TmccBank:X2} と {string.Join(",", banks.Select(b => b.ToString("X2", CultureInfo.InvariantCulture)))} を交互に)");
        new Thread(() => Run(pool, stopping)) { IsBackground = true, Name = "ac-probe" }.Start();
    }

    private void Run(TunerPool pool, CancellationToken stopping)
    {
        var listed = false;
        var busy = false;
        var window = 0;
        while (!stopping.IsCancellationRequested)
        {
            if (!pool.Tuners.Any(spec => TunerPool.PinKey(spec) == target.Device))
            {
                if (!listed) Log.Write($"{Tag} {target.Device} のチューナーがありません。あるもの: {string.Join(", ", pool.Tuners.Select(TunerPool.PinKey))}");
                listed = true;
                if (stopping.WaitHandle.WaitOne(RetryMs)) return;
                continue;
            }
            // 録画などが読んでいる間は取り上げない。空くまで待つ
            if (pool.InUse(target.Device))
            {
                if (!busy) Log.Write($"{Tag} {target.Device} はほかの利用者が使っているため、空くまで待ちます");
                busy = true;
                if (stopping.WaitHandle.WaitOne(FreeCheckMs)) return;
                continue;
            }
            busy = false;
            Sink sink;
            try
            {
                sink = pool.Open("GR", target.Channel, Priority, Use, pin: target.Device);
            }
            catch (Exception error)
            {
                Log.Write($"{Tag} {target.Device} を {target.Channel} に合わせられません: {error.Message}");
                if (stopping.WaitHandle.WaitOne(RetryMs)) return;
                continue;
            }
            // TS は読んで捨てる (読まないと遅れが溜まり、上限で切られる)
            var drain = Task.Run(async () =>
            {
                await foreach (var chunk in sink.Reader.ReadAllAsync(CancellationToken.None)) sink.Consumed(chunk.Length);
            }, CancellationToken.None);
            try
            {
                var failed = Measure(pool, sink, stopping, ref window);
                if (failed is not null)
                {
                    Log.Write($"{Tag} 読み出しに失敗したので計測をやめます: {failed}");
                    return;
                }
            }
            finally
            {
                sink.Leave();
                drain.Wait(TimeSpan.FromSeconds(5));
            }
            if (sink.FailedWith is { } reason) Log.Write($"{Tag} 受信機を手放しました: {reason}");
            if (stopping.WaitHandle.WaitOne(RetryMs)) return;
        }
    }

    /// <summary>選局が続く間、窓を回す。I2C の失敗ならその理由を、選局が終わったか止めたなら null を返す</summary>
    private string? Measure(TunerPool pool, Sink sink, CancellationToken stopping, ref int window)
    {
        var clock = Stopwatch.StartNew();
        byte[]? lastTmcc = null;
        long nextTmcc = 0;
        while (!stopping.IsCancellationRequested && !sink.Reader.Completion.IsCompleted)
        {
            var bank = BankFor(window, banks);
            var samples = new List<AcSample>(WindowMs / IntervalMs + 8);
            var windowEnd = clock.ElapsedMilliseconds + WindowMs;
            var next = clock.ElapsedMilliseconds;
            var waiting = 0L;
            while (clock.ElapsedMilliseconds < windowEnd && !stopping.IsCancellationRequested && !sink.Reader.Completion.IsCompleted)
            {
                if (Chip(pool) is not { } chip)
                {
                    // まだ選局していない・機材を開き直している
                    waiting += IntervalMs;
                    if (stopping.WaitHandle.WaitOne(IntervalMs)) return null;
                    continue;
                }
                try
                {
                    var now = clock.ElapsedMilliseconds;
                    if (now >= nextTmcc)
                    {
                        nextTmcc = now + TmccEveryMs;
                        if (chip.ReadTmccIsdbt() is { Length: Cxd2856.TmccLength } tmcc)
                        {
                            if (lastTmcc is not null && AcAnalysis.Emergency(tmcc) != AcAnalysis.Emergency(lastTmcc))
                                Log.Write($"{Tag} 緊急警報放送の起動フラグが変わりました ({now} ms): {AcAnalysis.DescribeTmcc(tmcc)}");
                            lastTmcc = tmcc;
                        }
                    }
                    if (chip.ReadBankIsdbt(bank, 0, 256, Chunk) is { } data) samples.Add(new AcSample(clock.ElapsedMilliseconds, data));
                }
                catch (Exception error) when (error is IOException or ObjectDisposedException or InvalidOperationException)
                {
                    return $"{error.GetType().Name}: {error.Message}";
                }
                next += IntervalMs;
                var wait = next - clock.ElapsedMilliseconds;
                // 読むのが間隔より遅れたら、追いつこうとせずにそこから数え直す
                if (wait < 0) next = clock.ElapsedMilliseconds;
                else if (stopping.WaitHandle.WaitOne((int)wait)) return null;
            }
            Report(bank, samples, lastTmcc, waiting);
            window++;
        }
        return null;
    }

    /// <summary>選局している受信機の CXD2856ER。まだ選局していないか、CXD2856ER の受信機でなければ null</summary>
    private Cxd2856Frontend? Chip(TunerPool pool) => (pool.DeviceFor(target.Device) as It930xTuner)?.CxdChip;

    private static void Report(byte bank, List<AcSample> samples, byte[]? tmcc, long waiting)
    {
        var interval = samples.Count > 1 ? (samples[^1].Ms - samples[0].Ms) / (double)(samples.Count - 1) : 0;
        Log.Write($"{Tag} バンク {bank:X2}: {samples.Count} 回読みました (平均 {interval:F0} ms おき{(waiting > 0 ? $"、選局を待った {waiting} ms" : "")})");
        if (tmcc is not null) Log.Write($"{Tag} {AcAnalysis.DescribeTmcc(tmcc)}");
        if (samples.Count == 0) return;
        var changing = AcAnalysis.Changing(samples);
        Log.Write($"{Tag} バンク {bank:X2} の変わったアドレス {changing.Count} 個: "
            + string.Join(" ", changing.Take(64).Select(c => $"{c.Address:X2}({c.Distinct})")) + (changing.Count > 64 ? " …" : ""));
        var alternating = AcAnalysis.Alternating(samples);
        Log.Write($"{Tag} バンク {bank:X2} の 2 つの値を 1 フレームごとに行き来するバイト: "
            + (alternating.Count == 0 ? "なし" : string.Join("  ", alternating.Select(a => $"{a.Address:X2}={a.First:X2}/{a.Second:X2} (xor {a.Xor:X2}、{a.IntervalMs:F0} ms)"))));
        var last = samples[^1].Data;
        // 行き来するバイトがあれば、もう片方の値の写しも探す (同期信号は 2 つの写しのどちらかにだけある)
        var other = alternating.Count > 0
            ? samples.LastOrDefault(sample => sample.Data[alternating[0].Address] != last[alternating[0].Address]).Data
            : null;
        var patterns = AcAnalysis.FindPatterns(last).Concat(other is null ? [] : AcAnalysis.FindPatterns(other)).Select(match => match.Describe()).Distinct().ToList();
        Log.Write($"{Tag} バンク {bank:X2} の決まった形: " + (patterns.Count == 0 ? "なし" : string.Join("  ", patterns)));
        foreach (var line in AcAnalysis.Hex(last)) Log.Write($"{Tag} バンク {bank:X2} {line}");
        if (other is not null)
        {
            foreach (var line in AcAnalysis.Hex(other)) Log.Write($"{Tag} バンク {bank:X2} (もう片方) {line}");
        }
    }
}
