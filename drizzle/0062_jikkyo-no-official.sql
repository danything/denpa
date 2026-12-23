-- 公式のニコニコ実況のコメントは保存しないことにした (録画を見返すための保存は控えてほしいと、ニコニコから回答があったため)。
-- 保存した中身は zstd で縮めてあり、公式のものだけを SQL では外せないので、中身ごと消す。
-- hub から取ったコメントは、録画を次に開いたときに取り直して書く (`kakolog` が partial の行。`jikkyo-save.completeSaved`)。
-- 公式の段で待っていた行は、過去ログに入る 10 分後から取る
UPDATE `jikkyo_saves` SET
	`data` = NULL,
	`count` = 0,
	`saved_at` = NULL,
	`attempts` = CASE WHEN `official` = 'pending' THEN 0 ELSE `attempts` END,
	`next_at` = CASE WHEN `official` = 'pending' THEN max(coalesce(`next_at`, 0), `to_at` + 600000) ELSE `next_at` END,
	`kakolog` = CASE WHEN `kakolog` = 'pending' THEN 'pending' ELSE 'partial' END;--> statement-breakpoint
ALTER TABLE `jikkyo_saves` DROP COLUMN `official`;--> statement-breakpoint
ALTER TABLE `jikkyo_saves` DROP COLUMN `official_from`;--> statement-breakpoint
ALTER TABLE `jikkyo_saves` DROP COLUMN `official_to`;