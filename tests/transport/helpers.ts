import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { type Connection, Server as SshServer, utils as sshUtils } from "ssh2";
import { computeSshFingerprint } from "../../src/transport/known-hosts.js";

function derLen(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let remaining = len;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derInt(value: Buffer | number): Buffer {
  let buf = typeof value === "number" ? Buffer.from([value]) : value;
  const first = buf[0];
  if (first !== undefined && (first & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0]), buf]);
  }
  return derTag(0x02, buf);
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}

function derTime(date: Date): Buffer {
  const iso = `${date.toISOString().replace(/[-:T]/gu, "").slice(2, 14)}Z`;
  return derTag(0x17, Buffer.from(iso, "ascii"));
}

export function createEphemeralSelfSignedCert(
  commonName = "127.0.0.1",
  ipOctets: readonly [number, number, number, number] | null = [127, 0, 0, 1],
): {
  readonly cert: string;
  readonly key: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const sha256RsaAlg = derTag(
    0x30,
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    derTag(0x05),
  );
  const cnAttr = derTag(
    0x30,
    derOid([0x55, 0x04, 0x03]),
    derTag(0x0c, Buffer.from(commonName, "utf8")),
  );
  const name = derTag(0x30, derTag(0x31, cnAttr));
  const validity = derTag(
    0x30,
    derTime(new Date(Date.now() - 60_000)),
    derTime(new Date(Date.now() + 86_400_000)),
  );
  const sanEntries: Buffer[] = [derTag(0x82, Buffer.from(commonName, "ascii"))];
  if (ipOctets !== null) {
    sanEntries.push(derTag(0x87, Buffer.from([...ipOctets])));
  }
  const sanSeq = derTag(0x30, ...sanEntries);
  const sanExt = derTag(0x30, derOid([0x55, 0x1d, 0x11]), derTag(0x04, sanSeq));
  const exts = derTag(0xa3, derTag(0x30, sanExt));

  const serial = randomBytes(8);
  serial[0] = (serial[0] ?? 1) & 0x7f || 1;
  const tbs = derTag(
    0x30,
    derTag(0xa0, derInt(2)),
    derInt(serial),
    sha256RsaAlg,
    name,
    validity,
    name,
    publicKey,
    exts,
  );
  const signature = sign("sha256", tbs, privateKey);
  const certDer = derTag(0x30, tbs, sha256RsaAlg, derBitString(signature));
  const b64Lines =
    certDer
      .toString("base64")
      .match(/.{1,64}/gu)
      ?.join("\n") ?? "";

  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64Lines}\n-----END CERTIFICATE-----\n`,
    key: privateKey,
  };
}

export interface MockSshBastion {
  readonly port: number;
  readonly hostFingerprint: string;
  readonly hostKeyLine: string;
  readonly clientPrivateKeyPath: string;
  readonly knownHostsPath: string;
  readonly connectionCount: () => number;
  readonly dropAllConnections: () => void;
  readonly close: () => Promise<void>;
}

function generateValidEd25519Pair(): {
  readonly private: string;
  readonly public: string;
  readonly parsedPublic: Exclude<ReturnType<typeof sshUtils.parseKey>, Error | Array<unknown>>;
} {
  // Work around a ~1/256 bug in ssh2@1.17.0 generateKeyPairSync("ed25519") where
  // a leading 0x00 byte in the raw key produces a 50-byte OpenSSH blob.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const pair = sshUtils.generateKeyPairSync("ed25519");
    const parsed = sshUtils.parseKey(pair.public);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) {
      return { private: pair.private, public: pair.public, parsedPublic: parsed };
    }
  }
  throw new Error("Failed to generate valid ed25519 SSH key pair");
}

export async function startMockSshBastion(expectedUser = "tunnel-user"): Promise<MockSshBastion> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "safeline-ssh-"));
  const hostKeys = generateValidEd25519Pair();
  const clientKeys = generateValidEd25519Pair();

  const parsedHostPub = hostKeys.parsedPublic;
  const hostPublicWire = parsedHostPub.getPublicSSH();
  const hostFingerprint = computeSshFingerprint(hostPublicWire);

  const parsedClientPub = clientKeys.parsedPublic;
  const clientPublicWire = parsedClientPub.getPublicSSH();

  const clientPrivateKeyPath = path.join(dir, "id_ed25519");
  await writeFile(clientPrivateKeyPath, clientKeys.private, { mode: 0o600 });

  const activeConnections = new Set<Connection>();
  let totalConnections = 0;

  const server = new SshServer({ hostKeys: [hostKeys.private] }, (connection) => {
    totalConnections += 1;
    activeConnections.add(connection);
    connection.on("error", () => {});
    connection.on("close", () => activeConnections.delete(connection));

    connection.on("authentication", (ctx) => {
      if (ctx.username !== expectedUser) {
        ctx.reject();
        return;
      }
      if (ctx.method !== "publickey") {
        ctx.reject(["publickey"]);
        return;
      }
      if (!ctx.key.data.equals(clientPublicWire)) {
        ctx.reject();
        return;
      }
      if (ctx.signature !== undefined && ctx.blob !== undefined) {
        const verified = parsedClientPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo);
        if (verified === true) {
          ctx.accept();
          return;
        }
        ctx.reject();
        return;
      }
      ctx.accept();
    });

    connection.on("request", (accept, reject, name, info) => {
      if (name !== "tcpip-forward") {
        reject?.();
        return;
      }
      accept?.(info.bindPort);
    });

    connection.on("tcpip", (accept, reject, info) => {
      const targetSocket = net.connect(info.destPort, info.destIP);
      let channelOpened = false;

      targetSocket.once("connect", () => {
        channelOpened = true;
        const channel = accept();
        channel.pipe(targetSocket);
        targetSocket.pipe(channel);
        channel.on("error", () => targetSocket.destroy());
        targetSocket.on("error", () => channel.destroy());
      });

      targetSocket.once("error", () => {
        if (!channelOpened) {
          reject();
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("Mock SSH server missing bound port");
  }

  const hostKeyLine = `[127.0.0.1]:${address.port} ${hostKeys.public.trim()}`;
  const knownHostsPath = path.join(dir, "known_hosts");
  await writeFile(knownHostsPath, `${hostKeyLine}\n`, "utf8");

  return {
    port: address.port,
    hostFingerprint,
    hostKeyLine,
    clientPrivateKeyPath,
    knownHostsPath,
    connectionCount: () => totalConnections,
    dropAllConnections: () => {
      for (const conn of activeConnections) {
        conn.end();
      }
    },
    close: async () => {
      for (const conn of activeConnections) {
        conn.end();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
