package io.github.danything.denpa

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Uri
import android.net.nsd.NsdManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PersistableBundle
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.system.OsConstants
import android.util.Log
import android.widget.Toast
import java.io.File
import java.io.IOException
import kotlin.concurrent.thread

/**
 * 常駐サービス (種類は connectedDevice)。部品 ([Part]) を子プロセスとして起動し、通知を出し続ける。部品はエージェントと、
 * APK に denpa 本体が入っていれば bun で動かす denpa ([Server])。
 *
 * - **エージェントは全部のインターフェースで待ち受ける。** 同じ端末の denpa は `https://127.0.0.1:25252#pair=<合言葉>` で、
 *   別の機械の denpa は通知の「QR を表示」で出す登録用の URL で、同じ合言葉で組む (エージェントは組んだ denpa しか通さない)。
 *   合言葉はアプリが `config/tls/pair-token` に作り、エージェントはそこから読む (Mac の install.sh と同じ)
 * - **動いている間は partial wake lock を持ち続ける。** いつ録画が始まるか分からず、画面を消すと CPU が止まって録画が欠けるため
 * - **部品が自分で終わったら、待ってから起動し直す。** 通知の「終了」のあとは起動し直さない
 * - **「終了」は部品のそれぞれに SIGTERM を 1 回送り、すべて終わったら常駐サービスを止める。** 録画中ならエージェントは録画が終わるまで待ち、そのあいだ通知は「録画が終わったら終了します」にして、
 *   ボタンを「すぐ終了」(エージェントには 2 回目の SIGTERM、denpa 本体には SIGINT) に替える
 * - 「終了」を通らずに常駐サービスが止められたときも、部品に SIGTERM を送る (起動の途中の部品にも)。アプリの更新・強制停止はプロセスごと
 *   SIGKILL で落とされ、ここを通らない (PIX-DT295 は挿し直しが要る。docs/install-android.md「止める・始める」)
 * - 通知の本文 (チューナーの台数・録画中か) は、エージェントの `GET /denpa/tuners` を 10 秒ごとに読んで決める ([AgentClient])。
 *   denpa が起動の途中か起動し直しているあいだは、本文をそちらにする。denpa が `GET /api/health` に答えたら、通知に LAN の URL を出し、
 *   通知を押すとこの端末のブラウザで denpa を開く。「URL をコピー」はその URL をクリップボードに渡す
 * - **「QR を表示」は、2 分だけ通知を大きな画像の形にして、登録用の URL の QR を出す。** そのあいだのボタンは「終了」「登録用の URL をコピー」「閉じる」。
 *   合言葉が入るので、ロック画面には QR の無い通知を出す (ボタンは 3 つまでしか出ないので、登録用の URL のコピーはこちらに置く)
 * - 状態はどれも [worker] のスレッドで書き換える。メインのスレッドから読むのは、onStartCommand で通知を出し直すときと、onDestroy で録画中かを見るときだけ
 *   (onDestroy の [destroyed] は [lifecycle] の中で触る)
 */
class DenpaService : Service() {
    private lateinit var worker: Handler
    private lateinit var thread: HandlerThread
    private lateinit var wakeLock: PowerManager.WakeLock
    private lateinit var home: File
    private lateinit var client: AgentClient
    /** LAN の denpa にエージェントを知らせる (mDNS。[Advertiser]) */
    private lateinit var advertiser: Advertiser
    private lateinit var agentFile: File

    internal var broker: UsbBroker? = null
        private set

    private lateinit var agent: Slot

    /** denpa 本体の部品。APK に入っていなければ null */
    private var server: Slot? = null

    /** 動かす部品。エージェントと、APK に denpa 本体が入っていればそれも ([Server]) */
    private lateinit var slots: List<Slot>

    /** 動いているエージェントの PID (動いていなければ 0)。debug の受け口が使う */
    internal val agentPid: Int get() = agent.part?.pid ?: 0

    /** エージェントが最後に答えた様子。worker が書き、onDestroy がメインのスレッドから読む */
    @Volatile
    private var status: AgentStatus? = null

    /** denpa が `GET /api/health` に答えたか (最後に読んだとき) */
    private var serverUp = false
    private var stopping = false

    /**
     * onDestroy が呼ばれたか。[lifecycle] の中で触る。worker が部品を起動している途中に onDestroy が来ると、
     * onDestroy が SIGTERM を送るときにはまだ [Slot.part] が入っていない。起動した側がこれを見て SIGTERM を送る
     */
    private var destroyed = false
    private val lifecycle = Any()
    /** 出している通知の本文と URL と、QR を出しているか */
    private var shown: Triple<String, String?, Boolean>? = null

    /** 「QR を表示」で出している登録用の URL の QR。出していなければ null。[QR_SHOWN] 経ったら消す */
    private var qr: Bitmap? = null
    private val hideQr = Runnable {
        qr = null
        refresh()
    }

    /** [Part.start] に渡すもの。起動するたびに作る */
    private class Launch(val arguments: List<String>, val environment: Map<String, String>, val directory: File? = null)

    /**
     * 部品 1 つ分の起動と起動し直し。状態は [worker] のスレッドで触る。
     * 自分で終わったら (落ちたら) 5 秒から 1 分 (倍々) 待って起動し直し、1 分より長く動いてから終わったら 5 秒に戻す。「終了」のあとは起動し直さない
     *
     * @param label 記録の文に入れる名前 (エージェント・サーバ)
     * @param tag 部品の出力を流す logcat のタグ
     * @param prepare 起動する前に呼ぶ ([worker] のスレッド)。例外 (書き出しの失敗など) なら起動せず、待ってからやり直す
     */
    private inner class Slot(
        val label: String,
        val tag: String,
        val executable: File,
        val prepare: () -> Launch,
    ) {
        @Volatile
        var part: Part? = null
            private set
        var restarting = false
            private set
        private var startedAt = 0L
        private var backoff = RESTART_MIN

        fun start() {
            restarting = false
            if (stopping || part != null) return
            if (!executable.canExecute()) {
                Log.e(TAG, "${label}がありません: $executable")
                refresh()
                return
            }
            val next = try {
                val launch = prepare()
                Part(tag, executable, launch.arguments, launch.environment, launch.directory) { code -> worker.post { onExit(code) } }
                    .also { it.start() }
            } catch (error: Exception) {
                // 書き出しは IOException のほかに PackageManager や AssetManager の実行時例外も送出する。ほかの部品と worker を巻き込まないよう、どれも起動し直しに回す
                Log.e(TAG, "${label}を起動できませんでした", error)
                scheduleRestart()
                return
            }
            // onDestroy が先に部品を止め終えていたら、この部品にもここで SIGTERM を送る (起動の途中に常駐サービスが止められたとき)
            val destroyedWhileStarting = synchronized(lifecycle) {
                if (!destroyed) part = next
                destroyed
            }
            if (destroyedWhileStarting) {
                next.terminate()
                holdWhileStopping()
                Log.i(TAG, "起動の途中で常駐サービスが止められたため、${label}に SIGTERM を送りました")
                return
            }
            startedAt = SystemClock.elapsedRealtime()
            refresh()
        }

        private fun onExit(code: Int) {
            part = null
            if (this === agent) status = null
            if (this === server) serverUp = false
            if (stopping) {
                Log.i(TAG, "${label}が終了しました (終了コード $code)")
                if (slots.all { it.part == null }) finish()
                return
            }
            // 長く動いてから異常終了したなら、すぐ起動し直す。続けて終了するなら間を延ばす
            if (SystemClock.elapsedRealtime() - startedAt > RESTART_MAX) backoff = RESTART_MIN
            Log.w(TAG, "${label}が終了しました (終了コード $code)。${backoff / 1000} 秒後に起動し直します")
            scheduleRestart()
        }

        private fun scheduleRestart() {
            restarting = true
            refresh()
            worker.postDelayed({ start() }, backoff)
            backoff = (backoff * 2).coerceAtMost(RESTART_MAX)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /**
     * SD カードなどに、このアプリだけの置き場 (`Android/data/<パッケージ>/files`) を作らせる。本体は `/storage/` の下をこの名前で探して、
     * 設定の「録画」の「保存先」に並べる (`storage-volumes.ts` の `readAndroidVolumes`)。Android はアプリにボリュームの直下を書かせないため、
     * 起動したときとストレージが付いたとき (`ACTION_MEDIA_MOUNTED`) に呼ぶ
     */
    private fun prepareVolumes() {
        try {
            getExternalFilesDirs(null)
        } catch (error: RuntimeException) {
            Log.w(TAG, "外部ストレージの置き場を作れませんでした", error)
        }
    }

    private val mounted = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = prepareVolumes()
    }

    /** [mounted] を登録できたか。onCreate が途中で例外を出したあとの onDestroy で、登録していないものを外さない */
    private var mountedRegistered = false

    override fun onCreate() {
        super.onCreate()
        instance = this
        thread = HandlerThread("denpa").apply { start() }
        worker = Handler(thread.looper)
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply {
                description = getString(R.string.channel_description)
                setShowBadge(false)
            },
        )
        home = File(filesDir, "denpa")
        client = AgentClient(File(home, "config/tls"), AGENT_PORT)
        advertiser = Advertiser(getSystemService(NsdManager::class.java))
        agentFile = File(applicationInfo.nativeLibraryDir, AGENT_LIBRARY)
        wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "denpa:agent")
        acquireWakeLock()
        broker = UsbBroker(this, File(dataDir, "u"), DeviceFilter.load(this)).also { it.start() }
        prepareVolumes()
        registerReceiver(
            mounted,
            IntentFilter(Intent.ACTION_MEDIA_MOUNTED).apply { addDataScheme("file") },
            null,
            worker,
            Context.RECEIVER_NOT_EXPORTED,
        )
        mountedRegistered = true
        agent = Slot("エージェント", AGENT_TAG, agentFile) { Launch(emptyList(), agentEnvironment()) }
        server = serverSlot()
        slots = listOfNotNull(agent, server)
        for (slot in slots) worker.post { slot.start() }
        worker.post(poll)
    }

    // 動いている間はずっと持つ (止めるのは onDestroy)。時間で切ると、そのあとの録画が欠ける
    @SuppressLint("WakelockTimeout")
    private fun acquireWakeLock() = wakeLock.acquire()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 呼ばれるたびに通知を出し直す (Android 14 からは指で消せる。アイコンを押すとまた出る)
        try {
            startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        } catch (error: IllegalStateException) {
            // Android 12 からは、後ろにいるときに常駐を始められない (システムに終了されたあとに START_STICKY で起動し直されたときなど)。次のアイコンか挿入を待つ
            Log.w(TAG, "常駐サービスを始められないため止めます", error)
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_STOP -> worker.post { requestStop() }
            ACTION_STOP_NOW -> worker.post { stopNow() }
            ACTION_COPY_URL -> worker.post { copyUrl() }
            ACTION_COPY_PAIR_URL -> worker.post { copyPairUrl() }
            ACTION_SHOW_QR -> worker.post { showQr() }
            ACTION_HIDE_QR -> worker.post { hideQr.run() }
            else -> worker.post {
                // アイコンか挿入で起こされた。終了の途中なら取りやめ、まだ動いている部品は終わったら起動し直す。もう終わった部品はすぐ起動する
                if (stopping) {
                    stopping = false
                    Prefs.setStartOnBoot(this, true)
                    for (slot in slots) if (slot.part == null && !slot.restarting) slot.start()
                    refresh()
                }
                broker?.scan()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        instance = null
        if (mountedRegistered) {
            unregisterReceiver(mounted)
            mountedRegistered = false
        }
        broker?.stop()
        broker = null
        /*
         * 止めると決める前にシステムに止められたときも、部品を残さない。起動の途中の部品は、起動した側が SIGTERM を送る (Slot.start)。
         * 残すと、常駐サービスも wake lock も無いまま部品が動き、プロセスがフリーズされるか落とされたときに、PIX-DT295 に書いた設定が残る
         */
        val sent = synchronized(lifecycle) {
            destroyed = true
            slots.count { it.part?.terminate() == true }
        }
        /*
         * 録画中のエージェントは、1 回目の SIGTERM では録画が終わるまで待つ。常駐サービスも wake lock も無くなれば録画は続けられず、
         * 待つ間にプロセスがフリーズされるか落とされると設定が残るので、「すぐ終了」と同じく待たずに終了させる (「終了」のあとなら、上の SIGTERM が 2 回目になる)。
         * 送るのは録画中と答えたあとだけ。答えたなら、合図を数える処理は登録済み。登録前の SIGINT は .NET の既定の処理で受け、機材を閉じずに終了しうる
         */
        if (!stopping && status?.recording == true && agent.part?.terminate(OsConstants.SIGINT) == true) {
            Log.i(TAG, "録画中に常駐サービスが止められたため、録画を待たずにエージェントを終了させます")
        }
        worker.removeCallbacksAndMessages(null)
        // 様子を読んでいる途中の worker が、このあと LAN に知らせることがある ([poll])。取り下げるのはそれが終わってから
        worker.post { advertiser.stop() }
        thread.quitSafely()
        if (wakeLock.isHeld) wakeLock.release()
        // SIGTERM を送ってから、エージェントが機材の設定を戻して閉じるまで、端末をスリープさせない。worker を止めたあとは部品の終了を受け取らないので、時間で切る
        if (sent > 0) holdWhileStopping()
        super.onDestroy()
    }

    /** SIGTERM を送ったあと、部品が機材の設定を戻して閉じるまで [STOPPING_WAKE] だけ端末をスリープさせない (時間で切れる) */
    private fun holdWhileStopping() {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "denpa:stopping").acquire(STOPPING_WAKE)
    }

    /** 部品に共通の環境変数。置き場 (`DENPA_HOME`) はエージェントとサーバで同じ */
    private fun baseEnvironment(): Map<String, String> = mapOf(
        "DENPA_HOME" to home.path,
        "TMPDIR" to cacheDir.path,
        "HOME" to filesDir.path,
    )

    /** bun で動かすものに渡す環境変数のうち、denpa 本体の置き場に依らないもの。debug の受け口が確かめ用のスクリプトに渡す */
    internal fun bunEnvironment(): Map<String, String> = baseEnvironment() + Server.tools(this) + Encoders.environment()

    /**
     * エージェントの環境変数。合言葉はアプリが先に作っておく (エージェントは `config/tls/pair-token` から読む。
     * 同じものを同じ端末の denpa に `TUNER_AGENT_URL` の `#pair=` で渡し、別の機械の denpa には登録用の URL で渡す)
     */
    private fun agentEnvironment(): Map<String, String> {
        val config = File(home, "config").apply { mkdirs() }
        val media = File(home, "media").apply { mkdirs() }
        Server.pairToken(home)
        copyUserFirmware(config)
        return baseEnvironment() + mapOf(
            "TUNERS_FILE" to File(config, "tuners.json").path,
            "CHANNELS_FILE" to File(config, "channels.json").path,
            "MEDIA_DIR" to media.path,
            "USB_BROKER" to File(dataDir, "u").path,
            "AGENT_PORT" to AGENT_PORT.toString(),
            // denpa の設定に出すエージェントの名前の元。エージェントの機械の名前は Android では localhost になるので、端末の名前を渡す
            "AGENT_NAME" to deviceName(),
        ) + Asicen.environment(this, asicenFirmware)
    }

    /**
     * 利用者が置くファームウェア (Xbox One Digital TV Tuner の復調のもの。docs/tuner-xbox-one.md) を、エージェントが読む `config/firmware/` に写す。
     * アプリの置き場には利用者が書けないので、外部ストレージのアプリの置き場の `firmware/` に `adb push` で置いてもらう。
     * 中身はエージェントが大きさと SHA-256 で確かめる。**Android 10 では写さない** (ほかのアプリも書ける。[Server.userEnvironment] と同じ理由)
     */
    private fun copyUserFirmware(config: File) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        val source = getExternalFilesDir(null)?.let { File(it, "firmware") } ?: return
        val files = source.listFiles()?.filter { it.isFile } ?: return
        val target = File(config, "firmware").apply { mkdirs() }
        for (file in files) {
            try {
                file.copyTo(File(target, file.name), overwrite = true)
            } catch (error: IOException) {
                Log.w(TAG, "${file.name} をエージェントの置き場に写せません", error)
            }
        }
    }

    /** 端末の名前 (設定の「デバイス名」)。無ければ機種の名前 */
    private fun deviceName(): String =
        Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL

    /** ASICEN のファームウェアを書き出した先 (最初にエージェントを起動するときに書き出す)。APK に入っていなければ null */
    private val asicenFirmware by lazy { Asicen.firmware(this) }

    /**
     * denpa 本体の部品 ([Server])。APK の assets に入っていなければ null (手元で denpa 本体を置かずに組んだ APK)。
     * 起動するたびに assets を書き出し (APK が同じなら書き直さない)、`bun --version` を記録に出す
     */
    private fun serverSlot(): Slot? {
        if (!Server.bundled(this)) return null
        return Slot("denpa 本体", Server.TAG, Server.bun(this)) {
            val dir = Server.extract(this, home)
            // 記録に出すだけなので、worker を待たせない (答えない bun でも「終了」や様子の読み取りが止まらない)
            thread(name = "denpa-server-version", isDaemon = true) {
                val version = runCatching { Server.version(Server.bun(this)) }.getOrNull()
                Log.i(Server.TAG, "bun ${version ?: "(--version に答えません)"}")
            }
            val environment = Server.environment(
                this, home, dir, Server.pairToken(home), AGENT_PORT, baseEnvironment(), Server.userEnvironment(this),
            )
            val entry = Server.entry(dir)
            Launch(listOf(entry.path), environment, entry.parentFile)
        }
    }

    /** 部品がすべて終わった (「終了」のあと)。常駐サービスを止める */
    private fun finish() {
        Log.i(TAG, "部品がすべて終了したため、常駐サービスを止めます")
        // 様子の読み取りと起動し直しの待ちが通知を出し直さないよう、先に止める
        worker.removeCallbacksAndMessages(null)
        advertiser.stop()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /**
     * 通知の「終了」。部品のそれぞれに SIGTERM を 1 回だけ送る。続けて押されたときや、取りやめてからまた押されたときに
     * 2 回目を送ると、録画を待たずに終わる ([Part.requestStop])。止めたら次の端末の起動では始めない
     */
    private fun requestStop() {
        Prefs.setStartOnBoot(this, false)
        stopping = true
        worker.removeCallbacks(hideQr)
        qr = null
        val sent = slots.filter { it.part?.requestStop() == true }
        if (sent.isEmpty()) {
            // どれも起動し直す前の待ちのあいだ。止めるものが無い
            finish()
            return
        }
        Log.i(TAG, "通知の「終了」で、${sent.joinToString("・") { it.label }}に SIGTERM を送りました")
        refresh()
    }

    /**
     * 録画を待っているあいだの「すぐ終了」。denpa 本体は SIGINT で、録画をそこまでで止めて終わる (`shutdown.ts` の `stopsAtOnce`)。
     * エージェントは 2 回目の SIGTERM で、録画を待たずに終わる。先にエージェントが終わると本体が選局を掛け直すので、本体から送る
     */
    private fun stopNow() {
        if (!stopping) return requestStop()
        if (server?.part?.terminate(OsConstants.SIGINT) == true) Log.i(TAG, "通知の「すぐ終了」で、denpa 本体に SIGINT を送りました")
        if (agent.part?.terminate() == true) Log.i(TAG, "通知の「すぐ終了」で、エージェントにもう一度 SIGTERM を送りました")
    }

    private val poll = object : Runnable {
        override fun run() {
            if (agent.part != null) {
                status = try {
                    client.status().also {
                        // 鍵が読めて応答したら LAN に知らせる (指紋が変わったら知らせ直す)
                        client.fingerprint?.let { print -> advertiser.update(print, deviceName(), AGENT_PORT) }
                    }
                } catch (error: Exception) {
                    Log.d(TAG, "エージェントの GET /denpa/tuners を取得できませんでした: $error")
                    null
                }
            }
            serverUp = server?.part != null && Server.healthy()
            refresh()
            worker.postDelayed(this, POLL_INTERVAL)
        }
    }

    /** 通知の本文か URL が変わったときだけ出し直す */
    private fun refresh() {
        if (Triple(text(), url(), qr != null) == shown) return
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification())
    }

    private fun text(): String {
        val current = status
        val denpa = server
        return when {
            !agentFile.canExecute() -> getString(R.string.state_missing_agent)
            stopping && current?.recording == true -> getString(R.string.state_stopping_after_recording)
            stopping -> getString(R.string.state_stopping)
            agent.restarting -> getString(R.string.state_restarting)
            denpa?.restarting == true -> getString(R.string.state_server_restarting)
            current == null -> getString(R.string.state_starting)
            denpa != null && !serverUp -> getString(R.string.state_server_starting)
            current.recording -> getString(R.string.state_recording)
            else -> getString(R.string.state_tuners, current.tuners)
        }
    }

    /** 通知に出す denpa の URL (`http://<LAN のアドレス>:3000`)。denpa が答えていないか、LAN につながっていなければ null */
    private fun url(): String? {
        if (!serverUp || stopping) return null
        return Lan.address(getSystemService(ConnectivityManager::class.java))?.let { "http://$it:${Server.PORT}" }
    }

    private fun notification(): Notification {
        val body = text()
        val url = url()
        val picture = qr
        shown = Triple(body, url, picture != null)
        val builder = baseNotification(body, url)
        if (stopping) {
            builder.addAction(action(ACTION_STOP_NOW, R.string.action_stop_now))
        } else if (picture != null) {
            builder.setContentText(getString(R.string.qr_text))
                .setStyle(Notification.BigPictureStyle().bigPicture(picture).setSummaryText(getString(R.string.qr_text)))
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                // ロック画面には QR とボタンの無い通知を出す (QR には合言葉が入る)。build() は作りかけの通知そのものを返すので、別に組む
                .setPublicVersion(baseNotification(body, url).build())
            builder.addAction(action(ACTION_STOP, R.string.action_stop))
            builder.addAction(action(ACTION_COPY_PAIR_URL, R.string.action_copy_pair_url))
            builder.addAction(action(ACTION_HIDE_QR, R.string.action_hide_qr))
        } else {
            builder.addAction(action(ACTION_STOP, R.string.action_stop))
            if (url != null) builder.addAction(action(ACTION_COPY_URL, R.string.action_copy_url))
            builder.addAction(action(ACTION_SHOW_QR, R.string.action_show_qr))
        }
        return builder.build()
    }

    /** 通知の本文・URL・押したときに開くもの。ボタンと大きな画像は足さない */
    private fun baseNotification(body: String, url: String?): Notification.Builder {
        val builder = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(body)
            .setOngoing(true)
            .setShowWhen(false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        if (url != null) builder.setSubText(url)
        if (server != null) {
            // 押すと、この端末のブラウザで denpa を開く (この端末からはループバックで来るので、denpa.env の既定でログインなしで開ける)
            val open = Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:${Server.PORT}/")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            builder.setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
        }
        return builder
    }

    private fun action(name: String, label: Int): Notification.Action {
        val intent = PendingIntent.getService(
            this, name.hashCode(), Intent(this, DenpaService::class.java).setAction(name), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Action.Builder(null, getString(label), intent).build()
    }

    /**
     * 通知の「URL をコピー」。通知に出している denpa の URL (LAN のアドレス) をクリップボードに渡す。
     * ボタンを出したあとに LAN から外れていたら、そう出す
     */
    private fun copyUrl() = copy(url(), R.string.url_copied, sensitive = false)

    /**
     * 登録用の URL。別の機械の denpa の設定の「エージェントを追加」に貼る `https://<LAN のアドレス>:25252#pair=<合言葉>`。
     * LAN につながっていなければ null
     */
    private fun pairUrl(): String? = try {
        Lan.address(getSystemService(ConnectivityManager::class.java))?.let { Lan.pairUrl(it, AGENT_PORT, Server.pairToken(home)) }
    } catch (error: Exception) {
        Log.w(TAG, "登録用の URL を作れませんでした", error)
        null
    }

    /**
     * 「QR を表示」の画面の「登録用の URL をコピー」。登録用の URL をクリップボードに渡す。
     * 合言葉が入るので通知の本文には出さず、クリップボードには機密の印を付ける
     */
    private fun copyPairUrl() = copy(pairUrl(), R.string.pair_url_copied, sensitive = true)

    /**
     * 通知の「QR を表示」。登録用の URL の QR を、[QR_SHOWN] のあいだ通知の大きな画像に出す。
     * LAN につながっていなければ、そう出す
     */
    private fun showQr() {
        val url = pairUrl()
        if (url == null) {
            Handler(Looper.getMainLooper()).post { Toast.makeText(this, R.string.qr_no_address, Toast.LENGTH_LONG).show() }
            return
        }
        qr = qrBitmap(url)
        worker.removeCallbacks(hideQr)
        worker.postDelayed(hideQr, QR_SHOWN)
        refresh()
    }

    /**
     * 通知に出す QR の画像。大きな画像の形 (BigPictureStyle) は横長の枠に収めて上下を切るので、横 2・縦 1 の白地の真ん中に置く。
     * 通知の画像はプロセスをまたいで渡すので、小さく (1 モジュール [QR_MODULE] ピクセル・RGB_565) 作り、表示するときに拡大させる
     */
    private fun qrBitmap(text: String): Bitmap {
        val modules = Qr.encode(text)
        val cells = modules.size + QR_QUIET * 2
        val height = cells * QR_MODULE
        val width = height * 2
        val pixels = IntArray(width * height) { Color.WHITE }
        val left = (width - height) / 2 + QR_QUIET * QR_MODULE
        val top = QR_QUIET * QR_MODULE
        for (row in modules.indices) {
            for (column in modules.indices) {
                if (!modules[row][column]) continue
                for (y in 0 until QR_MODULE) {
                    val start = (top + row * QR_MODULE + y) * width + left + column * QR_MODULE
                    pixels.fill(Color.BLACK, start, start + QR_MODULE)
                }
            }
        }
        return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.RGB_565)
    }

    /** [url] をクリップボードに渡す。null (LAN につながっていない) ならそう出す */
    private fun copy(url: String?, copied: Int, sensitive: Boolean) {
        if (url != null) {
            val clip = ClipData.newPlainText(getString(R.string.app_name), url)
            // ClipDescription.EXTRA_IS_SENSITIVE (API 33)。古い Android は読まずに捨てる
            if (sensitive) clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
            Handler(Looper.getMainLooper()).post { getSystemService(ClipboardManager::class.java).setPrimaryClip(clip) }
        }
        // Android 13 からはシステムがコピーしたことを出すので、重ねない
        if (url == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            val result = if (url == null) R.string.url_no_address else copied
            Handler(Looper.getMainLooper()).post { Toast.makeText(this, result, Toast.LENGTH_LONG).show() }
        }
    }

    internal companion object {
        const val TAG = "denpa"
        const val CHANNEL = "agent"
        const val NOTIFICATION_ID = 1
        const val ACTION_STOP = "io.github.danything.denpa.STOP"
        const val ACTION_STOP_NOW = "io.github.danything.denpa.STOP_NOW"
        const val ACTION_COPY_URL = "io.github.danything.denpa.COPY_URL"
        const val ACTION_COPY_PAIR_URL = "io.github.danything.denpa.COPY_PAIR_URL"
        const val ACTION_SHOW_QR = "io.github.danything.denpa.SHOW_QR"
        const val ACTION_HIDE_QR = "io.github.danything.denpa.HIDE_QR"

        /** 「QR を表示」で QR を出しておく時間 */
        const val QR_SHOWN = 120_000L

        /** QR の 1 モジュールのピクセル数と、周りの余白のモジュール数 */
        const val QR_MODULE = 8
        const val QR_QUIET = 4

        /** APK の jniLibs に入れるエージェントの名前 (中身は実行ファイル。nativeLibraryDir に展開される) */
        const val AGENT_LIBRARY = "libdenpa_agent.so"

        /** エージェントの出力を流す logcat のタグ */
        const val AGENT_TAG = "denpa-agent"
        const val AGENT_PORT = 25252
        const val POLL_INTERVAL = 10_000L
        const val RESTART_MIN = 5_000L
        const val RESTART_MAX = 60_000L

        /**
         * onDestroy で部品に SIGTERM を送ったあと、CPU を止めずにおく時間。エージェントが機材を閉じ終えるまでの目安
         * (PIX-DT295 はカードの準備を最大 3 秒待ってから設定を戻す)。録画を待つ時間は含めない
         */
        const val STOPPING_WAKE = 10_000L

        /** 動いている常駐サービス (debug の受け口が使う) */
        @Volatile
        var instance: DenpaService? = null
            private set
    }
}
