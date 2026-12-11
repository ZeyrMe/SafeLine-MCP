import process from "node:process";
import type { LogConfig } from "../types/contracts.js";
import type { SinkState } from "./events.js";
import { JsonlSink, type SinkGap } from "./jsonl-sink.js";
import { resolveLogDirectory } from "./log-paths.js";
import { MemoryEventBuffer } from "./memory.js";
import { EventRecorder, type Sink } from "./record.js";

export interface ObservabilitySetup {
  readonly recorder: EventRecorder;
  readonly memory: MemoryEventBuffer;
  readonly close: () => Promise<void>;
  /**
   * Persistence health at the moment of the call. This is a snapshot, not a
   * prediction: the final drain that `close` performs has not run yet.
   */
  readonly sinkState: () => SinkState;
}

const MAX_SINK_WARNINGS = 4;

/**
 * Builds the process-owned diagnostics pipeline from the CLI log config.
 *
 * `off` creates a disabled recorder and no buffer, directory or writer. `file`
 * adds a bounded JSONL sink; any directory or sink failure degrades to
 * memory-only with one bounded stderr warning and never blocks startup.
 */
export async function setupObservability(config: LogConfig): Promise<ObservabilitySetup> {
  if (config.mode === "off") {
    const disabled = new EventRecorder({ enabled: false });
    return {
      recorder: disabled,
      memory: new MemoryEventBuffer({ maxEvents: 0, maxBytes: 0 }),
      close: async () => {},
      sinkState: () => "off",
    };
  }

  const memory = new MemoryEventBuffer();
  const sinks: Sink[] = [(event) => memory.push(event)];
  let sink: JsonlSink | undefined;
  let recordGap: ((gap: SinkGap) => void) | undefined;
  let sinkWarnings = 0;
  if (config.mode === "file") {
    try {
      const directory = await resolveLogDirectory(
        config.directory === undefined ? {} : { directory: config.directory },
      );
      sink = new JsonlSink({
        directory,
        onGap: (gap) => recordGap?.(gap),
      });
      sinks.push((event) => sink?.push(event));
    } catch {
      process.stderr.write(
        "[safeline-mcp] Log directory unavailable; continuing with memory-only diagnostics\n",
      );
    }
  }

  const recorder = new EventRecorder({ sinks, minLevel: config.level });
  recordGap = (gap: SinkGap): void => {
    recorder.record({ eventName: "sink.gap", level: "warn", gap: gap.gap, dropped: gap.dropped });
    if (sinkWarnings >= MAX_SINK_WARNINGS) return;
    sinkWarnings += 1;
    if (gap.gap === "sink" || gap.gap === "size") {
      process.stderr.write(
        `[safeline-mcp] Local diagnostic log degraded (${gap.gap}); continuing in memory\n`,
      );
    }
  };

  return {
    recorder,
    memory,
    sinkState: () => {
      if (sink === undefined) return "memory";
      const stats = sink.stats;
      return sink.disabled ||
        sink.failureCount > 0 ||
        stats.rejectedEvents > 0 ||
        stats.droppedSize > 0
        ? "degraded"
        : "file";
    },
    close: async () => {
      await sink?.close();
    },
  };
}
