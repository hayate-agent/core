export type TaskToolEvidence = { name: string; error: boolean; result?: string; omitted?: true };

/** Process-local, bounded evidence. Never share between sessions, tasks or generations. */
export class TaskToolEvidenceStore {
  private readonly entries = new Map<string, TaskToolEvidence[]>();
  private key(session: string, ref: { id: string; generation: number }): string {
    return JSON.stringify([session, ref.id, ref.generation]);
  }
  add(session: string, ref: { id: string; generation: number }, evidence: TaskToolEvidence): void {
    const key = this.key(session, ref), items = this.entries.get(key) ?? [];
    this.entries.delete(key);
    items.push({ ...evidence });
    while (items.length > 20) items.shift();
    let size = items.reduce((sum, item) => sum + (item.result?.length ?? 0), 0);
    for (const item of items) {
      if (size <= 12000 || item === items.at(-1)) break;
      if (item.result) { size -= item.result.length; delete item.result; item.omitted = true; }
    }
    this.entries.set(key, items);
    while (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!);
  }
  get(session: string, ref: { id: string; generation: number }): TaskToolEvidence[] {
    return (this.entries.get(this.key(session, ref)) ?? []).map(item => ({ ...item }));
  }
}
