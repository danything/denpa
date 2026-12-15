using System.Collections.Concurrent;
using System.Runtime.CompilerServices;

namespace Denpa.Agent.Tests;

/*
 * USB の層 (UsbDevice.cs・UsbFs.cs・UsbFsDevice.cs)。機材なしで確かめられる所: usbfs の ioctl の番号と構造体の大きさ
 * (カーネルの uapi の linux/usbdevice_fs.h の定義)、Windows と macOS のポートの名前の作り方、
 * interrupt の転送要求を出し続ける UsbReadPump (UsbDevice.cs)。
 */
[TestClass]
public class UsbDeviceTests
{
    [TestMethod]
    public void usbfs_の構造体と_ioctl_の番号()
    {
        // 64bit (x64・arm64) の大きさ
        Assert.AreEqual(24, Unsafe.SizeOf<UsbFsDevice.ControlTransfer>());
        Assert.AreEqual(8, Unsafe.SizeOf<UsbFsDevice.SetInterfaceRequest>());
        Assert.AreEqual(56, Unsafe.SizeOf<UsbFsDevice.Urb>());
        // _IOWR('U', 0, struct usbdevfs_ctrltransfer) など
        Assert.AreEqual(0xC0185500u, UsbFsDevice.Control);
        Assert.AreEqual(0x80085504u, UsbFsDevice.SetInterface);
        Assert.AreEqual(0x8038550Au, UsbFsDevice.SubmitUrb);
        Assert.AreEqual(0x0000550Bu, UsbFsDevice.DiscardUrb);
        Assert.AreEqual(0x4008550Du, UsbFsDevice.ReapUrbNoDelay);
        Assert.AreEqual(0x80045515u, UsbFsDevice.ClearHalt);
    }

    [TestMethod]
    public void usbfs_のノードを開けなかったときは_無いのか権限が無いのかを分けて書く()
    {
        Assert.AreEqual("/dev/bus/usb/001/002 がありません (抜かれたか、コンテナに /dev/bus/usb が見えていません)", UsbFs.OpenError("/dev/bus/usb/001/002", UsbFs.Enoent));
        Assert.AreEqual(UsbFs.OpenError("/dev/bus/usb/001/002", UsbFs.Enoent), UsbFs.OpenError("/dev/bus/usb/001/002", UsbFs.Enodev));
        Assert.AreEqual("/dev/bus/usb/001/002 を開く権限がありません (コンテナに USB 機材の読み書きを許してください)", UsbFs.OpenError("/dev/bus/usb/001/002", UsbFs.Eacces));
        Assert.AreEqual(UsbFs.OpenError("/dev/bus/usb/001/002", UsbFs.Eacces), UsbFs.OpenError("/dev/bus/usb/001/002", UsbFs.Eperm));
    }

    [TestMethod]
    public void Windows_のポートの名前は場所の文字列から()
    {
        string[] controllers = ["PCIROOT(0)#PCI(0800)#PCI(0003)", "PCIROOT(0)#PCI(1400)"];
        Assert.AreEqual("2-3.2", UsbDevices.WindowsPort("PCIROOT(0)#PCI(1400)#USBROOT(0)#USB(3)#USB(2)", controllers));
        Assert.AreEqual("1-11", UsbDevices.WindowsPort("PCIROOT(0)#PCI(0800)#PCI(0003)#USBROOT(0)#USB(11)", controllers));
        // コントローラーが分からない・ポートが無い
        Assert.IsNull(UsbDevices.WindowsPort("PCIROOT(0)#PCI(1D00)#USBROOT(0)#USB(1)", controllers));
        Assert.IsNull(UsbDevices.WindowsPort("PCIROOT(0)#PCI(1400)#USBROOT(0)", controllers));
        Assert.IsNull(UsbDevices.WindowsPort("ACPI(_SB_)", controllers));
    }

    [TestMethod]
    public void macOS_のポートの名前は_locationID_から()
    {
        Assert.AreEqual("20-3.2", UsbDevices.MacPort(0x14320000));
        Assert.AreEqual("1-1", UsbDevices.MacPort(0x01100000));
        Assert.IsNull(UsbDevices.MacPort(0x14000000));
        // どれも sysfs の名前と同じ形式なので、zd1j: の device にそのまま書ける
        Assert.AreEqual("20-3.2", Zd1j.Parse($"zd1j:{UsbDevices.MacPort(0x14320000)}"));
    }

    [TestMethod]
    public void 端点の一覧は番号と種類と最大パケット長()
    {
        var line = UsbDevices.DescribePipes([(0x81, 2, 512), (0x02, 2, 512), (0x83, 3, 64)]);
        Assert.AreEqual("EP 0x81 bulk 512 バイト、EP 0x02 bulk 512 バイト、EP 0x83 interrupt 64 バイト", line);
    }

    /// <summary>時間切れの無い転送要求の偽物。応答を 1 つずつ返し、取り消されるまで待つ</summary>
    private sealed class FakeEndpoint
    {
        public readonly BlockingCollection<byte[]> Answers = [];
        public readonly CancellationTokenSource Cancelled = new();
        public int Reads;
        public int Size;

        public int Read(byte[] buffer)
        {
            Interlocked.Increment(ref Reads);
            Size = buffer.Length;
            try
            {
                var answer = Answers.Take(Cancelled.Token);
                answer.CopyTo(buffer, 0);
                return answer.Length;
            }
            catch (OperationCanceledException)
            {
                return 0;
            }
        }
    }

    [TestMethod]
    public void interrupt_の読み出しは時間切れでも取り消さず_遅れて届いた応答を次に渡す()
    {
        var endpoint = new FakeEndpoint();
        var cancels = 0;
        using var pump = new UsbReadPump("test", 64, endpoint.Read, () =>
        {
            cancels++;
            endpoint.Cancelled.Cancel();
        });
        var buffer = new byte[64];

        // 何も届かなければ、待った時間で 0 を返す。出している転送要求は取り消さない
        Assert.AreEqual(0, pump.Read(buffer, 10));
        Assert.AreEqual(0, cancels);

        // 時間切れのあとに届いた応答は、次の読み出しで受け取れる (捨てない)
        endpoint.Answers.Add([0xA5, 1, 2, 3], TestContext.CancellationToken);
        Assert.AreEqual(4, pump.Read(buffer, 1000));
        Assert.AreEqual((byte)0xA5, buffer[0]);

        // 1 回の転送が 1 つの応答。続けて届いても混ぜない
        endpoint.Answers.Add([1, 1], TestContext.CancellationToken);
        endpoint.Answers.Add([2, 2, 2], TestContext.CancellationToken);
        Assert.AreEqual(2, pump.Read(buffer, 1000));
        Assert.AreEqual(3, pump.Read(buffer, 1000));
        Assert.AreEqual((byte)2, buffer[0]);

        // 転送要求の大きさは渡した最大パケット長
        Assert.AreEqual(64, endpoint.Size);
    }

    [TestMethod]
    public void interrupt_の読み出しはバッファに入るぶんだけ渡す()
    {
        var endpoint = new FakeEndpoint();
        using var pump = new UsbReadPump("test", 64, endpoint.Read, endpoint.Cancelled.Cancel);
        endpoint.Answers.Add([1, 2, 3, 4, 5, 6, 7, 8], TestContext.CancellationToken);
        var small = new byte[4];
        Assert.AreEqual(4, pump.Read(small, 1000));
        Assert.AreSequenceEqual(new byte[] { 1, 2, 3, 4 }, small, SequenceOrder.InAnyOrder);
        // 残りは捨てる (Linux・Windows の 1 回の読み出しと同じ)
        Assert.AreEqual(0, pump.Read(small, 10));
    }

    [TestMethod]
    public void interrupt_の読み出しが失敗したら_届いていた応答を渡してから例外を送出する()
    {
        var answers = new Queue<Func<byte[], int>>();
        answers.Enqueue(buffer =>
        {
            buffer[0] = 7;
            return 1;
        });
        answers.Enqueue(_ => throw new UsbGoneException("usb 1-2 が抜かれました"));
        var stopped = new ManualResetEventSlim();
        using var pump = new UsbReadPump("test", 64, buffer =>
        {
            if (answers.TryDequeue(out var next)) return next(buffer);
            stopped.Wait(TestContext.CancellationToken);
            return 0;
        }, stopped.Set);
        var received = new byte[64];
        Assert.AreEqual(1, pump.Read(received, 1000));
        Assert.AreEqual((byte)7, received[0]);
        // 抜けたことは種類ごと伝わる (Zd1jBoard が開き直すかを決める)
        Assert.Throws<UsbGoneException>(() => pump.Read(received, 1000));
    }

    [TestMethod]
    public void 閉じると出している転送要求を取り消して_スレッドが戻る()
    {
        var endpoint = new FakeEndpoint();
        var pump = new UsbReadPump("test", 64, endpoint.Read, endpoint.Cancelled.Cancel);
        // 転送要求が出ているところまで待つ
        for (var i = 0; i < 200 && Volatile.Read(ref endpoint.Reads) == 0; i++) Thread.Sleep(5);
        pump.Dispose();
        Assert.IsTrue(endpoint.Cancelled.IsCancellationRequested);
        // 取り消して戻った転送要求のあとは、もう出さない
        var reads = Volatile.Read(ref endpoint.Reads);
        Thread.Sleep(50);
        Assert.AreEqual(reads, Volatile.Read(ref endpoint.Reads));
        Assert.Throws<ObjectDisposedException>(() => pump.Read(new byte[64], 10));
    }

    [TestMethod]
    public void interrupt_のバッファは上限を越えたら古いものから捨てる()
    {
        var endpoint = new FakeEndpoint();
        using var pump = new UsbReadPump("test", 64, endpoint.Read, endpoint.Cancelled.Cancel);
        for (var i = 0; i < UsbReadPump.Capacity + 3; i++) endpoint.Answers.Add([(byte)i], TestContext.CancellationToken);
        // 全部を読み終えて次の転送要求を出すまで待つ
        for (var i = 0; i < 400 && Volatile.Read(ref endpoint.Reads) <= UsbReadPump.Capacity + 3; i++) Thread.Sleep(5);
        var buffer = new byte[64];
        Assert.AreEqual(1, pump.Read(buffer, 1000));
        Assert.AreEqual((byte)3, buffer[0]);
    }

    [TestMethod]
    public void 取り消しても転送要求が戻らなければ_Stop_は_false_を返す()
    {
        var release = new ManualResetEventSlim();
        var reading = new ManualResetEventSlim();
        var pump = new UsbReadPump("test", 64, _ =>
        {
            reading.Set();
            release.Wait(TestContext.CancellationToken);
            return 0;
        }, () => { });
        // 転送要求が出てから止める (スレッドが読み出しに入る前に止めると、読まずに戻るので true になる)
        reading.Wait(TimeSpan.FromSeconds(5), TestContext.CancellationToken);
        // インターフェースを手放してよいかを、呼ぶ側 (IoKitDevice.Dispose) が決める
        Assert.IsFalse(pump.Stop());
        release.Set();
        Assert.IsTrue(pump.Stop());
    }

    public TestContext TestContext { get; set; }
}
