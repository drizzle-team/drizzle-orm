CREATE SCHEMA [archive];
--> statement-breakpoint
CREATE TABLE [posts] (
	[id] int IDENTITY(1, 1),
	[authorId] int,
	[rank] int NOT NULL,
	[body] text,
	CONSTRAINT [posts_pk] PRIMARY KEY([id]),
	CONSTRAINT [posts_rank_key] UNIQUE([rank])
);
--> statement-breakpoint
CREATE TABLE [users] (
	[id] int,
	[code] int,
	[name] text CONSTRAINT [users_name_default] DEFAULT ('anonymous'),
	[age] int,
	CONSTRAINT [users_pkey] PRIMARY KEY([id]),
	CONSTRAINT [users_code_key] UNIQUE([code]),
	CONSTRAINT [users_age_check] CHECK ([users].[age] > 0)
);
--> statement-breakpoint
ALTER TABLE [posts] ADD CONSTRAINT [posts_authorId_users_id_fk] FOREIGN KEY ([authorId]) REFERENCES [users]([id]);--> statement-breakpoint
CREATE INDEX [users_age_idx] ON [users] ([age]);--> statement-breakpoint
CREATE VIEW [active_users] AS (select 1 as [id]);