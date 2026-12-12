import { fileURLToPath } from "node:url";

/** Resolved from installed package, not from the operator's current project. */
export const developmentGuide = fileURLToPath(new URL("../docs/development.md", import.meta.url));

export function developmentContext(): string {
  return `# Hayate Agent development resources\nBefore modifying or extending Hayate Agent read the version-matched guide ${JSON.stringify(developmentGuide)} (customization, entry points, tests, limits). The package directory is not necessarily a writable checkout.`;
}
