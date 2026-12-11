import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";

import type {
  ResourceCandidate,
  ResourceChunk,
  ResourceFact,
  ResourceKind,
  ResourceObserver,
  ResourceReference,
} from "./contracts.js";

const URI_PREFIX = "safeline-resource://";
const URI_ID_HEX_LENGTH = 48;
const URI_LENGTH = URI_PREFIX.length + URI_ID_HEX_LENGTH;
const URI_PATTERN = /^safeline-resource:\/\/[0-9a-f]{48}$/u;
const ID_PATTERN = /^[0-9a-f]{48}$/u;
const URI_ALLOCATION_ATTEMPTS = 8;
const KINDS: ReadonlySet<string> = new Set(["text", "json", "binary"]);

export const RESOURCE_DEFAULTS = Object.freeze({
  maxEntryBytes: 4 * 1024 * 1024,
  maxSessionBytes: 16 * 1024 * 1024,
  maxProcessBytes: 32 * 1024 * 1024,
  maxEntries: 256,
  ttlMs: 15 * 60 * 1000,
  reservationTtlMs: 60 * 1000,
  metadataBytesPerEntry: 1024,
  maxCandidatesPerReserve: 256,
  maxPathBytes: 512,
  maxMimeTypeBytes: 128,
  maxInstanceBytes: 128,
  maxReadChunkBytes: 1024,
});

export interface ResourceStoreOptions {
  readonly now?: () => number;
  readonly maxEntryBytes?: number;
  readonly maxSessionBytes?: number;
  readonly maxProcessBytes?: number;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
}

export interface ResourceStoreStats {
  readonly entries: number;
  readonly bytes: number;
  readonly reservedEntries: number;
  readonly reservedBytes: number;
}

export class ResourceUnavailableError extends Error {
  public readonly code = "resource_unavailable";

  public constructor() {
    super("Resource unavailable");
    this.name = "ResourceUnavailableError";
  }
}

export class InvalidResourceRangeError extends Error {
  public readonly code = "invalid_resource_range";

  public constructor() {
    super("Invalid resource range");
    this.name = "InvalidResourceRangeError";
  }
}

export class ResourceChunkedReadRequiredError extends Error {
  public readonly code = "resource_requires_chunked_read";

  public constructor() {
    super("Resource requires a chunked read");
    this.name = "ResourceChunkedReadRequiredError";
  }
}

export class ResourceAbortError extends Error {
  public readonly code = "aborted";

  public constructor() {
    super("The operation was aborted");
    this.name = "AbortError";
  }
}

interface Limits {
  readonly maxEntryBytes: number;
  readonly maxSessionBytes: number;
  readonly maxProcessBytes: number;
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly reservationTtlMs: number;
  readonly metadataBytesPerEntry: number;
  readonly maxCandidatesPerReserve: number;
  readonly maxPathBytes: number;
  readonly maxMimeTypeBytes: number;
  readonly maxInstanceBytes: number;
  readonly maxReadChunkBytes: number;
}

interface NormalizedCandidate {
  readonly path: string;
  readonly kind: ResourceKind;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly byteLength: number;
}

interface ReservedItem {
  readonly uri: string;
  readonly instance: string;
  readonly path: string;
  readonly kind: ResourceKind;
  readonly mimeType: string;
  readonly payload: Buffer;
  readonly sizeBytes: number;
  readonly accountedBytes: number;
  expiresAt: number;
  state: "reserved" | "published" | "released";
}

interface PublishedEntry {
  readonly uri: string;
  readonly instance: string;
  readonly path: string;
  readonly kind: ResourceKind;
  readonly mimeType: string;
  readonly payload: Buffer;
  readonly sizeBytes: number;
  readonly accountedBytes: number;
  readonly expiresAt: number;
}

interface ReadRange {
  readonly offset: number;
  readonly length: number;
  readonly eof: boolean;
}

function cappedLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, fallback)
    : fallback;
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function isWellFormed(value: string): boolean {
  return value.toWellFormed() === value;
}

function validBoundedText(value: unknown, maxBytes: number, allowEmpty: boolean): value is string {
  return (
    typeof value === "string" &&
    isWellFormed(value) &&
    !value.includes("\0") &&
    (allowEmpty || value.length > 0) &&
    utf8Length(value) <= maxBytes
  );
}

function normalizeCandidate(
  candidate: ResourceCandidate | undefined,
  limits: Limits,
): NormalizedCandidate | undefined {
  try {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      return undefined;
    }
    const path = candidate.path;
    const kind = candidate.kind;
    const mimeType = candidate.mimeType;
    const bytes = candidate.bytes;
    if (
      !validBoundedText(path, limits.maxPathBytes, true) ||
      typeof kind !== "string" ||
      !KINDS.has(kind) ||
      !validBoundedText(mimeType, limits.maxMimeTypeBytes, true) ||
      !(bytes instanceof Uint8Array)
    ) {
      return undefined;
    }
    const byteLength = bytes.byteLength;
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > limits.maxEntryBytes) {
      return undefined;
    }
    return {
      path,
      kind: kind as ResourceKind,
      mimeType,
      bytes,
      byteLength,
    };
  } catch {
    return undefined;
  }
}

export function parseResourceUri(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length !== URI_LENGTH || !URI_PATTERN.test(value)) {
    return undefined;
  }
  return value;
}

function normalizeReadRange(
  offset: unknown,
  length: unknown,
  total: number,
  maxChunkBytes: number,
): ReadRange {
  const start = offset === undefined ? 0 : offset;
  if (!isSafeCount(start)) throw new InvalidResourceRangeError();
  if (length !== undefined && !isSafeCount(length)) throw new InvalidResourceRangeError();
  if (start > total) throw new InvalidResourceRangeError();
  if (start === total) return { offset: start, length: 0, eof: true };
  if (length === 0) throw new InvalidResourceRangeError();
  const requested = length === undefined ? maxChunkBytes : length;
  const remaining = total - start;
  const actual = Math.min(requested, maxChunkBytes, remaining);
  return { offset: start, length: actual, eof: start + actual === total };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false;
}

function observeSafely(observer: ResourceObserver | undefined, fact: ResourceFact): void {
  if (observer === undefined) return;
  try {
    observer(Object.freeze(fact));
  } catch {
    // Diagnostics must never alter resource behavior.
  }
}

export class ResourceTransaction {
  readonly #session: ResourceSession;
  readonly #instance: string;
  readonly #items: readonly ReservedItem[];
  readonly #reservationExpiresAt: number;
  #state: "open" | "committed" | "rolled-back" = "open";

  public constructor(
    session: ResourceSession,
    instance: string,
    items: readonly ReservedItem[],
    reservationExpiresAt: number,
  ) {
    this.#session = session;
    this.#instance = instance;
    this.#items = items;
    this.#reservationExpiresAt = reservationExpiresAt;
  }

  public get references(): readonly ResourceReference[] {
    const references: ResourceReference[] = [];
    for (const item of this.#items) {
      if (item.state === "released") continue;
      references.push(
        Object.freeze({
          path: item.path,
          uri: item.uri,
          kind: item.kind,
          mimeType: item.mimeType,
          bytes: item.sizeBytes,
          expiresAt: item.expiresAt,
        }),
      );
    }
    return Object.freeze(references);
  }

  public commit(selectedUris: readonly string[], signal?: AbortSignal): void {
    if (this.#state === "committed") return;
    if (this.#state !== "open") throw new ResourceUnavailableError();
    if (isAborted(signal)) {
      this.#releaseAll("rolled-back");
      throw new ResourceAbortError();
    }

    const now = this.#session._now();
    if (now >= this.#reservationExpiresAt) {
      this.#releaseAll("rolled-back");
      throw new ResourceUnavailableError();
    }
    if (!this.#session._isAuthorized(this.#instance)) {
      this.#releaseAll("rolled-back");
      throw new ResourceUnavailableError();
    }

    const selection = this.#select(selectedUris);
    if (selection === undefined) {
      this.#releaseAll("rolled-back");
      throw new ResourceUnavailableError();
    }

    const selectedItems: ReservedItem[] = [];
    for (const item of this.#items) {
      if (selection.has(item.uri)) selectedItems.push(item);
    }
    if (selectedItems.some((item) => item.state !== "reserved")) {
      this.#releaseAll("rolled-back");
      throw new ResourceUnavailableError();
    }
    if (isAborted(signal)) {
      this.#releaseAll("rolled-back");
      throw new ResourceAbortError();
    }
    if (selectedItems.some((item) => item.expiresAt <= now)) {
      this.#releaseAll("rolled-back");
      throw new ResourceUnavailableError();
    }

    this.#session._publish(selectedItems);
    for (const item of this.#items) {
      if (!selection.has(item.uri)) this.#session._releaseReserved(item);
    }
    this.#state = "committed";
    this.#session._forgetTransaction(this);
  }

  public rollback(): void {
    if (this.#state !== "open") return;
    this.#releaseAll("rolled-back");
  }

  /** @internal */
  public _sweep(now: number): void {
    if (this.#state === "open" && now >= this.#reservationExpiresAt) {
      this.releaseReserved();
    }
  }

  /** @internal */
  public releaseReserved(): void {
    if (this.#state !== "open") return;
    this.#releaseAll("rolled-back");
  }

  #select(selectedUris: readonly string[]): ReadonlySet<string> | undefined {
    if (!Array.isArray(selectedUris)) return undefined;
    const owned = new Set(this.#items.map((item) => item.uri));
    const selected = new Set<string>();
    for (const uri of selectedUris) {
      if (typeof uri !== "string" || !owned.has(uri)) return undefined;
      selected.add(uri);
    }
    return selected;
  }

  #releaseAll(state: "rolled-back"): void {
    for (const item of this.#items) this.#session._releaseReserved(item);
    this.#state = state;
    this.#session._forgetTransaction(this);
  }
}

export class ResourceSession {
  readonly #store: ResourceStore;
  readonly #authorize: (instance: string) => boolean;
  readonly #entries = new Map<string, PublishedEntry>();
  readonly #transactions = new Set<ResourceTransaction>();
  #publishedBytes = 0;
  #publishedEntries = 0;
  #reservedBytes = 0;
  #reservedEntries = 0;
  #closed = false;

  public constructor(store: ResourceStore, authorize: (instance: string) => boolean) {
    this.#store = store;
    this.#authorize = authorize;
  }

  public reserve(
    instance: string,
    candidates: readonly ResourceCandidate[],
    observe?: ResourceObserver,
  ): ResourceTransaction {
    if (!this.#isUsable(instance)) {
      observeSafely(observe, {
        action: "admission",
        outcome: this.#closed || this.#store._isClosed() ? "closed" : "unavailable",
        bytes: 0,
        count: 0,
      });
      throw new ResourceUnavailableError();
    }

    const limits = this.#store._limits();
    const now = this._now();
    this.#store._sweep(now);
    if (!Array.isArray(candidates)) {
      observeSafely(observe, {
        action: "admission",
        outcome: "refused",
        bytes: 0,
        count: 0,
      });
      throw new ResourceUnavailableError();
    }

    const examined = Math.min(candidates.length, limits.maxCandidatesPerReserve);
    const items: ReservedItem[] = [];
    let acceptedBytes = 0;
    let acceptedCount = 0;
    let refusedCount = candidates.length - examined;
    let acceptedKind: ResourceKind | undefined;
    let mixedKinds = false;

    for (let index = 0; index < examined; index += 1) {
      const normalized = normalizeCandidate(candidates[index], limits);
      if (normalized === undefined) {
        refusedCount += 1;
        continue;
      }
      const accountedBytes = normalized.byteLength + limits.metadataBytesPerEntry;
      if (!Number.isSafeInteger(accountedBytes) || !this.#fits(accountedBytes)) {
        refusedCount += 1;
        continue;
      }
      const uri = this.#store._allocateUri();
      if (uri === undefined) {
        refusedCount += 1;
        continue;
      }
      let payload: Buffer;
      try {
        payload = Buffer.from(normalized.bytes);
      } catch {
        this.#store._releaseUri(uri);
        refusedCount += 1;
        continue;
      }
      if (payload.byteLength !== normalized.byteLength) {
        this.#store._releaseUri(uri);
        refusedCount += 1;
        continue;
      }

      const item: ReservedItem = {
        uri,
        instance,
        path: normalized.path,
        kind: normalized.kind,
        mimeType: normalized.mimeType,
        payload,
        sizeBytes: normalized.byteLength,
        accountedBytes,
        expiresAt: now + limits.ttlMs,
        state: "reserved",
      };
      items.push(item);
      this.#reservedBytes += accountedBytes;
      this.#reservedEntries += 1;
      this.#store._reserveAccounting(accountedBytes);
      acceptedBytes += normalized.byteLength;
      acceptedCount += 1;
      if (acceptedKind === undefined) acceptedKind = normalized.kind;
      else if (acceptedKind !== normalized.kind) mixedKinds = true;
    }

    const transaction = new ResourceTransaction(
      this,
      instance,
      items,
      now + limits.reservationTtlMs,
    );
    if (items.length > 0) this.#transactions.add(transaction);

    if (acceptedCount > 0) {
      observeSafely(observe, {
        action: "admission",
        outcome: "accepted",
        bytes: acceptedBytes,
        count: acceptedCount,
        ...(acceptedKind === undefined || mixedKinds ? {} : { kind: acceptedKind }),
      });
    } else if (refusedCount > 0) {
      observeSafely(observe, {
        action: "admission",
        outcome: "refused",
        bytes: 0,
        count: refusedCount,
      });
    }

    return transaction;
  }

  public read(
    instance: string,
    uri: unknown,
    offset?: unknown,
    length?: unknown,
    signal?: AbortSignal,
    observe?: ResourceObserver,
  ): ResourceChunk {
    if (isAborted(signal)) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
      });
      throw new ResourceAbortError();
    }
    if (!this.#isUsable(instance)) {
      observeSafely(observe, {
        action: "read",
        outcome: this.#closed || this.#store._isClosed() ? "closed" : "unavailable",
        bytes: 0,
        count: 0,
      });
      throw new ResourceUnavailableError();
    }

    const now = this._now();
    const captured = typeof uri === "string" ? this.#entries.get(uri) : undefined;
    this.#store._sweep(now);
    const entry = captured === undefined ? undefined : this.#entries.get(captured.uri);
    if (entry === undefined || entry.instance !== instance) {
      observeSafely(observe, {
        action: "read",
        outcome: entry === undefined && captured !== undefined ? "expired" : "unavailable",
        bytes: 0,
        count: 0,
        ...(entry === undefined && captured !== undefined ? { kind: captured.kind } : {}),
      });
      throw new ResourceUnavailableError();
    }

    let range: ReadRange;
    try {
      range = normalizeReadRange(
        offset,
        length,
        entry.sizeBytes,
        this.#store._limits().maxReadChunkBytes,
      );
    } catch (error) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
        kind: entry.kind,
      });
      throw error;
    }
    if (isAborted(signal)) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
        kind: entry.kind,
      });
      throw new ResourceAbortError();
    }

    const data = entry.payload.toString("base64", range.offset, range.offset + range.length);
    observeSafely(observe, {
      action: "read",
      outcome: "success",
      bytes: range.length,
      count: 1,
      kind: entry.kind,
    });
    return Object.freeze({
      uri: entry.uri,
      kind: entry.kind,
      mimeType: entry.mimeType,
      encoding: "base64",
      data,
      offset: range.offset,
      nextOffset: range.offset + range.length,
      total: entry.sizeBytes,
      eof: range.eof,
    });
  }

  public readNative(uri: unknown, signal?: AbortSignal, observe?: ResourceObserver): ResourceChunk {
    if (isAborted(signal)) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
      });
      throw new ResourceAbortError();
    }
    if (this.#closed || this.#store._isClosed()) {
      observeSafely(observe, {
        action: "read",
        outcome: "closed",
        bytes: 0,
        count: 0,
      });
      throw new ResourceUnavailableError();
    }

    const now = this._now();
    const captured = typeof uri === "string" ? this.#entries.get(uri) : undefined;
    this.#store._sweep(now);
    const entry = captured === undefined ? undefined : this.#entries.get(captured.uri);
    if (entry === undefined) {
      observeSafely(observe, {
        action: "read",
        outcome: captured === undefined ? "unavailable" : "expired",
        bytes: 0,
        count: 0,
        ...(captured === undefined ? {} : { kind: captured.kind }),
      });
      throw new ResourceUnavailableError();
    }
    if (!this._isAuthorized(entry.instance)) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
        kind: entry.kind,
      });
      throw new ResourceUnavailableError();
    }
    if (entry.sizeBytes > this.#store._limits().maxReadChunkBytes) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
        kind: entry.kind,
      });
      throw new ResourceChunkedReadRequiredError();
    }
    if (isAborted(signal)) {
      observeSafely(observe, {
        action: "read",
        outcome: "unavailable",
        bytes: 0,
        count: 0,
        kind: entry.kind,
      });
      throw new ResourceAbortError();
    }

    observeSafely(observe, {
      action: "read",
      outcome: "success",
      bytes: entry.sizeBytes,
      count: 1,
      kind: entry.kind,
    });
    return Object.freeze({
      uri: entry.uri,
      kind: entry.kind,
      mimeType: entry.mimeType,
      encoding: "base64",
      data: entry.payload.toString("base64"),
      offset: 0,
      nextOffset: entry.sizeBytes,
      total: entry.sizeBytes,
      eof: true,
    });
  }

  public close(): void {
    if (this.#closed) return;
    for (const transaction of [...this.#transactions]) transaction.releaseReserved();
    for (const entry of [...this.#entries.values()]) this.#removePublished(entry);
    this.#transactions.clear();
    this.#entries.clear();
    this.#closed = true;
    this.#store._forgetSession(this);
  }

  /** @internal */
  public _now(): number {
    return this.#store._now();
  }

  /** @internal */
  public _isAuthorized(instance: string): boolean {
    if (this.#closed || this.#store._isClosed()) return false;
    if (!validBoundedText(instance, this.#store._limits().maxInstanceBytes, false)) return false;
    try {
      return this.#authorize(instance) === true;
    } catch {
      return false;
    }
  }

  /** @internal */
  public _publish(items: readonly ReservedItem[]): void {
    for (const item of items) {
      const entry: PublishedEntry = {
        uri: item.uri,
        instance: item.instance,
        path: item.path,
        kind: item.kind,
        mimeType: item.mimeType,
        payload: item.payload,
        sizeBytes: item.sizeBytes,
        accountedBytes: item.accountedBytes,
        expiresAt: item.expiresAt,
      };
      this.#entries.set(entry.uri, entry);
      item.state = "published";
      this.#reservedBytes -= item.accountedBytes;
      this.#reservedEntries -= 1;
      this.#publishedBytes += item.accountedBytes;
      this.#publishedEntries += 1;
      this.#store._publishAccounting(item.accountedBytes);
    }
  }

  /** @internal */
  public _releaseReserved(item: ReservedItem): void {
    if (item.state !== "reserved") return;
    item.state = "released";
    this.#reservedBytes -= item.accountedBytes;
    this.#reservedEntries -= 1;
    this.#store._releaseReservedAccounting(item.accountedBytes);
    this.#store._releaseUri(item.uri);
  }

  /** @internal */
  public _forgetTransaction(transaction: ResourceTransaction): void {
    this.#transactions.delete(transaction);
  }

  /** @internal */
  public _sweep(now: number): void {
    for (const transaction of [...this.#transactions]) transaction._sweep(now);
    for (const entry of [...this.#entries.values()]) {
      if (now >= entry.expiresAt) this.#removePublished(entry);
    }
  }

  #fits(accountedBytes: number): boolean {
    if (this.#publishedEntries + this.#reservedEntries + 1 > this.#store._limits().maxEntries) {
      return false;
    }
    if (
      this.#publishedBytes + this.#reservedBytes + accountedBytes >
      this.#store._limits().maxSessionBytes
    ) {
      return false;
    }
    return this.#store._fitsProcess(accountedBytes);
  }

  #isUsable(instance: string): boolean {
    return this._isAuthorized(instance);
  }

  #removePublished(entry: PublishedEntry): void {
    if (this.#entries.get(entry.uri) !== entry) return;
    this.#entries.delete(entry.uri);
    this.#publishedBytes -= entry.accountedBytes;
    this.#publishedEntries -= 1;
    this.#store._releasePublishedAccounting(entry.accountedBytes);
    this.#store._releaseUri(entry.uri);
  }
}

export class ResourceStore {
  readonly #now: () => number;
  readonly #limits: Limits;
  readonly #sessions = new Set<ResourceSession>();
  readonly #allocatedUris = new Set<string>();
  #publishedBytes = 0;
  #publishedEntries = 0;
  #reservedBytes = 0;
  #reservedEntries = 0;
  #closed = false;

  public constructor(options: ResourceStoreOptions = {}) {
    const defaults = RESOURCE_DEFAULTS;
    this.#now = typeof options.now === "function" ? options.now : Date.now;
    this.#limits = Object.freeze({
      maxEntryBytes: cappedLimit(options.maxEntryBytes, defaults.maxEntryBytes),
      maxSessionBytes: cappedLimit(options.maxSessionBytes, defaults.maxSessionBytes),
      maxProcessBytes: cappedLimit(options.maxProcessBytes, defaults.maxProcessBytes),
      maxEntries: cappedLimit(options.maxEntries, defaults.maxEntries),
      ttlMs: cappedLimit(options.ttlMs, defaults.ttlMs),
      reservationTtlMs: defaults.reservationTtlMs,
      metadataBytesPerEntry: defaults.metadataBytesPerEntry,
      maxCandidatesPerReserve: defaults.maxCandidatesPerReserve,
      maxPathBytes: defaults.maxPathBytes,
      maxMimeTypeBytes: defaults.maxMimeTypeBytes,
      maxInstanceBytes: defaults.maxInstanceBytes,
      maxReadChunkBytes: defaults.maxReadChunkBytes,
    });
  }

  public createSession(authorize: (instance: string) => boolean): ResourceSession {
    if (this.#closed || typeof authorize !== "function") {
      throw new ResourceUnavailableError();
    }
    const session = new ResourceSession(this, authorize);
    this.#sessions.add(session);
    return session;
  }

  public stats(): ResourceStoreStats {
    this._sweep(this.#now());
    return Object.freeze({
      entries: this.#publishedEntries,
      bytes: this.#publishedBytes,
      reservedEntries: this.#reservedEntries,
      reservedBytes: this.#reservedBytes,
    });
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const session of [...this.#sessions]) session.close();
    this.#sessions.clear();
    this.#publishedBytes = 0;
    this.#publishedEntries = 0;
    this.#reservedBytes = 0;
    this.#reservedEntries = 0;
    this.#allocatedUris.clear();
  }

  /** @internal */
  public _now(): number {
    return this.#now();
  }

  /** @internal */
  public _limits(): Limits {
    return this.#limits;
  }

  /** @internal */
  public _isClosed(): boolean {
    return this.#closed;
  }

  /** @internal */
  public _fitsProcess(accountedBytes: number): boolean {
    return (
      this.#publishedEntries + this.#reservedEntries + 1 <= this.#limits.maxEntries &&
      this.#publishedBytes + this.#reservedBytes + accountedBytes <= this.#limits.maxProcessBytes
    );
  }

  /** @internal */
  public _reserveAccounting(accountedBytes: number): void {
    this.#reservedBytes += accountedBytes;
    this.#reservedEntries += 1;
  }

  /** @internal */
  public _publishAccounting(accountedBytes: number): void {
    this.#reservedBytes -= accountedBytes;
    this.#reservedEntries -= 1;
    this.#publishedBytes += accountedBytes;
    this.#publishedEntries += 1;
  }

  /** @internal */
  public _releaseReservedAccounting(accountedBytes: number): void {
    this.#reservedBytes -= accountedBytes;
    this.#reservedEntries -= 1;
  }

  /** @internal */
  public _releasePublishedAccounting(accountedBytes: number): void {
    this.#publishedBytes -= accountedBytes;
    this.#publishedEntries -= 1;
  }

  /** @internal */
  public _allocateUri(): string | undefined {
    for (let attempt = 0; attempt < URI_ALLOCATION_ATTEMPTS; attempt += 1) {
      let id: string;
      try {
        id = randomBytes(URI_ID_HEX_LENGTH / 2).toString("hex");
      } catch {
        return undefined;
      }
      if (!ID_PATTERN.test(id)) continue;
      const uri = `${URI_PREFIX}${id}`;
      if (this.#allocatedUris.has(uri)) continue;
      this.#allocatedUris.add(uri);
      return uri;
    }
    return undefined;
  }

  /** @internal */
  public _releaseUri(uri: string): void {
    this.#allocatedUris.delete(uri);
  }

  /** @internal */
  public _forgetSession(session: ResourceSession): void {
    this.#sessions.delete(session);
  }

  /** @internal */
  public _sweep(now: number): void {
    for (const session of [...this.#sessions]) session._sweep(now);
  }
}
