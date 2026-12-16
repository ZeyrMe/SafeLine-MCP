import { describe, expect, it } from "vitest";
import { ToolCallTracker } from "../../src/server/tool-call-tracker.js";

describe("tool call shutdown tracking", () => {
  it("waits for active calls and rejects new work after shutdown starts", async () => {
    const tracker = new ToolCallTracker();
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    const runningFirst = tracker.run(() => first.promise);
    const runningSecond = tracker.run(() => second.promise);
    let closed = false;
    const closing = tracker.close().then(() => {
      closed = true;
    });
    let started = false;
    await expect(
      tracker.run(async () => {
        started = true;
        return 3;
      }),
    ).rejects.toThrow("Server is shutting down");
    expect(started).toBe(false);
    first.resolve(1);
    expect(await runningFirst).toBe(1);
    expect(closed).toBe(false);
    second.resolve(2);
    expect(await runningSecond).toBe(2);
    await closing;
    expect(closed).toBe(true);
    await tracker.close();
  });

  it("drains failed calls without masking their original failure", async () => {
    const tracker = new ToolCallTracker();
    const pending = Promise.withResolvers<never>();
    const running = tracker.run(() => pending.promise);
    const failed = expect(running).rejects.toThrow("call failed");
    const closing = tracker.close();
    pending.reject(new Error("call failed"));
    await failed;
    await expect(closing).resolves.toBeUndefined();
  });

  it("handles synchronous errors and empty shutdown", async () => {
    const tracker = new ToolCallTracker();
    await expect(
      tracker.run(() => {
        throw new Error("synchronous failure");
      }),
    ).rejects.toThrow("synchronous failure");
    await expect(tracker.close()).resolves.toBeUndefined();
  });
});
