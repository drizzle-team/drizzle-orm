// A row of the migrations table. drizzle-kit reads the table with the same type
export interface MigrationRow {
	id: number;
	name: string | null;
	created_at: string;
	hash: string;
	applied_at: string | Date | null;
	error_statement: string | null;
	error: string | null;
	/** Hashes of the applied statements while the migration is partially applied, null once it's fully applied */
	applied_statements: string[] | null;
}

// Column names of the migrations table
export const drizzleMigrationsTable: { [K in keyof MigrationRow]: K } = {
	id: 'id',
	name: 'name',
	created_at: 'created_at',
	hash: 'hash',
	applied_at: 'applied_at',
	error_statement: 'error_statement',
	error: 'error',
	applied_statements: 'applied_statements',
};

// The common type that every driver returns from its `getMigrations`
export type DbMigration = Pick<MigrationRow, 'id' | 'name' | 'created_at' | 'hash' | 'applied_statements'>;
