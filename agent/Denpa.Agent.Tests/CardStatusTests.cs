using System.Diagnostics;

namespace Denpa.Agent.Tests;

/*
 * 画面の「カードリーダー」の表 (Card.cs の Local / Remote / Report)。
 *
 * 本物のリーダーは無い。INT と IDI に応答する接続を置き、**使っているリーダーを
 * 開き直さない**ことと、予備・カードなし・壊れたリーダーがそれぞれの行になることを確かめる。
 */
[TestClass]
public class CardStatusTests
{
    // カードの番号は必ず架空のものにする (本物のカードの番号を載せない)
    private static readonly CardInit Using = new(new byte[32], new byte[8], 5, [1234567890]);

    /// <summary>INT (返り値 0x2100) と IDI (番号 <paramref name="id"/>) に応答する接続</summary>
    private sealed class FakeLink(string name, long id) : ICardLink
    {
        public string Name { get; } = name;

        public byte[] Reset() => [0x3b];

        public byte[] Transmit(ReadOnlySpan<byte> apdu)
        {
            if (apdu[1] == 0x30)
            {
                var init = new byte[59];
                init[4] = 0x21;
                init[57] = 0x90;
                return init;
            }
            var idi = new byte[19];
            idi[6] = 1;
            for (var at = 0; at < 6; at++) idi[9 + at] = (byte)(id >> (8 * (5 - at)));
            idi[17] = 0x90;
            return idi;
        }

        public void Dispose() { }
    }

    private static CardLinkCandidate Present(string name, long id) => new(name, () => new FakeLink(name, id));

    private static CardLinkCandidate Failing(string name, Exception error) => new(name, () => throw error);

    [TestMethod]
    public void 使っているリーダーは開かず予備だけ確かめる()
    {
        CardLinkCandidate[] found =
        [
            Present("PLEX PX-MLT5PE 4-12.1 Card Reader", 1),
            new("Gemplus (usb 4-11)", () => throw new InvalidOperationException("使っているリーダーを開き直しました")),
            Failing("空のリーダー (usb 1-2)", new CardAbsentException("空のリーダー にカードが挿さっていません")),
            Failing("壊れたリーダー (usb 1-3)", new IOException("別のプロセスがリーダーを使っています")),
        ];

        var survey = Card.Local(() => Using, () => "Gemplus (usb 4-11)", () => found, TimeSpan.FromSeconds(5));
        var report = Card.Report(survey, ["PT3-T1", "PT3-S1"]);

        Assert.IsTrue(report["ok"]!.GetValue<bool>());
        Assert.AreEqual("", report["message"]!.GetValue<string>());
        Assert.AreEqual("local", report["source"]!.GetValue<string>());

        var rows = report["readers"]!.AsArray();
        // 並びは見つけた順のまま
        Assert.AreSequenceEqual(found.Select(candidate => candidate.Name).ToArray(), rows.Select(row => row!["name"]!.GetValue<string>()).ToArray(), SequenceOrder.InAnyOrder);

        var standby = rows[0]!;
        Assert.IsTrue(standby["card"]!.GetValue<bool>());
        Assert.IsFalse(standby["active"]!.GetValue<bool>());
        Assert.AreEqual("0000000000000001", standby["ids"]![0]!.GetValue<string>());
        Assert.AreEqual(0, standby["tuners"]!.AsArray().Count);

        var active = rows[1]!;
        Assert.IsTrue(active["active"]!.GetValue<bool>());
        Assert.AreEqual("0000001234567890", active["ids"]![0]!.GetValue<string>());
        Assert.AreSequenceEqual(new[] { "PT3-T1", "PT3-S1" }, active["tuners"]!.AsArray().Select(name => name!.GetValue<string>()).ToArray(), SequenceOrder.InAnyOrder);
        Assert.IsFalse(active.AsObject().ContainsKey("error"));

        // 挿さっていないだけなら「エラー」にしない
        var empty = rows[2]!;
        Assert.IsFalse(empty["card"]!.GetValue<bool>());
        Assert.IsFalse(empty.AsObject().ContainsKey("error"));

        var broken = rows[3]!;
        Assert.IsFalse(broken["card"]!.GetValue<bool>());
        Assert.AreEqual("別のプロセスがリーダーを使っています", broken["error"]!.GetValue<string>());
    }

    [TestMethod]
    public void リーダーが無ければそう返す()
    {
        var survey = Card.Local(
            () => throw new IOException("カードリーダーが見つかりません"), () => "", () => [], TimeSpan.FromSeconds(5));
        var report = Card.Report(survey, []);
        Assert.IsFalse(report["ok"]!.GetValue<bool>());
        Assert.AreEqual("カードリーダーが見つかりません", report["message"]!.GetValue<string>());
        Assert.AreEqual(0, report["readers"]!.AsArray().Count);
    }

    [TestMethod]
    public void どこにも挿さっていなければそう返す()
    {
        CardLinkCandidate[] found = [Failing("空 (usb 1-2)", new CardAbsentException("挿さっていません"))];
        var survey = Card.Local(
            () => throw new CardsUnreadableException([new("空 (usb 1-2)", "空 (usb 1-2) にカードが挿さっていません", true)]),
            () => "", () => found, TimeSpan.FromSeconds(5));
        Assert.IsFalse(survey.Ok);
        Assert.AreEqual("どのカードリーダーにもカードが挿さっていません", survey.Message);
    }

    [TestMethod]
    public void 読めないカードしか無ければ理由は表に出す()
    {
        CardLinkCandidate[] found = [Failing("壊れた (usb 1-3)", new IOException("INT を断られました"))];
        var survey = Card.Local(
            () => throw new CardsUnreadableException([new("壊れた (usb 1-3)", "INT を断られました", false)]),
            () => "", () => found, TimeSpan.FromSeconds(5));
        Assert.AreEqual("どのカードリーダーでもカードを読めません", survey.Message);
        Assert.AreEqual("INT を断られました", survey.Readers[0].Error);
    }

    /// <summary>
    /// **INT が通らないときはリーダーを開かない。** 予備のリーダーを確かめている間は繋ぎ直しがリーダーを開けず、
    /// 画面を開くたびにそれが続いて、カードが二度と読めなくなった (実機)
    /// </summary>
    [TestMethod]
    public void INT_が通らないときはリーダーを開かない()
    {
        var opened = 0;
        CardLinkCandidate[] found = [new("Gemplus (usb 4-11)", () =>
        {
            Interlocked.Increment(ref opened);
            throw new IOException("開いてはいけない");
        })];
        var survey = Card.Local(
            () => throw new CardsUnreadableException([new("Gemplus (usb 4-11)", "リーダーが応答しません", false)]),
            () => "", () => found, TimeSpan.FromSeconds(5));
        Assert.AreEqual(0, opened);
        Assert.AreEqual("リーダーが応答しません", survey.Readers[0].Error);
    }

    [TestMethod]
    public void 固まったリーダーは待たずにその行だけ理由を出す()
    {
        using var release = new ManualResetEventSlim();
        CardLinkCandidate[] found =
        [
            new("固まった (usb 2-1)", () =>
            {
                release.Wait(TestContext.CancellationToken);
                throw new IOException("遅れて断りました");
            }),
            Present("予備 (usb 2-2)", 7),
        ];

        var clock = Stopwatch.StartNew();
        var survey = Card.Local(() => Using, () => "使っている", () => found, TimeSpan.FromMilliseconds(300));
        release.Set();

        Assert.IsLessThan(TimeSpan.FromSeconds(2), clock.Elapsed);
        // 使っているものは探し直しに出なくても出す
        Assert.AreSequenceEqual(new[] { "使っている", "固まった (usb 2-1)", "予備 (usb 2-2)" }, survey.Readers.Select(reader => reader.Name).ToArray(), SequenceOrder.InAnyOrder);
        Assert.Contains("応答しません", survey.Readers[1].Error!);
        Assert.IsTrue(survey.Readers[2].Card);
    }

    [TestMethod]
    public void 配る側から受け取っているときはその相手と番号を返す()
    {
        var report = Card.Report(Card.Remote("http://card:25253", () => Using), ["PT3-T1"]);
        Assert.AreEqual("remote", report["source"]!.GetValue<string>());
        Assert.AreEqual("http://card:25253", report["remote"]!.GetValue<string>());
        Assert.IsTrue(report["ok"]!.GetValue<bool>());
        Assert.AreEqual("0000001234567890", report["ids"]![0]!.GetValue<string>());
        Assert.AreEqual("PT3-T1", report["tuners"]![0]!.GetValue<string>());
        Assert.AreEqual(0, report["readers"]!.AsArray().Count);

        var down = Card.Remote("http://card:25253", () => throw new IOException("鍵を配る拠点からカードの情報を受け取れません (503)"));
        Assert.IsFalse(down.Ok);
        Assert.Contains("503", down.Message);
    }

    public TestContext TestContext { get; set; }
}
