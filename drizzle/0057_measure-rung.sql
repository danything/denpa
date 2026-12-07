-- ライブのソフトウェアの AV1・H.265 を段ごとに測る (`rung`) と、間に合わないと分かった行の印 (`unfit`)。今の行は段 0・印なし
DROP INDEX `encode_measurements_key`;--> statement-breakpoint
ALTER TABLE `encode_measurements` ADD `rung` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `encode_measurements` ADD `unfit` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `encode_measurements_key` ON `encode_measurements` (`rig`,`purpose`,`encoder`,`kind`,`codec`,`rung`,`point`);
