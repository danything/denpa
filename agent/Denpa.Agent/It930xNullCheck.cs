namespace Denpa.Agent;

/// <summary>
/// ブリッジで NULL パケットを落とせているかの判定 (IT930x の仕様書 6.2 の「確認の手順」)。受け取った TS を受信機の入力ごとに数えて決める。
///
/// <para>
/// 落とす設定 (<see cref="It930xBridge.DropNull"/>) のモード 0 で、表の PID が本当に落ちるかは資料で確かめられない (仕様書 6.2 の食い違い・12 の未確認)。
/// そこで、受信機が TS を流し始めるたびに (<see cref="Start"/>)、<see cref="GraceMs"/> を置いてから <see cref="SpanMs"/> の間、その入力のパケットを数える。
/// </para>
/// <list type="bullet">
/// <item>NULL パケットが 1 つでも来たら、落ちていない (<see cref="It930xNullResult.NotDropped"/>)</item>
/// <item>パケットが 1 つも来なければ、判定できない (<see cref="It930xNullResult.Unknown"/>)。
/// 信号が途切れた・復調器が TS を出していないなど、落とす設定と関係なく何も来ないことがあるため、落としすぎとは決めない。次に流し始めたときに数え直す</item>
/// <item>どちらでもなければ、落とせている (<see cref="It930xNullResult.Good"/>)。NULL パケットの無い TS でもこうなるので、そのあとも流し始めるたびに数える</item>
/// </list>
/// <para>
/// <see cref="GraceMs"/> を置くのは、書いたあとのどのパケットから効くかが資料に無いため (仕様書 6.2)。数えている間に受信をやり直したら (<see cref="It930xDevice.RestartStream"/>)、
/// その入力は数え直す (やり直しの間はどの入力にも TS が来ないため)。
/// <see cref="Start"/>・<see cref="Stop"/> は選局するスレッドから、<see cref="Tick"/> は EP 0x84 を読むスレッドから呼ぶ
/// </para>
/// </summary>
internal sealed class It930xNullCheck
{
    /// <summary>流し始めてから数え始めるまで (ms)。EP 0x84 の 1 回の転送が地上波 1 本で埋まる約 31 ms の十数倍で、ブリッジに残っていたパケットが届き終わる長さ (推定)</summary>
    public const int GraceMs = 500;

    /// <summary>数える長さ (ms)。地上波の TS は PAT を 100 ms ごとに出すので、NULL 以外のパケットが 1 つも来ない長さとしては十分</summary>
    public const int SpanMs = 1000;

    private sealed class Window(int receiver, long startMs, int restarts)
    {
        public int Receiver { get; } = receiver;
        public long StartMs { get; set; } = startMs;
        public int Restarts { get; set; } = restarts;
        /// <summary>数え始めたときの (NULL の数, ほかの数)。まだ数え始めていなければ null</summary>
        public (long Nulls, long Others)? Base { get; set; }
    }

    private readonly Lock _gate = new();
    private readonly Window?[] _windows = new Window?[It930xBridge.TsInputs];

    /// <summary>入力 <paramref name="input"/> を数え始める (受信機 <paramref name="receiver"/> が TS を流し始めたとき)。前の分は捨てる</summary>
    public void Start(int input, int receiver, long nowMs, int restarts)
    {
        lock (_gate) _windows[input] = new Window(receiver, nowMs, restarts);
    }

    /// <summary>入力 <paramref name="input"/> を数えるのをやめる (TS を止めたとき)</summary>
    public void Stop(int input)
    {
        lock (_gate) _windows[input] = null;
    }

    /// <summary>どの入力も数えるのをやめる</summary>
    public void Clear()
    {
        lock (_gate) Array.Clear(_windows);
    }

    /// <summary>
    /// 数えている入力を進め、数え終えた入力があれば 1 つ判定を返す (無ければ null)。判定を返した入力は数えるのをやめる
    /// </summary>
    /// <param name="restarts">受信をやり直した回数 (<see cref="It930xDevice.Restarts"/>)</param>
    /// <param name="nulls">入力ごとの NULL パケットの数 (<see cref="It930xTsDemux.NullsOf"/>)</param>
    /// <param name="packets">入力ごとのパケットの数 (<see cref="It930xTsDemux.PacketsOf"/>)</param>
    public It930xNullVerdict? Tick(long nowMs, int restarts, Func<int, long> nulls, Func<int, long> packets)
    {
        lock (_gate)
        {
            for (var input = 0; input < _windows.Length; input++)
            {
                if (_windows[input] is not { } window) continue;
                if (window.Restarts != restarts)
                {
                    window.Restarts = restarts;
                    window.StartMs = nowMs;
                    window.Base = null;
                    continue;
                }
                if (nowMs - window.StartMs < GraceMs) continue;
                var nullCount = nulls(input);
                var others = packets(input) - nullCount;
                if (window.Base is not { } start)
                {
                    window.Base = (nullCount, others);
                    window.StartMs = nowMs - GraceMs;
                    continue;
                }
                if (nowMs - window.StartMs < GraceMs + SpanMs) continue;
                _windows[input] = null;
                var seenNulls = nullCount - start.Nulls;
                var seenOthers = others - start.Others;
                var kind = seenNulls > 0 ? It930xNullResult.NotDropped : seenOthers == 0 ? It930xNullResult.Unknown : It930xNullResult.Good;
                return new It930xNullVerdict(kind, window.Receiver, input, seenNulls, seenOthers);
            }
            return null;
        }
    }
}

/// <summary>NULL パケットを落とせているかの判定 (<see cref="It930xNullCheck"/>)。数は <see cref="It930xNullCheck.SpanMs"/> の間に来たもの</summary>
internal sealed record It930xNullVerdict(It930xNullResult Kind, int Receiver, int Input, long Nulls, long Others)
{
    /// <summary>戻す判定か (NULL パケットが来た)</summary>
    public bool Bad => Kind == It930xNullResult.NotDropped;

    /// <summary>記録に出す中身 (「受信機 0 の入力 0 に、1000 ms で PID 0x1FFF のパケットが 120 個、ほかのパケットが 3,000 個」)</summary>
    public string Describe() =>
        $"受信機 {Receiver} の入力 {Input} に、{It930xNullCheck.SpanMs} ms で PID 0x1FFF のパケットが {Nulls:N0} 個、ほかのパケットが {Others:N0} 個";
}

/// <summary>NULL パケットを落とせているかの判定の種類</summary>
internal enum It930xNullResult
{
    /// <summary>NULL パケットが来ず、ほかのパケットは来た</summary>
    Good,

    /// <summary>NULL パケットが来た (落ちていない)</summary>
    NotDropped,

    /// <summary>パケットが 1 つも来なかった (判定できない。戻さない)</summary>
    Unknown,
}
