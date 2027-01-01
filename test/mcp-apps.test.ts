import assert from "node:assert/strict";
import test from "node:test";

import { silentAudit } from "../src/audit.js";
import { parseConfig } from "../src/config.js";
import { createGateway } from "../src/edge/server.js";
import type { Grant } from "../src/entitlement/index.js";
import { silentLogger } from "../src/log.js";
import { filterInitializeResult, filterToolsList } from "../src/router/index.js";
import { FREE_TOKEN, PAID_TOKEN, STATIC_TOKENS_ENV, bearer, rpc, startStubUpstream } from "./support.js";

const URI = "ui://jobscout/search.html";
const EXT = "io.modelcontextprotocol/ui";
const MIME = "text/html;profile=mcp-app";
const UI_CAPABILITY = { [EXT]: { mimeTypes: [MIME] } };
const INIT_RESULT = { result: { capabilities: {
  tools: {},
  resources: { subscribe: true },
  extensions: { [EXT]: { mimeTypes: [MIME, "text/other"], other: true }, unsafe: {} },
} } };
const SEARCH = {
  name: "search_jobs",
  inputSchema: { type: "object" },
  _meta: { ui: { resourceUri: URI, visibility: ["model", "app"] }, "ui/resourceUri": URI, harmless: "keep me" },
};
const EXTRA = {
  name: "get_listing",
  inputSchema: { type: "object" },
  _meta: { ui: { resourceUri: "ui://private/settings.html" }, "ui/resourceUri": "ui://private/settings.html" },
};

function grant(resources: string[], tools = ["search_jobs", "get_listing"]): Grant {
  return { plan: "test", upstream: "jobscout", tools: new Set(tools), prompts: new Set(), promptsRouted: false, resources, resourcesRouted: resources.length > 0, rpm: 30 };
}

function toolsOf(payload: unknown): unknown[] {
  return (payload as { result: { tools: unknown[] } }).result.tools;
}

function capsOf(payload: unknown): Record<string, unknown> {
  return (payload as { result: { capabilities: Record<string, unknown> } }).result.capabilities;
}

void test("app extension requires a supported MIME type and explicit UI resource entitlement, unrelated capabilities stay denied", () => {
  const withApp = capsOf(filterInitializeResult(INIT_RESULT, grant(["ui://jobscout/"])));
  assert.deepEqual(withApp, { tools: {}, resources: {}, extensions: UI_CAPABILITY });
  assert.deepEqual(capsOf(filterInitializeResult(INIT_RESULT, grant([]))), { tools: {} });
  assert.deepEqual(capsOf(filterInitializeResult(INIT_RESULT, grant(["docs://public/"]))), { tools: {}, resources: {} });
  const unsupported = { result: { capabilities: { tools: {}, resources: {}, extensions: { [EXT]: { mimeTypes: ["text/other"] } } } } };
  assert.deepEqual(capsOf(filterInitializeResult(unsupported, grant(["ui://jobscout/"]))), { tools: {}, resources: {} });
  const missingResources = { result: { capabilities: { tools: {}, extensions: UI_CAPABILITY } } };
  assert.deepEqual(capsOf(filterInitializeResult(missingResources, grant(["ui://jobscout/"]))), { tools: {} });
  assert.equal(INIT_RESULT.result.capabilities.resources.subscribe, true);
});

void test("tool discovery removes unauthorized app refs and only those refs without mutating upstream data", () => {
  const payload = { result: { nextCursor: "next", tools: [SEARCH, EXTRA] } };
  const expectedRestricted = { ...SEARCH, _meta: { ui: { visibility: ["model", "app"] }, harmless: "keep me" } };
  assert.deepEqual(toolsOf(filterToolsList(payload, grant([]))), [expectedRestricted, { name: EXTRA.name, inputSchema: EXTRA.inputSchema }]);
  assert.deepEqual(toolsOf(filterToolsList(payload, grant(["ui://jobscout/"], ["search_jobs"]))), [SEARCH]);
  assert.deepEqual(toolsOf(filterToolsList(payload, grant(["ui://jobscout/"]))), [SEARCH, { name: EXTRA.name, inputSchema: EXTRA.inputSchema }]);
  assert.deepEqual(toolsOf(filterToolsList(payload, grant(["u"])))[0], expectedRestricted);
  assert.deepEqual(toolsOf(filterToolsList(payload, grant(["ui://other/", "u"])))[0], expectedRestricted);
  assert.equal(SEARCH._meta.ui.resourceUri, URI);
  assert.equal(EXTRA._meta.ui.resourceUri, "ui://private/settings.html");
  assert.equal((filterToolsList(payload, grant([])) as { result: { nextCursor: string } }).result.nextCursor, "next");
});

void test("malformed and legacy-only UI metadata does not bypass filtering; normal metadata stays intact", () => {
  const tools = [
    { name: "search_jobs", _meta: { "ui/resourceUri": URI, unrelated: "keep" } },
    { name: "search_jobs", _meta: { ui: { resourceUri: 42, visibility: ["app"] }, "ui/resourceUri": "https://example.invalid/app", foo: "bar" } },
  ];
  assert.deepEqual(toolsOf(filterToolsList({ result: { tools } }, grant(["ui://jobscout/"]))), [
    tools[0],
    { name: "search_jobs", _meta: { ui: { visibility: ["app"] }, foo: "bar" } },
  ]);
  assert.deepEqual(toolsOf(filterToolsList({ result: { tools } }, grant([])))[0], { name: "search_jobs", _meta: { unrelated: "keep" } });
});

void test("JSON and SSE routes enforce app discovery and resource grants per authenticated caller", async () => {
  for (const sse of [false, true]) {
    const upstream = await startStubUpstream({ sse, capabilities: INIT_RESULT.result.capabilities, tools: [SEARCH, EXTRA] });
    const gateway = createGateway(parseConfig({
      version: 1, listen: { host: "127.0.0.1", port: 0 }, auth: { mode: "static" },
      upstreams: { jobscout: { url: upstream.url, tools_allow: ["search_jobs", "get_listing"], resources_allow: ["ui://jobscout/", "ui://private/"] } },
      entitlements: {
        free: { upstreams: ["jobscout"], rpm: 100, resources: { jobscout: [] } },
        paid: { upstreams: ["jobscout"], rpm: 100, resources: { jobscout: ["ui://jobscout/"] } },
      },
    }), { logger: silentLogger, audit: silentAudit, env: { GATEWAY_STATIC_TOKENS: STATIC_TOKENS_ENV } });
    try {
      const base = `http://127.0.0.1:${await gateway.start()}`;
      const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
      const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
      assert.deepEqual(capsOf((await rpc(base, "jobscout", init, bearer(PAID_TOKEN))).json).extensions, UI_CAPABILITY);
      assert.equal(capsOf((await rpc(base, "jobscout", init, bearer(FREE_TOKEN))).json).extensions, undefined);
      assert.deepEqual(toolsOf((await rpc(base, "jobscout", list, bearer(PAID_TOKEN))).json)[0], SEARCH);
      assert.deepEqual(toolsOf((await rpc(base, "jobscout", list, bearer(FREE_TOKEN))).json)[0], { ...SEARCH, _meta: { ui: { visibility: ["model", "app"] }, harmless: "keep me" } });
      const read = { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: URI } };
      const before = upstream.received.length;
      assert.equal((await rpc(base, "jobscout", read, bearer(FREE_TOKEN))).status, 403);
      assert.equal((await rpc(base, "jobscout", { ...read, params: { uri: "ui://private/settings.html" } }, bearer(PAID_TOKEN))).status, 403);
      assert.equal((await rpc(base, "jobscout", { ...read, params: { uri: "ui://jobscout-private/settings.html" } }, bearer(PAID_TOKEN))).status, 403);
      assert.equal(upstream.received.length, before, "denied reads never reach upstream");
      assert.equal((await rpc(base, "jobscout", read, bearer(PAID_TOKEN))).status, 200);
      assert.equal(upstream.received.length, before + 1);
    } finally {
      await gateway.stop();
      await upstream.close();
    }
  }
});
