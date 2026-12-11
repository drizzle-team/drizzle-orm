EXEC sp_rename 'active_users', [current_users];--> statement-breakpoint
EXEC sp_rename 'posts.body', [content], 'COLUMN';--> statement-breakpoint
EXEC sp_rename 'accounts.users_age_idx', [accounts_age_idx], 'INDEX';--> statement-breakpoint
EXEC sp_rename 'users_age_check', [accounts_age_check], 'OBJECT';--> statement-breakpoint
EXEC sp_rename 'posts_rank_key', [posts_rank_unique], 'OBJECT';