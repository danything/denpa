// denpa-asr: 標準入力の音声 (16 kHz・モノラル・16 bit の生の PCM) を文字にし、文字が出た時刻を付けて標準出力に書く。
//
// Haas-ASR (https://github.com/third-intelligence/Haas-ASR、Apache-2.0) の ondevice/gguf の部品を使う。
// 公式の haas-gguf は時刻を出さないので、エンコーダの出力をデコーダに 1 コマ (80 ms) ずつ渡し、文字が出たコマを時刻にする。
// デコーダは状態を次の呼び出しに持ち越すので、まとめて渡したときと同じ文字になる。
//
// 出力は区間ごとに 1 行の JSON: {"start":秒,"end":秒,"tokens":[[秒,"文字"],...]}
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

#include "decoder.h"
#include "encoder.h"
#include "mel.h"
#include "model.h"
#include "tokenizer.h"

namespace {

constexpr size_t kRate = 16000;
// 30 秒を超える音は、30 秒の前後 2 秒でいちばん静かな 0.1 秒の真ん中で切る (公式の既定と同じ)
constexpr size_t kChunk = 30 * kRate;
constexpr size_t kSearch = 2 * kRate;
constexpr size_t kWindow = kRate / 10;
constexpr size_t kHop = 160;
// エンコーダの 1 コマの長さ (秒)
constexpr double kStep = 0.08;
// 文字は、声が出てから少し遅れて決まる。合成音声の文頭 (16 か所) で測ると 0.18〜0.37 秒遅れたので、3 コマ早める
constexpr int kDelay = 3;
constexpr int kByte = 6;  // SentencePiece の BYTE (<0xNN>)

void quiet_log(ggml_log_level level, const char *text, void *) {
    static ggml_log_level last = GGML_LOG_LEVEL_NONE;
    if (level != GGML_LOG_LEVEL_CONT) last = level;
    if (last >= GGML_LOG_LEVEL_WARN) std::fputs(text, stderr);
}

// この CPU で動くか。組むときに許した命令 (Dockerfile) と同じものを見る
bool supported() {
#if defined(__x86_64__)
    return __builtin_cpu_supports("sse4.2") && __builtin_cpu_supports("avx") && __builtin_cpu_supports("avx2") &&
           __builtin_cpu_supports("fma") && __builtin_cpu_supports("f16c") && __builtin_cpu_supports("bmi2");
#else
    return true;
#endif
}

// いちばん静かな kWindow の始まり。公式の main.cpp の quietest_window (Apache-2.0) の、10 ms 刻みで探す側と同じ計算
size_t quietest(const float *data, size_t span) {
    const size_t frames = span / kHop, width = kWindow / kHop;
    std::vector<double> energy(frames + 1, 0.0);
    for (size_t f = 0; f < frames; ++f) {
        float sum = 0.0f;
        for (size_t k = 0; k < kHop; ++k) sum += data[f * kHop + k] * data[f * kHop + k];
        energy[f + 1] = energy[f] + (double)sum;
    }
    size_t best = 0;
    double least = std::numeric_limits<double>::infinity();
    for (size_t f = 0; f + width <= frames; ++f)
        if (const double e = energy[f + width] - energy[f]; e < least) least = e, best = f;
    return best * kHop;
}

// 読んである音の先頭の区間をどこで切るか。残りが 30 秒以内なら全部。split_at_quiet_points と同じ
size_t cut_at(const std::vector<float> &audio) {
    const size_t n = audio.size();
    if (n <= kChunk) return n;
    const size_t low = kChunk - kSearch, high = std::min(n - kWindow, kChunk + kSearch);
    if (high <= low) return kChunk;
    return low + quietest(audio.data() + low, high + kWindow - low) + kWindow / 2;
}

void write_json(const std::string &s) {
    std::putchar('"');
    for (const unsigned char c : s) {
        if (c == '"' || c == '\\') std::printf("\\%c", c);
        else if (c < 0x20) std::printf("\\u%04x", c);
        else std::putchar(c);
    }
    std::putchar('"');
}

void transcribe(Model &model, const std::vector<float> &audio, size_t offset, const std::vector<float> &mode) {
    std::vector<int> ids, frames;
    // 短すぎる音は log-mel を正規化できない (公式も飛ばす)
    if (audio.size() >= 2 * kHop) {
        int mel_frames = 0;
        const std::vector<float> mel = log_mel(model, audio, mel_frames);
        const EncoderResult enc = run_encoder(model, mel, mel_frames, {}, false);
        TDTDecoder decoder(model, mode);
        for (int t = 0; t < enc.frames; ++t) {
            decoder.decode_chunk(enc.projected.data() + (size_t)t * model.hp.joint_hidden, 1, ids);
            frames.resize(ids.size(), t);
        }
    }
    std::printf("{\"start\":%.3f,\"end\":%.3f,\"tokens\":[", (double)offset / kRate, (double)(offset + audio.size()) / kRate);
    // 文字は区間ぜんたいで 1 度に作り、トークンごとに増えたぶんを配る。バイトのトークンが続く間はまとめる
    const std::string text = detokenize(model, ids);
    size_t done = 0;
    bool first = true;
    int begin = -1;
    for (size_t i = 0; i < ids.size(); ++i) {
        if (begin < 0) begin = frames[i];
        const bool more = i + 1 < ids.size();
        if (more && model.token_types[ids[i]] == kByte && model.token_types[ids[i + 1]] == kByte) continue;
        size_t upto = more ? detokenize(model, std::vector<int>(ids.begin(), ids.begin() + (std::ptrdiff_t)i + 1)).size() : text.size();
        upto = std::min(upto, text.size());
        while (upto < text.size() && ((unsigned char)text[upto] & 0xC0) == 0x80) ++upto;
        if (upto > done) {
            std::printf("%s[%.2f,", first ? "" : ",", (double)offset / kRate + std::max(0, begin - kDelay) * kStep);
            write_json(text.substr(done, upto - done));
            std::putchar(']');
            done = upto;
            first = false;
        }
        begin = -1;
    }
    std::puts("]}");
    std::fflush(stdout);
}

}  // namespace

int main(int argc, char **argv) {
    std::string path;
    int threads = 1;
    for (int i = 1; i < argc; ++i) {
        const std::string a = argv[i];
        if (a == "--check") return supported() ? 0 : 1;
        if (a == "-m" && i + 1 < argc) path = argv[++i];
        else if (a == "-t" && i + 1 < argc) threads = std::max(1, std::atoi(argv[++i]));
        else {
            path.clear();
            break;
        }
    }
    if (path.empty()) {
        std::fputs("usage: denpa-asr -m model.gguf [-t threads] < audio.s16le\n       denpa-asr --check\n", stderr);
        return 2;
    }
    if (!supported()) {
        std::fputs("この CPU では動きません (AVX2・FMA・F16C・BMI2 が要ります)\n", stderr);
        return 1;
    }
    try {
        ggml_log_set(quiet_log, nullptr);
        Model model;
        load_model(model, path, "cpu", threads);
        if (model.hp.sample_rate != (int)kRate) throw std::runtime_error("モデルの標本化周波数が 16 kHz ではありません");
        const std::vector<float> mode = mode_vector(model, "");

        const size_t need = kChunk + kSearch + kWindow;
        std::vector<float> audio;
        std::vector<int16_t> buffer(kRate);
        size_t offset = 0;
        bool open = true;
        while (open || !audio.empty()) {
            while (open && audio.size() < need) {
                const size_t n = std::fread(buffer.data(), sizeof(int16_t), buffer.size(), stdin);
                if (n < buffer.size()) open = false;
                for (size_t i = 0; i < n; ++i) audio.push_back((float)buffer[i] / 32768.0f);
            }
            if (audio.empty()) break;
            const size_t cut = cut_at(audio);
            transcribe(model, std::vector<float>(audio.begin(), audio.begin() + (std::ptrdiff_t)cut), offset, mode);
            audio.erase(audio.begin(), audio.begin() + (std::ptrdiff_t)cut);
            offset += cut;
        }
        if (std::ferror(stdin)) throw std::runtime_error("標準入力を読めませんでした");
        return 0;
    } catch (const std::exception &e) {
        std::fprintf(stderr, "error: %s\n", e.what());
        return 1;
    }
}
