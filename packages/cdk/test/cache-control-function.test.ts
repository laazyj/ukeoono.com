import { describe, expect, it } from "vitest";

import { buildCacheControlFunctionCode, CACHE_CONTROL } from "../src/cache-control-function.js";

interface Header {
  value: string;
}
interface CfResponse {
  statusCode: number;
  headers: Partial<Record<string, Header>>;
}
type Handler = (event: {
  request: { uri: string; querystring: Record<string, Header> };
  response: CfResponse;
}) => CfResponse;

// Evaluate the exact source that ships to CloudFront and pull out its handler.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const load = new Function(`${buildCacheControlFunctionCode()}\nreturn handler;`) as () => Handler;
const handler = load();

interface Options {
  v?: string;
  status?: number;
}

function respond(uri: string, { v, status = 200 }: Options = {}) {
  return handler({
    request: { uri, querystring: v ? { v: { value: v } } : {} },
    response: { statusCode: status, headers: {} },
  }).headers;
}

function cacheControl(uri: string, options?: Options) {
  return respond(uri, options)["cache-control"]?.value;
}

function contentType(uri: string, options?: Options) {
  return respond(uri, options)["content-type"]?.value;
}

describe("cache-control function", () => {
  it.each([
    "/",
    "/privacy/",
    "/privacy",
    "/privacy/index.html",
    "/sitemap.xml",
    "/robots.txt",
    "/site.webmanifest",
  ])("revalidates page %s on every visit", (uri) => {
    expect(cacheControl(uri)).toBe(CACHE_CONTROL.revalidate);
  });

  it("keeps content-versioned assets for a year", () => {
    expect(cacheControl("/assets/styles.css", { v: "0df208eb56" })).toBe(CACHE_CONTROL.immutable);
    expect(cacheControl("/band/1.jpg", { v: "36de6bf14a" })).toBe(CACHE_CONTROL.immutable);
  });

  it("keeps unversioned assets for a day", () => {
    expect(cacheControl("/assets/styles.css")).toBe(CACHE_CONTROL.day);
    expect(cacheControl("/favicon.svg")).toBe(CACHE_CONTROL.day);
    expect(cacheControl("/grunge.png")).toBe(CACHE_CONTROL.day);
  });

  it("never lets an error response stick", () => {
    expect(cacheControl("/missing.png", { status: 404 })).toBe(CACHE_CONTROL.revalidate);
    expect(cacheControl("/assets/styles.css", { v: "x", status: 403 })).toBe(
      CACHE_CONTROL.revalidate,
    );
  });

  it("keeps 304 Not Modified responses on the same policy", () => {
    expect(cacheControl("/", { status: 304 })).toBe(CACHE_CONTROL.revalidate);
    expect(cacheControl("/assets/styles.css", { v: "x", status: 304 })).toBe(
      CACHE_CONTROL.immutable,
    );
  });

  it("labels web fonts font/woff2, which the S3 upload can't", () => {
    expect(contentType("/assets/fonts/anton-latin.woff2", { v: "x" })).toBe("font/woff2");
    expect(contentType("/assets/fonts/anton-latin.woff2", { status: 304 })).toBe("font/woff2");
  });

  it("leaves other content types, and error pages, as S3 sent them", () => {
    expect(contentType("/assets/styles.css", { v: "x" })).toBeUndefined();
    expect(contentType("/privacy/")).toBeUndefined();
    expect(contentType("/x.constructor")).toBeUndefined();
    expect(contentType("/missing.woff2", { status: 404 })).toBeUndefined();
  });
});
