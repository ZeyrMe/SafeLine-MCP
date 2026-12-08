import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  type AgentAuthMethod,
  type AuthMethod,
  Client,
  type ClientChannel,
  type PublicKeyAuthMethod,
  type VerifyCallback,
} from "ssh2";
import { type VerifyKnownHostInput, verifyKnownHost } from "./known-hosts.js";

export interface SshTunnelConfig {
  readonly username: string;
  readonly host: string;
  readonly port: number;
  readonly keyPath?: string;
  readonly fingerprint?: string;
  readonly knownHostsPaths?: readonly string[];
}

export interface SshTunnelOptions {
  readonly ssh: SshTunnelConfig;
  readonly knownHostsPaths?: readonly string[];
  readonly agentSocket?: string | undefined;
  readonly defaultKeyPaths?: readonly string[];
  readonly readyTimeoutMs?: number;
}

type HostVerifier = (hostKey: Buffer, verify: VerifyCallback) => void;

interface TunnelConnectConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly hostVerifier: HostVerifier;
  readonly keepaliveInterval: number;
  readonly keepaliveCountMax: number;
  readonly readyTimeout: number;
  readonly privateKey?: string;
  readonly agent?: string;
  readonly authHandler?: AuthMethod[];
  readonly verificationError?: string;
}

const DEFAULT_KEY_PATHS = ["~/.ssh/id_ed25519", "~/.ssh/id_ecdsa", "~/.ssh/id_rsa"];
const KEEPALIVE_INTERVAL = 15_000;
const KEEPALIVE_COUNT_MAX = 3;

export class SshTunnelManager {
  readonly #config: SshTunnelConfig;
  readonly #knownHostsPaths: readonly string[] | undefined;
  readonly #agentSocket: string | undefined;
  readonly #defaultKeyPaths: readonly string[];
  readonly #readyTimeoutMs: number;
  #client: Client | undefined;
  #connecting: Promise<Client> | undefined;
  #pendingChannels: Set<ClientChannel> = new Set();
  #closing: Promise<void> | undefined;
  #closed = false;

  public constructor(options: SshTunnelOptions) {
    this.#config = options.ssh;
    this.#knownHostsPaths = options.knownHostsPaths;
    this.#agentSocket = options.agentSocket;
    this.#defaultKeyPaths = options.defaultKeyPaths ?? DEFAULT_KEY_PATHS;
    this.#readyTimeoutMs = options.readyTimeoutMs ?? 20_000;
  }

  public async openChannel(
    targetHost: string,
    targetPort: number,
    signal?: AbortSignal,
  ): Promise<ClientChannel> {
    if (this.#closed) throw new Error("SSH tunnel is closed.");
    const client = await this.#connect(signal);
    if (signal?.aborted === true) throw abortError();
    return await this.#openForwardedChannel(client, targetHost, targetPort, signal);
  }

  public async close(): Promise<void> {
    if (this.#closed && this.#client === undefined && this.#connecting === undefined) {
      return;
    }
    if (this.#closing !== undefined) return await this.#closing;

    this.#closed = true;
    const client = this.#client;
    const connecting = this.#connecting;
    this.#client = undefined;
    this.#connecting = undefined;

    this.#closing = (async () => {
      if (connecting !== undefined) {
        try {
          await connecting;
        } catch {
          // close wins over a failed coalesced connect.
        }
      }
      const currentClient = client;
      for (const channel of this.#pendingChannels) channel.destroy();
      this.#pendingChannels.clear();
      if (currentClient !== undefined) await endClient(currentClient);
    })();
    return await this.#closing;
  }

  async #connect(signal?: AbortSignal): Promise<Client> {
    if (this.#closed) throw new Error("SSH tunnel is closed.");
    const existing = this.#client;
    if (existing !== undefined) return existing;
    if (this.#connecting !== undefined) {
      return await withAbort(this.#connecting, signal);
    }

    const connecting = this.#createClient();
    this.#connecting = connecting;
    try {
      const client = await withAbort(connecting, signal);
      if (this.#closed) {
        await endClient(client);
        throw new Error("SSH tunnel is closed.");
      }
      this.#client = client;
      client.on("close", () => {
        if (this.#client === client) this.#client = undefined;
      });
      return client;
    } finally {
      if (this.#connecting === connecting) this.#connecting = undefined;
    }
  }

  #createClient(): Promise<Client> {
    return new Promise<Client>((resolvePromise, rejectPromise) => {
      const client = new Client();
      let settled = false;
      let verificationError: string | undefined;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        rejectPromise(error);
      };
      const succeed = (value: Client): void => {
        if (settled) return;
        settled = true;
        resolvePromise(value);
      };

      client
        .on("ready", () => {
          if (verificationError !== undefined) {
            fail(new Error(verificationError));
            client.destroy();
            return;
          }
          succeed(client);
        })
        .on("error", (err) => {
          if (verificationError !== undefined) {
            fail(new Error(verificationError));
            return;
          }
          fail(err);
        })
        .on("close", () => {
          if (!settled) {
            fail(new Error(verificationError ?? "SSH tunnel closed before becoming ready."));
          }
          this.#handleClientClose(client);
        });

      void this.#configureConnect((reason) => {
        verificationError = reason;
      }).then(
        (config) => {
          if (this.#closed || settled) {
            fail(new Error("SSH tunnel is closed."));
            client.destroy();
            return;
          }
          try {
            client.connect(config);
          } catch (error: unknown) {
            fail(toError(error));
            client.destroy();
          }
        },
        (error: unknown) => {
          fail(toError(error));
          client.destroy();
        },
      );
    });
  }

  async #configureConnect(onVerifyFailure: (reason: string) => void): Promise<TunnelConnectConfig> {
    const auth = await buildAuthConfig(this.#config, this.#agentSocket, this.#defaultKeyPaths);
    const expectedFingerprint = this.#config.fingerprint;
    const knownHostsPaths = this.#knownHostsPaths;
    const host = this.#config.host;
    const port = this.#config.port;
    const hostVerifier: HostVerifier = (hostKey, verify) => {
      const input: VerifyKnownHostInput = {
        host,
        port,
        hostKey,
        ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
        ...(knownHostsPaths === undefined ? {} : { knownHostsPaths }),
      };
      void verifyKnownHost(input).then(
        (result) => {
          if (!result.ok) {
            onVerifyFailure(result.reason);
          }
          verify(result.ok);
        },
        (error: unknown) => {
          onVerifyFailure(toError(error).message);
          verify(false);
        },
      );
    };

    const config: TunnelConnectConfig = {
      host,
      port,
      username: this.#config.username,
      hostVerifier,
      keepaliveInterval: KEEPALIVE_INTERVAL,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      readyTimeout: this.#readyTimeoutMs,
    };
    const privateKey = auth.privateKey;
    const authHandler = auth.authHandler;
    if (privateKey !== undefined) {
      return { ...config, privateKey };
    }
    if (authHandler !== undefined && authHandler.length > 0) {
      return { ...config, authHandler };
    }
    return config;
  }

  #handleClientClose(client: Client): void {
    if (this.#client === client) this.#client = undefined;
    // A disconnected client tears down its forwarded channels too; drop them
    // here so reconnects never carry stale listeners or sockets.
    for (const channel of this.#pendingChannels) channel.destroy();
    this.#pendingChannels.clear();
  }

  #openForwardedChannel(
    client: Client,
    targetHost: string,
    targetPort: number,
    signal?: AbortSignal,
  ): Promise<ClientChannel> {
    return new Promise<ClientChannel>((resolvePromise, rejectPromise) => {
      let settled = false;
      let onAbort: (() => void) | undefined;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
        callback();
      };
      const fail = (error: Error): void => {
        finish(() => rejectPromise(error));
      };
      onAbort = () => {
        if (!settled) fail(abortError());
      };
      if (signal?.aborted === true) {
        fail(abortError());
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        client.forwardOut("127.0.0.1", 0, targetHost, targetPort, (error, channel) => {
          if (settled) {
            channel?.destroy();
            return;
          }
          if (error !== undefined) {
            fail(error);
            return;
          }
          this.#trackChannel(channel);
          finish(() => resolvePromise(channel));
        });
      } catch (error: unknown) {
        fail(toError(error));
      }
    });
  }

  #trackChannel(channel: ClientChannel): void {
    this.#pendingChannels.add(channel);
    channel.once("close", () => this.#pendingChannels.delete(channel));
  }
}

async function buildAuthConfig(
  ssh: SshTunnelConfig,
  agentSocket: string | undefined,
  defaultKeyPaths: readonly string[],
): Promise<{ readonly privateKey?: string; readonly authHandler?: AuthMethod[] }> {
  if (ssh.keyPath !== undefined) {
    try {
      const privateKey = await readFile(resolvePath(ssh.keyPath), "utf8");
      return { privateKey };
    } catch (error: unknown) {
      throw new Error(`Cannot read SSH key ${displayPath(ssh.keyPath)}: ${toError(error).message}`);
    }
  }

  const methods: AuthMethod[] = [];
  if (
    agentSocket !== undefined &&
    agentSocket.length > 0 &&
    (await isAgentSocketReachable(agentSocket))
  ) {
    const agentAuth: AgentAuthMethod = {
      type: "agent",
      username: ssh.username,
      agent: agentSocket,
    };
    methods.push(agentAuth);
  }
  const keys = await readExistingKeys(defaultKeyPaths);
  for (const key of keys) {
    const keyAuth: PublicKeyAuthMethod = {
      type: "publickey",
      username: ssh.username,
      key,
    };
    methods.push(keyAuth);
  }
  return methods.length === 0 ? {} : { authHandler: methods };
}

async function isAgentSocketReachable(socketPath: string): Promise<boolean> {
  return await new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (reachable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(reachable);
    };
    const socket = createConnection(socketPath, () => finish(true));
    socket.on("error", () => finish(false));
    const timer = setTimeout(() => finish(false), 250);
    timer.unref();
  });
}

async function readExistingKeys(paths: readonly string[]): Promise<string[]> {
  const keys: string[] = [];
  for (const path of paths) {
    const resolved = resolvePath(path);
    const contents = await readFile(resolved, "utf8").catch(() => undefined);
    if (contents !== undefined) {
      keys.push(contents);
    }
  }
  return keys;
}

async function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return await promise;
  if (signal.aborted) throw abortError();
  return await Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const onAbort = (): void => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      void promise.then(
        () => signal.removeEventListener("abort", onAbort),
        () => signal.removeEventListener("abort", onAbort),
      );
    }),
  ]);
}

async function endClient(client: Client): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      client.off("close", finish);
      client.off("end", finish);
      resolvePromise();
    };
    client.on("close", finish).on("end", finish);
    client.end();
    timer = setTimeout(() => {
      client.destroy();
      finish();
    }, 1_000);
    timer.unref();
  });
}

function abortError(): Error {
  return new Error("SSH tunnel request aborted.");
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function resolvePath(path: string): string {
  if (path === "~" || path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

function displayPath(path: string): string {
  return path.replace(/^~(?=\/|$)/u, homedir());
}

export type { ClientChannel };
