namespace Denpa.Agent.Tests;

[NotInParallel(nameof(CpuLatencyTests))]
public class CpuLatencyTests
{
    [Test]
    public async Task 機材が_2_台あれば_両方が要求を取り下げるまで_10_マイクロ秒の上限を保つ()
    {
        var path = Path.Combine(Path.GetTempPath(), $"denpa-cpu-latency-{Guid.NewGuid():N}");
        await File.WriteAllBytesAsync(path, new byte[4]);
        CpuLatency.Path = path;
        try
        {
            CpuLatency.Acquire();
            await Assert.That(CpuLatency.Active).IsTrue();
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                var value = new byte[4];
                stream.ReadExactly(value);
                await Assert.That(BitConverter.ToInt32(value)).IsEqualTo(10);
            }
            CpuLatency.Acquire();
            CpuLatency.Release();
            await Assert.That(CpuLatency.Active).IsTrue();
            CpuLatency.Release();
            await Assert.That(CpuLatency.Active).IsFalse();
        }
        finally
        {
            CpuLatency.ResetForTest();
            File.Delete(path);
        }
    }

    [Test]
    public async Task デバイスが無くても受信を続け_次の受信で要求し直す()
    {
        var path = Path.Combine(Path.GetTempPath(), $"denpa-missing-{Guid.NewGuid():N}");
        CpuLatency.Path = path;
        try
        {
            CpuLatency.Acquire();
            await Assert.That(CpuLatency.Active).IsFalse();
            await File.WriteAllBytesAsync(path, new byte[4]);
            CpuLatency.Acquire();
            await Assert.That(CpuLatency.Active).IsFalse();
            CpuLatency.Release();
            CpuLatency.Release();
            CpuLatency.Acquire();
            await Assert.That(CpuLatency.Active).IsTrue();
            CpuLatency.Release();
        }
        finally
        {
            CpuLatency.ResetForTest();
            File.Delete(path);
        }
    }
}
