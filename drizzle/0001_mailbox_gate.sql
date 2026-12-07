CREATE TABLE `mailbox_gate` (
  `mailbox_key` text PRIMARY KEY NOT NULL,
  `lease_token` text,
  `lease_expires_at` integer,
  `last_start_at` integer,
  `cooldown_count` integer DEFAULT 0 NOT NULL,
  `cooldown_until` integer,
  `auth_blocked` integer DEFAULT 0 NOT NULL,
  `last_success_at` integer,
  `last_failure_at` integer,
  `last_failure_code` text,
  `last_failure_stage` text,
  `last_failure_started` integer,
  `last_failure_signal` text,
  `last_failure_recovery` text
);
--> statement-breakpoint
CREATE TABLE `search_checkpoint` (
  `owner_id` text NOT NULL,
  `id` text NOT NULL,
  `mailbox_key` text NOT NULL,
  `iv` text NOT NULL,
  `ciphertext` text NOT NULL,
  `expires_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  PRIMARY KEY(`owner_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `search_checkpoint_owner_updated_idx` ON `search_checkpoint` (`owner_id`, `updated_at`);
--> statement-breakpoint
CREATE INDEX `search_checkpoint_expires_idx` ON `search_checkpoint` (`expires_at`);
