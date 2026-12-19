CREATE TABLE `jikkyo_saves` (
	`recording_id` integer PRIMARY KEY NOT NULL,
	`channel` text NOT NULL,
	`from_at` integer NOT NULL,
	`to_at` integer NOT NULL,
	`official` text NOT NULL,
	`official_from` integer,
	`official_to` integer,
	`kakolog` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer,
	`version` integer NOT NULL,
	`data` blob,
	`count` integer DEFAULT 0 NOT NULL,
	`saved_at` integer,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `jikkyo_saves_next` ON `jikkyo_saves` (`next_at`);--> statement-breakpoint
CREATE INDEX `jikkyo_saves_channel` ON `jikkyo_saves` (`channel`,`to_at`);