EXEC sp_rename 'users', [accounts];--> statement-breakpoint
ALTER TABLE [accounts] DROP CONSTRAINT [users_age_check];--> statement-breakpoint
EXEC sp_rename 'accounts.name', [full_name], 'COLUMN';--> statement-breakpoint
ALTER TABLE [accounts] ADD CONSTRAINT [users_age_check] CHECK ([accounts].[age] > 0);