CREATE TABLE `generated_captions` (
	`recording_id` integer PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`lines` text NOT NULL,
	`error` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`retry_at` integer,
	`updated_at` integer NOT NULL
);
