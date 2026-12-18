CREATE TABLE `green_invoice_mailbox` (
	`id` integer PRIMARY KEY NOT NULL,
	`checked_at` integer NOT NULL,
	`coverage_start` text NOT NULL,
	`pending` integer NOT NULL,
	`unverified` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `green_supplier_invoices` (
	`digest` text PRIMARY KEY NOT NULL,
	`supplier` text NOT NULL,
	`reference` text,
	`invoice_date` text,
	`due_date` text,
	`due_basis` text,
	`currency` text,
	`amount_cents` integer,
	`filename` text NOT NULL,
	`received_on` text NOT NULL,
	`stored_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `green_supplier_invoices_due` ON `green_supplier_invoices` (`due_date`);--> statement-breakpoint
CREATE INDEX `green_supplier_invoices_ref` ON `green_supplier_invoices` (`supplier`,`reference`);