package io.github.danything.denpa

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.IOException
import kotlin.concurrent.thread

/**
 * 常駐サービスが子プロセスとして起動する「部品」。エージェントと、bun で動かす denpa 本体 ([Server]) がある。
 *
 * - **`/system/bin/sh -c 'echo $$; exec "$0" "$@"'` で起動し、最初の行で PID を受け取る。** `Process.pid()` は minSdk 29 では使えない。
 *   exec は PID を変えないので、受け取った PID に [Os.kill] で SIGTERM を送れば部品に届く
 * - 標準出力と標準エラーは logcat に流す (タグは [name])
 * - 止めるのは [requestStop] (SIGTERM を 1 回だけ) と [terminate]。エージェントは 1 回目で録画が終わるまで待ち、2 回目で待たずに終わる (docs/agent.md)。
 *   denpa 本体は SIGTERM では何回でも録画が終わるまで待ち、SIGINT で待たずに終わる (`shutdown.ts` の `stopsAtOnce`)
 * - [directory] を渡すと、そこを作業ディレクトリにして起動する
 *
 * @param onExit 部品が終わったときに、読み出し側のスレッドから終了コードで呼ぶ
 */
internal class Part(
    val name: String,
    private val executable: File,
    private val arguments: List<String>,
    private val environment: Map<String, String>,
    private val directory: File?,
    private val onExit: (code: Int) -> Unit,
) {
    /** 動いている間の PID。終わったら 0 (終わったあとに同じ PID の別のプロセスへ送らないため) */
    @Volatile
    var pid = 0
        private set

    /** 起動して PID を受け取るまで待つ。起動できなければ IOException */
    fun start() {
        val command = listOf("/system/bin/sh", "-c", "echo \$\$; exec \"\$0\" \"\$@\"", executable.path) + arguments
        val process = ProcessBuilder(command)
            .redirectErrorStream(true)
            .directory(directory)
            .apply { environment().putAll(this@Part.environment) }
            .start()
        process.outputStream.close()
        val output = process.inputStream.bufferedReader()
        val first = output.readLine()
        pid = first?.trim()?.toIntOrNull() ?: run {
            process.destroy()
            throw IOException("$name の PID を受け取れませんでした (${first ?: "出力なし"})")
        }
        Log.i(name, "起動しました (PID $pid)")
        thread(name = "$name-output", isDaemon = true) {
            try {
                output.forEachLine { Log.i(name, it) }
            } catch (_: IOException) {
                // 終わったときに読み出しが切れることがある。終了コードは下で受け取る
            }
            val code = process.waitFor()
            pid = 0
            Log.i(name, "終了しました (終了コード $code)")
            onExit(code)
        }
    }

    /** [requestStop] で SIGTERM を送ったか */
    private var stopRequested = false

    /**
     * 録画が終わったら止まるよう SIGTERM を送る。もう送ってあれば送り直さない (エージェントは 2 回目で録画を待たずに終わる)。
     * 送ってあって、まだ動いていれば true
     */
    fun requestStop(): Boolean {
        if (stopRequested) return pid > 0
        stopRequested = terminate()
        return stopRequested
    }

    /**
     * 止まれの合図を 1 回送る (既定は SIGTERM)。動いていなければ何もしない。送れたら true。
     * エージェントは SIGTERM・SIGINT を合わせて数える。続けて 2 回送るときは、届く前にまとめられないよう 2 回目を別の合図にする
     */
    fun terminate(signal: Int = OsConstants.SIGTERM): Boolean {
        val target = pid
        if (target <= 0) return false
        return try {
            Os.kill(target, signal)
            true
        } catch (error: ErrnoException) {
            Log.w(name, "止まれの合図 ($signal) を送れませんでした (PID $target)", error)
            false
        }
    }
}
