CREATE TABLE `yahoo_credentials` (
	`owner_id` text PRIMARY KEY NOT NULL,
	`iv` text NOT NULL,
	`ciphertext` text NOT NULL
);
