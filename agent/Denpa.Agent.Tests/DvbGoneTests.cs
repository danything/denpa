using System.Runtime.InteropServices;

namespace Denpa.Agent.Tests;

/*
 * USB の DVB の機材が抜かれたときの失敗 (Tuning.cs)。ioctl が ENODEV を返したら、ほかの失敗と見分ける。
 * 見分けたあとに閉じて開き直すところは TunerPoolTests.cs
 */
[TestClass]
public class DvbGoneTests
{
    private const int Enodev = 19;
    private const int Einval = 22;

    [TestMethod]
    public void ioctl_の_ENODEV_は_抜かれた失敗にし_ほかは普通の失敗にする()
    {
        Marshal.SetLastPInvokeError(Enodev);
        Assert.IsInstanceOfType<UsbGoneException>(Sys.Failed("選局"));

        Marshal.SetLastPInvokeError(Einval);
        Assert.IsNotInstanceOfType<UsbGoneException>(Sys.Failed("選局"));
    }

    [TestMethod]
    public void LNB_の電源を出すときの_ENODEV_も_抜かれた失敗にする()
    {
        Assert.ThrowsExactly<UsbGoneException>(() => DvbTuner.PowerLnb("A", 1, _ => Enodev));
        Assert.ThrowsExactly<IOException>(() => DvbTuner.PowerLnb("A", 1, _ => Einval));
    }
}
