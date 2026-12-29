CREATE TABLE [posts] (
	[id] int,
	[authorId] int,
	CONSTRAINT [posts_pkey] PRIMARY KEY([id])
);
--> statement-breakpoint
ALTER TABLE [posts] ADD CONSTRAINT [posts_authorId_users_id_fk] FOREIGN KEY ([authorId]) REFERENCES [users]([id]);