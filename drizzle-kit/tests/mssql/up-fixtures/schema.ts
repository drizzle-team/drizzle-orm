// The schema of the last migration of the fixture folders.
export const finalSchema = `export const archive = mssqlSchema('archive');
export const users = mssqlTable('accounts', {
	id: int().primaryKey(),
	code: int().unique(),
	full_name: text().default('nobody'),
	age: int(),
}, (t) => [index('accounts_age_idx').on(t.age), check('accounts_age_check', sql\`\${t.age} > 0\`)]);
export const posts = archive.table('posts', {
	id: int().identity(),
	authorId: int().references(() => users.id),
	rank: int().notNull(),
	content: text(),
	status: int().default(0),
}, (t) => [
	primaryKey({ name: 'posts_pk', columns: [t.id] }),
	unique('posts_rank_unique').on(t.rank),
	check('posts_rank_check', sql\`\${t.rank} > 0\`),
	index('posts_author_idx').on(t.authorId),
]);
export const activeUsers = archive.view('current_users', { id: int() }).as(sql\`select 1 as [id]\`);
`;
