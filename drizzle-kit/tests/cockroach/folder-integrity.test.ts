import { expect, test } from 'vitest';
import { createCockroachFolderFlow } from './folder-flow';
import { cockroachUrl } from './mocks';

test('deleting a middle migration stops pull with the missing parent and changes no file', async () => {
	const flow = createCockroachFolderFlow();
	await flow.generate('main', { columns: ['id'] });
	await flow.generate('main', { columns: ['id', 'name'] });
	await flow.generate('main', { columns: ['id', 'name', 'email'] });
	const [, middle, last] = flow.folders('main');
	const missing = flow.snapshot('main', middle).id;
	flow.deleteFolder('main', middle);
	const filesBefore = flow.files('main');

	await expect(flow.pull('main', cockroachUrl())).rejects.toThrow(
		`Cannot reconstruct snapshot ${last}: snapshot ${missing} is missing from the migrations folder.`,
	);
	expect(flow.files('main')).toStrictEqual(filesBefore);
});
