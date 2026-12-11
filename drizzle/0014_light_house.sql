CREATE TABLE `dashboard_light_house_readings` (
	`opened_on` text PRIMARY KEY NOT NULL,
	`attempted_at` integer NOT NULL,
	`captured_at` integer,
	`payload_json` text
);
