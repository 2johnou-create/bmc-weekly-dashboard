CREATE TABLE `dashboard_weekly_roast_summaries` (
	`week_start` text PRIMARY KEY NOT NULL,
	`roasted_kg` real NOT NULL,
	`green_kg` real NOT NULL,
	`green_value` real NOT NULL,
	`recorded_at` integer NOT NULL
);
