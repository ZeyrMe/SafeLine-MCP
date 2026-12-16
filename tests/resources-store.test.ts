import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import type {
  ResourceCandidate,
  ResourceChunk,
  ResourceFact,
  ResourceKind,
  ResourceObserver,
} from "../src/resources/contracts.js";
import {
  InvalidResourceRangeError,
  parseResourceUri,
  RESOURCE_DEFAULTS,
  ResourceAbortError,
  ResourceChunkedReadRequiredError,
  type ResourceSession,
  ResourceStore,
  ResourceUnavailableError,
} from "../src/resources/store.js";

const INSTANCE = "alpha";

function clock(start = 1_000_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms: number) {
      value += ms;
    },
  };
}

function candidate(
  path: string,
  bytes: Uint8Array | string,
  kind: ResourceKind = "text",
  mimeType = kind === "json" ? "application/json" : "text/plain",
): ResourceCandidate {
  return {
    path,
    kind,
    mimeType,
    bytes: typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes,
  };
}

function readAll(
  session: ResourceSession,
  instance: string,
  uri: string,
  requested = 1024,
): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  for (let guard = 0; guard < 20_000; guard += 1) {
    const page = session.read(instance, uri, offset, requested);
    expect(page.encoding).toBe("base64");
    expect(page.offset).toBe(offset);
    expect(page.nextOffset).toBe(offset + pageLength(page));
    parts.push(Buffer.from(page.data, "base64"));
    offset = page.nextOffset;
    if (page.eof) return Buffer.concat(parts);
  }
  throw new Error("readAll did not reach EOF");
}

function pageLength(page: ResourceChunk): number {
  return Buffer.from(page.data, "base64").byteLength;
}

function expectResourceError(action: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as { code?: unknown }).code).toBe(code);
}

function expectUnavailable(action: () => unknown): void {
  expectResourceError(action, "resource_unavailable");
}

function referenceUri(session: ResourceSession, instance: string, bytes: Uint8Array): string {
  const transaction = session.reserve(instance, [candidate("/value", bytes)]);
  const reference = transaction.references[0];
  if (reference === undefined) throw new Error("candidate was not admitted");
  transaction.commit([reference.uri]);
  return reference.uri;
}

describe("ResourceStore transaction slice", () => {
  it("uses exact defaults, metadata charging, and strict raw URIs", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const bytes = Buffer.from("hello");
    const transaction = session.reserve(INSTANCE, [
      candidate("/value", bytes, "text", "text/plain"),
    ]);
    expect(transaction.references).toHaveLength(1);
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing reference");
    expect(reference.uri).toMatch(/^safeline-resource:\/\/[0-9a-f]{48}$/u);
    expect(parseResourceUri(reference.uri)).toBe(reference.uri);
    expect(reference).toMatchObject({
      path: "/value",
      kind: "text",
      mimeType: "text/plain",
      bytes: 5,
    });
    expect(reference.expiresAt).toBe(1 + RESOURCE_DEFAULTS.ttlMs);
    expect(Object.isFrozen(reference)).toBe(true);
    expect(Object.isFrozen(transaction.references)).toBe(true);
    expect(store.stats()).toEqual({
      entries: 0,
      bytes: 0,
      reservedEntries: 1,
      reservedBytes: 5 + RESOURCE_DEFAULTS.metadataBytesPerEntry,
    });

    transaction.commit([reference.uri]);
    expect(store.stats()).toEqual({
      entries: 1,
      bytes: 5 + RESOURCE_DEFAULTS.metadataBytesPerEntry,
      reservedEntries: 0,
      reservedBytes: 0,
    });
    expect(transaction.references[0]?.expiresAt).toBe(1 + RESOURCE_DEFAULTS.ttlMs);
    expect(readAll(session, INSTANCE, reference.uri)).toEqual(bytes);
    expect(transaction.references.map((item) => item.uri)).toEqual([reference.uri]);

    const invalid = [
      `safeline-resource://${"a".repeat(47)}`,
      `safeline-resource://${"a".repeat(49)}`,
      `safeline-resource://${"A".repeat(48)}`,
      `safeline-resource://${"a".repeat(48)}?x=1`,
      `safeline-resource://${"a".repeat(48)}#fragment`,
      `safeline-resource://${"a".repeat(47)}%61`,
      ` safeline-resource://${"a".repeat(48)}`,
      `safeline-resource://${"a".repeat(48)}\n`,
      `safeline-resource://${"a".repeat(48)}\0`,
      `safeline-resource://${"g".repeat(48)}`,
    ];
    for (const value of invalid) {
      expect(parseResourceUri(value)).toBeUndefined();
      expectUnavailable(() => session.read(INSTANCE, value));
    }
    expectUnavailable(() => session.read(INSTANCE, reference.uri.toUpperCase()));
    let failure: unknown;
    try {
      session.read(INSTANCE, reference.uri.toUpperCase());
    } catch (error) {
      failure = error;
    }
    expect((failure as Error).message).toBe("Resource unavailable");
    expect((failure as Error).message).not.toContain(reference.uri);
    store.close();
  });

  it("partially admits 500 and 2000 attempts at 256 entries without eviction", () => {
    function run(attempts: number) {
      const store = new ResourceStore({ now: () => 1 });
      const session = store.createSession(() => true);
      const accepted: { readonly uri: string; readonly byte: number }[] = [];
      let refused = 0;
      for (let index = 0; index < attempts; index += 1) {
        const byte = index & 0xff;
        const transaction = session.reserve(INSTANCE, [
          candidate(
            `/items/${String(index)}`,
            Buffer.from([byte]),
            "binary",
            "application/octet-stream",
          ),
        ]);
        const reference = transaction.references[0];
        if (reference === undefined) {
          refused += 1;
          transaction.rollback();
          continue;
        }
        transaction.commit([reference.uri]);
        accepted.push({ uri: reference.uri, byte });
      }
      return { store, session, accepted, refused };
    }

    for (const attempts of [500, 2000]) {
      const { store, session, accepted, refused } = run(attempts);
      expect(accepted).toHaveLength(256);
      expect(refused).toBe(attempts - 256);
      expect(store.stats()).toEqual({
        entries: 256,
        bytes: 256 * (1 + RESOURCE_DEFAULTS.metadataBytesPerEntry),
        reservedEntries: 0,
        reservedBytes: 0,
      });

      const first = accepted[0];
      const last = accepted[255];
      if (first === undefined || last === undefined) throw new Error("missing admitted entries");
      expect(readAll(session, INSTANCE, first.uri)).toEqual(Buffer.from([first.byte]));
      expect(readAll(session, INSTANCE, last.uri)).toEqual(Buffer.from([last.byte]));
      for (const entry of accepted) {
        const page = session.read(INSTANCE, entry.uri, 0, 1);
        expect(Buffer.from(page.data, "base64")).toEqual(Buffer.from([entry.byte]));
        expect(page.eof).toBe(true);
      }
      expect(readAll(session, INSTANCE, first.uri)).toEqual(Buffer.from([first.byte]));
      store.close();
    }
  });

  it("enforces entry, session, process, entry-count, metadata, and candidate caps", () => {
    {
      const store = new ResourceStore({ now: () => 1 });
      const session = store.createSession(() => true);
      const max = Buffer.alloc(RESOURCE_DEFAULTS.maxEntryBytes, 1);
      const accepted = session.reserve(INSTANCE, [
        candidate("/max", max, "binary", "application/octet-stream"),
      ]);
      expect(accepted.references).toHaveLength(1);
      const oversized = session.reserve(INSTANCE, [
        candidate(
          "/over",
          Buffer.alloc(RESOURCE_DEFAULTS.maxEntryBytes + 1),
          "binary",
          "application/octet-stream",
        ),
      ]);
      expect(oversized.references).toHaveLength(0);
      accepted.rollback();
      oversized.rollback();
      store.close();
    }

    {
      const store = new ResourceStore({ now: () => 1 });
      const session = store.createSession(() => true);
      const four = Buffer.alloc(RESOURCE_DEFAULTS.maxEntryBytes, 2);
      const transactions = [0, 1, 2].map((index) =>
        session.reserve(INSTANCE, [
          candidate(`/big/${String(index)}`, four, "binary", "application/octet-stream"),
        ]),
      );
      for (const transaction of transactions) expect(transaction.references).toHaveLength(1);
      const fourth = session.reserve(INSTANCE, [
        candidate("/big/3", four, "binary", "application/octet-stream"),
      ]);
      expect(fourth.references).toHaveLength(0);
      expect(store.stats().reservedEntries).toBe(3);
      expect(store.stats().reservedBytes).toBe(
        3 * (RESOURCE_DEFAULTS.maxEntryBytes + RESOURCE_DEFAULTS.metadataBytesPerEntry),
      );
      fourth.rollback();
      for (const transaction of transactions) transaction.rollback();
      store.close();
    }

    {
      const store = new ResourceStore({ now: () => 1 });
      const sessions = ["one", "two", "three"].map((instance) =>
        store.createSession((requested) => requested === instance),
      );
      const four = Buffer.alloc(RESOURCE_DEFAULTS.maxEntryBytes, 3);
      for (let index = 0; index < 3; index += 1) {
        const transaction = sessions[0]?.reserve("one", [
          candidate(`/one/${String(index)}`, four, "binary", "application/octet-stream"),
        ]);
        transaction?.commit(transaction.references.map((reference) => reference.uri));
      }
      for (let index = 0; index < 3; index += 1) {
        const transaction = sessions[1]?.reserve("two", [
          candidate(`/two/${String(index)}`, four, "binary", "application/octet-stream"),
        ]);
        transaction?.commit(transaction.references.map((reference) => reference.uri));
      }
      const thirdFirst = sessions[2]?.reserve("three", [
        candidate("/three/0", four, "binary", "application/octet-stream"),
      ]);
      expect(thirdFirst?.references).toHaveLength(1);
      thirdFirst?.commit(thirdFirst.references.map((reference) => reference.uri));
      const thirdSecond = sessions[2]?.reserve("three", [
        candidate("/three/1", four, "binary", "application/octet-stream"),
      ]);
      expect(thirdSecond?.references).toHaveLength(0);
      expect(store.stats().entries).toBe(7);
      expect(store.stats().reservedEntries).toBe(0);
      thirdSecond?.rollback();
      store.close();
    }

    {
      const store = new ResourceStore({ now: () => 1 });
      const session = store.createSession(() => true);
      const many = Array.from({ length: 256 }, (_, index) =>
        candidate(`/many/${String(index)}`, Buffer.alloc(0), "binary", "application/octet-stream"),
      );
      const transaction = session.reserve(INSTANCE, many);
      expect(transaction.references).toHaveLength(256);
      expect(store.stats().reservedEntries).toBe(256);
      const overflow = session.reserve(INSTANCE, [candidate("/overflow", Buffer.from("x"))]);
      expect(overflow.references).toHaveLength(0);
      expect(store.stats().reservedEntries).toBe(256);
      const tooMany = session.reserve(
        INSTANCE,
        Array.from({ length: 257 }, (_, index) =>
          candidate(`/x/${String(index)}`, Buffer.from("x")),
        ),
      );
      expect(tooMany.references).toHaveLength(0);
      overflow.rollback();
      tooMany.rollback();
      transaction.rollback();
      store.close();
    }

    {
      const store = new ResourceStore({ now: () => 1 });
      const session = store.createSession(() => true);
      const path512 = `/${"p".repeat(511)}`;
      const path513 = `/${"p".repeat(512)}`;
      expect(
        session.reserve(INSTANCE, [candidate(path512, Buffer.alloc(0))]).references,
      ).toHaveLength(1);
      expect(
        session.reserve(INSTANCE, [candidate(path513, Buffer.alloc(0))]).references,
      ).toHaveLength(0);
      expect(
        session.reserve(INSTANCE, [candidate("/mime", Buffer.alloc(0), "text", "t".repeat(128))])
          .references,
      ).toHaveLength(1);
      expect(
        session.reserve(INSTANCE, [candidate("/mime", Buffer.alloc(0), "text", "t".repeat(129))])
          .references,
      ).toHaveLength(0);
      expect(
        session.reserve("i".repeat(128), [candidate("/instance", Buffer.from("x"))]).references,
      ).toHaveLength(1);
      expectUnavailable(() =>
        session.reserve("i".repeat(129), [candidate("/instance", Buffer.from("x"))]),
      );
      expectUnavailable(() => session.reserve("a\0b", [candidate("/instance", Buffer.from("x"))]));
      expect(
        session.reserve(INSTANCE, [candidate("/a\0b", Buffer.from("x"))]).references,
      ).toHaveLength(0);
      store.close();
    }
  });

  it("commits a selected subset atomically and keeps unselected reservations isolated", () => {
    const store = new ResourceStore({ now: () => 10 });
    const first = store.createSession(() => true);
    const second = store.createSession(() => true);
    const transaction = first.reserve(INSTANCE, [
      candidate("/one", "ONE"),
      candidate("/two", "TWO"),
      candidate("/three", "THREE"),
    ]);
    expect(transaction.references).toHaveLength(3);
    const uris = transaction.references.map((reference) => reference.uri);
    const selected = uris[1];
    if (selected === undefined) throw new Error("missing selected URI");
    transaction.commit([selected]);
    expect(store.stats()).toEqual({
      entries: 1,
      bytes: 3 + RESOURCE_DEFAULTS.metadataBytesPerEntry,
      reservedEntries: 0,
      reservedBytes: 0,
    });
    expect(readAll(first, INSTANCE, selected)).toEqual(Buffer.from("TWO"));
    for (const uri of [uris[0], uris[2]]) {
      if (uri === undefined) throw new Error("missing unselected URI");
      expectUnavailable(() => first.read(INSTANCE, uri));
      expectUnavailable(() => second.read(INSTANCE, uri));
    }
    expect(transaction.references.map((reference) => reference.uri)).toEqual([selected]);
    transaction.commit([selected]);
    expect(store.stats().entries).toBe(1);

    const unknownSelection = first.reserve(INSTANCE, [candidate("/unknown", "x")]);
    expectUnavailable(() => unknownSelection.commit([`safeline-resource://${"0".repeat(48)}`]));
    expect(store.stats().entries).toBe(1);
    expectUnavailable(() => unknownSelection.commit([]));

    const emptySelection = first.reserve(INSTANCE, [candidate("/empty", "x")]);
    emptySelection.commit([]);
    expect(emptySelection.references).toHaveLength(0);
    expect(store.stats().entries).toBe(1);

    const rolledBack = first.reserve(INSTANCE, [candidate("/rolled", "x")]);
    rolledBack.rollback();
    rolledBack.rollback();
    expectUnavailable(() => rolledBack.commit([]));
    expect(store.stats().reservedEntries).toBe(0);
    store.close();
  });

  it("accounts concurrent reservations and releases exactly on rollback", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const first = session.reserve(INSTANCE, [candidate("/a", "aaaa"), candidate("/b", "bbbb")]);
    const second = session.reserve(INSTANCE, [candidate("/c", "cccc")]);
    expect(store.stats()).toEqual({
      entries: 0,
      bytes: 0,
      reservedEntries: 3,
      reservedBytes: 12 + 3 * RESOURCE_DEFAULTS.metadataBytesPerEntry,
    });
    first.rollback();
    expect(store.stats()).toEqual({
      entries: 0,
      bytes: 0,
      reservedEntries: 1,
      reservedBytes: 4 + RESOURCE_DEFAULTS.metadataBytesPerEntry,
    });
    const c = second.references[0];
    if (c === undefined) throw new Error("missing reference");
    second.commit([c.uri]);
    expect(store.stats()).toEqual({
      entries: 1,
      bytes: 4 + RESOURCE_DEFAULTS.metadataBytesPerEntry,
      reservedEntries: 0,
      reservedBytes: 0,
    });
    expect(readAll(session, INSTANCE, c.uri)).toEqual(Buffer.from("cccc"));
    store.close();
  });

  it("expires published entries and reservations lazily and fails closed on close", () => {
    const tick = clock(100);
    const store = new ResourceStore({ now: tick.now, ttlMs: 10 });
    const session = store.createSession(() => true);
    const transaction = session.reserve(INSTANCE, [candidate("/ttl", "abcdef")]);
    const ref = transaction.references[0];
    if (ref === undefined) throw new Error("missing reference");
    transaction.commit([ref.uri]);
    tick.advance(9);
    expect(readAll(session, INSTANCE, ref.uri)).toEqual(Buffer.from("abcdef"));
    tick.advance(1);
    expectUnavailable(() => session.read(INSTANCE, ref.uri));
    expect(store.stats().entries).toBe(0);

    const stale = session.reserve(INSTANCE, [candidate("/stale", "x")]);
    tick.advance(RESOURCE_DEFAULTS.reservationTtlMs);
    expectUnavailable(() => stale.commit(stale.references.map((item) => item.uri)));
    expect(store.stats().reservedEntries).toBe(0);

    const live = session.reserve(INSTANCE, [candidate("/live", "y")]);
    const liveRef = live.references[0];
    if (liveRef === undefined) throw new Error("missing reference");
    live.commit([liveRef.uri]);
    session.close();
    session.close();
    expectUnavailable(() => session.read(INSTANCE, liveRef.uri));
    expectUnavailable(() => session.reserve(INSTANCE, [candidate("/after", "z")]));
    expect(store.stats().entries).toBe(0);

    const other = store.createSession(() => true);
    const otherRef = referenceUri(other, INSTANCE, Buffer.from("other"));
    store.close();
    store.close();
    expectUnavailable(() => other.read(INSTANCE, otherRef));
    expectUnavailable(() => other.reserve(INSTANCE, [candidate("/late", "x")]));
    expect(() => store.createSession(() => true)).toThrow(ResourceUnavailableError);
    expect(store.stats()).toEqual({
      entries: 0,
      bytes: 0,
      reservedEntries: 0,
      reservedBytes: 0,
    });
  });

  it("anchors resource expiry at reservation time and never extends it on commit", () => {
    const tick = clock(100);
    const store = new ResourceStore({ now: tick.now });
    const session = store.createSession(() => true);
    const transaction = session.reserve(INSTANCE, [candidate("/stable", "stable")]);
    const before = transaction.references[0];
    if (before === undefined) throw new Error("missing reference");
    const expectedExpiry = 100 + RESOURCE_DEFAULTS.ttlMs;
    expect(before.expiresAt).toBe(expectedExpiry);

    tick.advance(5_000);
    transaction.commit([before.uri]);
    const after = transaction.references[0];
    if (after === undefined) throw new Error("missing committed reference");
    expect(after.expiresAt).toBe(expectedExpiry);
    expect(before.expiresAt).toBe(expectedExpiry);

    tick.advance(expectedExpiry - tick.now() - 1);
    expect(readAll(session, INSTANCE, before.uri)).toEqual(Buffer.from("stable"));
    tick.advance(1);
    expectUnavailable(() => session.read(INSTANCE, before.uri));
    expect(store.stats().entries).toBe(0);
    store.close();
  });

  it("refuses to commit a resource whose anchored lifetime elapsed first", () => {
    const tick = clock(100);
    const store = new ResourceStore({ now: tick.now, ttlMs: 10 });
    const session = store.createSession(() => true);
    const transaction = session.reserve(INSTANCE, [candidate("/short", "x")]);
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing reference");
    expect(reference.expiresAt).toBe(110);
    tick.advance(10);
    expectUnavailable(() => transaction.commit([reference.uri]));
    expect(store.stats()).toEqual({
      entries: 0,
      bytes: 0,
      reservedEntries: 0,
      reservedBytes: 0,
    });
    store.close();
  });

  it("clamps every option to the hard default maximum", () => {
    const store = new ResourceStore({
      now: () => 1,
      maxEntryBytes: RESOURCE_DEFAULTS.maxEntryBytes + 1,
      maxSessionBytes: RESOURCE_DEFAULTS.maxSessionBytes + 1,
      maxProcessBytes: RESOURCE_DEFAULTS.maxProcessBytes + 1,
      maxEntries: RESOURCE_DEFAULTS.maxEntries + 1,
      ttlMs: RESOURCE_DEFAULTS.ttlMs + 1,
    });
    const session = store.createSession(() => true);
    const oversized = session.reserve(INSTANCE, [
      candidate(
        "/oversized",
        Buffer.alloc(RESOURCE_DEFAULTS.maxEntryBytes + 1),
        "binary",
        "application/octet-stream",
      ),
    ]);
    expect(oversized.references).toHaveLength(0);
    oversized.rollback();

    const admitted = session.reserve(INSTANCE, [candidate("/clamped", Buffer.from("x"))]);
    const reference = admitted.references[0];
    if (reference === undefined) throw new Error("missing reference");
    expect(reference.expiresAt).toBe(1 + RESOURCE_DEFAULTS.ttlMs);
    admitted.commit([reference.uri]);
    expect(store.stats().entries).toBe(1);
    store.close();
  });

  it("checks authorization on reserve, commit, read, and native read", () => {
    let allowed = false;
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => allowed);
    expectUnavailable(() => session.reserve(INSTANCE, [candidate("/auth", "x")]));

    allowed = true;
    const transaction = session.reserve(INSTANCE, [candidate("/auth", "body")]);
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing reference");
    allowed = false;
    expectUnavailable(() => transaction.commit([reference.uri]));
    expect(store.stats().reservedEntries).toBe(0);

    allowed = true;
    const committed = session.reserve(INSTANCE, [candidate("/auth", "body")]);
    const committedRef = committed.references[0];
    if (committedRef === undefined) throw new Error("missing reference");
    committed.commit([committedRef.uri]);
    expect(readAll(session, INSTANCE, committedRef.uri)).toEqual(Buffer.from("body"));
    expect(session.readNative(committedRef.uri).data).toBe(Buffer.from("body").toString("base64"));

    allowed = false;
    expectUnavailable(() => session.read(INSTANCE, committedRef.uri));
    expectUnavailable(() => session.readNative(committedRef.uri));
    allowed = true;
    expect(readAll(session, INSTANCE, committedRef.uri)).toEqual(Buffer.from("body"));
    store.close();
  });

  it("copies input bytes and freezes returned metadata and chunks", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const input = Buffer.from("immutable");
    const transaction = session.reserve(INSTANCE, [
      candidate("/copy", input, "binary", "application/octet-stream"),
    ]);
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing reference");
    input.fill(0x42);
    transaction.commit([reference.uri]);
    expect(readAll(session, INSTANCE, reference.uri)).toEqual(Buffer.from("immutable"));

    const chunk = session.read(INSTANCE, reference.uri, 0, 4);
    expect(Buffer.from(chunk.data, "base64")).toEqual(Buffer.from("immu"));
    expect(Object.isFrozen(chunk)).toBe(true);
    expect(Object.isFrozen(reference)).toBe(true);
    expect(Object.isFrozen(transaction.references)).toBe(true);
    expect(() => {
      (chunk as unknown as { offset: number }).offset = 99;
    }).toThrow(TypeError);
    expect(() => {
      (reference as unknown as { path: string }).path = "/changed";
    }).toThrow(TypeError);
    expect(readAll(session, INSTANCE, reference.uri)).toEqual(Buffer.from("immutable"));
    store.close();
  });

  it("validates ranges as safe integers and clamps every read to 1024 bytes", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const uri = referenceUri(session, INSTANCE, Buffer.from("hello world"));

    const first = session.read(INSTANCE, uri, 0, 4);
    expect(first.data).toBe(Buffer.from("hell").toString("base64"));
    expect(first.offset).toBe(0);
    expect(first.nextOffset).toBe(4);
    expect(first.total).toBe(11);
    expect(first.eof).toBe(false);
    const second = session.read(INSTANCE, uri, first.nextOffset, 100);
    expect(Buffer.from(second.data, "base64")).toEqual(Buffer.from("o world"));
    expect(second.nextOffset).toBe(11);
    expect(second.eof).toBe(true);

    const atEof = session.read(INSTANCE, uri, 11, 10);
    expect(atEof).toMatchObject({ offset: 11, nextOffset: 11, total: 11, eof: true, data: "" });
    expect(session.read(INSTANCE, uri, 11, 0).eof).toBe(true);
    const huge = session.read(INSTANCE, uri, 0, Number.MAX_SAFE_INTEGER);
    expect(Buffer.from(huge.data, "base64")).toEqual(Buffer.from("hello world"));
    expect(huge.eof).toBe(true);
    expect(session.read(INSTANCE, uri, 10, Number.MAX_SAFE_INTEGER).data).toBe(
      Buffer.from("d").toString("base64"),
    );

    const defaultChunk = session.read(INSTANCE, uri);
    expect(pageLength(defaultChunk)).toBe(11);
    expect(session.read(INSTANCE, uri, undefined, 3).data).toBe(
      Buffer.from("hel").toString("base64"),
    );

    const invalid: readonly (readonly [unknown, unknown])[] = [
      [-1, undefined],
      [1.5, undefined],
      [Number.NaN, undefined],
      [Number.POSITIVE_INFINITY, undefined],
      [Number.MAX_SAFE_INTEGER + 1, undefined],
      [12, undefined],
      [0, 0],
      [0, -1],
      [0, 1.5],
      [0, Number.NaN],
      [0, Number.POSITIVE_INFINITY],
      [0, Number.MAX_SAFE_INTEGER + 1],
      ["0", undefined],
      [0, "1"],
      [null, undefined],
    ];
    for (const [offset, length] of invalid) {
      expect(() => session.read(INSTANCE, uri, offset, length)).toThrow(InvalidResourceRangeError);
    }
    expect(() => session.read(INSTANCE, uri, 11, -1)).toThrow(InvalidResourceRangeError);
    expect(() => session.read(INSTANCE, uri, 11, "0")).toThrow(InvalidResourceRangeError);

    const emptyUri = referenceUri(session, INSTANCE, Buffer.alloc(0));
    for (const length of [undefined, 0, 1, Number.MAX_SAFE_INTEGER]) {
      const page = session.read(INSTANCE, emptyUri, 0, length);
      expect(page).toMatchObject({ offset: 0, nextOffset: 0, total: 0, eof: true, data: "" });
    }
    store.close();
  });

  it("independently Base64-encodes one-byte UTF-8 and binary chunks to exact EOF", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const text = "a😀é中\n".repeat(96);
    const expected = Buffer.from(text, "utf8");
    const textUri = referenceUri(session, INSTANCE, expected);
    const parts: Buffer[] = [];
    let offset = 0;
    for (let guard = 0; guard < expected.length + 8; guard += 1) {
      const page = session.read(INSTANCE, textUri, offset, 1);
      const bytes = Buffer.from(page.data, "base64");
      expect(bytes).toHaveLength(1);
      expect(page.nextOffset).toBe(offset + 1);
      parts.push(bytes);
      offset = page.nextOffset;
      if (page.eof) break;
    }
    expect(offset).toBe(expected.length);
    const rebuilt = Buffer.concat(parts);
    expect(rebuilt.equals(expected)).toBe(true);
    expect(rebuilt.toString("utf8")).toBe(text);

    const binary = Buffer.alloc(64 * 1024);
    for (let index = 0; index < binary.length; index += 1) binary[index] = (index * 31) & 0xff;
    const binaryUri = referenceUri(session, INSTANCE, binary);
    const rebuiltBinary = readAll(session, INSTANCE, binaryUri);
    expect(rebuiltBinary.length).toBe(binary.length);
    expect(rebuiltBinary.equals(binary)).toBe(true);
    store.close();
  });

  it("serves native whole reads only through the private owner record and rejects oversize", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession((instance) => instance === INSTANCE);
    const small = Buffer.from("native");
    const smallUri = referenceUri(session, INSTANCE, small);
    const chunk = session.readNative(smallUri);
    expect(chunk).toMatchObject({
      uri: smallUri,
      kind: "text",
      mimeType: "text/plain",
      encoding: "base64",
      data: small.toString("base64"),
      offset: 0,
      nextOffset: small.length,
      total: small.length,
      eof: true,
    });
    expect(Object.isFrozen(chunk)).toBe(true);

    const boundary = Buffer.alloc(1024, 7);
    const boundaryUri = referenceUri(session, INSTANCE, boundary);
    expect(session.readNative(boundaryUri).total).toBe(1024);
    const oversize = Buffer.alloc(1025, 8);
    const oversizeUri = referenceUri(session, INSTANCE, oversize);
    expect(() => session.readNative(oversizeUri)).toThrow(ResourceChunkedReadRequiredError);
    let chunkFailure: unknown;
    try {
      session.readNative(oversizeUri);
    } catch (error) {
      chunkFailure = error;
    }
    expect((chunkFailure as { code?: unknown }).code).toBe("resource_requires_chunked_read");
    expect((chunkFailure as Error).message).not.toContain(oversizeUri);
    expectUnavailable(() => session.readNative(`safeline-resource://${"0".repeat(48)}`));
    expectUnavailable(() => session.readNative("file:///etc/passwd"));
    store.close();
  });

  it("rejects foreign instances, sessions, and native lookups without exposing another scope", () => {
    const store = new ResourceStore({ now: () => 1 });
    const first = store.createSession(() => true);
    const second = store.createSession(() => true);
    const uri = referenceUri(first, INSTANCE, Buffer.from("secret-ish"));
    expect(readAll(first, INSTANCE, uri)).toEqual(Buffer.from("secret-ish"));
    expectUnavailable(() => first.read("beta", uri));
    expectUnavailable(() => second.read(INSTANCE, uri));
    expectUnavailable(() => second.readNative(uri));
    expectUnavailable(() => first.read("alpha\0beta", uri));
    expectUnavailable(() => first.read("", uri));
    store.close();
  });

  it("isolates observer exceptions and emits only fixed facts", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const facts: ResourceFact[] = [];
    const observer: ResourceObserver = (fact) => {
      facts.push(fact);
      expect(Object.isFrozen(fact)).toBe(true);
      expect(Object.keys(fact)).not.toContain("uri");
      expect(Object.keys(fact)).not.toContain("path");
      throw new Error("observer failure must be isolated");
    };
    const transaction = session.reserve(
      INSTANCE,
      [candidate("/observer", Buffer.from("observed"), "text", "text/plain")],
      observer,
    );
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing reference");
    transaction.commit([reference.uri]);
    const chunk = session.read(INSTANCE, reference.uri, 0, 1, undefined, observer);
    expect(Buffer.from(chunk.data, "base64")).toEqual(Buffer.from("o"));
    const native = session.readNative(reference.uri, undefined, observer);
    expect(native.total).toBe(8);
    expect(facts).toEqual([
      { action: "admission", outcome: "accepted", bytes: 8, count: 1, kind: "text" },
      { action: "read", outcome: "success", bytes: 1, count: 1, kind: "text" },
      { action: "read", outcome: "success", bytes: 8, count: 1, kind: "text" },
    ]);
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain(reference.uri);
    expect(serialized).not.toContain("/observer");
    expect(serialized).not.toContain("observed");
    store.close();
  });

  it("throws fixed abort errors before reads and releases reservations before commit", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const uri = referenceUri(session, INSTANCE, Buffer.from("body"));
    const controller = new AbortController();
    controller.abort();
    expect(() => session.read(INSTANCE, uri, 0, 1, controller.signal)).toThrow(ResourceAbortError);
    expect(() => session.readNative(uri, controller.signal)).toThrow(ResourceAbortError);
    expectResourceError(() => session.read(INSTANCE, uri, 0, 1, controller.signal), "aborted");

    const reservation = session.reserve(INSTANCE, [candidate("/aborted", "x")]);
    expect(() =>
      reservation.commit(
        reservation.references.map((reference) => reference.uri),
        controller.signal,
      ),
    ).toThrow(ResourceAbortError);
    expect(store.stats().reservedEntries).toBe(0);
    expect(readAll(session, INSTANCE, uri)).toEqual(Buffer.from("body"));
    store.close();
  });

  it("skips malformed candidates without throwing the whole admission", () => {
    const store = new ResourceStore({ now: () => 1 });
    const session = store.createSession(() => true);
    const hostile = {
      path: "/hostile",
      kind: "text",
      mimeType: "text/plain",
      get bytes(): Uint8Array {
        throw new Error("bytes getter");
      },
    } as ResourceCandidate;
    const transaction = session.reserve(INSTANCE, [
      hostile,
      {
        path: "/array",
        kind: "text",
        mimeType: "text/plain",
        bytes: new ArrayBuffer(1),
      } as unknown as ResourceCandidate,
      {
        path: "/kind",
        kind: "html",
        mimeType: "text/html",
        bytes: Buffer.from("x"),
      } as unknown as ResourceCandidate,
      candidate("/valid", Buffer.from("ok")),
    ]);
    expect(transaction.references).toHaveLength(1);
    const reference = transaction.references[0];
    if (reference === undefined) throw new Error("missing reference");
    expect(reference.path).toBe("/valid");
    transaction.commit([reference.uri]);
    expect(readAll(session, INSTANCE, reference.uri)).toEqual(Buffer.from("ok"));
    store.close();
  });
});
