import { test as brotest } from '@drizzle-team/brocli';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, assert, beforeAll, expect, test } from 'vitest';
import { docsSearch } from '../../src/cli/schema';
import { writeDocsIndex } from '../../src/docs/build-index';
import {
	docsDialects,
	type DocsIndex,
	formatDocsHits,
	loadDocsIndex,
	retrieveDoc,
	searchDocs,
} from '../../src/docs/search';

const pgInsert = `---
title: SQL Insert
---
import UpsertNote from '@mdx/UpsertNote.mdx';

<Callout
  type="info"
>
Drizzle inserts rows with \`db.insert()\`.
</Callout>

## Insert one row

\`\`\`ts
# this line is inside a code fence and is not a heading
await db.insert(users).values({ name: 'Andrew' });
\`\`\`

## Upserts and conflicts

<UpsertNote />

### On conflict do nothing

Use \`.onConflictDoNothing()\` to skip a row that conflicts.

#### Target columns

Pass \`target\` to name the conflict columns of the upsert.

## Returning

Use \`.returning()\` to get the inserted rows.
`;

const mysqlInsert = `---
title: SQL Insert
---

## Upserts and conflicts

MySQL has no conflict clause. Use \`.onDuplicateKeyUpdate()\` for an upsert.
`;

const release = `---
title: Release notes
---

## Upserts

This release adds upsert conflict targets.
`;

const bigPart = 'Drizzle splits a long guide into parts that an agent can read one by one. '.repeat(70);
const bigPage = `---
title: Big guide
description: A long guide
---

The intro of the big guide.

## Part one

${bigPart}

## Part two

The second part of the guide. ${bigPart}

## ✅

A heading with no letters.
`;

const connect = `---
title: Drizzle \\<\\> PostgreSQL
---
import InstallPackages from '@mdx/InstallPackages.mdx';

**Drizzle Postgres** ships inside \`drizzle-orm\`.

<InstallPackages lib='pg' devlib=' @types/pg'/>

## ---

## Run the file

<Npx>
  tsx src/index.ts
</Npx>
`;

const installPackages = `<Npm>
    drizzle-orm{props.lib ? \` \${props.lib}\` : ''} dotenv
    -D drizzle-kit tsx{props.devlib}
</Npm>`;

// The code is for PostgreSQL, and only the manifest of MySQL lists the page.
const fulltextGuide = `---
title: Fulltext index
---

A fulltext index speeds up a word lookup.

\`\`\`ts
import { pgTable } from 'drizzle-orm/pg-core';
\`\`\`
`;

// The files of `_kit-docs`: one manifest for each dialect, and `omit.json`. A dialect without a list ships nothing.
const manifests = (lists: Record<string, string[]>, omit: Record<string, string[]> = {}): Record<string, string> => {
	const files: Record<string, string> = { 'src/content/docs/_kit-docs/omit.json': JSON.stringify(omit) };
	for (const dialect of docsDialects) {
		files[`src/content/docs/_kit-docs/${dialect}.json`] = JSON.stringify(lists[dialect] ?? []);
	}
	return files;
};

const forEveryDialect = ['guides/big-guide', 'latest-releases/'];

const roots: string[] = [];
const writeDocs = (files: Record<string, string>): string => {
	const dir = mkdtempSync(join(tmpdir(), 'drizzle-docs-'));
	roots.push(dir);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
};

let root: string;
let index: DocsIndex;

beforeAll(async () => {
	root = writeDocs({
		...manifests(
			{
				...Object.fromEntries(docsDialects.map((dialect) => [dialect, forEveryDialect])),
				pg: ['pg/insert', 'pg/connect', ...forEveryDialect],
				mysql: ['mysql/insert', 'guides/fulltext-index', ...forEveryDialect],
			},
			{ 'Older version of another page': ['pg/insert-legacy'] },
		),
		'src/content/docs/pg/insert.mdx': pgInsert,
		'src/content/docs/pg/insert-legacy.mdx': pgInsert,
		'src/content/docs/mysql/insert.mdx': mysqlInsert,
		'src/content/docs/latest-releases/drizzle-orm-v100.mdx': release,
		'src/content/docs/guides/big-guide.mdx': bigPage,
		'src/content/docs/guides/fulltext-index.mdx': fulltextGuide,
		'src/content/docs/pg/connect.mdx': connect,
		'src/mdx/UpsertNote.mdx': 'An upsert inserts a row or updates the row that conflicts.',
		'src/mdx/InstallPackages.mdx': installPackages,
	});
	await writeDocsIndex(root, join(root, 'index'));
	index = loadDocsIndex(join(root, 'index'));
});

afterAll(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test('a page ships for the dialects whose manifests list it, whatever its code imports', async () => {
	const pgHits = await searchDocs(index, 'fulltext', { dialect: 'pg' });
	const mysqlHits = await searchDocs(index, 'fulltext', { dialect: 'mysql' });

	expect(pgHits).toStrictEqual([]);
	expect(mysqlHits.map((hit) => hit.id)).toStrictEqual(['guides/fulltext-index']);
	expect(index.pages.get('guides/fulltext-index')!.dialects).toStrictEqual(['mysql']);
	expect(index.pages.get('guides/big-guide')!.dialects).toStrictEqual(['any']);
});

test('a path that ends with / ships every page below the folder', () => {
	expect(index.pages.get('latest-releases/drizzle-orm-v100')!.dialects).toStrictEqual(['any']);
});

test('a page that omit.json lists is not in the index', async () => {
	const hits = await searchDocs(index, 'upsert conflict', { dialect: 'pg' });

	expect(index.pages.has('pg/insert')).toBe(true);
	expect(index.pages.has('pg/insert-legacy')).toBe(false);
	expect(hits.some((hit) => hit.id.startsWith('pg/insert-legacy'))).toBe(false);
});

test('the manifest of a dialect that this build does not know adds no pages', async () => {
	const docs = writeDocs({
		...manifests({ pg: ['pg/insert'] }),
		'src/content/docs/_kit-docs/duckdb.json': JSON.stringify(['pg/insert', 'guides/fulltext-index']),
		'src/content/docs/pg/insert.mdx': pgInsert,
		'src/content/docs/guides/fulltext-index.mdx': fulltextGuide,
	});
	await writeDocsIndex(docs, join(docs, 'index'));
	const { pages } = loadDocsIndex(join(docs, 'index'));

	expect([...pages.keys()]).toStrictEqual(['pg/insert']);
	expect(pages.get('pg/insert')!.dialects).toStrictEqual(['pg']);
});

test('the build stops when the manifests and the pages differ, and names every difference', async () => {
	const docs = writeDocs({
		...manifests(
			{ pg: ['pg/insert', 'pg/insert', 'pg/removed', 'pg/old'], mysql: ['mysql/'] },
			{ 'Older version of another page': ['pg/old'] },
		),
		'src/content/docs/pg/insert.mdx': pgInsert,
		'src/content/docs/pg/old.mdx': pgInsert,
		'src/content/docs/guides/new-guide.mdx': fulltextGuide,
	});

	await expect(writeDocsIndex(docs, join(docs, 'index'))).rejects.toThrow(
		[
			"'pnpm build' runs the same check.",
			"- The entry 'mysql/' of mysql.json matches no page.",
			"- The entry 'pg/insert' is twice in pg.json.",
			"- The entry 'pg/removed' of pg.json matches no page.",
			"- The page 'guides/new-guide' is in no manifest.",
			"- The page 'pg/old' is in omit.json and pg.json.",
		].join('\n'),
	);
});

test('the build stops when a dialect has no manifest', async () => {
	const docs = writeDocs({
		'src/content/docs/_kit-docs/pg.json': JSON.stringify(['pg/insert']),
		'src/content/docs/pg/insert.mdx': pgInsert,
	});

	await expect(writeDocsIndex(docs, join(docs, 'index'))).rejects.toThrow('- The manifest mysql.json does not exist.');
});

test('the build stops when the docs folder has no manifests', async () => {
	const docs = writeDocs({ 'src/content/docs/pg/insert.mdx': pgInsert });

	await expect(writeDocsIndex(docs, join(docs, 'index'))).rejects.toThrow(
		'The docs folder has no manifests of the pages to ship',
	);
});

test('search returns hits of the requested dialect only', async () => {
	const pgIds = (await searchDocs(index, 'upsert conflict', { dialect: 'pg' })).map((hit) => hit.id);
	const mysqlIds = (await searchDocs(index, 'upsert conflict', { dialect: 'mysql' })).map((hit) => hit.id);

	expect(pgIds.some((id) => id.startsWith('pg/insert'))).toBe(true);
	expect(pgIds.some((id) => id.startsWith('mysql/'))).toBe(false);
	expect(mysqlIds.some((id) => id.startsWith('mysql/insert'))).toBe(true);
	expect(mysqlIds.some((id) => id.startsWith('pg/'))).toBe(false);
});

test('search leaves out release notes', async () => {
	const hits = await searchDocs(index, 'upsert conflict targets');

	expect(hits.length).toBeGreaterThan(0);
	expect(hits.some((hit) => hit.id.startsWith('latest-releases/'))).toBe(false);
});

test('a search hit points at the section that matches', async () => {
	const [hit] = await searchDocs(index, 'target columns', { dialect: 'pg' });

	expect(hit).toStrictEqual({ id: 'pg/insert#target-columns', title: 'SQL Insert', description: expect.any(String) });
});

test('search prints one hit per line as plain text', async () => {
	const hits = await searchDocs(index, 'upsert conflict', { dialect: 'pg' });
	const lines = formatDocsHits(hits, 'upsert conflict').split('\n');

	expect(lines).toHaveLength(hits.length);
	expect(lines).toContain('pg/insert#upserts-and-conflicts  SQL Insert: Drizzle inserts rows with db.insert().');
});

test('search prints a long description on one shortened line', () => {
	const text = formatDocsHits([{ id: 'pg/a', title: 'A', description: 'Many\nwords '.repeat(60) }], 'a');

	expect(text).not.toContain('\n');
	expect(text).toMatch(/^pg\/a {2}A: Many words .*\.\.\.$/);
	expect(text.length).toBeLessThan(180);
});

test('search with no hits says so and suggests other words', async () => {
	const hits = await searchDocs(index, 'kubernetes helm', { dialect: 'pg' });

	expect(formatDocsHits(hits, 'kubernetes helm')).toBe(
		'No docs match "kubernetes helm". Try other words or fewer words.',
	);
});

test('retrieve returns a #### section without the rest of the page', () => {
	const text = retrieveDoc(index, 'pg/insert#target-columns');

	expect(text).toContain('#### Target columns');
	expect(text).not.toContain('onConflictDoNothing');
	expect(text).not.toContain('## Returning');
});

test('retrieve returns a ## section with its sub-sections', () => {
	const text = retrieveDoc(index, 'pg/insert#upserts-and-conflicts');

	expect(text).toContain('An upsert inserts a row or updates the row that conflicts.');
	expect(text).toContain('### On conflict do nothing');
	expect(text).toContain('#### Target columns');
	expect(text).not.toContain('## Returning');
});

test('retrieve keeps code fences and removes JSX', () => {
	const text = retrieveDoc(index, 'pg/insert');

	expect(text).toContain('# this line is inside a code fence and is not a heading\nawait db.insert(users)');
	expect(text).toContain('Drizzle inserts rows with `db.insert()`.');
	expect(text).not.toContain('<Callout');
	expect(text).not.toContain('<UpsertNote');
});

test('a search for Postgres finds a PostgreSQL page, and an intro match points at the page', async () => {
	for (const query of ['postgres', 'postgresql']) {
		const [hit] = await searchDocs(index, query, { dialect: 'pg' });

		expect(hit).toStrictEqual({
			id: 'pg/connect',
			title: 'Drizzle <> PostgreSQL',
			description: 'Drizzle Postgres ships inside drizzle-orm.',
		});
	}
});

test('retrieve prints install and run commands in full', () => {
	const text = retrieveDoc(index, 'pg/connect');

	expect(text).toContain('```bash\nnpm i drizzle-orm pg dotenv\nnpm i -D drizzle-kit tsx @types/pg\n```');
	expect(text).toContain('```bash\nnpx tsx src/index.ts\n```');
});

test('a divider is not a section', () => {
	expect(index.pages.get('pg/connect')!.sections.map((section) => section.anchor)).toStrictEqual(['', 'run-the-file']);
});

test('retrieve of a large page returns the intro and a section list', () => {
	const text = retrieveDoc(index, 'guides/big-guide');

	expect(text).toContain('The intro of the big guide.');
	expect(text).toContain('- guides/big-guide#part-two  Part two');
	expect(text).toContain('- guides/big-guide#section  ✅');
	expect(text).not.toContain('The second part of the guide.');
});

test('retrieve of a large page with full returns the whole page', () => {
	const text = retrieveDoc(index, 'guides/big-guide', { full: true });

	expect(text).toContain('The second part of the guide.');
	expect(text).not.toContain('## Sections');
});

test('retrieve of an unknown id or section names what exists', () => {
	expect(() => retrieveDoc(index, 'pg/update')).toThrow(
		"No docs page has the id 'pg/update'. Run 'drizzle-kit docs search' to find an id.",
	);
	expect(() => retrieveDoc(index, 'pg/insert#delete')).toThrow(
		"The page 'pg/insert' has no section 'delete'. Its sections are: insert-one-row, upserts-and-conflicts, "
			+ 'on-conflict-do-nothing, target-columns, returning',
	);
});

test('a build without a docs index reports it', () => {
	expect(() => loadDocsIndex(join(root, 'missing'))).toThrow('This drizzle-kit build has no docs index.');
});

test('search takes the dialect from the drizzle config', async () => {
	const prefix = process.env.TEST_CONFIG_PATH_PREFIX;
	process.env.TEST_CONFIG_PATH_PREFIX = './tests/cli/';
	try {
		const fromConfig = await brotest(docsSearch, 'upsert');
		const fromFlag = await brotest(docsSearch, 'upsert --dialect=turso');
		const noConfig = await brotest(docsSearch, 'upsert --config=missing.config.ts');
		if (fromConfig.type !== 'handler' || fromFlag.type !== 'handler' || noConfig.type !== 'handler') {
			assert.fail('expected the handler to run');
		}

		expect(fromConfig.options).toStrictEqual({ query: 'upsert', dialect: 'pg' });
		expect(fromFlag.options).toStrictEqual({ query: 'upsert', dialect: 'sqlite' });
		expect(noConfig.options).toStrictEqual({ query: 'upsert', dialect: undefined });
	} finally {
		process.env.TEST_CONFIG_PATH_PREFIX = prefix;
	}
});
