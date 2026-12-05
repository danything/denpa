CREATE TABLE `encode_measurements` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`rig` text NOT NULL,
	`purpose` text NOT NULL,
	`encoder` text NOT NULL,
	`kind` text NOT NULL,
	`identity` text DEFAULT '' NOT NULL,
	`codec` text NOT NULL,
	`point` integer NOT NULL,
	`speed` real,
	`cores` real,
	`maxrss` integer,
	`bytes` integer,
	`xpsnr` real,
	`latency_ms` integer,
	`parallel` integer,
	`busy` integer DEFAULT 0 NOT NULL,
	`error` text,
	`measured_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `encode_measurements_key` ON `encode_measurements` (`rig`,`purpose`,`encoder`,`kind`,`codec`,`point`);