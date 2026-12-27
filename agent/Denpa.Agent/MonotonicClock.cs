namespace Denpa.Agent;

/// <summary>
/// 間を測るための時計。**時刻 (<see cref="TimeProvider.GetUtcNow"/>) の差で測らない。** 起動の直後に NTP が時刻を戻すと、
/// 戻ったぶんだけ「まだ間が明けていない」と判断し、カードを探し直さないまま何時間も復号できなくなる
/// </summary>
internal static class MonotonicClock
{
    /// <summary>決まった起点からの経過時間。時刻を合わせても戻らない。差を取るためだけに使う</summary>
    public static TimeSpan Elapsed(this TimeProvider clock) => clock.GetElapsedTime(0);
}
