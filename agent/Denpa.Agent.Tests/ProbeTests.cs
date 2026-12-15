using System.Diagnostics;
using System.IO.Pipelines;

namespace Denpa.Agent.Tests;

/*
 * 実機で確かめるコマンド (--tune・--dt295-probe) のうち、偽物で確かめられるところ。
 *
 * **戻らなくなったら時間切れで失敗にする。** 各テストは最初に `await Task.Yield()` する
 */
[TestClass]
public class ProbeTests
{
    /*
     * `--tune` は TS が来なくても `--seconds` で戻る。読み出し側 (DeviceStream) は TS が来ない間は戻らないので、
     * 決めた時間で読み出しを抜ける合図を渡している (Probe.Measure)
     */
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task tune_は_TS_が来なくても決めた時間で戻る()
    {
        await Task.Yield();
        // 何も書き込まない Pipe。電波が来ていないチューナーの代わり
        var pipe = new Pipe();
        using var stream = new DeviceStream(pipe.Reader);
        var clock = Stopwatch.StartNew();
        var decodedMs = Probe.Measure(stream, "T27", null, TimeSpan.FromSeconds(1));
        clock.Stop();

        Assert.IsNull(decodedMs);
        // 読み出し側は 200 ms ごとに合図を確かめる
        Assert.IsTrue(clock.ElapsedMilliseconds >= 1000 && clock.ElapsedMilliseconds < 2000, message: $"{clock.ElapsedMilliseconds} ms かかった");
    }

    /*
     * `--tune` の Mbps は、`--dt295-probe` と同じく最初の読み出しから最後の読み出しまでで割る。
     * 最初の TS が遅れても、決めた秒数で割ったときのように少なく出ない
     */
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task tune_の_Mbps_は最初の読み出しから最後の読み出しまでで割る()
    {
        await Task.Yield();
        // 最初の読み出し 1 MB のあと、2 秒で 5 MB 読んだ (20 Mbps)。決めた秒数 (たとえば 10 秒) には左右されない
        Assert.AreEqual(20.0, Probe.Rate(6_000_000, 1_000_000, TimeSpan.FromSeconds(2)));
        // 読み出しが 1 回だけなら測れない
        Assert.IsNull(Probe.Rate(1_000_000, 1_000_000, TimeSpan.Zero));
    }

    /*
     * `--dt295-probe --trace` は、機材への読み書きを 1 行ずつ渡す (Dt295NativeDevice.Acquire の trace)。
     * 開くときの読み書き (窓の切り替え・レジスタの読み書き) が届けばよい
     */
    [TestMethod]
    [Timeout(30_000, CooperativeCancellation = true)]
    public async Task dt295_probe_の_trace_は機材を開くときの読み書きを_1_行ずつ渡す()
    {
        await Task.Yield();
        var fake = new Dt295Fake();
        var port = $"test-{Guid.NewGuid():N}";
        var lines = new List<string>();
        var device = Dt295NativeDevice.Acquire(port, () => fake, null, _ => { }, 2000, trace: lines.Add);
        try
        {
            Assert.IsFalse(device.Faulted);
        }
        finally
        {
            device.Release();
            Dt295NativeDevice.CloseIfIdle(port);
        }

        Assert.IsTrue(lines.Any(line => line.StartsWith("窓 0x", StringComparison.Ordinal)));
        Assert.IsTrue(lines.Any(line => line.StartsWith("読む 0x", StringComparison.Ordinal)));
        Assert.IsTrue(lines.Any(line => line.StartsWith("書く 0x", StringComparison.Ordinal)));
        Assert.IsTrue(Dt295NativeProbe.Parse(["--channel", "T27", "--trace"])?.Trace);
        Assert.IsFalse(Dt295NativeProbe.Parse(["--channel", "T27"])?.Trace);
    }
}

[TestClass]
public class TuneResultsTests
{
    /// <summary>**--tune は、途中でやめたときと、ロックしなかったチャンネルが 1 つでもあるときに 1 で終わる**。ロックして TS が届かなかっただけなら失敗にしない</summary>
    [TestMethod]
    public void ロックしなかったチャンネルがあれば失敗()
    {
        var locked = new Probe.ChannelResult("T27", true, "16.8", 1024, null);
        var empty = new Probe.ChannelResult("T28", true, null, 0, "TS が届かない");
        var unlocked = new Probe.ChannelResult("T29", false, null, 0, "同期しませんでした");
        Assert.IsFalse(new Probe.TuneResults([locked, empty], false).Failed);
        Assert.IsTrue(new Probe.TuneResults([locked, unlocked], false).Failed);
        Assert.IsTrue(new Probe.TuneResults([locked], true).Failed);
    }
}
