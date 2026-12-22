namespace Denpa.Agent.Tests;

/*
 * 偽の IT930x (It930x*Tests.cs が使う)。振る舞いは ITE の SDK (api/brCmd.c・api/IT9300.c) から決めた。
 * EP 0x02 に来たフレームの長さ・チェックサム・シーケンス番号を検査し、合わなければテストを失敗にする (InvalidOperationException)。
 */

/// <summary>
/// 偽の IT930x。レジスタを辞書で持ち、受けたコマンドを 1 行ずつ <see cref="Log"/> に控える
/// (<c>R 1222 3</c>・<c>W 4976=00</c>・<c>QUERYINFO</c>・<c>SCATTER 48</c>・<c>BOOT</c>・<c>REBOOT</c>)
/// </summary>
internal sealed class FakeIt930x : IUsbDevice
{
    /// <summary>BOOT のあとに QUERYINFO が返すバージョン (この値は偽物で決めたもの。実機の値は確かめていない)</summary>
    public const uint BootVersion = 0x01040000;

    private readonly Queue<byte[]> _replies = new();
    private readonly Queue<byte[]> _late = new();
    private byte _expected;

    public string Name => "fake-it930x";

    public Dictionary<uint, byte> Registers { get; } = [];

    public List<string> Log { get; } = [];

    /// <summary>控えに 1 行足す (EP 0x84 の読み出しのスレッドからも呼ばれる)</summary>
    public void Note(string line)
    {
        lock (Log) Log.Add(line);
        OnNote?.Invoke(line);
    }

    /// <summary>控えに 1 行足すたびに呼ぶ (テストが割り込みの機会を作る)</summary>
    public Action<string>? OnNote { get; set; }

    /// <summary>挿し直した機材として、シーケンス番号の期待を 0 に戻す (同じ偽物を開き直すテスト)</summary>
    public void ResetSequence() => _expected = 0;

    /// <summary>
    /// GENERIC_WRITE・GENERIC_READ を渡す先 (バスごと。アドレスは 7 ビットに戻して渡す)。無いバスに来たらテストを失敗にする。
    /// 控えには <c>I2C W 3 65 0010</c>・<c>I2C R 3 65 1</c> の形で残す
    /// </summary>
    public Dictionary<byte, ICxdBus> I2c { get; } = [];

    // カードのアドレス (SDK の brRegister.h・brVariable.h)
    public const uint UartRxLength = 0x496B;
    public const uint UartRealSend = 0x4965;
    public const uint CardResetOutput = 0xD8E3;
    public const uint CardDetectInput = 0xD8C6;

    /// <summary>GPIOH14 のリセットを解除したときに偽のカードが返す ATR。null ならカードは応答しない</summary>
    public byte[]? CardAtr { get; set; }

    /// <summary>まとめて送られたブロックに、偽のカードが返すバイト (null なら何も返さない)</summary>
    public Func<byte[], byte[]?>? CardResponder { get; set; }

    /// <summary>カードから受けて、まだ UART_READ で読まれていないバイト</summary>
    public Queue<byte> UartRx { get; } = new();

    /// <summary>カードに渡したブロック (OVA_UART_REALSEND のあとの UART_WRITE までをまとめたもの)。S(IFS) の要求は <see cref="UartIfs"/> に分ける</summary>
    public List<byte[]> UartBlocks { get; } = [];

    /// <summary>カードに渡した S(IFS) の要求の値 (こちらが受けられる情報欄の長さ)</summary>
    public List<byte> UartIfs { get; } = [];

    /// <summary>偽のカードが S(IFS) の要求に、同じ値の S(IFS) の応答を返すか。false なら何も返さない</summary>
    public bool CardAnswersIfs { get; set; } = true;

    /// <summary>
    /// カードの応答が届く速さ。0 ならすぐに全部届く。1 以上なら、受けた数 (OVA_UART_RX_LENGTH) を読むたびにこのバイト数ずつ届き、
    /// 届き終わる前の UART_READ はテストを失敗にする (実機では、届いている途中に読むとバイトが落ちた)
    /// </summary>
    public int UartArrival { get; set; }

    /// <summary>カードが送って、まだブリッジに届いていないバイト</summary>
    private readonly Queue<byte> _uartArriving = new();

    private readonly List<byte> _uartPending = [];

    /// <summary>SCATTER_WRITE で受けたファームウェアのバイト</summary>
    public List<byte> Loaded { get; } = [];

    /// <summary>動いているファームウェアのバージョン (0 なら動いていない)</summary>
    public uint Running { get; set; }

    /// <summary>BOOT しても起動しない</summary>
    public bool BootFails { get; set; }

    /// <summary>
    /// 電源が落ちて戻った (<see cref="PowerLoss"/>)。次の BOOT まで、ファームウェアが要るコマンド (次の段の I2C と UART) に状態 0xFF を返す。
    /// **この振る舞いは偽物で決めたもの** (ファームウェアの無いブリッジが何を返すかは確かめていない。#3522 の記録の状態 0xFF に合わせた)。
    /// レジスタの読み書き (0x0000・0x0001) と QUERYINFO は応答し続ける形にしている (ファームウェアを読み込む前にも使うコマンドのため。これも確かめていない)
    /// </summary>
    private volatile bool _powerLost;

    /// <summary>
    /// OS のスリープからの復帰で、ブリッジと受信機の電源が落ちて戻った形にする。ファームウェアは止まり (QUERYINFO は 0)、レジスタと読み込んだファームウェアは消え、
    /// まだ読まれていない応答も消える。USB のハンドルはそのまま使える
    /// </summary>
    public void PowerLoss()
    {
        Running = 0;
        Registers.Clear();
        Loaded.Clear();
        _replies.Clear();
        _late.Clear();
        _powerLost = true;
    }

    /// <summary>次の BOOT まで、ファームウェアが要るコマンドに状態 0xFF を返すか (<see cref="PowerLoss"/>)</summary>
    private bool NoFirmware(ushort command) => _powerLost && command is 0x002A or 0x002B or 0x0033 or 0x0034 or 0x0035 or 0x0037;

    /// <summary>REBOOT してもファームウェアが動いたまま</summary>
    public bool RebootKeepsRunning { get; init; }

    /// <summary>REBOOT で USB がつなぎ直される (そのあとの読み書きは <see cref="UsbGoneException"/>)</summary>
    public bool RebootGone { get; init; }

    /// <summary>REBOOT で外れている間の読み書きを、抜けではないふつうの失敗 (EPROTO) にする (PX-Q3PE4 の実機で見た形)。<see cref="RebootGone"/> と組で使う</summary>
    public bool GoneAsProtocolError { get; init; }

    /// <summary>REBOOT のあと、このコマンドの数だけ応答しない</summary>
    public int SilentAfterReboot { get; init; }

    /// <summary>この数のコマンドに応答しない。<see cref="KeepLate"/> なら、その応答は次の読み出しで遅れて届く</summary>
    public int Silent { get; set; }

    public bool KeepLate { get; set; }

    /// <summary>次の応答のチェックサムを壊す</summary>
    public bool CorruptNext { get; set; }

    /// <summary>次の応答の状態のバイト</summary>
    public byte StatusNext { get; set; }

    /// <summary>
    /// 次の段の I2C (0x002A・0x002B) が返す状態 (引数はバスと 7 ビットのアドレス)。0 でなければ、チップに渡さず、データの無い応答を返す
    /// (実機の PX-MLT5U のサンプルが返した状態は 0x17)
    /// </summary>
    public Func<byte, byte, byte>? I2cStatus { get; set; }

    /// <summary>I2C が失敗する状態なら、その応答を返して true</summary>
    private bool I2cFails(byte sequence, byte bus, byte address)
    {
        if (I2cStatus?.Invoke(bus, address) is not { } status || status == 0) return false;
        StatusNext = status;
        Reply(sequence, []);
        return true;
    }

    private bool _gone;

    /// <summary>遅れて届く応答を置く (次の読み出しで返る)</summary>
    public void Late(byte[] reply) => _late.Enqueue(reply);

    public int ControlIn(byte requestType, byte request, ushort value, ushort index, Span<byte> data, int timeoutMs) =>
        throw new NotSupportedException();

    public void ControlOut(byte requestType, byte request, ushort value, ushort index, ReadOnlySpan<byte> data, int timeoutMs) =>
        throw new NotSupportedException();

    /// <summary>EP 0x84 の読み出しが返すバイト列 (1 つが 1 回の読み出し)。尽きたら時間切れ (0) を返す</summary>
    public Queue<byte[]> Ts { get; } = new();

    /// <summary>
    /// <see cref="Ts"/> が尽きているときに、EP 0x84 の読み出しが返すバイト列を作る (流れ続ける TS の代わり。読むスレッドから呼ぶ)。null を返したら時間切れ
    /// </summary>
    public Func<byte[]?>? TsSource
    {
        get => _tsSource;
        set => _tsSource = value;
    }

    private volatile Func<byte[]?>? _tsSource;

    /// <summary>EP 0x84 の転送要求を出せない (OpenInStream が IOException を送出する)</summary>
    public bool TsOpenFails { get; set; }

    public IUsbInStream OpenInStream(byte endpoint, int transferSize, int depth)
    {
        if (endpoint != 0x84) throw new InvalidOperationException($"EP 0x{endpoint:X2} の転送要求を出した");
        if (TsOpenFails) throw new IOException("fake-it930x の EP 0x84 の転送要求を出せません");
        Note($"TS {transferSize} {depth}");
        _tsOpen++;
        return new FakeTsIn(this);
    }

    /// <summary>EP 0x84 の出したままの転送要求。閉じたら <see cref="Log"/> に控える</summary>
    private sealed class FakeTsIn(FakeIt930x owner) : IUsbInStream
    {
        public int Read(Span<byte> buffer, int timeoutMs)
        {
            if (!owner.Ts.TryDequeue(out var chunk))
            {
                chunk = owner.TsSource?.Invoke();
                // 流れ続ける TS でも、ほかのスレッドが動けるように待つ
                Thread.Sleep(1);
                if (chunk is null) return 0;
            }
            chunk.CopyTo(buffer);
            return chunk.Length;
        }

        public void Dispose()
        {
            owner._tsOpen--;
            owner.Note("TS 閉じる");
        }
    }

    public void BulkWrite(byte endpoint, ReadOnlySpan<byte> data, int timeoutMs)
    {
        ObjectDisposedException.ThrowIf(Disposed && DisposedThrows, this);
        if (_gone) throw GoneAsProtocolError ? new IOException("fake-it930x: Protocol error") : new UsbGoneException("fake-it930x が抜かれました");
        if (endpoint != 0x02) throw new InvalidOperationException($"EP 0x{endpoint:X2} に送った");
        if (data.Length > 63) throw new InvalidOperationException($"フレームが 63 バイトを超えた ({data.Length})");
        if (data[0] != data.Length - 1) throw new InvalidOperationException($"長さのバイトが違う ({data[0]}、フレーム {data.Length} バイト)");
        var checksum = (ushort)((data[^2] << 8) | data[^1]);
        if (Sum(data[1..^2]) != checksum) throw new InvalidOperationException("チェックサムが違う");
        if (data[3] != _expected) throw new InvalidOperationException($"シーケンス番号が違う ({data[3]}、期待は {_expected})");
        _expected++;
        var command = (ushort)((data[1] << 8) | data[2]);
        var payload = data[4..^2];
        var sequence = data[3];
        if (NoFirmware(command))
        {
            // データを付けずに状態 0xFF を返す (偽物で決めた形。PowerLoss)
            Note($"0xFF 0x{command:X4}");
            StatusNext = 0xFF;
            Reply(sequence, []);
            return;
        }
        switch (command)
        {
            case 0x0000:
            {
                var (length, address) = Header(payload);
                Note($"R {address:X4} {length}");
                var values = new byte[length];
                for (var i = 0; i < length; i++) values[i] = Registers.GetValueOrDefault(address + (uint)i);
                // 受けたバイトの数 (OVA_UART_RX_LENGTH) は、偽のカードの受けの列から
                if (address == UartRxLength && length == 1)
                {
                    for (var i = 0; i < UartArrival && _uartArriving.Count > 0; i++) UartRx.Enqueue(_uartArriving.Dequeue());
                    values[0] = (byte)Math.Min(255, UartRx.Count);
                }
                Reply(sequence, values);
                break;
            }
            case 0x0001:
            {
                var (length, address) = Header(payload);
                var values = payload[6..];
                if (values.Length != length) throw new InvalidOperationException($"書く長さが違う ({length}、中身 {values.Length} バイト)");
                Note($"W {address:X4}={Convert.ToHexString(values)}");
                var resetBefore = Registers.GetValueOrDefault(CardResetOutput);
                for (var i = 0; i < values.Length; i++) Registers[address + (uint)i] = values[i];
                // 0xDA1D の bit0 を 1 にすると、EP 0x84 から捨てる分が出る (IT930x の仕様書 6.4)
                if (address == 0xDA1D && (values[0] & 1) != 0) _purgeLeft = PurgeBytes;
                // GPIOH14 を 0 から 1 に戻すとリセットが解除され、カードがあれば ATR を返す (IT9300_bcasResetCard)
                if (address == CardResetOutput && resetBefore == 0 && values[0] == 1 && CardAtr is { } atr && Registers.GetValueOrDefault(CardDetectInput) == 0)
                {
                    UartRx.Clear();
                    foreach (var b in atr) UartRx.Enqueue(b);
                }
                Reply(sequence, []);
                break;
            }
            case 0x0037:
                Note($"UART MODE {payload[0]}");
                Reply(sequence, []);
                break;
            case 0x0035:
                Note($"UART BAUD {payload[0]}");
                Reply(sequence, []);
                break;
            case 0x0034:
            {
                if (payload[0] != payload.Length - 1) throw new InvalidOperationException($"UART_WRITE の長さが違う ({payload[0]}、中身 {payload.Length - 1} バイト)");
                if (payload[0] is 0 or > 48) throw new InvalidOperationException($"UART_WRITE が 1〜48 バイトでない ({payload[0]})");
                Note($"UART W {payload[0]}");
                _uartPending.AddRange(payload[1..].ToArray());
                // 最後の区切りの前に OVA_UART_REALSEND に 1 が書いてあれば、溜めたぶんをまとめてカードに渡す (偽物で決めた振る舞い)
                if (Registers.GetValueOrDefault(UartRealSend) == 1)
                {
                    Registers[UartRealSend] = 0;
                    var block = _uartPending.ToArray();
                    _uartPending.Clear();
                    byte[]? answer;
                    if (block is [_, 0xC1, 1, var ifs, _])
                    {
                        // S(IFS) の要求には、同じ値の S(IFS) の応答 (PCB 0xE1) を返す
                        UartIfs.Add(ifs);
                        answer = CardAnswersIfs ? T1Protocol.Block(0xE1, [ifs]) : null;
                    }
                    else
                    {
                        UartBlocks.Add(block);
                        answer = CardResponder?.Invoke(block);
                    }
                    foreach (var b in answer ?? []) (UartArrival > 0 ? _uartArriving : UartRx).Enqueue(b);
                }
                Reply(sequence, []);
                break;
            }
            case 0x0033:
            {
                if (payload.Length != 1) throw new InvalidOperationException($"UART_READ の中身が 1 バイトでない ({payload.Length})");
                var length = payload[0];
                if (length is 0 or > 32) throw new InvalidOperationException($"UART_READ が 1〜32 バイトでない ({length})");
                if (_uartArriving.Count > 0) throw new InvalidOperationException($"カードの応答が届き終わる前に UART_READ で読んだ (残り {_uartArriving.Count} バイト)");
                if (length > UartRx.Count) throw new InvalidOperationException($"受けた数 ({UartRx.Count}) より多く読んだ ({length})");
                Note($"UART R {length}");
                var bytes = new byte[length];
                for (var i = 0; i < length; i++) bytes[i] = UartRx.Dequeue();
                Reply(sequence, bytes);
                break;
            }
            case 0x0022:
                if (payload is not [1]) throw new InvalidOperationException("QUERYINFO の中身が 1 でない");
                Note("QUERYINFO");
                Reply(sequence, [(byte)(Running >> 24), (byte)(Running >> 16), (byte)(Running >> 8), (byte)Running]);
                break;
            case 0x0023 when Running != 0:
                // 動いている間の 0x0023 は REBOOT (SDK は応答を読まない)
                Note("REBOOT");
                if (!RebootKeepsRunning) Running = 0;
                Loaded.Clear();
                if (RebootGone) _gone = true;
                Silent += SilentAfterReboot;
                break;
            case 0x0023:
                Note("BOOT");
                Running = BootFails ? 0 : BootVersion;
                if (Running != 0) _powerLost = false;
                Reply(sequence, []);
                break;
            case 0x0029:
                Note($"SCATTER {payload.Length}");
                Loaded.AddRange(payload.ToArray());
                Reply(sequence, []);
                break;
            case 0x002B:
            {
                var (length, bus, address) = (payload[0], payload[1], payload[2]);
                var bytes = payload[3..].ToArray();
                if (bytes.Length != length) throw new InvalidOperationException($"I2C の書く長さが違う ({length}、中身 {bytes.Length} バイト)");
                if ((address & 1) != 0) throw new InvalidOperationException($"I2C のアドレスが 8 ビットの書き込みの形でない (0x{address:X2})");
                Note($"I2C W {bus} {address >> 1:X2} {Convert.ToHexString(bytes)}");
                if (I2cFails(sequence, bus, (byte)(address >> 1))) break;
                if (!I2c.TryGetValue(bus, out var target)) throw new InvalidOperationException($"I2C のバス {bus} に何もつながっていない");
                target.Write((byte)(address >> 1), bytes);
                Reply(sequence, []);
                break;
            }
            case 0x002A:
            {
                if (payload.Length != 3) throw new InvalidOperationException($"GENERIC_READ の中身が 3 バイトでない ({payload.Length})");
                var (length, bus, address) = (payload[0], payload[1], payload[2]);
                Note($"I2C R {bus} {address >> 1:X2} {length}");
                if (I2cFails(sequence, bus, (byte)(address >> 1))) break;
                if (!I2c.TryGetValue(bus, out var target)) throw new InvalidOperationException($"I2C のバス {bus} に何もつながっていない");
                var bytes = new byte[length];
                target.Read((byte)(address >> 1), bytes);
                Reply(sequence, bytes);
                break;
            }
            default:
                throw new InvalidOperationException($"知らないコマンド 0x{command:X4}");
        }
    }

    /// <summary>レジスタの読み書きの、長さとアドレス。アドレスの長さは 0xFF までなら 1、それより上は 2 (SDK)</summary>
    private static (int Length, uint Address) Header(ReadOnlySpan<byte> payload)
    {
        var address = (uint)((payload[2] << 24) | (payload[3] << 16) | (payload[4] << 8) | payload[5]);
        var expected = address > 0xFF ? 2 : 1;
        if (payload[1] != expected) throw new InvalidOperationException($"アドレスの長さが違う ({payload[1]}、期待は {expected})");
        return (payload[0], address);
    }

    private void Reply(byte sequence, ReadOnlySpan<byte> data)
    {
        var reply = new byte[5 + data.Length];
        reply[0] = (byte)(reply.Length - 1);
        reply[1] = sequence;
        reply[2] = StatusNext;
        StatusNext = 0;
        data.CopyTo(reply.AsSpan(3));
        var checksum = Sum(reply.AsSpan(1, reply.Length - 3));
        if (CorruptNext) checksum ^= 0x0001;
        CorruptNext = false;
        reply[^2] = (byte)(checksum >> 8);
        reply[^1] = (byte)checksum;
        _replies.Enqueue(reply);
    }

    /// <summary>SDK の式 (BrCmd_addChecksum) を、本体とは別に書いたもの</summary>
    internal static ushort Sum(ReadOnlySpan<byte> body)
    {
        var sum = 0;
        for (var i = 0; i < body.Length; i++) sum += i % 2 == 0 ? body[i] << 8 : body[i];
        return (ushort)~sum;
    }

    /// <summary>
    /// <c>0xDA1D</c> の bit0 を 1 にしたあと、EP 0x84 の同期の読み出し (受信の始めにバッファを捨てる読み出し) が返すバイトの数 (IT930x の仕様書 6.4 は 512 が出ると書く)。
    /// 最大パケット長 (512) ずつ返し、尽きたら時間切れ (0)
    /// </summary>
    public int PurgeBytes { get; set; } = 512;

    private int _purgeLeft;

    /// <summary>EP 0x84 の同期の読み出しで渡された時間切れ (ms)</summary>
    public List<int> PurgeTimeouts { get; } = [];

    /// <summary>EP 0x84 の同期の読み出しで何も届かないとき、時間切れまで本当に待つ (既定はすぐ 0 を返す)</summary>
    public bool PurgeWaits { get; set; }

    /// <summary>EP 0x84 の同期の読み出しを失敗にする (ストールなど)</summary>
    public bool PurgeReadFails { get; set; }

    /// <summary>EP 0x84 の同期の読み出し。<c>TS R 512</c> の形で控える。転送要求を出している間に読んだらテストを失敗にする</summary>
    private int ReadTsOnce(Span<byte> buffer, int timeoutMs)
    {
        if (_tsOpen > 0) throw new InvalidOperationException("EP 0x84 の転送要求を出している間に、同期の読み出しをした");
        if (PurgeReadFails) throw new IOException("fake-it930x: EP 0x84 から読めません (Broken pipe)");
        lock (PurgeTimeouts) PurgeTimeouts.Add(timeoutMs);
        var got = Math.Min(_purgeLeft, buffer.Length);
        _purgeLeft -= got;
        // 実機と同じく、届かなければ時間切れまで待つ (PurgeWaits のとき)
        if (got == 0 && PurgeWaits) Thread.Sleep(timeoutMs);
        buffer[..got].Clear();
        Note($"TS R {got}");
        return got;
    }

    /// <summary>出している EP 0x84 の転送要求の組の数</summary>
    private volatile int _tsOpen;

    public void ClearHalt(byte endpoint)
    {
        if (_tsOpen > 0) throw new InvalidOperationException("EP 0x84 の転送要求を出している間に、ストールをクリアした");
        Note($"CLEAR_HALT {endpoint:X2}");
    }

    public int Read(byte endpoint, Span<byte> buffer, int timeoutMs)
    {
        ObjectDisposedException.ThrowIf(Disposed && DisposedThrows, this);
        if (_gone) throw GoneAsProtocolError ? new IOException("fake-it930x: Protocol error") : new UsbGoneException("fake-it930x が抜かれました");
        if (endpoint == 0x84) return ReadTsOnce(buffer, timeoutMs);
        if (endpoint != 0x81) throw new InvalidOperationException($"EP 0x{endpoint:X2} から読んだ");
        if (_late.TryDequeue(out var late)) return Copy(late, buffer);
        if (!_replies.TryDequeue(out var reply)) return 0;
        if (Silent > 0)
        {
            Silent--;
            if (KeepLate) _late.Enqueue(reply);
            return 0;
        }
        return Copy(reply, buffer);
    }

    private static int Copy(byte[] reply, Span<byte> buffer)
    {
        reply.CopyTo(buffer);
        return reply.Length;
    }

    /// <summary>機材が USB を閉じた (閉じる処理の最後。TS の読み出しを閉じた「TS 閉じる」は、電源を切るより前に残る)</summary>
    public volatile bool Disposed;

    /// <summary>
    /// 閉じたあとの読み書きを ObjectDisposedException にする (UsbFsDevice と同じ)。既定では閉じたあとも応答する
    /// (同じ偽物を挿し直した機材として開き直すテストのため)
    /// </summary>
    public bool DisposedThrows { get; init; }

    public void Dispose() => Disposed = true;
}

/// <summary>
/// USB のポート 1 つ。開くたびに新しい偽の IT930x (<see cref="FakeIt930x"/>) を返す (USB のハンドルを開き直した形)。どれも同じ偽の受信機 (I2C のバス) につなぐ。
/// 閉じたハンドルの読み書きは ObjectDisposedException にする (UsbFsDevice・WinUsbDevice と同じ)
/// </summary>
internal sealed class FakeIt930xPort(params (byte Bus, ICxdBus Target)[] buses)
{
    private readonly List<FakeIt930x> _opened = [];

    /// <summary>開いた偽物の数</summary>
    public int Opens
    {
        get
        {
            lock (_opened) return _opened.Count;
        }
    }

    /// <summary>開いた偽物 (開いた順)</summary>
    public FakeIt930x this[int index]
    {
        get
        {
            lock (_opened) return _opened[index];
        }
    }

    /// <summary>最後に開いた偽物</summary>
    public FakeIt930x Last => this[Opens - 1];

    /// <summary>開くたびに、渡す前に呼ぶ (偽物の振る舞いを決める)</summary>
    public Action<FakeIt930x>? Prepare { get; set; }

    /// <summary>EP 0x84 の読み出しが返すバイト列を作る (開いた偽物みなに渡す)</summary>
    public Func<byte[]?>? TsSource { get; set; }

    public FakeIt930x Open()
    {
        var usb = new FakeIt930x { DisposedThrows = true, TsSource = TsSource };
        foreach (var (bus, target) in buses) usb.I2c[bus] = target;
        Prepare?.Invoke(usb);
        lock (_opened) _opened.Add(usb);
        return usb;
    }
}
