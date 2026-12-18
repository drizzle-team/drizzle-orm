// The PGlites of the pglite driver's file (test/integration/pglite.test.ts): its own, seeded as a server's test database
// is, and clones of it for the connections opened while it is in use. A PGlite runs one session, so a second connection
// gets a separate database, as a second session on a server sees only what is committed.
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeEach } from 'bun:test';
import { connect } from '../../src/index.ts';
import * as pgliteDriver from '../../src/pglite.ts';
import type { Driver } from '../common/context.ts';
import { FIXTURES, LOCAL_CONFIG, TEST_TIMEOUT, VARIANT } from './db.ts';

interface TestPGlites {
	own: PGlite;
	ownInUse: boolean;
	spares: PGlite[];
	/** Clones another spare from the seeded state, in the background */
	refill(): void;
	/** A new clone of the seeded state */
	clone(): Promise<PGlite>;
}

// A connection opened while the file's own PGlite is in use gets a spare: this many are cloned when the file starts,
// and each one taken is replaced in the background, before the next test starts. Starting a PGlite takes ~430 ms and cloning one ~100 ms, so the
// spares are clones of a seeded template.
const SPARES = 3;

async function preparePGlites(): Promise<TestPGlites> {
	const { PGlite } = await import('@electric-sql/pglite');
	const template = await PGlite.create();
	for (const statement of FIXTURES) await template.query(statement);
	const clone = () => template.clone() as unknown as Promise<PGlite>;
	const [own, ...spares] = await Promise.all(Array.from({ length: 1 + SPARES }, clone));
	const refills = new Set<Promise<void>>();
	const pglites: TestPGlites = {
		own: own!,
		ownInUse: false,
		spares,
		refill: () => {
			const p = clone().then((spare) => void pglites.spares.push(spare));
			refills.add(p);
			void p.finally(() => refills.delete(p));
		},
		clone,
	};
	beforeEach(async () => {
		await Promise.all(refills);
		// a FATAL ends a PGlite (as it ends a backend): the next test gets a fresh one
		if (!pglites.ownInUse) {
			// an exited PGlite can leave a query unsettled: give it a moment, not forever
			const alive = await Promise.race([
				pglites.own.query('select 1').then(() => true, () => false),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000).unref()),
			]);
			if (!alive) {
				void pglites.own.close().catch(() => {});
				pglites.own = await clone();
			}
		}
	});
	afterAll(async () => {
		await Promise.all([pglites.own, ...pglites.spares, template].map((pg) => pg.close().catch(() => {})));
	});
	return pglites;
}

// What names a server: a PGlite has none, and its pool has one connection.
const SERVER_ONLY = ['url', 'host', 'port', 'path', 'user', 'password', 'database', 'ssl', 'max'];
const forPGlite = (o: object) => Object.fromEntries(Object.entries(o).filter(([key]) => !SERVER_ONLY.includes(key)));

/** Calls `giveBack` once `end` has finished. */
const givingBack = <T extends { end(): Promise<void> }>(target: T, giveBack: () => void): T => {
	const end = target.end.bind(target);
	let given = false;
	target.end = async () => {
		try {
			await end();
		} finally {
			if (!given) {
				given = true;
				giveBack();
			}
		}
	};
	return target;
};

/** The pglite driver: a connection or pool gets the file's PGlite while it is free, else a spare */
export async function pgliteTestDriver(): Promise<Driver & { borrow(): [pg: PGlite, giveBack: () => void] }> {
	const pglites = await preparePGlites();
	const borrow = (): [PGlite, () => void] => {
		if (!pglites.ownInUse) {
			pglites.ownInUse = true;
			return [pglites.own, () => (pglites.ownInUse = false)];
		}
		const spare = pglites.spares.pop();
		if (spare === undefined) {
			throw new Error('All PGlite spares of this file are in use: raise SPARES in test/helpers/pglite.ts');
		}
		pglites.refill();
		return [spare, () => void spare.close()];
	};
	return {
		async connect(o = {}) {
			// a connection can wait for a clone when no spare is ready; a pool can't
			const [pg, giveBack] = !pglites.ownInUse || pglites.spares.length > 0
				? borrow()
				: await pglites.clone().then((clone): [PGlite, () => void] => [clone, () => void clone.close()]);
			try {
				return givingBack(await pgliteDriver.connect(pg, forPGlite({ decode: VARIANT, ...o })), giveBack);
			} catch (e) {
				giveBack();
				throw e;
			}
		},
		pool(o = {}) {
			const [pg, giveBack] = borrow();
			return givingBack(pgliteDriver.createPool(pg, forPGlite({ decode: VARIANT, ...o })), giveBack);
		},
		borrow,
		config: {},
		// the decode is the driver's own: compared against node's over the local cluster
		reference: (o = {}) => connect({ ...LOCAL_CONFIG, decode: VARIANT, ...o, options: '-c TimeZone=UTC' } as never),
		// PGlite's one login, and its default database
		target: { user: 'postgres', password: '', database: 'postgres', host: '', port: 5432 },
		entry: pgliteDriver,
		decode: VARIANT,
		timeout: TEST_TIMEOUT,
		// PGlite takes no startup packet: the socket applies the startup settings with set_config
		lacks: ['startup-params'],
	};
}
