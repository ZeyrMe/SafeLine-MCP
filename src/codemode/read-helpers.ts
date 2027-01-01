// pi-codemode freezes each host namespace. Install the nested public facade in
// QuickJS and pass the caller's complete function body separately via its store.
// All source below is fixed, including the guest-only compilation step.
export const READ_BOOTSTRAP = `
const api = ((safeline) => {
  const read = (capability) => (query) => safeline.query({ capability, query });

  async function* pages({ maxPages = 5, pageSize, ...request }) {
    if (pageSize === undefined) {
      const events = (await safeline.capabilities())["events.list"];
      pageSize = events.defaultPageSize ?? 20;
    }
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 50 ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 || "pagination" in request) {
      throw new RangeError("Expected maxPages 1–50 and a positive integer pageSize");
    }
    const seenIds = new Set();
    const anonymousPages = new Set();
    let received = 0;
    let total;
    for (let page = 1; page <= maxPages; page++) {
      const budget = await runtime.budget();
      if (!budget.remainingRequests || !budget.remainingResponseBytes || budget.remainingHostCalls < 1) {
        yield { items: [], complete: false, stopReason: "budget" };
        return;
      }
      let result;
      try {
        result = await safeline.query({ ...request, pagination: { page, pageSize } });
      } catch (error) {
        if (page === 1) throw error;
        yield { items: [], complete: false, stopReason: "page_error", error: error.detail };
        return;
      }
      if (result.kind !== "collection" || result.field !== "nodes" || !result.nested || !Number.isSafeInteger(result.total)) {
        yield { page, items: [], complete: false, stopReason: "unexpected_shape", value: result };
        return;
      }
      const items = result.items;
      let duplicate = false;
      let anonymous = false;
      for (const item of items) {
        const id = item?.id;
        if (typeof id === "string" || Number.isSafeInteger(id)) {
          if (seenIds.has(id)) duplicate = true;
          seenIds.add(id);
        } else anonymous = true;
      }
      if (anonymous) {
        const signature = JSON.stringify(items);
        duplicate ||= anonymousPages.has(signature);
        anonymousPages.add(signature);
      }
      if (duplicate) {
        yield { page, items: [], total: result.total, complete: false, stopReason: "repeated_page" };
        return;
      }
      total ??= result.total;
      received += items.length;
      let stopReason;
      if (result.total !== total || received > total || items.length > pageSize) stopReason = "inconsistent_total";
      else if (received === total) stopReason = "total";
      else if (items.length === 0) stopReason = "empty_page";
      else if (items.length < pageSize) stopReason = "short_page";
      else if (page === maxPages) stopReason = "max_pages";
      else if (budget.remainingHostCalls < 2) stopReason = "budget";
      yield { page, items, total, complete: stopReason === "total", stopReason };
      if (stopReason) return;
    }
  }

  async function paginate(options) {
    const items = [];
    let total;
    let pagesFetched = 0;
    for await (const part of pages(options)) {
      for (const item of part.items) items.push(item);
      if (part.page) pagesFetched++;
      total ??= part.total;
      if (part.stopReason) {
        const { complete, stopReason, error, value } = part;
        return { items, total, pagesFetched, complete, stopReason, error, value };
      }
    }
  }

  const facade = Object.create(safeline, Object.getOwnPropertyDescriptors(safeline));
  return Object.freeze(Object.assign(facade, {
    sites: Object.freeze({ list: read("sites.list"), get: options => safeline.query({...options, capability: "sites.get"}) }),
    events: Object.freeze({ list: read("events.list") }),
    rules: Object.freeze({ list: read("rules.list") }),
    system: Object.freeze({ arch: read("system.arch") }),
    statistics: Object.freeze({ attackBasic: read("statistics.attackBasic"), attackAdvanced: read("statistics.attackAdvanced") }),
    pages, paginate
  }));
})(safelineBridge);
Object.defineProperty(globalThis, "safeline", { value: api, enumerable: true });
const body = load("scriptBody");
store("scriptBody", undefined);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
return new AsyncFunction(body).call(globalThis);
`;
