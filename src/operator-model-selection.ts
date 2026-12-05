import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { writeFileDurable } from "./durable.js";
import { validateModelSetting } from "./model-settings.js";

export interface OperatorModelSelection { model?: string; thinking?: string }
interface SavedSelection extends OperatorModelSelection { revision?: string }
/** Explicit operator choices only. Never updated by inference, inherited defaults or workers. */
export class OperatorModelPreferences {
  private value: SavedSelection = {};
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly file: string) {}
  async load(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["model", "thinking", "revision"].includes(key)) || (value.revision !== undefined && typeof value.revision !== "string")) throw Error("Invalid operator model preferences");
      for (const key of ["model", "thinking"] as const) if (value[key] !== undefined) validateModelSetting(key, value[key]);
      this.value = value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  get(): SavedSelection { return { ...this.value }; }
  set(update: OperatorModelSelection): Promise<void> {
    const task = this.writing.catch(() => {}).then(async () => {
      for (const key of ["model", "thinking"] as const) if (update[key] !== undefined) validateModelSetting(key, update[key]!);
      const next = { ...this.value, ...update, revision: randomUUID() };
      await writeFileDurable(this.file, JSON.stringify(next) + "\n");
      this.value = next;
    });
    this.writing = task;
    return task;
  }
}
