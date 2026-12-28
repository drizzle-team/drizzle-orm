/** @internal */
export const TableName = Symbol.for('drizzle:Name');

/** @internal */
export const throwUnknownExtraConfigValue = (value: unknown, table: string, dialect: string): never => {
	const constructorName = value === null
		? 'null'
		: (value as { constructor?: { name?: string } })?.constructor?.name ?? typeof value;
	throw new Error(
		`Can't use "${constructorName}" as an extra config value for ${dialect} table "${table}". Use a supported table extra config builder.`,
	);
};
