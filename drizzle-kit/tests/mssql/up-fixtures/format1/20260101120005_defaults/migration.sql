ALTER TABLE [accounts] DROP CONSTRAINT [users_name_default];--> statement-breakpoint
ALTER TABLE [archive].[posts] ADD [status] int CONSTRAINT [posts_status_default] DEFAULT ((0));--> statement-breakpoint
ALTER TABLE [accounts] ADD CONSTRAINT [accounts_full_name_default] DEFAULT ('nobody') FOR [full_name];--> statement-breakpoint
CREATE INDEX [posts_author_idx] ON [archive].[posts] ([authorId]);--> statement-breakpoint
ALTER TABLE [archive].[posts] ADD CONSTRAINT [posts_rank_check] CHECK ([posts].[rank] > 0);