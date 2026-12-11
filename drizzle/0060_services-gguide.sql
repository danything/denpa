PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_services` (
	`id` integer PRIMARY KEY NOT NULL,
	`service_id` integer NOT NULL,
	`network_id` integer NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`service_type` integer DEFAULT 1 NOT NULL,
	`transport_stream_id` integer,
	`remote_control_key` integer,
	`has_logo` integer DEFAULT 0 NOT NULL,
	`decodable` integer DEFAULT 1 NOT NULL,
	`epg_readable` integer DEFAULT 1 NOT NULL,
	`transport` text DEFAULT 'ts' NOT NULL,
	`listed` integer DEFAULT 1 NOT NULL,
	`hidden` integer,
	`gguide` integer,
	`updated_at` integer NOT NULL,
	`epg_at` integer
);
--> statement-breakpoint
INSERT INTO `__new_services`("id", "service_id", "network_id", "name", "type", "service_type", "transport_stream_id", "remote_control_key", "has_logo", "decodable", "epg_readable", "transport", "listed", "hidden", "updated_at", "epg_at") SELECT "id", "service_id", "network_id", "name", "type", "service_type", "transport_stream_id", "remote_control_key", "has_logo", "decodable", "epg_readable", "transport", "listed", "hidden", "updated_at", "epg_at" FROM `services`;--> statement-breakpoint
DROP TABLE `services`;--> statement-breakpoint
ALTER TABLE `__new_services` RENAME TO `services`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
-- 0060 を当てる前は、人が選んでいない局も `hidden` が 0 だった。人が「再表示」を押した局と見分けられないので、0 はどれも選んでいない (NULL) にする。
-- 人が「非表示」を押した局 (1) はそのまま。当てたあとは、選んでいない局のうち Gガイドの局だけを隠す (`schema.hiddenService`)
UPDATE `services` SET `hidden` = NULL WHERE `hidden` = 0;
