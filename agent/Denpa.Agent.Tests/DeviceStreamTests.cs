using System.Diagnostics;
using System.IO.Pipelines;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Denpa.Agent.Tests;

/*
 * デバイスの読み出し側。
 *
 * ここは**電波が来ていないときの振る舞い**が問題になる。デバイスは選局を
 * 跨いで開いたままなので、読む側から抜けられないと、チューナーを取り上げられた読む側が
 * 残ったまま次の選局が始まる。実機では、そのせいで**同じ復号の実体を 2 本の
 * ストリームから呼び**、プロセスごと落ちた (`double free or corruption`)。
 *
 * 本物のチューナーは要らない。何も来ないパイプで「来ないときにどうするか」は
 * そのまま試せる。
 */
// libc の pipe で作る読み出し側 (poll で待つ方式)。Pipe で受ける方式は下の DeviceStreamPipedTests
[OSCondition(ConditionMode.Exclude, OperatingSystems.Windows)]
[TestClass]
public partial class DeviceStreamTests
{
    public TestContext TestContext { get; set; } = null!;

    [LibraryImport("libc", EntryPoint = "pipe", SetLastError = true)]
    private static partial int Pipe(Span<int> fds);

    /// <summary>何も書き込まれないパイプ。**永久に来ない読み出し側**の代わり</summary>
    private static (DeviceStream Stream, SafeFileHandle Write) Silent()
    {
        Span<int> fds = stackalloc int[2];
        // Assert は await が要るので、stackalloc を跨げないここではそのまま例外を送出する
        if (Pipe(fds) != 0) throw new InvalidOperationException("pipe() に失敗");
        return (new DeviceStream(new SafeFileHandle(fds[0], ownsHandle: true)),
            new SafeFileHandle(fds[1], ownsHandle: true));
    }

    [TestMethod]
    public void 抜けるよう指示されれば_何も来なくても戻る()
    {
        var (stream, write) = Silent();
        using (stream)
        using (write)
        {
            var buffer = new byte[188];
            var clock = Stopwatch.StartNew();
            // 0.2 秒ごとに印を確かめる。1 周ぶんで戻れば十分
            var read = stream.Read(buffer, 0, buffer.Length, () => true);
            clock.Stop();

            Assert.AreEqual(0, read);
            Assert.IsTrue(clock.ElapsedMilliseconds < 5000, message: $"{clock.ElapsedMilliseconds} ms 掛かった");
        }
    }

    /*
     * **止めたあとは、読みかけが戻るまでだけ待つ** (`WaitReaders`)。局替えのたびに
     * 固定で 300 ms 待っていたのを、読む側がいなければ待たないようにした
     */
    [TestMethod]
    public async Task 読んでいる処理がなければ待たず_あれば戻るまで待つ()
    {
        var (stream, write) = Silent();
        using (stream)
        using (write)
        {
            stream.Stop();
            var idle = Stopwatch.StartNew();
            stream.WaitReaders(TimeSpan.FromSeconds(2));
            Assert.IsTrue(idle.ElapsedMilliseconds < 1000, message: $"{idle.ElapsedMilliseconds} ms 待った");
        }

        (stream, write) = Silent();
        using (stream)
        using (write)
        {
            var buffer = new byte[188];
            var reading = Task.Factory.StartNew(
                () => stream.Read(buffer, 0, buffer.Length, () => false),
                CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
            /*
             * **読む側が中に入ったのを見てから止める。** 決め打ちで 100 ms 待っていた頃は、混んだ Mac の
             * ランナーでまだ入っていないうちに止めてしまい、待つ相手のいない WaitReaders が
             * すぐ戻って落ちた (CI)
             */
            var entering = Stopwatch.StartNew();
            while (stream.Readers == 0 && entering.Elapsed < TimeSpan.FromSeconds(2)) await Task.Delay(5, TestContext.CancellationToken);
            Assert.AreEqual(1, stream.Readers);
            stream.Stop();
            stream.WaitReaders(TimeSpan.FromSeconds(2));
            // poll は 0.2 秒ごとに起きるので、待ち終えた時点で読む側は戻っている。
            // タスクが「終わった」になるのはその少し後なので、見るのは中にいる数
            Assert.AreEqual(0, stream.Readers);
            Assert.AreEqual(0, await reading.WaitAsync(TimeSpan.FromSeconds(1), TestContext.CancellationToken));
        }
    }

    /*
     * **抜けるよう指示されるまでは戻らない。**
     *
     * 何も来ないからといって勝手に終わると、電波が一瞬途切れただけで録画が
     * 落ちることになる。実際に来ていないだけなら待ち続けるのが正しい
     */
    [TestMethod]
    public async Task 抜けるよう指示されなければ_来るまで待つ()
    {
        var (stream, write) = Silent();
        using (stream)
        using (write)
        {
            var buffer = new byte[188];
            /*
             * **専用のスレッドで読む。** 共用のスレッドプールで読むと、他のテストがプールを塞いでいる間は
             * 読み始めることすらできず、書いてから 2 秒待っても返らない (CI で 1 度落ちた。
             * 手元では 2 コアに絞っても出ない揺れ)
             */
            var reading = Task.Factory.StartNew(
                () => stream.Read(buffer, 0, buffer.Length, () => false),
                CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

            var waited = await Task.WhenAny(reading, Task.Delay(TimeSpan.FromMilliseconds(600), TestContext.CancellationToken));
            Assert.AreNotSame(reading, waited);

            // 書けば返ってくる
            var payload = new byte[] { 0x47, 0x01, 0x02 };
            Assert.AreEqual(payload.Length, Write(write, payload));
            Assert.AreEqual(payload.Length, await reading.WaitAsync(TimeSpan.FromSeconds(2), TestContext.CancellationToken));
        }
    }

    /*
     * **選局し直す前に、前のチャンネルの残りを捨てる** (`DvbTuner.Tune`)。dvr は選局を跨いで開いたままで、
     * 溜まっているぶんは DMX_START でも消えない。残すと前のチャンネルの PAT が次の選局の先頭に混じり、
     * 衛星の局ロゴが当たりの中継を「外れ」と控えていた
     */
    [TestMethod]
    public void 捨てると_溜まっていたぶんは読まれず_待たずに戻り_あとから来たものは読める()
    {
        var (stream, write) = Silent();
        using (stream)
        using (write)
        {
            var stale = Enumerable.Repeat((byte)0x11, 188 * 3).ToArray();
            Assert.AreEqual(stale.Length, Write(write, stale));

            var clock = Stopwatch.StartNew();
            Assert.AreEqual(stale.Length, stream.Discard());
            // 空なら待たずに戻る (書き込み側は開いたまま)
            Assert.AreEqual(0, stream.Discard());
            Assert.IsTrue(clock.ElapsedMilliseconds < 5000, message: $"{clock.ElapsedMilliseconds} ms 掛かった");

            var fresh = new byte[] { 0x47, 0x00, 0x00 };
            Assert.AreEqual(fresh.Length, Write(write, fresh));
            var buffer = new byte[188];
            var read = stream.Read(buffer, 0, buffer.Length, () => false);
            Assert.AreSequenceEqual(fresh, buffer.AsSpan(0, read).ToArray(), SequenceOrder.InAnyOrder);
        }
    }

    private static unsafe int Write(SafeFileHandle handle, byte[] data)
    {
        fixed (byte* source = data)
        {
            return (int)WriteFd((int)handle.DangerousGetHandle(), source, (nuint)data.Length);
        }
    }

    [LibraryImport("libc", EntryPoint = "write", SetLastError = true)]
    private static unsafe partial nint WriteFd(int fd, byte* buffer, nuint count);
}
/*
 * 機材から受けた TS (PipeReader) の読み出し側。待っている読み出しが済むと PipeReader が合図を呼ぶが、
 * **合図は済んだ印より少し遅れて届く** (書く側は印を立ててから、ロックの外で合図を呼ぶ)。
 * 読む側は印を見て先に読み進めるので、前の読み出しの合図が次の読み出しを待っている最中に届くことがある
 */
[TestClass]
public class DeviceStreamPipedTests
{
    public TestContext TestContext { get; set; } = null!;

    /// <summary>Release を呼ぶまで合図を溜めておく。止めると、来た合図はその場で呼ぶ</summary>
    private sealed class HeldScheduler : PipeScheduler
    {
        private readonly Lock _gate = new();
        private readonly List<(Action<object?> Action, object? State)> _held = [];
        private bool _holding = true;

        public int Held
        {
            get { lock (_gate) return _held.Count; }
        }

        public override void Schedule(Action<object?> action, object? state)
        {
            lock (_gate)
            {
                if (_holding)
                {
                    _held.Add((action, state));
                    return;
                }
            }
            action(state);
        }

        public void Release()
        {
            List<(Action<object?> Action, object? State)> held;
            lock (_gate)
            {
                _holding = false;
                held = [.. _held];
                _held.Clear();
            }
            foreach (var (action, state) in held) action(state);
        }
    }

    [TestMethod]
    public async Task 前の読み出しの合図が遅れて届いても_次の読み出しを取り違えない()
    {
        var cancel = TestContext.CancellationToken;
        var scheduler = new HeldScheduler();
        var pipe = new Pipe(new System.IO.Pipelines.PipeOptions(readerScheduler: scheduler, writerScheduler: PipeScheduler.Inline, useSynchronizationContext: false));
        using var stream = new DeviceStream(pipe.Reader);
        var buffer = new byte[188];

        // 1 回目: 待っている間に届く。合図は溜めたままなので、読む側は 200 ms ごとに印を確かめて読む
        var first = Task.Run(() => stream.Read(buffer, 0, buffer.Length), cancel);
        while (stream.Readers == 0) await Task.Delay(5, cancel);
        await Task.Delay(50, cancel);
        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x01 }, cancel);
        Assert.AreEqual(2, await first.WaitAsync(TimeSpan.FromSeconds(5), cancel));
        Assert.AreEqual(1, scheduler.Held);

        // 2 回目の読み出しが待ちに入ってから、1 回目の合図を届ける
        var second = Task.Run(() => stream.Read(buffer, 0, buffer.Length), cancel);
        while (stream.Readers == 0) await Task.Delay(5, cancel);
        await Task.Delay(100, cancel);
        scheduler.Release();
        await Task.Delay(100, cancel);
        Assert.IsFalse(second.IsCompleted, message: second.Exception?.InnerException?.Message ?? "読めるものは無いはず");

        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x02, 0x03 }, cancel);
        Assert.AreEqual(3, await second.WaitAsync(TimeSpan.FromSeconds(5), cancel));
        Assert.AreSequenceEqual([(byte)0x47, (byte)0x02, (byte)0x03], buffer[..3], SequenceOrder.InAnyOrder);
    }

    /*
     * **止めたら、待っている読む側はすぐ戻る** (200 ms ごとの確認を待たない)。200 ms ごとに
     * 印を確かめるだけだと、止めてから戻るまでに最大 200 ms 掛かり、混んだ CI では 500 ms を超えていた。
     *
     * 確認の間隔を 1 時間にして、戻るのを止めたときだけにする。止めてから戻るまでの時間は測らない。
     * 測っていた頃は、混んだランナーで止めてから読む側のスレッドが動き出すまでに 131 ms (Windows)・172 ms (macOS) 掛かって落ちた
     */
    [TestMethod]
    public async Task 止めたら_待っている読む側はすぐ戻る()
    {
        var cancel = TestContext.CancellationToken;
        var pipe = new Pipe(new System.IO.Pipelines.PipeOptions(readerScheduler: PipeScheduler.Inline, writerScheduler: PipeScheduler.Inline, useSynchronizationContext: false));
        using var stream = new DeviceStream(pipe.Reader, TimeSpan.FromHours(1));
        var reading = Task.Factory.StartNew(
            () => stream.Read(new byte[188], 0, 188), cancel, TaskCreationOptions.LongRunning, TaskScheduler.Default);

        while (!stream.Waiting) await Task.Delay(5, cancel);
        stream.Stop();

        // 止めても戻らなければ 1 時間戻らない。長く待っても、間隔に紛れて通ることはない
        Assert.AreEqual(0, await reading.WaitAsync(TimeSpan.FromSeconds(30), cancel));
    }

    [TestMethod]
    public async Task 抜けるよう指示されれば_何も来なくても戻り_あとから来たものは次に読む処理に渡る()
    {
        var cancel = TestContext.CancellationToken;
        var pipe = new Pipe(new System.IO.Pipelines.PipeOptions(readerScheduler: PipeScheduler.Inline, writerScheduler: PipeScheduler.Inline, useSynchronizationContext: false));
        using var stream = new DeviceStream(pipe.Reader);
        var buffer = new byte[188];

        var clock = Stopwatch.StartNew();
        Assert.AreEqual(0, stream.Read(buffer, 0, buffer.Length, () => clock.ElapsedMilliseconds > 300));
        Assert.IsTrue(clock.ElapsedMilliseconds < 5000, message: $"{clock.ElapsedMilliseconds} ms 掛かった");

        // 抜けた側の待っていた読みに届いたものも、次に読む側が受け取る (捨てない)
        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x01, 0x02 }, cancel);
        Assert.AreEqual(2, stream.Read(buffer, 0, 2, () => false));
        Assert.AreEqual(1, stream.Read(buffer, 2, 10, () => false));
        Assert.AreSequenceEqual([(byte)0x47, (byte)0x01, (byte)0x02], buffer[..3], SequenceOrder.InAnyOrder);
    }

    /*
     * **使い回す前に捨てると、前の利用者が読まなかったぶんは次の利用者に渡らない** (ITuneDevice.DiscardBuffered)。
     * 前の利用者が待っていた読み出しに届いたぶんも捨て、捨てたあとに来たものは読める
     */
    [TestMethod]
    public async Task 溜まっていたぶんを捨てると_次の読む側は捨てたあとに来たものから読む()
    {
        var cancel = TestContext.CancellationToken;
        var pipe = new Pipe(new System.IO.Pipelines.PipeOptions(readerScheduler: PipeScheduler.Inline, writerScheduler: PipeScheduler.Inline, useSynchronizationContext: false));
        using var stream = new DeviceStream(pipe.Reader);
        var buffer = new byte[188];

        // 前の利用者: 待っている間に抜け、そのあとで届いたぶんが待っていた読み出しに残る
        var clock = Stopwatch.StartNew();
        Assert.AreEqual(0, stream.Read(buffer, 0, buffer.Length, () => clock.ElapsedMilliseconds > 300));
        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x01, 0x02 }, cancel);
        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x03 }, cancel);

        Assert.AreEqual(5, stream.DiscardBuffered(TimeSpan.FromSeconds(2)));
        // 何も残っていなければ 0
        Assert.AreEqual(0, stream.DiscardBuffered(TimeSpan.FromSeconds(2)));

        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x04 }, cancel);
        Assert.AreEqual(2, stream.Read(buffer, 0, buffer.Length, () => false));
        Assert.AreSequenceEqual([(byte)0x47, (byte)0x04], buffer[..2], SequenceOrder.InAnyOrder);
    }

    /// <summary>**前の読む側が中で待っている間は触らず、抜けたら捨てる** (PipeReader は同時に 1 つしか読めない)</summary>
    [TestMethod]
    public async Task 前の読む側が抜けるまで待ってから捨てる()
    {
        var cancel = TestContext.CancellationToken;
        var pipe = new Pipe(new System.IO.Pipelines.PipeOptions(readerScheduler: PipeScheduler.Inline, writerScheduler: PipeScheduler.Inline, useSynchronizationContext: false));
        using var stream = new DeviceStream(pipe.Reader);
        var leave = false;
        // 前の読む側は、読めるものが来ても抜ける合図が立つまで中で待つ (読み出しの途中で選局を終えられた)
        var reading = Task.Factory.StartNew(
            () => stream.Read(new byte[188], 0, 188, () => Volatile.Read(ref leave)),
            cancel, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        while (!stream.Waiting) await Task.Delay(5, cancel);

        // 中にいる間は捨てられない
        Assert.IsNull(stream.DiscardBuffered(TimeSpan.FromMilliseconds(50)));

        Volatile.Write(ref leave, true);
        Assert.AreEqual(0, await reading.WaitAsync(TimeSpan.FromSeconds(5), cancel));
        await pipe.Writer.WriteAsync(new byte[] { 0x47, 0x05, 0x06 }, cancel);
        Assert.AreEqual(3, stream.DiscardBuffered(TimeSpan.FromSeconds(2)));
    }

    [TestMethod]
    public async Task 尽きたら理由を添えて例外を送出する()
    {
        var pipe = new Pipe();
        using var stream = new DeviceStream(pipe.Reader, () => "TS のストリームが終了しました");
        // 書く側が終わった
        await pipe.Writer.CompleteAsync();
        var error = Assert.Throws<IOException>(() => stream.Read(new byte[188], 0, 188, () => false));
        Assert.Contains("終了しました", error.Message);
    }
}
