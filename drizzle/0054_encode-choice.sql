ALTER TABLE `encode_measurements` ADD `cpu_seconds` real;--> statement-breakpoint
-- エンコーダの設定を、デバイス × 方式 × コーデックの印 (`hwAllow`・`liveHwAllow`) から、コーデックごとに手で選んだもの
-- (`hwChoice`・`liveHwChoice`。書かれていないコーデックは測った結果で選ぶ自動) に変えた。前の印は手で選んだのか既定のままなのかを
-- 区別できないので移さず、全部のコーデックを自動から始める (docs/encode.md「エンコーダの選び方」)
DELETE FROM `settings` WHERE `key` IN ('hwAllow', 'liveHwAllow');
