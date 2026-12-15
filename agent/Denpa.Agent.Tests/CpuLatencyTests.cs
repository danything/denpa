namespace Denpa.Agent.Tests;

[DoNotParallelize]
[TestClass]
public class CpuLatencyTests
{
    [TestMethod]
    public async Task 機材が_2_台あれば_両方が要求を取り下げるまで_10_マイクロ秒の上限を保つ()
    {
        var path = Path.Combine(Path.GetTempPath(), $"denpa-cpu-latency-{Guid.NewGuid():N}");
        await File.WriteAllBytesAsync(path, new byte[4], TestContext.CancellationToken);
        CpuLatency.Path = path;
        try
        {
            CpuLatency.Acquire();
            Assert.IsTrue(CpuLatency.Active);
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                var value = new byte[4];
                stream.ReadExactly(value);
                Assert.AreEqual(10, BitConverter.ToInt32(value));
            }
            CpuLatency.Acquire();
            CpuLatency.Release();
            Assert.IsTrue(CpuLatency.Active);
            CpuLatency.Release();
            Assert.IsFalse(CpuLatency.Active);
        }
        finally
        {
            CpuLatency.ResetForTest();
            File.Delete(path);
        }
    }

    [TestMethod]
    public async Task デバイスが無くても受信を続け_次の受信で要求し直す()
    {
        var path = Path.Combine(Path.GetTempPath(), $"denpa-missing-{Guid.NewGuid():N}");
        CpuLatency.Path = path;
        try
        {
            CpuLatency.Acquire();
            Assert.IsFalse(CpuLatency.Active);
            await File.WriteAllBytesAsync(path, new byte[4], TestContext.CancellationToken);
            CpuLatency.Acquire();
            Assert.IsFalse(CpuLatency.Active);
            CpuLatency.Release();
            CpuLatency.Release();
            CpuLatency.Acquire();
            Assert.IsTrue(CpuLatency.Active);
            CpuLatency.Release();
        }
        finally
        {
            CpuLatency.ResetForTest();
            File.Delete(path);
        }
    }

    public TestContext TestContext { get; set; }
}
