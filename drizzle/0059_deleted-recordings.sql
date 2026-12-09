CREATE TABLE `deleted_recordings` (
	`id` integer PRIMARY KEY NOT NULL,
	`service_name` text DEFAULT '' NOT NULL,
	`name` text NOT NULL,
	`series` text DEFAULT '' NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`extended` text,
	`series_episode` integer,
	`start_at` integer NOT NULL,
	`length_ms` integer NOT NULL,
	`watched_at` integer
);
--> statement-breakpoint
CREATE INDEX `deleted_recordings_start` ON `deleted_recordings` (`start_at`);--> statement-breakpoint
CREATE INDEX `deleted_recordings_series` ON `deleted_recordings` (`series`);--> statement-breakpoint
ALTER TABLE `recordings` ADD `deleted_reason` text;--> statement-breakpoint
-- 消したときの理由を `error` に書いていた (`files.markDeleted` の COALESCE)。失敗していなかった録画は `error` が削除の理由になっているので、
-- 理由の列へ移して `error` を空にする。理由の文字列はこの 3 つだけ。失敗してから消した録画は `error` に失敗の理由が残っているので触らない
UPDATE `recordings` SET `deleted_reason` = `error`, `error` = NULL
  WHERE `deleted_at` IS NOT NULL AND `error` IN ('手動削除', '端末から削除', '保存先から消えていました');
