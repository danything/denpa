using System.Diagnostics;

namespace Denpa.Agent;

/// <summary>
/// PIX-DT295 1 台ぶんの持ち主。**USB のハンドルと機材の設定は 1 台に 1 つだけ**で、チューナー (<see cref="Dt295NativeTuner"/>) と
/// カード (<see cref="Dt295NativeCard"/>) が取って使う。ホストが 0xBC のメモリ要求でレジスタを書いて機材を設定し (<see cref="Dt295NativeBoard"/>)、
/// I2C で復調・チューナーを動かし (<see cref="Dt295NativeFrontend"/>)、機材の中では TS の送り出し・I2C の順次実行・カードの送受信を実行する小さなプログラムだけを動かす (<see cref="Dt295NativePrograms"/>)。
///
/// <para>
/// 開くときは起動直後の機材に設定を書く。起動直後でなければ (途中で止まった前の実行が書いた hook が残っている、ほかのファームウェアが動いたあと)、
/// Linux はポートの電源を 1 回入れ直してからやり直し、ほかの OS は挿し直しを求めて断る。
/// 閉じるときは書いたものを逆順に戻すので、続けて開き直せる (実機で確かめた)。制御転送が一時的に失敗したあとも戻すのを試し、戻しきれなければ hook を残す (<see cref="Undo"/>)。外部メモリーの有効化 (仕様書 3.3) と USB のレジスタ (仕様書 8.4) は戻さない。エージェントが動いている間は開いたまま (Zd1jBoard と同じ)
/// </para>
/// </summary>
public sealed class Dt295NativeDevice : PortOwner<Dt295NativeDevice>
{
    private readonly Stack<(string Name, Action Undo)> _undo;
    private bool _closed;

    /// <summary>
    /// プロセスが終わるとき (<c>--dt295-probe</c> などの CLI も) と、捕まえていない例外でプロセスが落ちるときに、書いた設定を戻して閉じる
    /// (<see cref="It930xDevice"/> と同じ)。戻さずに終わると、次に開くときに前の実行が書いた hook が残っていて、
    /// Linux はポートの電源を入れ直し、ほかの OS は挿し直すまで開けない。エージェントは止まるときに閉じ終えている (Program.cs の ApplicationStopped) ので何もしない。
    /// プロセスを SIGKILL やタスク マネージャーで落とされたときは、どちらも呼ばれない。Android では、アプリの更新・強制停止と、メモリ不足などでシステムが落とすときも同じ。
    /// ここではチューナーの取り込みを止めない。取り込みの途中 (<c>--dt295-probe</c> の受信中の Ctrl+C、録画中に落ちたとき) で終わると取り込みの設定が残るため、hook も残す (<see cref="Undo"/>)。
    /// 取り込みが動いたまま hook を戻すと、次の取り込みの設定が「0x1902010 が 0 ではありません」で断られ、Linux でもポートの電源を入れ直さないため
    /// </summary>
    static Dt295NativeDevice()
    {
        AppDomain.CurrentDomain.ProcessExit += (_, _) => CloseBeforeExit();
        AppDomain.CurrentDomain.UnhandledException += (_, _) => CloseBeforeExit();
    }

    /// <summary>終わる前に閉じ始めたか (<see cref="CloseBeforeExit"/> を 1 回だけ通す)</summary>
    private static int _closingBeforeExit;

    /// <summary>終わる前に閉じ始めたら true。それからは開かない (Acquire が断る)</summary>
    private static bool ClosingBeforeExit => Volatile.Read(ref _closingBeforeExit) != 0;

    private const string ExitClosing = "プロセスが終わるので、" + Dt295.Model + " を開きません";

    /// <summary>
    /// 終わる前に閉じるのを待つ上限。閉じるときはカードの準備を最大 3 秒待ち、カードの電源を切って (応答しなければ制御転送の時間切れ 1 秒)、
    /// 書いた設定を戻す (応答しなければ時間切れ 2 回で止める。<see cref="UndoTransferFailures"/>)。合わせて 6 秒に 1 秒の余裕を足した。
    /// 機材ごとに別のスレッドで並べて閉じるので、台数によらずこの長さで収まる。
    /// TS の要求 (Pump) がリンクのロックを持ったままの間と、カードの送受信が終わるまで Dispose が待つ間は、この内訳に入れていない (上限で待つのをやめる)
    /// </summary>
    private static readonly TimeSpan ExitCloseLimit = TimeSpan.FromSeconds(7);

    /// <summary>
    /// 終わる前に全部閉じ、それからは開かない。機材ごとに別のスレッドで並べて閉じ、<see cref="ExitCloseLimit"/> で待つのをやめる。
    /// 落ちたスレッドがロックを持ったまま止まっていても、プロセスが終わらなくならないため
    /// </summary>
    private static void CloseBeforeExit()
    {
        // 落ちるときは UnhandledException のあとに ProcessExit も来る。2 回目は待たない
        if (Interlocked.Exchange(ref _closingBeforeExit, 1) != 0) return;
        var closing = new Thread(() =>
        {
            List<Dt295NativeDevice> owners;
            lock (Registry)
            {
                owners = [.. Owners.Values];
                Owners.Clear();
            }
            var threads = owners.Select(owner => new Thread(() =>
            {
                try
                {
                    owner.Close();
                }
                catch (Exception error)
                {
                    Log.Write($"終わる前に {Dt295.Model} {owner.Port} を閉じられませんでした ({error.Message})");
                }
            })
            { IsBackground = true, Name = "dt295-exit" }).ToList();
            foreach (var thread in threads) thread.Start();
            foreach (var thread in threads) thread.Join();
        })
        { IsBackground = true, Name = "dt295-exit" };
        closing.Start();
        closing.Join(ExitCloseLimit);
    }

    public string Port { get; }
    public IUsbDevice Usb { get; }
    public Dt295NativeLink Link { get; }
    public Dt295NativeBoard Board { get; }
    public Dt295NativeFrontend Frontend { get; }

    /// <summary>リングが空のまま待つ回数の上限 (取り込みが止まっているとき、要求を返させる)。実機の試験の値。テストは偽の機材が速く返るよう小さくする</summary>
    internal const uint IdlePollsDefault = 1_000_000;

    internal uint IdlePolls { get; }

    /// <summary>時間の内訳を取るとき (--dt295-probe)。取らなければ null</summary>
    internal Dt295Timeline? Timeline { get; }

    /// <summary>
    /// この機材の差し込み口のカード。**機材を開いている間は電源が入ったまま**で、機材を閉じるときに切る。
    /// 電源投入から ATR・T=1 までは選局と並べて準備する (<see cref="WarmCard"/>)
    /// </summary>
    public Dt295NativeCard Card { get; }

    private readonly Stopwatch _opened;
    private Task? _cardWarm;

    /// <summary>カードの準備が済むまでの時間 (ms。機材を開き始めてから)。済んでいなければ -1</summary>
    public long CardReadyMs { get; private set; } = -1;

    /// <summary>カードの準備を進めているタスク (まだ始めていなければ null)</summary>
    public Task? CardWarmTask => _cardWarm;

    /// <summary>
    /// カードの電源投入から ATR・T=1 の IFSD の取り決めまでを、別のスレッドで始める (1 台に 1 回)。選局・取り込みの設定・受信の確認と並んで進む。
    /// 地上波の選局には固定の待ちが無いので、地上波では主に受信の確認の周回の間に進み、衛星では固定の待ちの間にも進む。
    /// 制御転送と機材のプログラムへの要求は 1 つずつ通る (<c>Dt295NativeLink</c>) ので、選局と受信の確認の I2C の手順と交互に入る。カードが無ければ記録に残して終わる (使うときの <see cref="Dt295NativeCard.Reset"/> がもう一度試す)
    /// </summary>
    public void WarmCard()
    {
        lock (_gate)
        {
            if (_cardWarm is not null) return;
            _cardWarm = Task.Run(() =>
            {
                try
                {
                    Card.Reset();
                    CardReadyMs = _opened.ElapsedMilliseconds;
                }
                catch (Exception error) when (error is IOException or TimeoutException or ObjectDisposedException)
                {
                    Log.Write($"[{Dt295.Model} {Port}] カードの準備ができませんでした ({error.Message})");
                }
            });
        }
    }

    /// <summary>設定の書き込みにかかった時間と、そのときの制御転送の数 (記録と比較用)</summary>
    public (TimeSpan Time, long Controls) SetUp { get; }

    private Dt295NativeDevice(string port, IUsbDevice usb, Dt295NativeLink link, Dt295NativeBoard board, Dt295NativeFrontend frontend,
        Stack<(string, Action)> undo, (TimeSpan, long) setUp, uint idlePolls, Dt295Timeline? timeline, Stopwatch opened, Action<int>? sleep)
    {
        _opened = opened;
        Card = new Dt295NativeCard($"{Dt295.Model} {port} Card Reader", () => link, delay: sleep);
        Port = port;
        Usb = usb;
        Link = link;
        Board = board;
        Frontend = frontend;
        _undo = undo;
        SetUp = setUp;
        IdlePolls = idlePolls;
        Timeline = timeline;
    }

    /// <summary>制御転送が通らなくなった、または機材のプログラムが動いていない (<see cref="PortOwner{TSelf}.Faulted"/> の印の 1 つ)</summary>
    private protected override bool Dead => Link.Dead;

    /// <summary>
    /// 取る。開いていなければ、そのとき開いて設定する。**返すのは <see cref="Release"/>**。
    /// <paramref name="timeline"/> と <paramref name="trace"/> は --dt295-probe だけが渡す (開くときだけ効く)
    /// </summary>
    public static Dt295NativeDevice Acquire(string port, Dt295Timeline? timeline = null, Action<string>? trace = null) =>
        Acquire(port, () => Dt295.OpenUsb(port), UsbHost.Current.PowerCycle is { } cycle ? () => cycle(port, TimeSpan.FromSeconds(10)) : null,
            timeline: timeline, trace: trace);

    /// <param name="open">USB を開く</param>
    /// <param name="powerCycle">ポートの電源を入れ直す (Linux)。null なら挿し直しを求めて断る</param>
    /// <param name="trace">機材への読み書きと、設定の読み戻しを 1 行ずつ渡す (--dt295-probe --trace)</param>
    internal static Dt295NativeDevice Acquire(string port, Func<IUsbDevice> open, Action? powerCycle, Action<int>? sleep = null, uint idlePolls = IdlePollsDefault,
        Dt295Timeline? timeline = null, Action<string>? trace = null)
    {
        // 開く間 (電源の入れ直しは最大 10 秒) は同じポートだけを待たせる。別のポートの DT295 は待たない
        lock (PortGate(port))
        {
            if (ClosingBeforeExit) throw new IOException(ExitClosing);
            Dt295NativeDevice? stale;
            lock (Registry)
            {
                if (TryReuse(port, out var current)) return current;
                stale = current;
                Owners.Remove(port);
            }
            if (stale is not null)
            {
                // 使えなくなった機材 (USB が抜けた・制御転送が通らない・機材が初期化された) は、まだ使っている側がいても閉じて開き直す
                Log.Write($"[{Dt295.Model} {port}] 使えなくなったため、開き直します");
                stale.Close();
            }
            Dt295NativeDevice device;
            try
            {
                device = Open(port, open, sleep, idlePolls, timeline, trace);
            }
            catch (Dt295NativeWarmException error)
            {
                if (powerCycle is null)
                {
                    throw new IOException($"{Dt295.Model} {port} は起動直後の状態ではありません ({error.Message})。USB を挿し直してください", error);
                }
                // 前の実行が途中で止まった・ほかのファームウェアが動いたあとの機材。ポートの電源を入れ直すと、起動直後の状態に戻る
                Log.Write($"[{Dt295.Model} {port}] {error.Message}。USB のポートの電源を入れ直します");
                powerCycle();
                device = Open(port, open, sleep, idlePolls, timeline, trace);
            }
            device._users = 1;
            /*
             * 開いている間に終わる前の閉じる処理が始まっていたら、一覧に載せずに閉じる。旗は一覧のロックの外で立ち、閉じる側は
             * 旗を立ててから一覧の写しを取るので、ここで旗を見落とせば、閉じる側の写しにこの機材が入る
             */
            bool closing;
            lock (Registry)
            {
                closing = ClosingBeforeExit;
                if (!closing) Owners[port] = device;
            }
            if (closing)
            {
                device.Close();
                throw new IOException(ExitClosing);
            }
            var card = device.Link.CardProgram ? "機材のプログラム" : "ホストが 1 バイトずつ";
            Log.Write($"[{Dt295.Model} {port}] 開きました (設定 {device.SetUp.Time.TotalMilliseconds:F0}ms、制御転送 {device.SetUp.Controls} 回、カードの送受信: {card})");
            return device;
        }
    }

    private static readonly Dictionary<string, object> PortGates = [];

    private static object PortGate(string port)
    {
        lock (PortGates)
        {
            if (!PortGates.TryGetValue(port, out var gate)) PortGates[port] = gate = new object();
            return gate;
        }
    }

    private static Dt295NativeDevice Open(string port, Func<IUsbDevice> open, Action<int>? sleep, uint idlePolls, Dt295Timeline? timeline, Action<string>? trace)
    {
        using var opening = timeline.Step("機材を開いて設定する");
        var opened = Stopwatch.StartNew();
        IUsbDevice usb;
        using (timeline.Step("USB を開く")) usb = open();
        var link = new Dt295NativeLink(usb, trace);
        var undo = new Stack<(string, Action)>();
        var clock = Stopwatch.StartNew();
        try
        {
            // 書いてよい USB コアのレジスタは、I2C の準備の 4 つだけ (許可したものしか書けない。Dt295NativeLink.AllowedCoreWrites)
            foreach (var register in Dt295NativeI2c.ClockRegisters) link.AllowedCoreWrites.Add(register);
            var board = new Dt295NativeBoard(link, trace, timeline);
            var i2c = new Dt295NativeI2c(link, trace);
            if (timeline is not null)
            {
                timeline.Controls = () => link.Controls;
                timeline.Transfers = () => i2c.Transfers;
            }
            var frontend = new Dt295NativeFrontend(i2c, sleep ?? Thread.Sleep, timeline);
            using (timeline.Step("窓を既定にする", "仕様書 3.1")) link.ResetWindows();
            using (timeline.Step("起動直後の確認", "仕様書 3.1。hook と 0x82008 を読む")) board.Preflight();
            using (timeline.Step("外部メモリーの有効化", "仕様書 3.3")) board.EnableExternalMemory();
            // 戻し方は、その手順を始める前に積む。手順の途中で失敗しても (制御転送の時間切れも)、書いた所までを戻すため。
            // hook を戻す処理は最初に積むので、実行は最後になる (Undo)
            undo.Push((RemoveHookStep, board.RemoveHook));
            using (timeline.Step("body と hook を書く", "仕様書 3.2。書いて読み戻す")) board.InstallBody(Dt295NativePrograms.Build());
            // 途中で失敗したときも 7 語とも 0 を書く。0 は冷えた機材の値とみなしている値 (RestoreF10080)
            undo.Push(("0xF10080〜0xF10098 を戻す", board.RestoreF10080));
            using (timeline.Step("0xF10080〜0xF10098 に書く", "仕様書に無い。実機の観測。読まない")) board.SetUpF10080();
            var chip = new Dt295NativeBoard.Saved();
            undo.Push(("チップの設定を戻す", () => board.Restore(chip)));
            using (timeline.Step("チップの設定 (INITIALIZE)", "仕様書 6 章")) board.Initialize(chip);
            using (timeline.Step("0xF10018・0xF1001C を立てる", "仕様書 6 章。実機の観測")) board.EnableAfterInitialize();
            using (timeline.Step("USB のレジスタ", "仕様書 8.4。書いて読み戻す")) board.SetUpUsb();
            using (timeline.Step("0xF10114 のビット 21", "仕様書に無い。実機の観測"))
            {
                var f10114 = board.ReadF10114();
                undo.Push(("0xF10114 を戻す", () => board.RestoreF10114(f10114)));
                board.SetUpF10114(f10114);
            }
            undo.Push(("I2C の設定を戻す", i2c.RestorePrepared));
            using (timeline.Step("I2C の準備", "仕様書 6.4。書いて読み戻す")) i2c.Prepare();
            if (!i2c.Alive) throw new Dt295NativeException("I2C のレジスタが書いた値で読めません");
            // 機材の中の I2C の順次実行が使えれば使う。使えなければ、ホストが 1 つずつ実行する
            using (timeline.Step("I2C の順次実行の確認", "転送 0 個の要求と、操作列の置き場の読み書き"))
            {
                i2c.UseSequencer = link.ProbeI2cSequencer();
            }
            // カードの送受信も、機材のプログラムが使えれば使う。長いブロックの置き場 (SDRAM) は I2C の確認で読み書きを確かめたものを使う。
            // 使えなければ、ホストがカードの UART を 1 バイトずつ読み書きする
            using (timeline.Step("カードの送受信の確認", "長さ 0 の送りと上限 0 の受けの要求"))
            {
                link.CardProgram = i2c.UseSequencer && link.ProbeCardProgram();
            }
            using (timeline.Step("復調とチューナーの初期化 (INITIALIZE の I2C)", "仕様書 7.1")) frontend.Initialize();
            // 地上波側の待機だけは、初期化が通ってから積む。初期化の途中で止まった復調に待機の表を書いてよいか分からないため。
            // 積まなくても、復調とチューナーは起動直後の確認 (hook と 0x82008) にも次に開くときの INITIALIZE の手順 4 にも関わらず、開くたびに初期化し直す
            undo.Push((RestTerrestrialStep, frontend.RestTerrestrial));
            return new Dt295NativeDevice(port, usb, link, board, frontend, undo, (clock.Elapsed, link.Controls), idlePolls, timeline, opened, sleep);
        }
        catch
        {
            Undo(undo, link, port);
            usb.Dispose();
            throw;
        }
    }

    private const string RemoveHookStep = "hook を元に戻す";

    /// <summary>
    /// 地上波側の待機。失敗しても hook は戻す。復調とチューナーは起動直後の確認 (hook と 0x82008) にも INITIALIZE の手順 4 にも関わらず、開くたびに初期化し直すため
    /// </summary>
    private const string RestTerrestrialStep = "地上波側を待機させる";

    private const string UsbGone = "USB が抜けたため";

    /// <summary>取り込みの設定を書き始めて、まだ戻しきっていないチューナーの数 (<see cref="CaptureArmed"/>・<see cref="CaptureEnded"/>)</summary>
    private int _capturesLeft;

    /// <summary>
    /// チューナーが取り込みの設定を書き始める。戻し終えたら <see cref="CaptureEnded"/>。
    /// 閉じたあと (閉じている途中なら、閉じ終わるのを待ってから) は断る。閉じるときに数えた数より後で書き始めて、hook を戻したあとに取り込みの設定が残らないようにするため
    /// </summary>
    internal void CaptureArmed()
    {
        lock (_gate)
        {
            if (_closed) throw new IOException($"{Dt295.Model} {Port} は閉じました");
            Interlocked.Increment(ref _capturesLeft);
        }
    }

    /// <summary>チューナーが取り込みの設定を戻し終えた。戻しきれなかったときは呼ばないので、閉じるときに hook を残す (<see cref="Undo"/>)</summary>
    internal void CaptureEnded() => Interlocked.Decrement(ref _capturesLeft);

    /// <summary>
    /// 閉じるときに設定を戻す間、制御転送の失敗 (時間切れ) を合わせて何回まで受けるか。1 回目は同じものを再試行し、2 回目で機材が応答しないとみなして止める。
    /// 制御転送 1 回の上限は <see cref="Dt295NativeLink.ControlTimeoutMs"/> (1 秒) なので、応答しない機材で足される待ちは 2 秒まで
    /// </summary>
    internal const int UndoTransferFailures = 2;

    /// <summary>
    /// 設定を逆順に戻す。<see cref="Dt295NativeLink.Dead"/> でも試す (時間切れが一時的なら、戻せば次に開ける)。
    /// <list type="bullet">
    /// <item>機材が初期化されていた (<see cref="Dt295NativeLink.Lost"/>) ときは何もしない。hook も元の値に戻っている</item>
    /// <item>制御転送の失敗は、合わせて <see cref="UndoTransferFailures"/> 回で止める。1 回目なら同じものを 1 回だけ再試行する。どれも控えた値か決まった値を書くだけなので、2 回書いても同じになるとみなした。
    ///   偽物でだけ確かめ、INITIALIZE の手順 6 で書いて読み直す 0x1600000 のブロックでも同じかは、実機で確かめていない。
    ///   USB が抜けた (<see cref="UsbGoneException"/>) ときは再試行せずに止める</item>
    /// <item>どれかを戻せなかったら (地上波側の待機を除く)、hook は戻さずに残す。hook は起動直後でない印で、残っていれば次に開くときに Linux はポートの電源を入れ直し、
    ///   ほかは挿し直しを求める。チップの設定が戻らないまま hook だけ戻すと、次の INITIALIZE の手順 4 が断り、Linux でもポートの電源を入れ直さないため。
    ///   チューナーが取り込みの設定を戻しきれていないとき (<paramref name="capturesLeft"/> が 0 より大きい) も同じ</item>
    /// <item>戻せなかったものと省いたものは 1 行で記録に出す。全部戻せて、再試行したものがあれば、それを 1 行で出す</item>
    /// </list>
    /// </summary>
    private static void Undo(Stack<(string Name, Action Undo)> undo, Dt295NativeLink link, string port, int capturesLeft = 0)
    {
        var head = $"[{Dt295.Model} {port}]";
        if (link.Lost)
        {
            undo.Clear();
            return;
        }
        var failed = new List<string>();
        if (capturesLeft > 0) failed.Add("取り込みの設定 (チューナーが戻しきれていないか、どこまで書いたか分かりません)");
        // hook を戻さない理由になる失敗の数。地上波側の待機の失敗は数えない (RestTerrestrialStep)
        var blocking = failed.Count;
        var retried = new List<string>();
        var transferFailures = 0;
        string? stopped = null;
        var hookLeft = false;
        while (stopped is null && undo.TryPop(out var item))
        {
            if (item.Name == RemoveHookStep && blocking > 0)
            {
                hookLeft = true;
                continue;
            }
            var error = Attempt(item.Undo);
            if (error is not null && TransferFailure(error) && error is not UsbGoneException && ++transferFailures < UndoTransferFailures)
            {
                retried.Add(item.Name);
                error = Attempt(item.Undo);
                if (error is not null && TransferFailure(error)) transferFailures++;
            }
            if (error is null) continue;
            // 設定を戻す途中で、機材が初期化されていたと分かった。hook も元の値に戻っている
            if (link.Lost)
            {
                Log.Write($"{head} 設定を戻す途中で、機材が初期化されていたと分かったので、残りは戻さずに省きました");
                undo.Clear();
                return;
            }
            failed.Add($"{item.Name} ({error.Message})");
            if (item.Name != RestTerrestrialStep) blocking++;
            if (item.Name == RemoveHookStep) hookLeft = true;
            if (error is UsbGoneException) stopped = UsbGone;
            else if (transferFailures >= UndoTransferFailures) stopped = "機材が応答しないため";
        }
        if (stopped is null)
        {
            var error = Attempt(link.RestoreWindows);
            if (error is not null && !link.Lost) failed.Add($"窓を既定に戻す ({error.Message})");
        }
        else
        {
            hookLeft |= undo.Any(item => item.Name == RemoveHookStep);
        }
        if (failed.Count == 0)
        {
            if (retried.Count > 0) Log.Write($"{head} 設定を戻すときに制御転送が失敗したので再試行し、戻しました ({string.Join("、", retried)})");
            return;
        }
        var line = $"{head} 設定を戻しきれませんでした: {string.Join("、", failed)}";
        if (stopped is not null && undo.Count > 0) line += $"。{stopped}、残り ({string.Join("、", undo.Select(item => item.Name))}) を省きました";
        if (hookLeft && stopped != UsbGone) line += "。hook を残したので、次に開くときは Linux ではポートの電源を入れ直し、入れ直せない所では USB の挿し直しが要ります";
        Log.Write(line);
        undo.Clear();
    }

    /// <summary>戻す処理を 1 回実行する。失敗したらその例外を返す</summary>
    private static Exception? Attempt(Action action)
    {
        try
        {
            action();
            return null;
        }
        catch (Exception error) when (error is IOException or TimeoutException or InvalidOperationException)
        {
            return error;
        }
    }

    /// <summary>制御転送そのものの失敗 (USB の層の例外)。機材が断った・値が違ったもの (<see cref="Dt295NativeException"/>) は含めない</summary>
    private static bool TransferFailure(Exception error) => error is IOException and not Dt295NativeException;

    /// <summary>返す。開いたままにする (使えなくなっていれば閉じる)</summary>
    public void Release()
    {
        lock (_gate)
        {
            if (--_users > 0) return;
        }
        if (!Faulted) return;
        // 閉じ終わるまでポートのロックを持つ。同じポートを開き直す Acquire が、設定を戻している途中の USB とぶつからないように
        lock (PortGate(Port))
        {
            lock (Registry)
            {
                if (Owners.TryGetValue(Port, out var current) && current == this) Owners.Remove(Port);
            }
            Close();
        }
    }

    /// <summary>
    /// 誰も使っていなければ閉じる (チューナーが捨てられたとき・差し込み口のカードリーダーを使わないにしたとき)。カードが使っていれば開いたまま。
    /// 閉じ終わるまでポートのロックを持つ (<see cref="Release"/> と同じ)
    /// </summary>
    public static void CloseIfIdle(string port)
    {
        lock (PortGate(port)) CloseIdle(port, closeInRegistry: false);
    }

    /// <summary>設定を戻して USB を閉じる。機材は起動直後の状態に戻るので、続けて開き直せる</summary>
    private protected override void Close()
    {
        lock (_gate)
        {
            if (_closed) return;
            _closed = true;
            // カードの電源を切る (準備のタスクが進んでいれば、終わるのを少し待つ)
            try
            {
                _cardWarm?.Wait(TimeSpan.FromSeconds(3));
            }
            catch (AggregateException)
            {
            }
            Card.Dispose();
            Undo(_undo, Link, Port, Volatile.Read(ref _capturesLeft));
            Usb.Dispose();
            Log.Write($"[{Dt295.Model} {Port}] 閉じました");
        }
    }
}
