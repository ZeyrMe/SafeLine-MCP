import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2] ?? "codemode";
if (process.argv.length > 3 || !["codemode", "conventional"].includes(mode)) {
  process.stderr.write("Usage: node scripts/client-fixture.mjs [codemode|conventional]\n");
  process.exit(2);
}

const responses = { 200: { description: "OK" } };
const swagger = {
  swagger: "2.0",
  info: { title: "Offline SafeLine fixture", version: "1.0.0" },
  basePath: "/api",
  paths: {
    "/open/events": {
      get: {
        summary: "List fixture events",
        parameters: [{ in: "query", name: "page", type: "integer" }],
        responses,
      },
    },
    "/open/site": {
      get: { summary: "List fixture sites with a text attachment", responses },
      post: {
        summary: "Simulate site creation (counter only)",
        parameters: [
          {
            in: "body",
            name: "body",
            required: true,
            schema: {
              type: "object",
              properties: { domain: { type: "string" } },
              required: ["domain"],
              additionalProperties: false,
            },
          },
        ],
        responses,
      },
    },
  },
};

const note = Buffer.from(`${"Offline fixture\n".repeat(512)}FIXTURE-END-7391`);
const sites = {
  data: [
    { id: 1, domain: "example.test", note: `data:text/plain;base64,${note.toString("base64")}` },
  ],
  err: null,
};
const token = randomUUID();
const counts = { discovery: 0, eventsGET: 0, siteGET: 0, simulatedPOST: 0 };

const server = createServer((request, response) => {
  request.resume();
  if (request.headers["x-slce-api-token"] !== token) {
    response.writeHead(401).end();
    return;
  }
  const [path, query] = request.url.split("?");
  response.setHeader("content-type", "application/json");
  switch (`${request.method} ${path}`) {
    case "GET /swagger/doc.json":
      counts.discovery++;
      response.end(JSON.stringify(swagger));
      break;
    case "GET /api/open/events":
      counts.eventsGET++;
      response.end(
        JSON.stringify(
          new URLSearchParams(query).get("page") === "500"
            ? { data: null, err: "fixture_business_failure" }
            : { data: { total: 1, nodes: [{ id: 101 }] }, err: null },
        ),
      );
      break;
    case "GET /api/open/site":
      counts.siteGET++;
      response.end(JSON.stringify(sites));
      break;
    case "POST /api/open/site":
      counts.simulatedPOST++;
      response.end(JSON.stringify({ data: { simulated: true }, err: null }));
      break;
    default:
      response.writeHead(404).end();
  }
});

async function serve(home) {
  const args = [
    fileURLToPath(new URL("../dist/cli/index.js", import.meta.url)),
    `--url=http://127.0.0.1:${server.address().port}`,
    "--name=fixture",
    `--codemode=${mode === "codemode"}`,
    "--approval=required",
    "--permission=full",
    "--log=memory",
  ];
  const child = spawn(process.execPath, args, {
    cwd: home,
    env: {
      HOME: home,
      TMPDIR: home,
      SAFELINE_TOKEN: token,
      ...(process.platform === "win32"
        ? { USERPROFILE: home, TEMP: home, TMP: home, SystemRoot: process.env.SystemRoot }
        : {}),
    },
    stdio: ["inherit", "inherit", "ignore"],
  });
  let timer;
  const stop = () => {
    if (timer) return;
    child.kill("SIGTERM");
    timer = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stop);
  try {
    const [code] = await once(child, "close");
    process.exitCode = code ?? 1;
  } finally {
    clearTimeout(timer);
    for (const signal of signals) process.off(signal, stop);
  }
}

let home;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  home = mkdtempSync(join(tmpdir(), "safeline-fixture-"));
  await serve(home);
} catch {
  process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
  try {
    if (home) rmSync(home, { recursive: true, force: true });
  } catch {
    process.exitCode = 1;
  }
  process.stderr.write(`client-fixture ${JSON.stringify(counts)}\n`);
}
