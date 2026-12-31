import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { buildViewerRequestFunctionCode, CONSENT } from "../src/viewer-request-function.js";
import { loadHandler, type Values } from "./_cloudfront.js";

interface CfRequest {
  uri: string;
  headers: Values;
  querystring: Values;
}
interface CfResponse {
  statusCode: number;
  headers: Values;
  cookies?: Record<string, { value: string; attributes: string }>;
}
type Handler = (event: { request: CfRequest }) => CfRequest | CfResponse;

const handler = loadHandler(buildViewerRequestFunctionCode("example.com")) as Handler;

function request(uri: string, { host = "example.com", v = "", headers = {} } = {}) {
  return handler({
    request: {
      uri,
      headers: { host: { value: host }, ...headers },
      querystring: v ? { v: { value: v } } : {},
    },
  });
}

describe("viewer-request function", () => {
  it("redirects www to the apex", () => {
    expect(request("/privacy/", { host: "www.example.com" })).toMatchObject({
      statusCode: 301,
      headers: { location: { value: "https://example.com/privacy/" } },
    });
  });

  it.each([
    ["/", "/index.html"],
    ["/privacy/", "/privacy/index.html"],
    ["/privacy", "/privacy/index.html"],
    ["/favicon.svg", "/favicon.svg"],
  ])("serves %s from %s", (uri, expected) => {
    expect(request(uri)).toMatchObject({ uri: expected });
  });
});

describe("/consent", () => {
  const ours: Values = { [CONSENT.header]: { value: "1" } };

  it.each(["granted", "denied"])("stores %s in an uncached cookie response", (v) => {
    expect(request(CONSENT.path, { v, headers: ours })).toEqual({
      statusCode: 204,
      headers: { "cache-control": { value: "no-store" } },
      cookies: {
        "ukeoono-consent-v1": {
          value: v,
          attributes: "Max-Age=15552000; Path=/; Secure; SameSite=Lax",
        },
      },
    });
  });

  it.each([
    ["an unknown value", { v: "maybe", headers: ours }],
    ["no value", { headers: ours }],
    ["a request without our header", { v: "granted" }],
  ])("refuses %s", (_, options) => {
    const res = request(CONSENT.path, options);
    expect(res).toMatchObject({ statusCode: 400 });
    expect(res).not.toHaveProperty("cookies");
  });

  // The site can't import CONSENT, so a rename here would quietly break the
  // banner: choices would stay in localStorage, where Safari deletes them.
  it("matches the names the site's templates use", () => {
    const partials = resolve(import.meta.dirname, "../../site/_includes/partials");
    const read = (name: string) => readFileSync(resolve(partials, name), "utf8");
    expect(read("analytics.njk")).toContain(`"${CONSENT.cookie}"`);
    const maxAge = /Max-Age=(\d+)/.exec(CONSENT.attributes)?.[1] ?? "missing";
    expect(read("analytics.njk")).toContain(`CONSENT_MAX_AGE_MS = ${maxAge} * 1000`);
    expect(read("consent-banner.njk")).toContain(`"${CONSENT.path}?v="`);
    expect(read("consent-banner.njk")).toContain(`"${CONSENT.header}"`);
  });
});
