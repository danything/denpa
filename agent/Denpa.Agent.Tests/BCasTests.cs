namespace Denpa.Agent.Tests;

/*
 * B-CAS のコマンド (BCas.cs)。
 *
 * 本物のカードは無い。カードが返す応答の形式を作って接続に置き、
 * **libaribb25 と同じ値が出るか**と、切れたときの繋ぎ直しを確かめる。
 */
[TestClass]
public class BCasTests
{
    private static readonly byte[] SystemKey = [.. Enumerable.Range(0x10, 32).Select(b => (byte)b)];
    private static readonly byte[] InitCbc = [0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7];

    /// <summary>INT の応答。返り値 0x2100、CA_system_id 5。中身 57 バイトに SW 90 00</summary>
    private static byte[] IntResponse(int code = 0x2100)
    {
        var response = new byte[59];
        response[1] = 0x39;
        response[4] = (byte)(code >> 8);
        response[5] = (byte)code;
        response[7] = 0x05;
        byte[] id = [0x00, 0x01, 0x23, 0x45, 0x67, 0x89];
        id.CopyTo(response, 8);
        SystemKey.CopyTo(response, 16);
        InitCbc.CopyTo(response, 48);
        response[57] = 0x90;
        return response;
    }

    /// <summary>IDI の応答。番号ごとに (メーカー識別・バージョン・48 ビットの番号・チェックコード)</summary>
    private static byte[] IdiResponse(params byte[][] ids)
    {
        var response = new byte[7 + ids.Length * 10 + 2];
        response[4] = 0x21;
        response[6] = (byte)ids.Length;
        for (var at = 0; at < ids.Length; at++)
        {
            response[7 + at * 10] = 0x54;  // メーカー識別 'T'
            response[8 + at * 10] = 0x03;
            ids[at].CopyTo(response, 9 + at * 10);
            response[15 + at * 10] = 0xbe;
            response[16 + at * 10] = 0xef;
        }
        response[^2] = 0x90;
        return response;
    }

    private static readonly byte[] CardNumber = [0x00, 0x01, 0x23, 0x45, 0x67, 0x89];

    /// <summary>ECM の応答。鍵は奇数 11…、偶数 22…</summary>
    private static byte[] EcmResponse(int code = 0x0200)
    {
        var response = new byte[25];
        response[1] = 0x15;
        response[4] = (byte)(code >> 8);
        response[5] = (byte)code;
        for (var at = 0; at < 8; at++)
        {
            response[6 + at] = 0x11;
            response[14 + at] = 0x22;
        }
        response[23] = 0x90;
        return response;
    }

    private static readonly byte[] SampleEcm = [.. Enumerable.Range(0, 0x94).Select(b => (byte)(b * 7))];

    /// <summary>契約確認の応答。返り値 0x0800 (ティア有効など)</summary>
    private static byte[] ConfirmResponse(int code = 0x0800)
    {
        var response = new byte[8];
        response[1] = 0x04;
        response[4] = (byte)(code >> 8);
        response[5] = (byte)code;
        response[6] = 0x90;
        response[7] = 0x00;
        return response;
    }

    /// <summary>送られてきた APDU の先頭 (CLA INS) で応答を決める接続</summary>
    private sealed class FakeLink(string name, Func<byte[], byte[]>? ecm = null) : ICardLink
    {
        private int _busy;

        public string Name { get; } = name;
        public List<byte[]> Sent { get; } = [];
        public int Resets { get; private set; }
        public bool Disposed { get; private set; }
        public int Overlapped { get; private set; }
        public Func<byte[]> Int { get; set; } = () => IntResponse();
        public Func<byte[]> Idi { get; set; } = () => IdiResponse(CardNumber);
        public Func<byte[], byte[]>? Confirm { get; set; }
        public Func<byte[], byte[]>? Emm { get; set; }

        public byte[] Reset()
        {
            if (Disposed) throw new ObjectDisposedException(Name);
            Resets++;
            return [0x3b, 0xf0, 0x12, 0x00, 0xff, 0x91, 0x81, 0xb1, 0x7c, 0x45, 0x1f, 0x03, 0x99];
        }

        public byte[] Transmit(ReadOnlySpan<byte> apdu)
        {
            if (Disposed) throw new ObjectDisposedException(Name);
            if (Interlocked.Exchange(ref _busy, 1) == 1) Overlapped++;
            try
            {
                var sent = apdu.ToArray();
                lock (Sent) Sent.Add(sent);
                Thread.Sleep(1);
                return sent[1] switch
                {
                    0x30 => Int(),
                    0x32 => Idi(),
                    0x34 => (ecm ?? (_ => EcmResponse()))(sent),
                    0x3c => (Confirm ?? (_ => ConfirmResponse()))(sent),
                    0x36 => (Emm ?? (_ => ConfirmResponse(0x2100)))(sent),
                    _ => [0x6d, 0x00],
                };
            }
            finally
            {
                Volatile.Write(ref _busy, 0);
            }
        }

        public void Dispose() => Disposed = true;
    }

    private static CardLinkCandidate Candidate(ICardLink link) => new(link.Name, () => link);

    private static int EcmsSent(FakeLink link) => link.Sent.Count(apdu => apdu[1] == 0x34);

    [TestMethod]
    public void 開くと_INT_と_IDI_を読む()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);
        var init = card.Init();

        Assert.AreEqual(1, link.Resets);
        Assert.AreSequenceEqual(new byte[] { 0x90, 0x30, 0x00, 0x00, 0x00 }, link.Sent[0]);
        Assert.AreSequenceEqual(new byte[] { 0x90, 0x32, 0x00, 0x00, 0x00 }, link.Sent[1]);
        Assert.AreSequenceEqual(SystemKey, init.SystemKey);
        Assert.AreSequenceEqual(InitCbc, init.InitCbc);
        Assert.AreEqual(5, init.CaSystemId);
        Assert.AreEqual("reader", card.Name);
    }

    [TestMethod]
    public void 契約確認コマンドを通す()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);

        byte[] verification = [0x01, 0x02, 0x03, 0x04];
        var code = card.Confirm(verification, 60000);

        Assert.AreEqual(0x0800, code);
        var apdu = link.Sent.Last();
        Assert.AreEqual(0x90, apdu[0]);
        Assert.AreEqual(0x3C, apdu[1]);
        Assert.AreEqual(0x00, apdu[2]);
        Assert.AreEqual(0x00, apdu[3]);
        Assert.AreEqual(6, apdu[4]); // 4 + 2
        Assert.AreEqual(60000, (apdu[5] << 8) | apdu[6]);
        Assert.AreSequenceEqual(verification, apdu.AsSpan(7, 4).ToArray());
        Assert.AreEqual(0x00, apdu[^1]);
    }

    [TestMethod]
    public void 契約確認データの長さが異常なら送らずに断る()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);

        // 0 バイト
        var errEmpty = Assert.Throws<IOException>(() => card.Confirm([], 60000));
        Assert.Contains("契約確認データの長さがおかしいです (0 バイト)", errEmpty!.Message);

        // 254 バイト (上限 253 バイト超え)
        var errTooLong = Assert.Throws<IOException>(() => card.Confirm(new byte[254], 60000));
        Assert.Contains("契約確認データの長さがおかしいです (254 バイト)", errTooLong!.Message);

        // カードには送られていないこと
        Assert.IsFalse(link.Sent.Any(apdu => apdu[1] == 0x3C));
    }

    [TestMethod]
    public void 契約確認で短い応答は_2_回まで送り直す()
    {
        var link = new FakeLink("reader");
        var attempts = 0;
        link.Confirm = _ =>
        {
            attempts++;
            return attempts < 3 ? [0x90, 0x00] : ConfirmResponse(0x0800);
        };

        using var card = BCas.Open(() => [Candidate(link)]);
        var code = card.Confirm([0x01], 60000);

        Assert.AreEqual(0x0800, code);
        Assert.AreEqual(3, attempts);

        // 3 回とも短かったら CardRefusedException で断る
        attempts = 0;
        link.Confirm = _ =>
        {
            attempts++;
            return [0x90, 0x00];
        };
        var error = Assert.Throws<CardRefusedException>(() => card.Confirm([0x01], 60000));
        Assert.Contains("カードが契約確認に応答しません (応答 2 バイト)", error!.Message);
        Assert.AreEqual(3, attempts);
    }

    [TestMethod]
    public void CardWire_Confirm_のパックとアンパック()
    {
        var packed = CardWire.Pack(0x0800);
        Assert.AreEqual(2, packed.Length);
        Assert.AreEqual(0x0800, CardWire.ReadCode(packed, "契約確認"));

        var err = Assert.Throws<IOException>(() => CardWire.ReadCode([0x08], "契約確認"));
        Assert.Contains("契約確認の応答が短すぎます", err!.Message);
    }

    /// <summary>
    /// **画面の番号が前と変わらないこと。** libaribb25 は 10 バイトのうち 3〜8 バイト目を
    /// 48 ビットの符号なしで読み、それを 10 進 16 桁で見せていた
    /// </summary>
    [TestMethod]
    public void カードの番号は_libaribb25_と同じ読み方()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);
        var ids = card.Init().Ids;

        Assert.AreEqual(1, ids.Length);
        Assert.AreEqual(0x000123456789L, ids[0]);
        Assert.AreEqual("0000004886718345", ids[0].ToString("D16"));
    }

    [TestMethod]
    public void 番号が幾つあっても全部読み最上位ビットが立っていても負にならない()
    {
        var link = new FakeLink("reader") { Idi = () => IdiResponse([0xff, 0xff, 0xff, 0xff, 0xff, 0xff], CardNumber) };
        using var card = BCas.Open(() => [Candidate(link)]);

        Assert.AreSequenceEqual(new[] { 0xffffffffffffL, 0x000123456789L }, card.Init().Ids);
    }

    /// <summary>APDU は <c>90 34 00 00 Lc ECM 00</c>。鍵は応答の 7 バイト目から奇数・偶数の順</summary>
    [TestMethod]
    public void ECM_を送って鍵を受け取る()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);
        var answer = card.Ecm(SampleEcm);

        var apdu = link.Sent[^1];
        Assert.AreEqual(SampleEcm.Length + 6, apdu.Length);
        Assert.AreSequenceEqual(new byte[] { 0x90, 0x34, 0x00, 0x00, (byte)SampleEcm.Length }, apdu[..5]);
        Assert.AreSequenceEqual(SampleEcm, apdu[5..^1]);
        Assert.AreEqual((byte)0x00, apdu[^1]);

        Assert.AreSequenceEqual(Enumerable.Repeat((byte)0x11, 8), answer.Odd);
        Assert.AreSequenceEqual(Enumerable.Repeat((byte)0x22, 8), answer.Even);
        Assert.AreEqual(0x0200, answer.Code);
    }

    [TestMethod]
    public void 契約が無くても例外にせず返り値で返す()
    {
        var link = new FakeLink("reader", _ => EcmResponse(0xa102));
        using var card = BCas.Open(() => [Candidate(link)]);

        Assert.AreEqual(0xa102, card.Ecm(SampleEcm).Code);
    }

    [TestMethod]
    public void 短い応答は同じ接続で_2_回まで送り直す()
    {
        var calls = 0;
        var link = new FakeLink("reader", _ => ++calls < 3 ? [0x90, 0x00] : EcmResponse());
        using var card = BCas.Open(() => [Candidate(link)]);

        Assert.AreEqual(0x0200, card.Ecm(SampleEcm).Code);
        Assert.AreEqual(3, EcmsSent(link));
        Assert.AreEqual(1, link.Resets);  // 繋ぎ直してはいない
    }

    [TestMethod]
    public void INT_に応答しないリーダーは飛ばす()
    {
        var empty = new FakeLink("empty") { Int = () => throw new IOException("カードが挿さっていません") };
        var acas = new FakeLink("other") { Int = () => IntResponse(0xa101) };
        var good = new FakeLink("good");
        using var card = BCas.Open(() => [Candidate(empty), Candidate(acas), Candidate(good)]);

        Assert.AreEqual("good", card.Name);
        Assert.IsTrue(empty.Disposed);
        Assert.IsTrue(acas.Disposed);
        Assert.IsFalse(good.Disposed);
    }

    [TestMethod]
    public void どれも駄目なら理由を並べた例外にする()
    {
        var empty = new FakeLink("empty") { Int = () => throw new IOException("カードが挿さっていません") };
        var error = Assert.Throws<IOException>(() => BCas.Open(() => [Candidate(empty)]));
        Assert.Contains("empty: カードが挿さっていません", error.Message);

        var none = Assert.Throws<IOException>(() => BCas.Open(() => []));
        Assert.Contains("カードリーダーが見つかりません", none.Message);
    }

    [TestMethod]
    public void 接続が切れたら探し直して_INT_からやり直す()
    {
        var first = new FakeLink("first", _ => throw new IOException("USB が外れました"));
        var second = new FakeLink("second");
        var finds = 0;
        using var card = BCas.Open(() => ++finds == 1 ? [Candidate(first)] : [Candidate(second)]);

        var answer = card.Ecm(SampleEcm);

        Assert.AreEqual(0x0200, answer.Code);
        Assert.AreEqual(2, finds);
        Assert.IsTrue(first.Disposed);
        Assert.AreSequenceEqual(new byte[] { 0x30, 0x32, 0x34 }, second.Sent.Select(apdu => apdu[1]));
        Assert.AreEqual("second", card.Name);
    }

    [TestMethod]
    [DataRow(true, DisplayName = "閉じられた機材")]
    [DataRow(false, DisplayName = "時間切れ")]
    public void 機材が閉じられたときと時間切れのときも繋ぎ直す(bool closed)
    {
        var first = new FakeLink("first", _ => throw (closed ? new ObjectDisposedException("usb 2-2.4.3") : new TimeoutException("時間切れ")));
        var second = new FakeLink("second");
        var finds = 0;
        using var card = BCas.Open(() => ++finds == 1 ? [Candidate(first)] : [Candidate(second)]);

        Assert.AreEqual(0x0200, card.Ecm(SampleEcm).Code);
        Assert.AreEqual(2, finds);
        Assert.IsTrue(first.Disposed);
        Assert.AreEqual("second", card.Name);
    }

    [TestMethod]
    public void 閉じられた機材に繋ぎ直しても駄目なら理由を日本語の例外にする()
    {
        static FakeLink Closed(string name) => new(name, _ => throw new ObjectDisposedException("usb 2-2.4.3"));
        using var card = BCas.Open(() => [Candidate(Closed("closed"))]);

        var error = Assert.Throws<IOException>(() => card.Ecm(SampleEcm));

        Assert.AreEqual("カードとやり取りできません (機材が閉じられました / 繋ぎ直しても: 機材が閉じられました)", error.Message);
        Assert.AreEqual("", card.Name);
    }

    [TestMethod]
    public void 繋ぎ直しても駄目なら例外にして次の呼び出しでまた探す()
    {
        var broken = new FakeLink("broken", _ => throw new IOException("USB が外れました"));
        var finds = 0;
        var clock = new StepClock();
        using var card = BCas.Open(() =>
        {
            finds++;
            return finds == 2 ? [] : [Candidate(finds == 1 ? broken : new FakeLink("back"))];
        }, clock);

        var error = Assert.Throws<IOException>(() => card.Ecm(SampleEcm));
        Assert.Contains("カードとやり取りできません", error.Message);
        Assert.Contains("カードリーダーが見つかりません", error.Message);
        Assert.AreEqual("", card.Name);

        // しばらくは探し直さずに同じ理由で断る (全部のストリームが順番にリーダーを開き直さない)
        var soon = Assert.Throws<IOException>(() => card.Ecm(SampleEcm));
        Assert.Contains("カードリーダーが見つかりません", soon.Message);
        Assert.AreEqual(2, finds);

        // 挿し直した。間を置いた次の ECM は読める
        clock.Now += BCas.RetryAfter;
        Assert.AreEqual(0x0200, card.Ecm(SampleEcm).Code);
        Assert.AreEqual("back", card.Name);
    }

    /// <summary>起動の直後に NTP が時刻を戻しても、戻ったぶんを待たずに探し直し、古い応答も返さない</summary>
    [TestMethod]
    public void 時刻が戻っても_探し直しとキャッシュの期限は経過時間で決める()
    {
        var clock = new StepClock();
        var link = new FakeLink("reader");
        var finds = 0;
        using var card = BCas.Open(() => ++finds == 2 ? [] : [Candidate(finds == 1 ? new FakeLink("broken", _ => throw new IOException("USB が外れました")) : link)], clock);
        Assert.Throws<IOException>(() => card.Ecm(SampleEcm));

        clock.Adjusted = TimeSpan.FromHours(-9);
        clock.Now += BCas.RetryAfter;
        card.Ecm(SampleEcm);
        Assert.AreEqual(1, EcmsSent(link));

        clock.Adjusted = TimeSpan.FromHours(-18);
        clock.Now += TimeSpan.FromSeconds(4);
        card.Ecm(SampleEcm);
        Assert.AreEqual(2, EcmsSent(link));
    }

    [TestMethod]
    public void 同じ_ECM_は_3_秒のあいだカードに問い合わせない()
    {
        var clock = new StepClock();
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)], clock);

        card.Ecm(SampleEcm);
        clock.Now += TimeSpan.FromSeconds(2);
        var cached = card.Ecm(SampleEcm);
        Assert.AreEqual(1, EcmsSent(link));
        Assert.AreEqual(0x0200, cached.Code);

        card.Ecm([.. SampleEcm[..^1], 0xff]);  // 違う ECM は問い合わせる
        Assert.AreEqual(2, EcmsSent(link));

        clock.Now += TimeSpan.FromSeconds(2);
        card.Ecm(SampleEcm);  // 古くなったら問い合わせ直す
        Assert.AreEqual(3, EcmsSent(link));
    }

    [TestMethod]
    public async Task 同時に呼ばれてもカードには順番に触る()
    {
        var link = new FakeLink("reader");
        // 時計は止めておく。混んだ CI で 64 本が 3 秒を跨ぐと、キャッシュした応答が切れて数が合わなくなる
        using var card = BCas.Open(() => [Candidate(link)], new StepClock());

        var ecms = Enumerable.Range(0, 32).Select(n => new byte[] { 0x80, (byte)n, 0x01, 0x02 }).ToArray();
        await Task.WhenAll(Enumerable.Range(0, 64).Select(n => Task.Run(() => card.Ecm(ecms[n % ecms.Length]))));

        Assert.AreEqual(0, link.Overlapped);
        // 同じ ECM の要求が同時に来ても、カードに問い合わせるのは 1 回ずつ
        Assert.AreEqual(ecms.Length, EcmsSent(link));
    }

    /// <summary>キャッシュした応答を返したら、そのことを示す (選局の内訳の記録。鍵は同じ)</summary>
    [TestMethod]
    public void キャッシュした応答はそのことを示す()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)], new StepClock());

        var first = card.Ecm(SampleEcm);
        var again = card.Ecm(SampleEcm);

        Assert.IsFalse(first.Cached);
        Assert.IsTrue(again.Cached);
        Assert.AreSequenceEqual(first.Odd, again.Odd);
        Assert.AreEqual(1, EcmsSent(link));
    }

    [TestMethod]
    public void 長すぎる_ECM_は送らない()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);

        Assert.Throws<IOException>(() => card.Ecm(new byte[256]));
        Assert.Throws<IOException>(() => card.Ecm([]));
        Assert.AreEqual(0, EcmsSent(link));
    }

    /// <summary>起動したときに開いておけば、最初の選局はカードを開かずにカードの定数を受け取れる (LocalCard.Warm)</summary>
    [TestMethod]
    public void 起動したときに開いたカードを最初の選局で使う()
    {
        var link = new FakeLink("reader");
        var opened = 0;
        var local = new LocalCard(open: () =>
        {
            opened++;
            return BCas.Open(() => [Candidate(link)]);
        });

        local.Warm();
        Assert.AreEqual(1, opened);
        Assert.AreEqual("reader", local.Name);

        var sent = link.Sent.Count;
        Assert.AreEqual(5, local.Init().CaSystemId);
        local.Warm();
        Assert.AreEqual(1, opened);
        Assert.AreEqual(sent, link.Sent.Count);
    }

    /// <summary>
    /// **起動したときに開けなくても、最初の選局は探し直す。** 起動の直後に開けなかっただけで、
    /// <see cref="BCas.RetryAfter"/> のあいだ断り続けない
    /// </summary>
    [TestMethod]
    public void 起動したときに開けなくても最初の選局で探し直す()
    {
        var link = new FakeLink("reader");
        var ready = false;
        var opened = 0;
        var local = new LocalCard(open: () =>
        {
            opened++;
            return ready ? BCas.Open(() => [Candidate(link)]) : throw new IOException("カードリーダーが見つかりません");
        });

        local.Warm();
        Assert.AreEqual("", local.Name);

        ready = true;
        Assert.AreEqual(5, local.Init().CaSystemId);
        Assert.AreEqual(2, opened);
    }

    /// <summary>開けなかったあとは <see cref="BCas.RetryAfter"/> のあいだ探さずに同じ理由で断り、過ぎたら探し直す (時計は差し替えられる)</summary>
    [TestMethod]
    public void 開けなかったあとは間を置いてから探し直す()
    {
        var clock = new StepClock();
        var link = new FakeLink("reader");
        var ready = false;
        var opened = 0;
        var local = new LocalCard(open: () =>
        {
            opened++;
            return ready ? BCas.Open(() => [Candidate(link)]) : throw new IOException("カードリーダーが見つかりません");
        }, clock: clock);

        Assert.Throws<IOException>(() => local.Init());
        ready = true;
        clock.Now += BCas.RetryAfter - TimeSpan.FromSeconds(1);
        Assert.Throws<IOException>(() => local.Init());
        Assert.AreEqual(1, opened);

        // 時刻が戻っても、待つのは残りの 1 秒だけ
        clock.Adjusted = TimeSpan.FromHours(-9);
        clock.Now += TimeSpan.FromSeconds(1);
        Assert.AreEqual(5, local.Init().CaSystemId);
        Assert.AreEqual(2, opened);
    }

    /*
     * EMM 受信 (90 36)。契約の更新を渡す
     */
    private static readonly byte[] SamplePayload = [0x00, 0x01, 0x23, 0x45, 0x67, 0x89, 0x12, .. Enumerable.Range(0, 0x12).Select(b => (byte)b)];

    [TestMethod]
    public void EMM_は_90_36_で送り_返り値は_5_から_6_バイト目で読む()
    {
        var link = new FakeLink("reader") { Emm = _ => ConfirmResponse(0xA107) };
        using var card = BCas.Open(() => [Candidate(link)]);

        var code = card.Emm(SamplePayload);

        Assert.AreEqual(0xA107, code);
        var apdu = link.Sent.Last();
        Assert.AreSequenceEqual(new byte[] { 0x90, 0x36, 0x00, 0x00, (byte)SamplePayload.Length }, apdu[..5]);
        Assert.AreSequenceEqual(SamplePayload, apdu[5..^1]);
        Assert.AreEqual((byte)0x00, apdu[^1]);
        Assert.AreEqual(SamplePayload.Length + 6, apdu.Length);
    }

    [TestMethod]
    public void EMM_の短い応答は_2_回まで送り直す()
    {
        var link = new FakeLink("reader");
        var attempts = 0;
        link.Emm = _ => ++attempts < 3 ? [0x90, 0x00] : ConfirmResponse(0x2100);
        using var card = BCas.Open(() => [Candidate(link)]);

        Assert.AreEqual(0x2100, card.Emm(SamplePayload));
        Assert.AreEqual(3, attempts);

        // 3 回とも短ければ、繋ぎ直さずに断る
        attempts = 0;
        link.Emm = _ =>
        {
            attempts++;
            return [0x90, 0x00];
        };
        Assert.Throws<CardRefusedException>(() => card.Emm(SamplePayload));
        Assert.AreEqual(3, attempts);
        Assert.AreEqual(1, link.Resets);
    }

    [TestMethod]
    [DataRow(12)]
    [DataRow(256)]
    public void 長さのおかしい_EMM_は送らない(int length)
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);

        Assert.Throws<IOException>(() => card.Emm(new byte[length]));
        Assert.AreEqual(0, link.Sent.Count(apdu => apdu[1] == 0x36));
    }

    [TestMethod]
    public void EMM_を受け入れたらキャッシュした_ECM_の応答を捨てる()
    {
        var link = new FakeLink("reader");
        using var card = BCas.Open(() => [Candidate(link)]);

        card.Ecm(SampleEcm);
        card.Ecm(SampleEcm);
        Assert.AreEqual(1, EcmsSent(link));

        // 受け入れなかったときはキャッシュを残す
        link.Emm = _ => ConfirmResponse(0xA102);
        card.Emm(SamplePayload);
        card.Ecm(SampleEcm);
        Assert.AreEqual(1, EcmsSent(link));

        link.Emm = _ => ConfirmResponse(0x2100);
        card.Emm(SamplePayload);
        card.Ecm(SampleEcm);
        Assert.AreEqual(2, EcmsSent(link));
    }
}
