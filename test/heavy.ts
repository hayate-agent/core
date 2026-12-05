// Heavy test class: tests that start separate Hayate/SDK runtime processes, restart
// real CLIs across process boundaries, or push bulk volumes. They are valuable but
// saturate CPUs, so they are NOT part of the default suite (`npm test`, operator
// validation, PR CI). They run only in the explicit heavy context:
// `npm run test:heavy` (serial) and the dedicated heavy-tests workflow.
export const HEAVY_TEST_CLASS = "heavy";

export function heavyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HAYATE_TEST_CLASS === HEAVY_TEST_CLASS;
}

/** Marks one test as heavy: `test(name, heavy({ timeout }), fn)`. */
export function heavy<T extends object = {}>(options?: T, env: NodeJS.ProcessEnv = process.env): T & { skip?: string } {
  const base = { ...(options ?? {}) } as T & { skip?: string };
  if (!heavyEnabled(env)) base.skip = "heavy test class: run with npm run test:heavy";
  return base;
}
