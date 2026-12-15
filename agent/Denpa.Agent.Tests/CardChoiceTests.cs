namespace Denpa.Agent.Tests;

/*
 * 使わないカードリーダー (CardChoice.cs・CardLinks.Without・Card.WithDisabled・BCas.Release)。
 * 本物のリーダーは無い。候補と偽の接続を並べて、外れる候補・画面に返す行・繋ぎ直しを確かめる
 */
[TestClass]
public class CardChoiceTests
{
    /// <summary>INT (返り値 0x2100) と IDI に応答する接続。閉じたかを数える</summary>
    private sealed class FakeLink(string name) : ICardLink
    {
        public string Name { get; } = name;
        public int Closed { get; private set; }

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
            idi[17] = 0x90;
            return idi;
        }

        public void Dispose() => Closed++;
    }

    private static CardLinkCandidate Never(string name, string? device = null) =>
        new(name, () => throw new InvalidOperationException("開かない"), device);

    [TestMethod]
    public void 使わないリーダーは候補に入れない()
    {
        IReadOnlyList<CardLinkCandidate> found = [Never("Gemplus (usb 3-11)"), Never("PIXELA PIX-DT295 3-5 Card Reader", "dt295:3-5")];
        Assert.AreSequenceEqual(new[] { "Gemplus (usb 3-11)" }, CardLinks.Without(found, new HashSet<string> { "PIXELA PIX-DT295 3-5 Card Reader" }).Select(c => c.Name).ToArray(), SequenceOrder.InAnyOrder);
        Assert.AreEqual(2, CardLinks.Without(found, new HashSet<string>()).Count);
    }

    [TestMethod]
    public void 使わないリーダーは開かずに後ろへ足す()
    {
        var survey = new CardSurvey(true, "", [new ReaderState("Gemplus (usb 3-11)", [1], true, null)], [1], null);
        var off = new HashSet<string> { "PIXELA PIX-DT295 3-5 Card Reader", "抜いたリーダー" };
        var shown = Card.WithDisabled(survey, off, () => [Never("Gemplus (usb 3-11)"), Never("PIXELA PIX-DT295 3-5 Card Reader", "dt295:3-5")]);

        // 挿さっていないもの (抜いたリーダー) は足さない
        Assert.AreSequenceEqual(new[] { "Gemplus (usb 3-11)", "PIXELA PIX-DT295 3-5 Card Reader" }, shown.Readers.Select(r => r.Name).ToArray(), SequenceOrder.InAnyOrder);
        Assert.AreEqual("Gemplus (usb 3-11)", shown.Readers[0].Name);
        Assert.IsTrue(shown.Readers[1].Disabled);
        Assert.IsFalse(shown.Readers[1].Card);
        Assert.AreEqual("", shown.Message);
    }

    [TestMethod]
    public void 全部オフなら見つからないと返さない()
    {
        var survey = new CardSurvey(false, "カードリーダーが見つかりません", [], [], null);
        var shown = Card.WithDisabled(survey, new HashSet<string> { "Gemplus (usb 3-11)" }, () => [Never("Gemplus (usb 3-11)")]);
        Assert.AreEqual("使うカードリーダーがありません。カードリーダーをオンにしてください", shown.Message);
        Assert.AreEqual(1, shown.Readers.Count);
    }

    /// <summary>**調べるコマンド (<c>--tune --decode</c>・<c>--decode-file</c>) も cards.json を読み、「使わない」にしたリーダーを探す候補から外す** (Probe.LoadCardChoice)</summary>
    [TestMethod]
    [DoNotParallelize]
    public void 調べるコマンドも使わないリーダーを外す()
    {
        var config = TunerSpecTests.Fresh();
        try
        {
            File.WriteAllText(config.CardsFile, """{"disabled":["Gemplus (usb 3-11)"]}""");
            Probe.LoadCardChoice(config);
            Assert.IsTrue(CardChoice.Disabled.Contains("Gemplus (usb 3-11)"));
            IReadOnlyList<CardLinkCandidate> found = [Never("Gemplus (usb 3-11)"), Never("SCM SCR3310 (usb 1-2)")];
            var left = CardLinks.Without(found, CardChoice.Disabled);
            Assert.AreSequenceEqual(new[] { "SCM SCR3310 (usb 1-2)" }, left.Select(candidate => candidate.Name).ToArray(), SequenceOrder.InAnyOrder);
        }
        finally
        {
            CardChoice.Set([]);
            Directory.Delete(config.Dir, recursive: true);
        }
    }

    [TestMethod]
    [DoNotParallelize]
    public void 挿さっていないリーダーの使わない設定は保存し直しても残す()
    {
        var dir = Directory.CreateTempSubdirectory("denpa-cards-");
        var file = Path.Combine(dir.FullName, "cards.json");
        try
        {
            CardChoice.Load(file);
            CardChoice.Save(["抜いたリーダー"], new HashSet<string>());
            // 画面は挿さっているリーダー (A・B) だけを送る。A を外す
            CardChoice.Save(["A"], new HashSet<string> { "A", "B" });
            Assert.AreSequenceEqual(new[] { "A", "抜いたリーダー" }, CardChoice.Disabled.Order().ToArray(), SequenceOrder.InAnyOrder);

            // 読み直しても同じ
            CardChoice.Load(file);
            Assert.AreEqual(2, CardChoice.Disabled.Count);

            // 挿さっているリーダーは、送られてこなければ使う
            CardChoice.Save([], new HashSet<string> { "A", "B", "抜いたリーダー" });
            Assert.AreEqual(0, CardChoice.Disabled.Count);
            Assert.IsFalse(File.Exists(file));
        }
        finally
        {
            CardChoice.Set([]);
            dir.Delete(true);
        }
    }

    [TestMethod]
    public void 使っているリーダーをオフにすると次のリーダーで繋ぎ直す()
    {
        var first = new FakeLink("Gemplus (usb 3-11)");
        var second = new FakeLink("PIXELA PIX-DT295 3-5 Card Reader");
        HashSet<string> disabled = [];
        var card = BCas.Open(() => CardLinks.Without([new(first.Name, () => first), new(second.Name, () => second)], disabled));
        Assert.AreEqual(first.Name, card.Name);

        disabled.Add(first.Name);
        card.Release(disabled);
        Assert.AreEqual(1, first.Closed);
        Assert.AreEqual(second.Name, card.Name);

        // 使っていないリーダーをオフにしても手放さない
        card.Release(new HashSet<string> { first.Name });
        Assert.AreEqual(second.Name, card.Name);
        Assert.AreEqual(0, second.Closed);
    }
}
