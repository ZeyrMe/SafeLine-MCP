import { describe, expect, it } from "vitest";
import {
  createTextRedactor,
  DEFAULT_REDACTION_BUDGET,
  REDACTED_MARKER,
  REDACTION_TRUNCATION_MARKER,
  RedactionBudgetExceededError,
  redactText,
  redactTextDetailed,
  redactValue,
  redactValueDetailed,
  type SecretRef,
  safeErrorText,
} from "../../src/security/redaction-policy.js";

function secret(value: string, id = "synthetic"): SecretRef {
  return { value, id };
}

function base64url(value: string, padding: boolean): string {
  const encoded = Buffer.from(value, "utf8")
    .toString("base64")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_");
  return padding ? encoded : encoded.replace(/=+$/u, "");
}

function fullPercent(value: string, uppercase: boolean): string {
  let result = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const hex = byte.toString(16).padStart(2, "0");
    result += `%${uppercase ? hex.toUpperCase() : hex}`;
  }
  return result;
}

describe("known secrets", () => {
  it("prepares variants per output while keeping text budgets independent", () => {
    const canary = "local-example+42";
    const report = { truncated: false };
    const redact = createTextRedactor("business", {
      secrets: [secret(canary)],
      budget: { maxTextChars: 64 },
      report,
    });
    expect(redact("x".repeat(65))).toEqual({ text: REDACTION_TRUNCATION_MARKER, truncated: true });
    expect(redact(Buffer.from(canary).toString("base64"))).toEqual({
      text: REDACTED_MARKER,
      truncated: false,
    });
    expect(redact("next field")).toEqual({ text: "next field", truncated: false });
    expect(report.truncated).toBe(true);
    expect(createTextRedactor("business")(canary).text).toBe(canary);
  });

  it("replaces exact values anywhere, including URL userinfo and query values", () => {
    const value = "sk-synthetic-alpha-7f3c9d";
    const ref = secret(value);
    expect(redactText(`token=${value}&next=page`, "business", [ref])).toBe(
      "token=[REDACTED]&next=page",
    );
    expect(
      redactText(`https://user:${value}@example.test/path?x=${value}`, "business", [ref]),
    ).toBe("https://user:[REDACTED]@example.test/path?x=[REDACTED]");
  });

  it("replaces base64, base64url, hex, JSON, and URL encoded variants", () => {
    const value = "sk-synthetic-variant+/=9f";
    const ref = secret(value);
    const standardBase64 = Buffer.from(value, "utf8").toString("base64");
    const variants = [
      standardBase64,
      standardBase64.replace(/=+$/u, ""),
      base64url(value, true),
      base64url(value, false),
      Buffer.from(value, "utf8").toString("hex"),
      Buffer.from(value, "utf8").toString("hex").toUpperCase(),
      JSON.stringify(value),
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      encodeURIComponent(encodeURIComponent(value)),
      fullPercent(value, true),
      fullPercent(value, false),
    ];
    for (const variant of variants) {
      const result = redactText(`prefix ${variant} suffix`, "business", [ref]);
      expect(result).not.toContain(variant);
      expect(result).toContain(REDACTED_MARKER);
    }
  });

  it("replaces JSON-escaped control and quote characters", () => {
    const value = 'sk-syn"the\\tic\tvalue';
    const escaped = JSON.stringify(value).slice(1, -1);
    const result = redactText(`payload ${escaped} end`, "business", [secret(value)]);
    expect(result).toBe("payload [REDACTED] end");
  });

  it("only replaces short secrets inside keyed values with ASCII boundaries", () => {
    const ref = secret("ab");
    expect(redactText("xab y", "business", [ref])).toBe("xab y");
    expect(redactText("note: ab", "business", [ref])).toBe("note: [REDACTED]");
    expect(redactText("note: x ab y", "business", [ref])).toBe("note: x [REDACTED] y");
    expect(redactText("note=abc", "business", [ref])).toBe("note=abc");
    expect(redactText("note: xab", "business", [ref])).toBe("note: xab");
  });

  it("fails closed when the variant budget is exceeded", () => {
    const report = { truncated: false };
    const secrets = Array.from({ length: 20 }, (_value, index) =>
      secret(`sk-synthetic-budget-${String(index)}-value`),
    );
    const result = redactTextDetailed("plain text", "business", {
      secrets,
      budget: { maxVariants: 5 },
      report,
    });
    expect(result.text).toBe(REDACTION_TRUNCATION_MARKER);
    expect(result.truncated).toBe(true);
    expect(report.truncated).toBe(true);
  });

  it("handles malformed UTF-16 secret text without throwing", () => {
    const value = "sk-synthetic-\uD800bad";
    const result = redactText(`x ${value} y`, "business", [secret(value)]);
    expect(result).not.toContain(value);
    expect(result).toContain(REDACTED_MARKER);
    expect(() =>
      redactValue({ text: "\uDC00" }, "business", { secrets: [secret(value)] }),
    ).not.toThrow();
  });
});

describe("credential-shaped content", () => {
  it("masks mixed-case headers, cookies, bearer tokens, JWTs, and keyed values", () => {
    const text = [
      "aUtHoRiZaTiOn: Basic basic-auth-value",
      "x-slce-api-token: header-token-value",
      "Cookie: cookie-value; theme=dark",
      "SET-COOKIE: session-token-value; Path=/; HttpOnly",
      "prefix Bearer bearer-value suffix",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJl",
      "password=p@ss token=abc123 api_key=key_999 secret: shh",
      "access_token=at refresh-token=rft client_secret=cs private_key=pk",
    ].join("\n");
    const result = redactText(text, "business");
    expect(result).not.toContain("basic-auth-value");
    expect(result).not.toContain("header-token-value");
    expect(result).not.toContain("cookie-value");
    expect(result).toContain("SET-COOKIE: [REDACTED]; Path=/; HttpOnly");
    expect(result).toContain("Bearer [REDACTED]");
    expect(result).not.toContain("coZhuYcxQsBOHnK4VwZ2");
    expect(result).not.toContain("p@ss");
    expect(result).not.toContain("abc123");
    expect(result).not.toContain("key_999");
    expect(result).not.toContain("shh");
    expect(result).not.toContain("rft");
    expect(result).not.toContain("cs");
    expect(result).not.toContain("pk");
  });

  it("masks private key blocks and unterminated private key blocks", () => {
    const pem = [
      "-----BEGIN FAKE PRIVATE KEY-----",
      "MIIBfake-synthetic-key-material",
      "-----END FAKE PRIVATE KEY-----",
    ].join("\n");
    expect(redactText(`before\n${pem}\nafter`, "business")).toBe("before\n[REDACTED]\nafter");
    expect(redactText("before\n-----BEGIN PRIVATE KEY-----\nsecret-tail", "business")).toBe(
      "before\n[REDACTED]",
    );
    expect(
      redactText("-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----", "business"),
    ).toBe("-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----");
  });

  it("handles fullwidth credential labels and separators", () => {
    expect(redactText("ｐａｓｓｗｏｒｄ：synthetic-value", "business")).toBe(
      "ｐａｓｓｗｏｒｄ：[REDACTED]",
    );
    expect(redactText("ＳＥＣＲＥＴ＝synthetic-value", "business")).toBe(
      "ＳＥＣＲＥＴ＝[REDACTED]",
    );
    expect(redactText("token:\u3000synthetic-value", "business")).toBe("token:\u3000[REDACTED]");
  });

  it("preserves quoted, empty, and already redacted values", () => {
    expect(redactText('{"password":""}', "business")).toBe('{"password":""}');
    expect(redactText('{"password":"synthetic-password-value"}', "business")).toBe(
      '{"password":"[REDACTED]"}',
    );
    expect(redactText("password=[REDACTED]", "business")).toBe("password=[REDACTED]");
  });

  it("preserves original delimiters across adjacent folded, quoted and bare matches", () => {
    const text = `前😀 ｐａｓｓｗｏｒｄ：＂甲😀乙＂&token＝＇value＇;secret="";cookie=end, keep=原样`;
    expect(redactText(text, "business")).toBe(
      `前😀 ｐａｓｓｗｏｒｄ：＂[REDACTED]＂&token＝＇[REDACTED]＇;secret="";cookie=[REDACTED], keep=原样`,
    );
    expect(redactText("note: ＇ab 😀＇; next=＂ab＂", "business", [secret("ab")])).toBe(
      "note: ＇[REDACTED] 😀＇; next=＂[REDACTED]＂",
    );
    expect(redactText("prefix authorization: Basic example, keep", "business")).toBe(
      "prefix authorization: Basic [REDACTED], keep",
    );
  });

  it("keeps JSON balanced when redacting a quoted credential value", () => {
    const placeholder = `${String.fromCharCode(123, 123)}SECRET_quoted${String.fromCharCode(
      125,
      125,
    )}`;
    const input = `{"password":"${placeholder}","keep":"ok"}`;
    const output = redactText(input, "business");
    expect(output).toBe('{"password":"[REDACTED]","keep":"ok"}');
    expect(() => JSON.parse(output)).not.toThrow();
    expect(output).not.toContain("SECRET_");
    expect((output.match(/"/gu) ?? []).length % 2).toBe(0);
  });

  it("does not over-redact WAF business text", () => {
    const placeholder = `token=${String.fromCharCode(123, 123)}SECRET_w4f9k2m1${String.fromCharCode(
      125,
      125,
    )}`;
    const text = [
      "attacker 203.0.113.42 hit attack.example.test",
      "rule: ip in 203.0.113.0/24",
      placeholder,
      "stats requests=0 blocked=false note=",
    ].join("\n");
    const result = redactText(text, "business");
    expect(result).toContain("203.0.113.42");
    expect(result).toContain("attack.example.test");
    expect(result).toContain("203.0.113.0/24");
    expect(result).toContain(placeholder);
    expect(result).toContain("requests=0");
    expect(result).toContain("blocked=false");

    const diagnostic = redactText(text, "diagnostic");
    expect(diagnostic).not.toContain(placeholder);
  });

  it("leaves empty headers and unterminated PEM blocks alone", () => {
    expect(redactText("Authorization:\nnext", "business")).toBe("Authorization:\nnext");
    expect(redactText("Set-Cookie: session=abc", "business")).toBe("Set-Cookie: [REDACTED]");
    expect(redactText("-----BEGIN PRIVATE KEY", "business")).toBe("-----BEGIN PRIVATE KEY");
    expect(redactText("-----BEGIN PRIVATE KEY-----\ntail\n-----END PRIVATE", "business")).toBe(
      REDACTED_MARKER,
    );
  });

  it("preserves empty, zero, and false business values", () => {
    expect(redactValue({ requests: 0, blocked: false, note: "" }, "business")).toEqual({
      requests: 0,
      blocked: false,
      note: "",
    });
  });
});

describe("structured values", () => {
  it("clones nested arrays and objects while masking sensitive field values", () => {
    const value = {
      PASSWORD: "pw",
      nested: { ｐａｓｓｗｏｒｄ: "pw2", keep: "ok" },
      list: [{ secret: "s" }, 3, null, false],
    };
    const result = redactValue(value, "business") as typeof value;
    expect(result).not.toBe(value);
    expect(result.PASSWORD).toBe(REDACTED_MARKER);
    expect(result.nested["ｐａｓｓｗｏｒｄ"]).toBe(REDACTED_MARKER);
    expect(result.nested.keep).toBe("ok");
    expect(result.list[0]).toEqual({ secret: REDACTED_MARKER });
    expect(result.list[1]).toBe(3);
    expect(result.list[2]).toBeNull();
    expect(result.list[3]).toBe(false);
    expect(value.PASSWORD).toBe("pw");
  });

  it("masks hyphenated and separator-free security field variants", () => {
    const result = redactValue(
      {
        "api-key": "a",
        apikey: "b",
        accessToken: "c",
        accessTokenCount: "keep",
        set_cookie: "d",
      },
      "business",
    ) as Record<string, unknown>;
    expect(result["api-key"]).toBe(REDACTED_MARKER);
    expect(result["apikey"]).toBe(REDACTED_MARKER);
    expect(result["accessToken"]).toBe(REDACTED_MARKER);
    expect(result["accessTokenCount"]).toBe("keep");
    expect(result["set_cookie"]).toBe(REDACTED_MARKER);
  });

  it("marks cycles and deep structures without passing raw tails", () => {
    const circular: Record<string, unknown> = { text: "sk-synthetic-cycle" };
    circular["self"] = circular;
    const result = redactValue(circular, "business") as Record<string, unknown>;
    expect(result["text"]).toBe("sk-synthetic-cycle");
    expect(result["self"]).toBe(REDACTED_MARKER);

    let deep: Record<string, unknown> = { leaf: "sk-synthetic-deep" };
    for (let index = 0; index < 200; index += 1) {
      deep = { nested: deep };
    }
    const report = { truncated: false };
    const redacted = redactValue(deep, "business", { report });
    const serialized = JSON.stringify(redacted);
    expect(report.truncated).toBe(true);
    expect(serialized).toContain(REDACTED_MARKER);
    expect(serialized).not.toContain("sk-synthetic-deep");
  });

  it("never executes getters or toJSON", () => {
    let getterCalls = 0;
    const value: Record<string, unknown> = { keep: "ok" };
    Object.defineProperty(value, "danger", {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        throw new Error("getter executed");
      },
    });
    const result = redactValue(value, "business") as Record<string, unknown>;
    expect(getterCalls).toBe(0);
    expect(result["danger"]).toBe(REDACTED_MARKER);
    expect(result["keep"]).toBe("ok");

    let toJsonCalls = 0;
    const withToJson = {
      toJSON: () => {
        toJsonCalls += 1;
        return { leaked: "sk-synthetic-tojson" };
      },
      value: "ok",
    };
    const redacted = redactValue(withToJson, "business") as Record<string, unknown>;
    expect(toJsonCalls).toBe(0);
    expect(redacted["toJSON"]).toBe(REDACTED_MARKER);
    expect(redacted["value"]).toBe("ok");
    expect(JSON.stringify(redacted)).not.toContain("sk-synthetic-tojson");
  });

  it("fails closed for throwing proxies", () => {
    const prototypeTrap = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error("prototype trap");
        },
      },
    );
    expect(redactValue(prototypeTrap, "business")).toBe(REDACTED_MARKER);

    const keyTrap = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("ownKeys trap");
        },
      },
    );
    expect(redactValue(keyTrap, "business")).toBe(REDACTED_MARKER);
  });

  it("drops dangerous keys and resolves post-redaction collisions", () => {
    const dangerous = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<
      string,
      unknown
    >;
    const safe = redactValue(dangerous, "business") as Record<string, unknown>;
    expect(Object.hasOwn(safe, "__proto__")).toBe(false);
    expect(Object.hasOwn(safe, "constructor")).toBe(false);
    expect(safe["safe"]).toBe(1);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    const fullwidthDangerous = { "＿＿proto＿＿": { polluted: true }, keep: "ok" };
    const safeFullwidth = redactValue(fullwidthDangerous, "business") as Record<string, unknown>;
    expect(Object.keys(safeFullwidth)).toEqual(["keep"]);

    const first = "sk-synthetic-collision";
    const second = "sh-synthetic-collision";
    const colliding = {
      [`${first}${second}`]: 1,
      [`${second}${first}`]: 2,
    };
    const redacted = redactValue(colliding, "business", {
      secrets: [secret(first, "first"), secret(second, "second")],
    }) as Record<string, unknown>;
    expect(redacted["[REDACTED][REDACTED]"]).toBe(1);
    expect(redacted["[REDACTED][REDACTED]#2"]).toBe(2);
  });

  it("handles array holes, accessors, bigint, symbols, functions, and undefined", () => {
    const array: unknown[] = ["ok"];
    array.length = 3;
    Object.defineProperty(array, "1", {
      enumerable: true,
      get: () => "getter",
    });
    const value = {
      array,
      big: 42n,
      symbol: Symbol("synthetic"),
      fn: () => "no",
      missing: undefined,
      nested: null,
    };
    const first = redactValue(value, "business") as Record<string, unknown>;
    expect(first["array"]).toEqual(["ok", REDACTED_MARKER, null]);
    expect(first["big"]).toBe("42");
    expect(first["symbol"]).toBe(REDACTED_MARKER);
    expect(first["fn"]).toBe(REDACTED_MARKER);
    expect(first["missing"]).toBeUndefined();
    expect(first["nested"]).toBeNull();
    expect(redactValue(1n, "business")).toBe("1");
    expect(redactValue(undefined, "business")).toBeUndefined();
  });

  it("retains many colliding redacted keys with unique suffixes", () => {
    const value = Object.fromEntries(
      Array.from({ length: 1_000 }, (_value, index) => [`token=value-${index}`, index]),
    );
    const result = redactValue(value, "business") as Record<string, unknown>;
    expect(Object.keys(result)).toHaveLength(1_000);
    expect(result["token=[REDACTED]"]).toBe(0);
    expect(result["token=[REDACTED]#1000"]).toBe(999);
    expect(Object.values(result)).toEqual(Object.values(value));
  });

  it("returns the fixed marker when transformText throws", () => {
    const result = redactValue({ text: "value" }, "business", {
      transformText: () => {
        throw new Error("transform");
      },
    }) as Record<string, unknown>;
    expect(result["text"]).toBe(REDACTED_MARKER);
  });

  it("fails closed on node, depth, and text budgets", () => {
    const nodeReport = { truncated: false };
    expect(redactValue({ a: 1 }, "business", { budget: { maxNodes: 0 }, report: nodeReport })).toBe(
      REDACTION_TRUNCATION_MARKER,
    );
    expect(nodeReport.truncated).toBe(true);

    const depthReport = { truncated: false };
    const depth = redactValue({ nested: { value: "x" } }, "business", {
      budget: { maxDepth: 0 },
      report: depthReport,
    });
    expect(JSON.stringify(depth)).toContain(REDACTED_MARKER);
    expect(JSON.stringify(depth)).not.toContain(REDACTION_TRUNCATION_MARKER);
    expect(depthReport.truncated).toBe(true);

    const textReport = { truncated: false };
    const text = redactTextDetailed("abcdef", "business", {
      budget: { maxTextChars: 2 },
      report: textReport,
    });
    expect(text.text).toBe(REDACTION_TRUNCATION_MARKER);
    expect(textReport.truncated).toBe(true);

    const valueReport = { truncated: false };
    const value = redactValueDetailed("abcdef", "business", {
      budget: { maxTextChars: 2 },
      report: valueReport,
    });
    expect(value.value).toBe(REDACTION_TRUNCATION_MARKER);
    expect(valueReport.truncated).toBe(true);
  });

  it("marks later siblings truncated after a text leaf exhausts its budget", () => {
    const report = { truncated: false };
    const result = redactValue({ a: "abcdef", b: "ghijkl" }, "business", {
      budget: { maxTextChars: 2 },
      report,
    }) as Record<string, unknown>;
    expect(result["a"]).toBe(REDACTION_TRUNCATION_MARKER);
    expect(JSON.stringify(result)).toContain(REDACTION_TRUNCATION_MARKER);
    expect(JSON.stringify(result)).not.toContain("ghijkl");
    expect(report.truncated).toBe(true);
  });

  it("stops all sibling traversal after exhausting the shared node budget", () => {
    const visited: string[] = [];
    const wide = Object.fromEntries(
      Array.from({ length: 5_000 }, (_value, index) => [`field${index}`, "safe"]),
    );
    const result = redactValueDetailed({ nested: wide, tail: "unvisited" }, "business", {
      budget: { maxNodes: 10 },
      transformText: (text) => {
        visited.push(text);
        return text;
      },
    });
    const output = result.value as { nested: Record<string, unknown>; tail?: unknown };
    expect(result.truncated).toBe(true);
    expect(Object.keys(output.nested)).toHaveLength(9);
    expect(output.nested["field8"]).toBe(REDACTION_TRUNCATION_MARKER);
    expect(output).not.toHaveProperty("tail");
    expect(visited).toHaveLength(8);
  });

  it("stops array siblings after a nested text budget failure", () => {
    const result = redactValueDetailed([{ text: "too long" }, { text: "raw tail" }], "business", {
      budget: { maxTextChars: 4 },
    });
    expect(result).toEqual({
      value: [{ text: REDACTION_TRUNCATION_MARKER }],
      truncated: true,
    });
  });

  it("ignores non-enumerable properties and empty sensitive field names", () => {
    const value: Record<string, unknown> = { keep: "ok" };
    Object.defineProperty(value, "hidden", {
      value: "sk-synthetic-hidden",
      enumerable: false,
      writable: true,
    });
    expect(redactValue(value, "business")).toEqual({ keep: "ok" });
    expect(redactValue({ keep: "ok" }, "business", { sensitiveFields: [""] })).toEqual({
      keep: "ok",
    });
  });

  it("fails closed when value and error paths exhaust the variant budget", () => {
    const secrets = Array.from({ length: 20 }, (_value, index) =>
      secret(`sk-synthetic-budget-${String(index)}-value`),
    );
    expect(
      redactValueDetailed("plain", "business", { secrets, budget: { maxVariants: 5 } }),
    ).toEqual({ value: REDACTION_TRUNCATION_MARKER, truncated: true });
    expect(safeErrorText("plain", { secrets, budget: { maxVariants: 5 } })).toBe(
      REDACTION_TRUNCATION_MARKER,
    );
  });

  it("throws the dedicated error in strict budget mode", () => {
    expect(() =>
      redactTextDetailed("abcdef", "business", {
        budget: { maxTextChars: 2 },
        strictBudget: true,
      }),
    ).toThrow(RedactionBudgetExceededError);
    expect(() =>
      redactValueDetailed({ a: 1 }, "business", {
        budget: { maxNodes: 0 },
        strictBudget: true,
      }),
    ).toThrow(RedactionBudgetExceededError);
    expect(() =>
      safeErrorText("abcdef", {
        budget: { maxTextChars: 2 },
        strictBudget: true,
      }),
    ).toThrow(RedactionBudgetExceededError);
  });

  it("fails closed for oversized array lengths", () => {
    const sparse: unknown[] = [];
    sparse.length = DEFAULT_REDACTION_BUDGET.maxNodes + 1;
    const report = { truncated: false };
    const result = redactValue(sparse, "business", {
      budget: { maxNodes: 2 },
      report,
    });
    expect(JSON.stringify(result)).toContain(REDACTION_TRUNCATION_MARKER);
    expect(report.truncated).toBe(true);
  });
});

describe("performance and error text", () => {
  it("stays linear on long runs ending in punctuation", () => {
    const started = performance.now();
    const keyed = redactText(`token=${"a".repeat(100_000)}!`, "business");
    const plain = redactText(`${"a".repeat(100_000)}!`, "business");
    const elapsed = performance.now() - started;
    expect(keyed).toBe("token=[REDACTED]");
    expect(plain).toBe(`${"a".repeat(100_000)}!`);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("formats errors without executing object traps", () => {
    expect(safeErrorText(new Error("line1\nline2\tline3"))).toBe("line1 line2 line3");
    expect(safeErrorText({ message: "object boom" })).toBe("object boom");
    expect(safeErrorText({})).toBe(REDACTED_MARKER);
    expect(safeErrorText(42)).toBe("42");
    expect(safeErrorText(1n)).toBe("1");
    expect(safeErrorText(Symbol("synthetic"))).toBe("synthetic");
    expect(safeErrorText(null)).toBe("null");
    expect(safeErrorText(undefined)).toBe("undefined");

    const accessor = {};
    Object.defineProperty(accessor, "message", {
      get: () => {
        throw new Error("message getter");
      },
    });
    expect(safeErrorText(accessor)).toBe(REDACTED_MARKER);

    const proxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor: () => {
          throw new Error("descriptor trap");
        },
      },
    );
    expect(safeErrorText(proxy)).toBe(REDACTED_MARKER);
    expect(safeErrorText(() => "no")).toBe(REDACTED_MARKER);
  });

  it("redacts known secrets and credential patterns in errors", () => {
    const value = "sk-synthetic-error-9d2";
    expect(
      safeErrorText(new Error(`Authorization: Bearer ${value}`), {
        secrets: [secret(value)],
      }),
    ).toBe("Authorization: [REDACTED]");
    expect(
      safeErrorText(new Error(`failed with token=${value}`), { secrets: [secret(value)] }),
    ).toBe("failed with token=[REDACTED]");
  });

  it("describes symbols without descriptions and leaves empty keyed values", () => {
    expect(safeErrorText(Symbol())).toBe("Symbol");
    expect(redactText("note:", "business", [secret("ab")])).toBe("note:");
    expect(redactText("note=abc", "business", [secret("ab")])).toBe("note=abc");
  });
});
