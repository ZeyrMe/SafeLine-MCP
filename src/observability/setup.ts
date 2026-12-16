import process from "node:process";
import type { LogConfig } from "../types/contracts.js";
import type { SinkState } from "./events.js";
import { captureEventDirectory } from "./event-source.js";
import { LocalEventReader } from "./event-reader.js";
import { JsonlSink, type SinkGap } from "./jsonl-sink.js";
import { resolveLogDirectory } from "./log-paths.js";
import { MemoryEventBuffer } from "./memory.js";
import { EventRecorder, type Sink } from "./record.js";

export interface ObservabilitySetup {
  readonly recorder: EventRecorder;
  readonly reader: LocalEventReader;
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
    const memory = new MemoryEventBuffer();
    const reader = new LocalEventReader({ memory, recorder: disabled, sinkState: () => "off" });
    return {
      recorder: disabled,
      reader,
      memory,
      close: async () => {
        reader.close();
      },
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
      const directoryIdentity = await captureEventDirectory(directory);
      sink = new JsonlSink({
        directory,
        ...(directoryIdentity === undefined ? {} : { directoryIdentity }),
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

  const sinkState = (): SinkState =>
    sink === undefined ? "memory" : sink.hasLostEvents ? "degraded" : "file";
  const reader = new LocalEventReader({
    memory,
    recorder,
    sinkState,
    files: () => sink?.readSource,
  });
  return {
    recorder,
    memory,
    reader,
    sinkState,
    close: async () => {
      reader.close();
      await sink?.close();
    },
  };
}
