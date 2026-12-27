CREATE TABLE `past_airings` (
	`channel` text NOT NULL,
	`start_at` integer NOT NULL,
	`end_at` integer NOT NULL,
	`station` text NOT NULL,
	`episode` text NOT NULL,
	PRIMARY KEY(`channel`, `start_at`)
);
--> statement-breakpoint
ALTER TABLE `jikkyo_saves` ADD `others` blob;