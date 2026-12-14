namespace Denpa.Agent;

/// <summary>
/// <c>/dev/cpu_dma_latency</c> を通じて CPU の復帰遅延を抑えるよう Linux に要求する。
/// 要求はシステム全体に効くので、機材が何台あってもファイルは 1 つだけ開き、最後の 1 台が要求を取り下げたら閉じる
/// </summary>
internal static class CpuLatency
{
    private const int RequestUs = 10;

    private static readonly Lock Gate = new();
    private static FileStream? _request;
    private static int _users;

    internal static string Path { get; set; } = "/dev/cpu_dma_latency";

    public static bool Active
    {
        get
        {
            lock (Gate) return _request is not null;
        }
    }

    public static void Acquire()
    {
        lock (Gate)
        {
            // 開けなかったときも、最後の 1 台が要求を取り下げたあとで次の受信が始まれば試し直す
            if (++_users > 1) return;
            FileStream? stream = null;
            try
            {
                stream = new FileStream(Path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite, bufferSize: 0);
                // Linux はこのデバイスへの 4 バイトの書き込みをネイティブのバイト順で読む
                Span<byte> value = stackalloc byte[4];
                BitConverter.TryWriteBytes(value, RequestUs);
                stream.Write(value);
                _request = stream;
            }
            catch (FileNotFoundException)
            {
                // Docker ではデバイスを渡したときだけ使う
                return;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                Log.Write($"CPU の復帰遅延を抑えるよう要求できませんでした ({error.Message})。このまま受信を続けます");
                return;
            }
            finally
            {
                if (_request is null) stream?.Dispose();
            }
            Log.Write($"CPU の復帰遅延を {RequestUs} µs 以下に抑えるよう要求しました");
        }
    }

    public static void Release()
    {
        lock (Gate)
        {
            if (_users > 0) _users--;
            if (_users > 0 || _request is null) return;
            var request = _request;
            _request = null;
            request.Dispose();
            Log.Write("CPU の復帰遅延を抑える要求を取り下げました");
        }
    }

    public static void Set(bool on)
    {
        if (on) Acquire();
        else Release();
    }

    internal static void ResetForTest()
    {
        lock (Gate)
        {
            _request?.Dispose();
            _request = null;
            _users = 0;
            Path = "/dev/cpu_dma_latency";
        }
    }
}
