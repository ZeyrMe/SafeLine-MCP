import { describe, expect, it } from "vitest";
import {
  discoverSwaggerDocument,
  extractSwaggerSpecPathFromHtml,
} from "../../src/openapi/discovery.js";
import type { SafeLineClient } from "../../src/types/contracts.js";

const ORIGIN = "https://waf.example.test";

const SWAGGER_DOCUMENT = {
  swagger: "2.0",
  info: { title: "Synthetic API", version: "1.0.0" },
  basePath: "/api",
  paths: {
    "/ping": {
      get: {
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

interface RouteResponse {
  readonly status: number;
  readonly text: string;
  readonly contentType?: string;
}

function createClient(
  routes: Readonly<Record<string, string | RouteResponse>>,
  calls: string[] = [],
): SafeLineClient {
  return {
    async request() {
      throw new Error("request() is not used by discovery");
    },
    async fetchText(path) {
      calls.push(path);
      const route = routes[path];
      if (route === undefined) {
        return { status: 404, contentType: "text/plain", text: "" };
      }
      if (typeof route === "string") {
        return { status: 200, contentType: "application/json", text: route };
      }
      return {
        status: route.status,
        contentType: route.contentType ?? "text/plain",
        text: route.text,
      };
    },
    async close() {},
  };
}

describe("discoverSwaggerDocument", () => {
  it("stops probing when the last caller leaves even if the fetch ignores cancellation", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const client = createClient({}, calls);
    const pending = discoverSwaggerDocument(client, ORIGIN, undefined, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await expect(
      discoverSwaggerDocument(client, ORIGIN, undefined, controller.signal),
    ).rejects.toBe(controller.signal.reason);
    expect(calls).toEqual(["/swagger/doc.json"]);
  });

  it("uses /swagger/doc.json directly when it is valid", async () => {
    const calls: string[] = [];
    const client = createClient({ "/swagger/doc.json": JSON.stringify(SWAGGER_DOCUMENT) }, calls);

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/swagger/doc.json");
    expect(result.document).toMatchObject({ swagger: "2.0" });
    expect(calls).toEqual(["/swagger/doc.json"]);
  });

  it("falls back to inline SwaggerUIBundle configuration", async () => {
    const calls: string[] = [];
    const client = createClient(
      {
        "/swagger/index.html": [
          "<!doctype html><html><body>",
          '<div id="swagger-ui"></div>',
          "<script>",
          'window.ui = SwaggerUIBundle({ url: "./openapi.json", dom_id: "#swagger-ui" });',
          "</script></body></html>",
        ].join("\n"),
        "/swagger/openapi.json": JSON.stringify(SWAGGER_DOCUMENT),
      },
      calls,
    );

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/swagger/openapi.json");
    expect(calls).toEqual(["/swagger/doc.json", "/swagger/index.html", "/swagger/openapi.json"]);
  });

  it("falls back to a same-origin swagger-initializer.js", async () => {
    const calls: string[] = [];
    const client = createClient(
      {
        "/swagger/index.html": [
          "<!doctype html><html><body>",
          '<script src="./swagger-initializer.js"></script>',
          "</body></html>",
        ].join("\n"),
        "/swagger/swagger-initializer.js": [
          "window.onload = function() {",
          '  window.ui = SwaggerUIBundle({ url: "/swagger/spec.json" });',
          "};",
        ].join("\n"),
        "/swagger/spec.json": JSON.stringify(SWAGGER_DOCUMENT),
      },
      calls,
    );

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/swagger/spec.json");
    expect(calls).toContain("/swagger/swagger-initializer.js");
  });

  it("selects the first same-origin entry from a urls array", async () => {
    const client = createClient({
      "/swagger/index.html": [
        "<script>",
        "SwaggerUIBundle({",
        "  urls: [",
        '    { url: "./v1.json", name: "v1" },',
        '    { url: "./v2.json", name: "v2" }',
        "  ]",
        "});",
        "</script>",
      ].join("\n"),
      "/swagger/v1.json": JSON.stringify(SWAGGER_DOCUMENT),
      "/swagger/v2.json": JSON.stringify(SWAGGER_DOCUMENT),
    });

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/swagger/v1.json");
  });

  it("skips non-spec url: candidates and tries later ones in order", async () => {
    const calls: string[] = [];
    const client = createClient(
      {
        "/swagger/index.html": [
          "<script>",
          "SwaggerUIBundle({",
          "  urls: [",
          '    { url: "./index.html", name: "html" },',
          '    { url: "./real.json", name: "real" }',
          "  ]",
          "});",
          "</script>",
        ].join("\n"),
        "/swagger/index.html.json": "{ nope }",
        "/swagger/real.json": JSON.stringify(SWAGGER_DOCUMENT),
      },
      calls,
    );

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/swagger/real.json");
  });

  it("tries /openapi.json when every Swagger UI path fails", async () => {
    const calls: string[] = [];
    const client = createClient(
      {
        "/swagger/index.html": [
          "<script>",
          'SwaggerUIBundle({ url: "./broken.json" });',
          "</script>",
        ].join("\n"),
        "/openapi.json": JSON.stringify(SWAGGER_DOCUMENT),
      },
      calls,
    );

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/openapi.json");
    expect(calls).toContain("/openapi.json");
  });

  it("tries /v3/api-docs when /openapi.json is also unusable", async () => {
    const calls: string[] = [];
    const client = createClient(
      {
        "/v3/api-docs": JSON.stringify(SWAGGER_DOCUMENT),
      },
      calls,
    );

    const result = await discoverSwaggerDocument(client, ORIGIN);

    expect(result.sourcePath).toBe("/v3/api-docs");
    expect(calls).toEqual([
      "/swagger/doc.json",
      "/swagger/index.html",
      "/openapi.json",
      "/v3/api-docs",
    ]);
  });

  it("never fetches cross-origin Swagger UI URLs", async () => {
    const calls: string[] = [];
    const html = [
      "<script>",
      'SwaggerUIBundle({ url: "https://evil.example.test/doc.json" });',
      "</script>",
      "<script>",
      'SwaggerUIBundle({ urls: [{ url: "https://evil.example.test/v2.json" }] });',
      "</script>",
    ].join("\n");
    const client = createClient({ "/swagger/index.html": html }, calls);

    await expect(discoverSwaggerDocument(client, ORIGIN)).rejects.toThrow(/Unable to discover/);
    expect(calls.every((path) => path.startsWith("/"))).toBe(true);
    expect(calls.some((path) => path.includes("evil.example.test"))).toBe(false);
  });

  it("uses an explicit same-origin URL and converts it to a request path", async () => {
    const calls: string[] = [];
    const client = createClient(
      { "/swagger/custom.json": JSON.stringify(SWAGGER_DOCUMENT) },
      calls,
    );

    const result = await discoverSwaggerDocument(
      client,
      ORIGIN,
      "https://waf.example.test/swagger/custom.json",
    );

    expect(result.sourcePath).toBe("/swagger/custom.json");
    expect(calls).toEqual(["/swagger/custom.json"]);
  });

  it("rejects an explicit cross-origin URL without fetching it", async () => {
    const calls: string[] = [];
    const client = createClient({}, calls);

    await expect(
      discoverSwaggerDocument(client, ORIGIN, "https://evil.example.test/doc.json"),
    ).rejects.toThrow(/same-origin/);
    expect(calls).toEqual([]);
  });

  it("reports malformed JSON for an explicit document", async () => {
    const client = createClient({ "/swagger/bad.json": "{ not: json" });

    await expect(discoverSwaggerDocument(client, ORIGIN, "/swagger/bad.json")).rejects.toThrow(
      /not valid JSON/,
    );
  });
});

describe("extractSwaggerSpecPathFromHtml", () => {
  it("resolves relative and same-origin absolute URLs", () => {
    expect(
      extractSwaggerSpecPathFromHtml(
        '<script>SwaggerUIBundle({ url: "./doc.json" });</script>',
        "/swagger/index.html",
        ORIGIN,
      ),
    ).toBe("/swagger/doc.json");

    expect(
      extractSwaggerSpecPathFromHtml(
        '<script>SwaggerUIBundle({ url: "https://waf.example.test/api/spec.json" });</script>',
        "/swagger/",
        ORIGIN,
      ),
    ).toBe("/api/spec.json");
  });

  it("returns null when every candidate is cross-origin", () => {
    const html = [
      '<script>SwaggerUIBundle({ url: "https://evil.example.test/doc.json" });</script>',
      '<script>SwaggerUIBundle({ urls: [{ url: "//evil.example.test/v2.json" }] });</script>',
    ].join("\n");

    expect(extractSwaggerSpecPathFromHtml(html, "/swagger/index.html", ORIGIN)).toBeNull();
  });
});
