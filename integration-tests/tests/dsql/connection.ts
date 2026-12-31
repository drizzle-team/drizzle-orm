import 'dotenv/config';
import { requireEnv } from '@drizzle/test-utils';

export const dsqlUrl = () => {
	const url = requireEnv(
		'DSQL_CONNECTION_STRING',
		'Point it at an Aurora DSQL cluster: postgresql://admin@<cluster>.dsql.<region>.on.aws:5432/postgres',
	);

	const parsed = new URL(url);
	parsed.password = '';
	return parsed.toString();
};

export const dsqlCredentials = () => {
	const accessKeyId = process.env['DSQL_ACCESS_KEY'];
	if (!accessKeyId) return {};

	return {
		customCredentialsProvider: { accessKeyId, secretAccessKey: requireEnv('DSQL_SECRET_ACCESS_KEY') },
	};
};
