export class ToolCallTracker {
  readonly #pending = new Set<Promise<unknown>>();
  #closing = false;

  async run<Result>(task: () => Promise<Result>): Promise<Result> {
    if (this.#closing) throw new Error("Server is shutting down");
    const pending = task();
    this.#pending.add(pending);
    try {
      return await pending;
    } finally {
      this.#pending.delete(pending);
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    await Promise.allSettled([...this.#pending]);
  }
}
