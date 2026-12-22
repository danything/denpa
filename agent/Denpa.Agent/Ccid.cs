using System.Buffers.Binary;
using System.Text;

namespace Denpa.Agent;

/*
 * USB の CCID カードリーダーを直接扱う。**pcscd も pcsc-lite も使わない。**
 *
 * 3 段に分けてある。
 *
 * - UsbFs.cs … /dev/bus/usb をバルク転送で読み書きする部分と、ディスクリプタの読み方
 * - Ccid.cs  … CCID の命令 (電源・パラメータ・XfrBlock) と、それを ICardLink にしたもの
 * - T1.cs    … ATR の読み方と、TPDU 単位のリーダーのための T=1 のブロックのやり取り
 *
 * 本番は Gemalto (Gemplus) PC Twin Reader (08e6:3437) に B-CAS。これは TPDU 単位で、
 * ATR からパラメータを自動では決めない (dwFeatures 0x00010230) ので、
 * T=1 の枠組みも SetParameters もこちらが持つ。
 */

/// <summary>CCID の応答 1 つ</summary>
/// <param name="Status">bmStatus。下 2bit がカードの状態、上 2bit が命令の結果</param>
/// <param name="Error">bError。失敗のときの理由、時間延長のときは倍率</param>
/// <param name="Chain">bChainParameter (DataBlock) など、10 バイト目</param>
public sealed record CcidReply(byte Type, byte Slot, byte Seq, byte Status, byte Error, byte Chain, byte[] Data)
{
    /// <summary>0 = 挿さっていて電源が入っている、1 = 挿さっているが電源が切れている、2 = 無い</summary>
    public int Icc => Status & 0x03;

    /// <summary>0 = 成功、1 = 失敗、2 = 時間延長 (まだ終わっていない)</summary>
    public int Command => Status >> 6;

    public bool Absent => Icc == 2;
    public bool Failed => Command == 1;
    public bool TimeExtension => Command == 2;
}

/// <summary>CCID のメッセージの組み立てと読み方 (CCID 1.1 の 6.1 / 6.2)。**機材に触らない**</summary>
public static class CcidMessage
{
    public const int Header = 10;

    public const byte SetParameters = 0x61;
    public const byte PowerOn = 0x62;
    public const byte PowerOff = 0x63;
    public const byte XfrBlock = 0x6F;

    // リーダーの応答の種類
    public const byte DataBlock = 0x80;
    public const byte SlotStatus = 0x81;
    public const byte Parameters = 0x82;

    /// <summary>
    /// 応答の種類が命令に合うか (CCID 1.1 の 6.1)。対応していない命令に、失敗の SlotStatus で応答するリーダーがあるので、それも受ける
    /// </summary>
    public static bool Answers(byte command, CcidReply reply) =>
        reply.Type == command switch
        {
            PowerOn or XfrBlock => DataBlock,
            SetParameters => Parameters,
            _ => SlotStatus,
        }
        || (reply.Type == SlotStatus && reply.Failed);

    // bError のうち、T=1 でブロックを送り直せば済むもの
    public const byte IccMute = 0xFE;
    public const byte ParityError = 0xFD;
    public const byte Overrun = 0xFC;

    /// <summary>スロットはいつも 0 (bMaxSlotIndex は読まず、スロット 0 だけを使う)</summary>
    public static byte[] Command(byte type, byte seq, ReadOnlySpan<byte> data, byte p1 = 0, byte p2 = 0, byte p3 = 0)
    {
        var message = new byte[Header + data.Length];
        message[0] = type;
        BinaryPrimitives.WriteInt32LittleEndian(message.AsSpan(1), data.Length);
        message[6] = seq;
        message[7] = p1;
        message[8] = p2;
        message[9] = p3;
        data.CopyTo(message.AsSpan(Header));
        return message;
    }

    /// <summary>ヘッダの dwLength が示すメッセージ全体の長さ</summary>
    public static int Length(ReadOnlySpan<byte> header) =>
        Header + (int)Math.Min(BinaryPrimitives.ReadUInt32LittleEndian(header[1..]), int.MaxValue - Header);

    public static CcidReply Parse(ReadOnlySpan<byte> message)
    {
        if (message.Length < Header || message.Length < Length(message))
        {
            throw new IOException("リーダーの応答が途中で切れています");
        }
        var data = message.Slice(Header, Length(message) - Header).ToArray();
        return new CcidReply(message[0], message[5], message[6], message[7], message[8], message[9], data);
    }

    /// <summary>bError を日本語に (CCID 1.1 の 6.2.6)</summary>
    public static string Describe(byte error) => error switch
    {
        IccMute => "カードが応答しません",
        ParityError => "パリティ誤り",
        Overrun => "受信バッファが溢れました",
        0xFB => "リーダーの故障",
        0xF8 => "ATR の TS が不正です",
        0xF7 => "ATR の TCK が不正です",
        0xF6 => "対応していないプロトコルです",
        0xF5 => "対応していない電圧のカードです",
        0xF4 => "手続きバイトが食い違いました",
        0xF3 => "プロトコルが無効にされています",
        0xF2 => "リーダーが自動処理の最中です",
        0xEF => "打ち切られました",
        0xE0 => "スロットが使用中です",
        0x00 => "リーダーが対応していない命令です",
        < 0x80 => $"命令の {error} バイト目をリーダーが受け付けません",
        _ => $"不明な誤り 0x{error:X2}",
    };
}

/// <summary>
/// CCID のリーダー 1 台 (のスロット 0) を <see cref="ICardLink"/> にしたもの。
///
/// <para>
/// **リーダーの単位で方式が分かれる。** TPDU 単位なら T=1 のブロックをこちらで組み
/// (<see cref="T1Protocol"/>)、APDU 単位なら APDU をそのまま XfrBlock に載せる。
/// 文字単位は断る。
/// </para>
///
/// <para>
/// 失敗はすべて <see cref="IOException"/> (Reset の前に Transmit を呼ぶ誤りだけは <see cref="InvalidOperationException"/>)。抜かれた・カードが抜けたあとは使えないので、
/// 呼んだ側が捨てて開き直す (<see cref="CardLinks.Find"/>。繋ぎ直しは B-CAS の側)。
/// </para>
/// </summary>
public sealed class CcidLink : ICardLink
{
    /// <summary>番号か種類の合わない応答を、例外にするまでに読み飛ばす数 (前のプロセスが残した応答など)</summary>
    private const int MaxStale = 8;

    /// <summary>
    /// 時間延長の応答 (カードがまだ処理している) を読み直し続ける上限 (ms)。延長を返し続けるリーダーで、カードのロックを持ったまま戻らなくならないように。
    /// B-CAS で 1 回の転送を待つのは 6.4 秒ほど (5 秒 + BWT) なので、十分に長い
    /// </summary>
    private const long TimeExtensionLimitMs = 30_000;

    /// <summary>
    /// 電源を切ってから入れるまで置く時間 (ms)。ISO/IEC 7816-3 は 10 ms 以上空けるよう求めている。
    /// 空けずに入れるとカードがリセットされず、ATR を返さないことがある
    /// </summary>
    private const int PowerOffPauseMs = 20;

    private readonly IBulkPipe _pipe;
    private byte _seq;
    private T1Protocol? _t1;
    private int _bwtMs = 1500;

    /// <summary>この接続でもうポートをリセットした (固まったリーダーの立て直しは 1 回だけ)</summary>
    private bool _portReset;

    /// <summary>電源を入れた (PowerOn を送った)。閉じるときに切る</summary>
    private bool _powered;

    public string Name { get; }
    public CcidInterface Interface { get; }

    /// <summary>最後に <see cref="Reset"/> で読んだ ATR</summary>
    public Atr? Atr { get; private set; }

    /// <summary>TPDU 単位のとき、S(IFS) で決まったこちらの受信バッファの大きさ</summary>
    public int? Ifsd => _t1?.Ifsd;

    public CcidLink(string name, IBulkPipe pipe, CcidInterface info)
    {
        Name = name;
        _pipe = pipe;
        Interface = info;
    }

    /// <summary>
    /// 電源を入れ直して ATR を返す。
    ///
    /// <para>
    /// **いったん切ってから入れる** (前のプロセスが入れたままにしていても、同じ所から始める)。
    /// 電圧を自分で選べないリーダーには 5V → 3V → 1.8V の順に試す (pcsc-lite の CCID ドライバと同じ順)。
    /// </para>
    ///
    /// <para>
    /// **SetParameters を送らないと、B-CAS とはやり取りできない。** B-CAS は specific mode で、
    /// ATR の直後から TA1 の速さ (Di 2) で通信するのに、PC Twin はそれを自動では読み取らない
    /// (dwFeatures に「ATR からパラメータを決める」0x02 が無い)。リーダーは既定の速さのまま
    /// 受信するので、最初のブロックから応答が無い。
    /// </para>
    /// </summary>
    public byte[] Reset()
    {
        if (!Interface.Tpdu && !Interface.Apdu)
        {
            throw new IOException($"{Name} は{Interface.Level}のリーダーのため、対応していません");
        }
        _t1 = null;
        Atr = null;
        byte[] raw;
        try
        {
            raw = PowerCycle();
        }
        catch (IOException error) when (!_portReset && error is not (CardAbsentException or CardMuteException or UsbGoneException))
        {
            // 電源の命令に応答が無いか、応答が壊れているなら、リーダーが固まっているとみなす。ポートをリセットして 1 回だけやり直す
            _portReset = true;
            Log.Write($"[{Name}] {error.Message}。USB のポートをリセットしてやり直します");
            _pipe.ResetPort();
            raw = PowerCycle();
        }

        var atr = Denpa.Agent.Atr.Parse(raw);
        if (Interface.Tpdu && !atr.T1) throw new IOException($"T=1 に対応していないカードです (ATR {Convert.ToHexString(raw)})");
        if (atr.T1 && (Interface.Features & CcidInterface.AutoParameters) == 0) SetT1Parameters(atr);

        // BWT = 2^BWI × 960 × 372 / f (Fd = 372 で数える)。USB の待ちはこれより長く取る
        var clock = Interface.ClockKhz > 0 ? Interface.ClockKhz : 4000;
        _bwtMs = (int)((1L << atr.Bwi) * 960 * 372 / clock) + 1;
        Atr = atr;

        if (Interface.Tpdu)
        {
            _t1 = new T1Protocol(atr, Exchange);
            // 1 ブロック = NAD PCB LEN + INF + LRC。CCID のヘッダ 10 バイトと一緒に 1 メッセージに収まる長さまで
            var ifsd = Math.Min(Interface.MaxIfsd > 0 ? Interface.MaxIfsd : 254, Interface.MaxMessage - CcidMessage.Header - 4);
            _t1.NegotiateIfsd(ifsd);
        }
        return raw;
    }

    public byte[] Transmit(ReadOnlySpan<byte> apdu)
    {
        if (Atr is null) throw new InvalidOperationException($"{Name} はまだ Reset していません");
        return _t1 is not null ? _t1.Transmit(apdu) : TransmitApdu(apdu);
    }

    /// <summary>電源を切ってから入れ直し、ATR を返す。どの電圧でも ATR が来なければ、電圧ごとの理由を並べた <see cref="CardMuteException"/></summary>
    private byte[] PowerCycle()
    {
        PowerDown();
        var why = new List<string>();
        foreach (var select in PowerSelects())
        {
            // 応答が無いまま失敗しても、閉じるときに切るように先に立てる
            _powered = true;
            var reply = Call(CcidMessage.PowerOn, [], select);
            if (reply.Absent) throw new CardAbsentException($"{Name} にカードが挿さっていません");
            if (!reply.Failed && reply.Data.Length > 0) return reply.Data;
            why.Add($"{Volts(select)}: {(reply.Failed ? CcidMessage.Describe(reply.Error) : "ATR が空です")}");
            PowerDown();
        }
        throw new CardMuteException($"{Name} のカードに電源を入れても ATR が来ません ({string.Join("、", why)})");
    }

    /// <summary>電源を切り、次に入れられるまで待つ</summary>
    private void PowerDown()
    {
        Call(CcidMessage.PowerOff, []);
        _powered = false;
        Thread.Sleep(PowerOffPauseMs);
    }

    /// <summary>リーダーは応答しているが、カードが ATR を返さない。ポートをリセットしても変わらないので、固まったリーダーと分ける</summary>
    private sealed class CardMuteException(string message) : IOException(message);

    private static string Volts(byte select) => select switch
    {
        1 => "5V",
        2 => "3V",
        3 => "1.8V",
        _ => "電圧は自動",
    };

    /// <summary>bPowerSelect の試す順。0 = 自動、1 = 5V、2 = 3V、3 = 1.8V</summary>
    private IEnumerable<byte> PowerSelects()
    {
        if ((Interface.Features & CcidInterface.AutoVoltage) != 0 || (Interface.Voltages & 0x07) == 0)
        {
            yield return 0;
            yield break;
        }
        for (var bit = 0; bit < 3; bit++)
        {
            if ((Interface.Voltages & (1 << bit)) != 0) yield return (byte)(bit + 1);
        }
    }

    /// <summary>
    /// T=1 のパラメータをリーダーに設定する (abProtocolDataStructure の 7 バイト)。
    ///
    /// <para>
    /// 速さ (Fi/Di) は **specific mode なら TA1 そのもの**。negotiable mode のカードは PPS を
    /// しない限り既定の速さ (0x11) のままなので、リーダーが PPS を自動でする (0x80) ときだけ TA1 を渡す
    /// </para>
    /// </summary>
    private void SetT1Parameters(Atr atr)
    {
        var fiDi = atr.Specific || (Interface.Features & CcidInterface.AutoPps) != 0 ? atr.FiDi : (byte)0x11;
        byte[] data =
        [
            fiDi,
            (byte)(0x10 | (atr.Crc ? 1 : 0) | (atr.Inverse ? 2 : 0)),
            atr.GuardN,
            (byte)((atr.Bwi << 4) | atr.Cwi),
            0x00,
            (byte)atr.Ifsc,
            0x00,
        ];
        var reply = Call(CcidMessage.SetParameters, data, 1);
        Check(reply, "T=1 のパラメータを設定できません");
    }

    /// <summary>
    /// T=1 のブロックを 1 つ送って 1 つ受ける (<see cref="T1Protocol"/> の下の層)。
    /// カードの応答が無い・化けたときは null (T=1 の側で送り直す)
    /// </summary>
    private byte[]? Exchange(byte[] block, byte wtx)
    {
        var reply = Call(CcidMessage.XfrBlock, block, wtx, timeoutMs: 5000 + _bwtMs * Math.Max(1, (int)wtx));
        if (reply.Absent) throw new IOException($"{Name} のカードが抜かれました");
        if (reply.Failed)
        {
            if (reply.Error is CcidMessage.IccMute or CcidMessage.ParityError or CcidMessage.Overrun) return null;
            throw new IOException($"{Name}: {CcidMessage.Describe(reply.Error)}");
        }
        return reply.Data;
    }

    /// <summary>
    /// APDU 単位のリーダー。**1 メッセージに収まらなければ wLevelParameter で連結する**
    /// (extended APDU 単位。送るとき 1 = 始め、3 = 続き、2 = 終わり、受けるとき 0x10 で続きを要求する)
    /// </summary>
    private byte[] TransmitApdu(ReadOnlySpan<byte> apdu)
    {
        var room = Interface.MaxMessage - CcidMessage.Header;
        CcidReply reply;
        if (apdu.Length <= room)
        {
            reply = Xfr(apdu, 0);
        }
        else
        {
            var offset = 0;
            for (; ; )
            {
                var length = Math.Min(room, apdu.Length - offset);
                var level = offset == 0 ? 1 : offset + length == apdu.Length ? 2 : 3;
                reply = Xfr(apdu.Slice(offset, length), level);
                offset += length;
                if (offset == apdu.Length) break;
            }
        }

        var response = new List<byte>(reply.Data);
        while (reply.Chain is 1 or 3)
        {
            reply = Xfr([], 0x10);
            response.AddRange(reply.Data);
        }
        return [.. response];
    }

    private CcidReply Xfr(ReadOnlySpan<byte> data, int level)
    {
        var reply = Call(CcidMessage.XfrBlock, data, 0, (byte)level, (byte)(level >> 8), 5000 + _bwtMs);
        if (reply.Absent) throw new IOException($"{Name} のカードが抜かれました");
        Check(reply, "カードとやり取りできません");
        return reply;
    }

    private void Check(CcidReply reply, string what)
    {
        if (reply.Failed) throw new IOException($"{Name}: {what} ({CcidMessage.Describe(reply.Error)})");
    }

    /// <summary>
    /// 命令を 1 つ送って、**番号と種類の合う**応答を返す。
    ///
    /// <para>
    /// 番号か種類の違う応答は読み飛ばす (前のプロセスが途中で終わって残した応答など。番号はどのプロセスも 0 から数えるので、番号だけでは見分けられない)。
    /// 時間延長 (カードがまだ処理している) は来るたびに読み直す。
    /// </para>
    /// </summary>
    private CcidReply Call(byte type, ReadOnlySpan<byte> data, byte p1 = 0, byte p2 = 0, byte p3 = 0, int timeoutMs = 5000)
    {
        var seq = _seq++;
        _pipe.Write(CcidMessage.Command(type, seq, data, p1, p2, p3));
        var sent = Environment.TickCount64;
        for (var stale = 0; ;)
        {
            var reply = CcidMessage.Parse(ReadMessage(timeoutMs));
            if (reply.Seq != seq || !CcidMessage.Answers(type, reply))
            {
                if (++stale > MaxStale) throw new IOException($"{Name} の応答が命令と合いません");
                continue;
            }
            if (reply.TimeExtension)
            {
                if (Environment.TickCount64 - sent > TimeExtensionLimitMs) throw new IOException($"{Name} が {TimeExtensionLimitMs / 1000} 秒たっても時間延長を返し続けるので打ち切りました");
                continue;
            }
            return reply;
        }
    }

    /// <summary>
    /// CCID のメッセージを 1 つ読む。
    ///
    /// <para>
    /// **長さぴったりで要求する。** メッセージがパケットの大きさの倍数で終わるとき、
    /// ZLP を送らないリーダーがあり、大きめのバッファで待つと時間切れまで返らない。
    /// 先に 1 パケット読んでヘッダの dwLength を読み、残りをパケットの倍数に切り上げて要求する。
    /// 前のメッセージのあとの ZLP (0 バイト) は読み飛ばす。
    /// </para>
    /// </summary>
    private byte[] ReadMessage(int timeoutMs)
    {
        var packet = Interface.MaxPacketIn;
        var buffer = new byte[(CcidMessage.Header + packet - 1) / packet * packet];
        var total = 0;
        for (var empty = 0; total < CcidMessage.Header;)
        {
            var got = _pipe.Read(buffer.AsSpan(total), timeoutMs);
            if (got == 0)
            {
                if (total > 0 || ++empty > 4) throw new IOException($"{Name} から空の応答が続きます");
                continue;
            }
            total += got;
            // 短いパケットはメッセージの終わり。ヘッダも揃わないうちに終わるのは壊れている
            if (total < CcidMessage.Header && got % packet != 0)
            {
                throw new IOException($"{Name} の応答が短すぎます ({total} バイト)");
            }
        }

        var length = CcidMessage.Length(buffer);
        if (length > Math.Max(Interface.MaxMessage, 271) + packet)
        {
            throw new IOException($"{Name} の応答の長さがおかしいです ({length} バイト)");
        }
        if (total < length)
        {
            var rounded = (length - total + packet - 1) / packet * packet;
            Array.Resize(ref buffer, total + rounded);
            while (total < length)
            {
                var got = _pipe.Read(buffer.AsSpan(total), timeoutMs);
                if (got == 0) throw new IOException($"{Name} の応答が途中で切れています");
                total += got;
            }
        }
        return buffer[..length];
    }

    public void Dispose()
    {
        try
        {
            // ATR を読めずに失敗したときも、電源を入れたなら切っておく
            if (_powered) Call(CcidMessage.PowerOff, [], timeoutMs: 1000);
        }
        catch (IOException)
        {
            // 抜かれたあとなら切るものも無い
        }
        _pipe.Dispose();
    }
}

/// <summary>USB の CCID リーダーを探す</summary>
public static class Ccid
{
    /// <summary>CCID のインターフェースの bInterfaceClass</summary>
    public const int InterfaceClass = 0x0B;

    /// <summary>
    /// 挿さっている CCID のインターフェース (bInterfaceClass 0x0b) を並べる。**開かない。**
    /// 並べるだけなので、ほかのソフトが使っていても並ぶ (開くときに断られる)。
    /// カードリーダーを自前の CCID で開かない OS (Windows・macOS は PC/SC。<see cref="IUsbHost.Readers"/>) は null
    /// </summary>
    public static IReadOnlyList<CardLinkCandidate>? Find() => Find(UsbHost.Current);

    internal static List<CardLinkCandidate>? Find(IUsbHost host)
    {
        if (host.Readers() is not { } readers) return null;
        // 並びは sysfs のインターフェースの名前 (4-11:1.0 → 機材 4-11、構成 1、インターフェース 0) の順
        var interfaces = readers
            .SelectMany(device => device.Interfaces.Where(entry => entry.Class == InterfaceClass).Select(entry => (Device: device, entry.Config, entry.Number)))
            .OrderBy(item => $"{item.Device.Port}:{item.Config}.{item.Number}", StringComparer.Ordinal);
        var found = new List<CardLinkCandidate>();
        foreach (var (device, config, number) in interfaces)
        {
            var label = Label(device.Manufacturer, device.ProductName, device.Vendor, device.Product);
            var where = number == 0 ? device.Port : $"{device.Port}:{config}.{number}";
            var display = $"{label} (usb {where})";
            found.Add(new CardLinkCandidate(display, () =>
            {
                var pipe = host.OpenCcid(device.Port, device.Vendor, device.Product, config, number);
                return new CcidLink(display, pipe, pipe.Interface);
            }));
        }
        return found;
    }

    /// <summary>画面に出す名前。製品名に作り手の名前が入っていなければ前に付ける</summary>
    internal static string Label(string? manufacturer, string? product, int vendor, int productId)
    {
        if (string.IsNullOrEmpty(product)) return $"CCID {vendor:x4}:{productId:x4}";
        if (string.IsNullOrEmpty(manufacturer) || product.StartsWith(manufacturer, StringComparison.OrdinalIgnoreCase)) return product;
        return $"{manufacturer} {product}";
    }

    /// <summary>
    /// 診断用 (<c>denpa-agent --card</c>)。見つかったリーダーを並べ、最初の 1 台のカードに
    /// 電源を入れて ATR とリーダーの種類を書く。**実機で最初に当てるのはここ。**
    /// 自前の CCID で開かない OS (<see cref="Find()"/> が null) は null
    /// </summary>
    public static string? Describe()
    {
        if (Find() is not { } found) return null;
        if (found.Count == 0)
        {
            return $"CCID のカードリーダーが見つかりません ({(UsbHost.Brokered ? "アプリから受け取った機材" : UsbSysfs.Devices)} に bInterfaceClass 0b のインターフェースがありません)";
        }
        var text = new StringBuilder();
        foreach (var candidate in found) text.AppendLine(candidate.Name);

        try
        {
            using var link = (CcidLink)found[0].Open();
            var info = link.Interface;
            text.AppendLine($"{link.Name}: {info.Level}, dwFeatures 0x{info.Features:x8}, "
                + $"メッセージ {info.MaxMessage} バイトまで, 電圧 0x{info.Voltages:x2}, "
                + $"bulk in 0x{info.BulkIn:x2} / out 0x{info.BulkOut:x2}");
            link.Reset();
            text.AppendLine($"ATR {link.Atr}");
            if (link.Ifsd is { } ifsd) text.AppendLine($"T=1 IFSD {ifsd}");
        }
        catch (IOException error)
        {
            text.AppendLine(error.Message);
        }
        return text.ToString().TrimEnd();
    }
}
