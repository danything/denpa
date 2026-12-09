using System.Globalization;
using System.Text.RegularExpressions;

namespace Denpa.Agent;

/// <summary>
/// 選局表。**チャンネル名を周波数に直す。** 値は <a href="https://github.com/kazuki0824/recisdb-rs">recisdb-rs</a> の
/// <c>channels.rs</c> と <c>dvbv5_channels_isdbs.conf</c> から取った (J.83B の <c>H01</c>〜<c>H105</c> と ISDB-C は CXD2856 の仕様書 7.1・8.2 から)。
/// **地上波と J.83B と ISDB-C は Hz、衛星は kHz** (DVB API の決まり。取り違えても ioctl は通り、同期しないだけ)。docs/agent.md「選局表」
///
/// <para>
/// **衛星は名前だけで選局できる。** 名前に中継器と TSID が入っている (<c>BS15:16625</c>)。中継器の周波数は規格で
/// 決まっていて再編でも変わらないので式で出し、TSID はそのまま復調器に渡す。控え (<c>channels.json</c>) は読まない。
/// どの中継器にどの TSID があるかは denpa が放送の NIT から決める (<c>src/lib/server/satellite.ts</c>)
/// </para>
/// </summary>
public static partial class ChannelTable
{
    /// <summary>`linux/dvb/frontend.h` の <c>SYS_ISDBT</c></summary>
    public const int SysIsdbt = 8;

    /// <summary>`linux/dvb/frontend.h` の <c>SYS_ISDBS</c></summary>
    public const int SysIsdbs = 9;

    /// <summary>`linux/dvb/frontend.h` の <c>SYS_DVBC_ANNEX_B</c> (J.83 Annex B。スカパー！プレミアムサービス光)</summary>
    public const int SysDvbcAnnexB = 2;

    /// <summary>`linux/dvb/frontend.h` の <c>SYS_DVBC_ANNEX_A</c> (J.83 Annex A。DVB-C)。DVB の機材が Annex C を持たないときに ISDB-C を選局する方式 (<see cref="DvbTuner"/>)</summary>
    public const int SysDvbcAnnexA = 1;

    /// <summary>`linux/dvb/frontend.h` の <c>SYS_DVBC_ANNEX_C</c> (J.83 Annex C)。DVB の機材で ISDB-C を選局する方式 (<see cref="DvbTuner"/>)</summary>
    public const int SysDvbcAnnexC = 18;

    /// <summary>スカパー！プレミアムサービス光 (J.83B) の種別。サーバの <c>ChannelType</c> の <c>SKY</c></summary>
    public const string Sky = "SKY";

    /// <summary>
    /// `linux/dvb/frontend.h` の <c>SYS_ISDBC</c> (J.83 Annex C。ケーブルテレビのトランスモジュレーション方式。CXD2856 の仕様書 8)。
    /// 選局表の中の印で、DVB の機材にはこの値を渡さず、<see cref="SysDvbcAnnexC"/> か <see cref="SysDvbcAnnexA"/> で選局する (<see cref="DvbTuner"/>)
    /// </summary>
    public const int SysIsdbc = 10;

    /// <summary>ケーブルテレビのトランスモジュレーション方式 (ISDB-C) の種別。サーバの <c>ChannelType</c> の <c>CATV</c> (画面では「ケーブル」)</summary>
    public const string Catv = "CATV";

    /// <summary>TS を選り分けない (<c>NO_STREAM_ID_FILTER</c>)</summary>
    public const uint NoStreamId = ~0U;

    /// <summary>
    /// 1 つの物理チャンネルを選局するのに要るもの、全部。
    /// </summary>
    /// <param name="Type">denpa の種別 (GR / BS / CS / CATV / SKY)</param>
    /// <param name="Delivery">DVB の方式 (<see cref="SysIsdbt"/> / <see cref="SysIsdbs"/> / <see cref="SysDvbcAnnexB"/> / <see cref="SysIsdbc"/>)</param>
    /// <param name="Frequency">**地上波と J.83B と ISDB-C は Hz、衛星は kHz**</param>
    /// <param name="StreamId">
    /// 復調器に渡す TSID。BS で名前に TSID があるときだけ入る。無ければ <see cref="NoStreamId"/> (選り分けない) で、
    /// その中継器の先頭の TS が来る (denpa が NIT を読むときに選局する <c>BS15</c> はこれ)
    /// </param>
    /// <param name="ShiftedFrequency">
    /// J.83B と ISDB-C で、ずらして送られることがあるチャンネルの、ずらした周波数 (Hz)。ほかは null。
    /// どちらで送られているかは選局するまで分からないので、受ける側が両方を試す (<see cref="It930xTuner"/>・<see cref="DvbTuner"/>・<see cref="XboxOneTuner"/>)
    /// </param>
    /// <param name="TsmfIndex">
    /// ISDB-C で受ける TS。TSMF のフレームにある有効な TS を、相対 TS 番号の小さい順に並べたときの何本目か (0〜14。CXD2856 の仕様書 8.7)。
    /// 名前に <c>:2</c> のように付いているときだけ入り、無ければ 0。ほかの方式では使わない
    /// </param>
    public sealed record Tuning(
        string Type, int Delivery, uint Frequency, uint StreamId, uint? ShiftedFrequency = null, int TsmfIndex = 0)
    {
        public bool Satellite => Delivery == SysIsdbs;

        /// <summary>J.83B (スカパー！プレミアムサービス光)</summary>
        public bool Cable => Delivery == SysDvbcAnnexB;

        /// <summary>ISDB-C (J.83 Annex C。ケーブルテレビのトランスモジュレーション方式)。J.83B (<see cref="Cable"/>) とは別の方式</summary>
        public bool IsdbC => Delivery == SysIsdbc;
    }

    /// <summary>地上波とケーブルの周波数 (Hz) を、復調器やチューナーに渡す中心周波数の kHz に丸める (衛星の周波数ははじめから kHz。CXD2856 の仕様書 5.1、TC90522 の仕様書 4.1)</summary>
    public static uint Khz(uint hertz) => (uint)((hertz + 500UL) / 1000);

    /// <summary>
    /// チャンネル名を読む。**読めなければ null。**
    ///
    /// <para>
    /// <c>T13</c>–<c>T62</c> / <c>C13</c>–<c>C63</c> (ケーブルテレビのパススルー。種別は GR) / <c>BS01</c>–<c>BS23</c> / <c>CS02</c>–<c>CS24</c> /
    /// <c>H01</c>–<c>H105</c> (スカパー！プレミアムサービス光。J.83B) /
    /// <c>QC13</c>–<c>QC63</c>・<c>QU13</c>–<c>QU62</c>・<c>QV1</c>–<c>QV12</c> (ISDB-C。種別 <c>CATV</c>。CATV・UHF・VHF の帯域)。
    /// <c>QF90000</c>–<c>QF770000</c> は ISDB-C の中心周波数を kHz で直に指す。
    /// ISDB-C は <c>:k</c> を付けて TSMF の TS を指す (<c>QC30:2</c>。有効な TS の 0〜14 本目)。付けなければ 0 本目。
    /// 衛星は <c>:TSID</c> を付けて TS を指す (<c>BS15:16625</c>)。付けなければ中継器の先頭の TS。
    /// 衛星は BS が奇数、CS が偶数で、**BS-7 と BS-17 だけは受け取らない。**
    /// BS-7 と BS-17 は 4K/8K (ISDB-S3) で、この構成のチューナーでは復調できない。
    /// </para>
    /// </summary>
    public static Tuning? Parse(string name)
    {
        if (name.StartsWith("T", StringComparison.Ordinal))
        {
            if (!Number(name[1..], out var channel) || channel is < 13 or > 62) return null;
            // UHF 13-62ch。1/7 MHz のずれは放送のとおりで、丸めない
            return new Tuning("GR", SysIsdbt, (uint)(473142857 + (channel - 13) * 6000000), NoStreamId);
        }

        if (name.StartsWith("C", StringComparison.Ordinal) && !name.StartsWith("CS", StringComparison.Ordinal))
        {
            /*
             * CATV の周波数変換パススルー。地デジの電波をそのまま CATV のチャンネルの周波数に移して送るので、
             * 選局は地上波と同じで周波数だけが違う。ミッドバンド C13〜C22 (108〜170 MHz。C22 だけは 2 MHz 上の 164〜170 MHz) と
             * スーパーハイバンド C23〜C63 (222〜468 MHz)。真ん中から 1/7 MHz ずれるのも地上波と同じ
             */
            if (!Number(name[1..], out var channel) || channel is < 13 or > 63) return null;
            var center = channel switch
            {
                <= 21 => 111000000 + (channel - 13) * 6000000,
                22 => 167000000,
                _ => 225000000 + (channel - 23) * 6000000,
            };
            return new Tuning("GR", SysIsdbt, (uint)(center + 142857), NoStreamId);
        }

        if (name.StartsWith("H", StringComparison.Ordinal))
        {
            /*
             * スカパー！プレミアムサービス光 (J.83B)。93.25 MHz から 6.5 MHz おきに H01〜H105 (769.25 MHz まで) の中心周波数で、
             * CATV と違って 1/7 MHz はずらさない (CXD2856 の仕様書 7.1。Digital Devices のドライバの表と同じとされる並び)。
             * 地域によってずらして送られるもの (H11〜H12 は +1 MHz、H26〜H28 は +4 MHz、H44 は +2.2 MHz) は、ずらした周波数も持つ
             */
            if (!Number(name[1..], out var channel) || channel is < 1 or > 105) return null;
            var shift = channel switch
            {
                11 or 12 => 1_000_000u,
                >= 26 and <= 28 => 4_000_000u,
                44 => 2_200_000u,
                _ => 0u,
            };
            var center = (uint)(93_250_000 + (channel - 1) * 6_500_000);
            return new Tuning(Sky, SysDvbcAnnexB, center, NoStreamId, ShiftedFrequency: shift == 0 ? null : center + shift);
        }

        if (name.StartsWith("Q", StringComparison.Ordinal))
        {
            /*
             * ISDB-C (ケーブルテレビのトランスモジュレーション方式)。中心周波数で、地上波や CATV のパススルー (C13〜C63) と違って 1/7 MHz は足さない (CXD2856 の仕様書 8.2)。
             * QC は CATV の帯域 (C13〜C63)、QU は UHF 13〜62、QV は VHF 1〜12。C22 と VHF 4〜7 は 6 MHz おきの並びから 2 MHz ずれている。
             * C24〜C27 は、2 MHz ずらした周波数を載せた資料もあるので (どちらで送られているかは未確認)、ずらした周波数も持つ (CXD2856 の仕様書 8.2 の推定の使い方)。
             * QF<kHz> は中心周波数を直に指す (QF246500)。ケーブル局の NIT に、この並びに無い周波数が載っていたときに denpa が使う
             */
            if (name.Length < 3) return null;
            var body = name[2..];
            var index = 0;
            var colon = body.IndexOf(':');
            if (colon >= 0)
            {
                if (!Number(body[(colon + 1)..], out index, digits: 2) || index > TsmfSelector.MaxIndex) return null;
                body = body[..colon];
            }
            if (name[1] == 'F')
            {
                if (!Number(body, out var direct, digits: 6) || direct is < DirectMinKhz or > DirectMaxKhz) return null;
                return new Tuning(Catv, SysIsdbc, (uint)direct * 1000, NoStreamId, TsmfIndex: index);
            }
            if (!Number(body, out var channel)) return null;
            uint? khz = name[1] switch
            {
                'C' => channel switch
                {
                    >= 13 and <= 21 => (uint)(111_000 + 6_000 * (channel - 13)),
                    22 => 167_000u,
                    >= 23 and <= 63 => (uint)(225_000 + 6_000 * (channel - 23)),
                    _ => null,
                },
                'U' => channel is >= 13 and <= 62 ? (uint)(473_000 + 6_000 * (channel - 13)) : null,
                'V' => channel switch
                {
                    >= 1 and <= 3 => (uint)(93_000 + 6_000 * (channel - 1)),
                    >= 4 and <= 7 => (uint)(173_000 + 6_000 * (channel - 4)),
                    >= 8 and <= 12 => (uint)(195_000 + 6_000 * (channel - 8)),
                    _ => null,
                },
                _ => null,
            };
            if (khz is not { } center) return null;
            var shifted = name[1] == 'C' && channel is >= 24 and <= 27;
            return new Tuning(Catv, SysIsdbc, center * 1000, NoStreamId, ShiftedFrequency: shifted ? (center + 2_000) * 1000 : null, TsmfIndex: index);
        }

        if (name.StartsWith("BS", StringComparison.Ordinal))
        {
            if (!Satellite(name[2..], out var channel, out var tsid)) return null;
            if (channel is < 1 or > 23 || channel % 2 == 0) return null;
            if (channel is 7 or 17) return null;  // ISDB-S3 (4K/8K)。この復調では受からない

            var index = channel / 2;  // BS01 -> 0 … BS23 -> 11
            return new Tuning("BS", SysIsdbs, (uint)(1049480 + 38360 * index), tsid);
        }

        if (name.StartsWith("CS", StringComparison.Ordinal))
        {
            if (!Satellite(name[2..], out var channel, out _)) return null;
            if (channel is < 2 or > 24 || channel % 2 != 0) return null;

            // CS は 1 つの中継器に 1 本しか入っていない。TSID は名前で TS を見分けるためだけにあり、選り分けない
            return new Tuning("CS", SysIsdbs, (uint)(1613000 + 40000 * (channel / 2 - 1)), NoStreamId);
        }

        return null;
    }

    /// <summary>
    /// 選局表に無い名前 (<see cref="Parse"/> が null を返した名前) を断る文。
    /// **前のバージョンの衛星の名前 (相対の番号の <c>BS15_0</c>) には、denpa が作り直すまで選局できないことを添える。**
    /// denpa は衛星を受けられるチューナーで放送の一覧を読めたときに作り直すので、読めない間はこの名前の選局が続く
    /// (PX-W3PE4 が溢れたままで作り直せず、「選局表にありません」だけでは、どこに古い名前が残っているのかが分からなかった。#1578)
    /// </summary>
    public static string NotInTable(string name) => LegacySatellite().IsMatch(name)
        ? $"{name} は前のバージョンの衛星のチャンネルの名前 (相対の番号) で、選局できません。denpa が衛星の放送の一覧を読めると、新しい名前 (BS15:16625 の形) で作り直します"
        : $"{name} は選局表にありません";

    /// <summary>前のバージョンの衛星の名前 (<c>BS15_0</c>・<c>CS02_0</c>)</summary>
    [GeneratedRegex(@"^(?:BS|CS)\d{2}_\d+$")]
    private static partial Regex LegacySatellite();

    /// <summary>
    /// 衛星の名前の、種別の後ろ (<c>15:16625</c> か <c>15</c>)。TSID は 1〜65535。付いていなければ <see cref="NoStreamId"/>
    /// </summary>
    private static bool Satellite(string body, out int channel, out uint tsid)
    {
        tsid = NoStreamId;
        channel = 0;
        var colon = body.IndexOf(':');
        if (colon < 0) return Number(body, out channel);
        if (!Number(body[..colon], out channel)) return false;
        if (!Number(body[(colon + 1)..], out var value, digits: 5) || value is < 1 or > 65535) return false;
        tsid = (uint)value;
        return true;
    }

    /// <summary>
    /// <c>QF&lt;kHz&gt;</c> で選局できる周波数の範囲 (kHz)。VHF 1ch の下端 (90 MHz) から UHF 62ch の上端 (770 MHz) まで。
    /// ケーブルの選局表の並び (<c>QV1</c>〜<c>QU62</c>) が収まる範囲と同じ
    /// </summary>
    private const int DirectMinKhz = 90_000;
    private const int DirectMaxKhz = 770_000;

    /// <summary><paramref name="digits"/> 桁までの数字だけの文字列を読む</summary>
    private static bool Number(string text, out int value, int digits = 3)
    {
        // 0 詰めは許す (`BS01` と `BS1` は同じもの)。それ以外は受け取らない
        value = 0;
        return text.Length > 0 && text.Length <= digits
            && text.All(char.IsAsciiDigit)
            && int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value);
    }
}
