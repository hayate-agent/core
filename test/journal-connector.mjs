// Atomic file stand-in for the connector contract in subprocess and fault tests.
import { readFile, writeFile, rename } from 'node:fs/promises';
export function createLedgerBackend(file) {
  const target = file + '.journal-test';
  return {
    async read() {
      try { return JSON.parse(await readFile(target, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    async write(snapshot, marker) {
      const document = { ...snapshot.header };
      for (const { name, chunk, rows } of snapshot.collections)
        document[name] = rows.flatMap(row => chunk > 1 ? JSON.parse(row.raw) : [JSON.parse(row.raw)]);
      await writeFile(target + '.tmp', JSON.stringify({ document, marker: marker ?? (await this.read())?.marker }), { mode: 0o600 });
      await rename(target + '.tmp', target);
    },
    async compact() {},
  };
}
