import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { URL } from "node:url";

import { JSDOM } from "jsdom";
import nunjucks from "nunjucks";

const KEY = "ukeoono-consent-v1";
const partials = path.join(import.meta.dirname, "..", "_includes", "partials");
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(partials));
env.addFilter("rel", (target) => target);
const context = { analytics: { measurementId: "G-TEST" } };
const html =
  env.render("analytics.njk", context) +
  env.render("consent-banner.njk", context) +
  "<button data-consent-reopen></button>";

/** Load a page with this storage. `online: false` makes /consent unreachable. */
async function visit({ cookie, local, online = true } = {}) {
  const requests = [];
  const { window } = new JSDOM(html, {
    url: "https://example.com/",
    runScripts: "dangerously",
    beforeParse(window) {
      if (cookie) window.document.cookie = `${KEY}=${cookie}`;
      if (local) window.localStorage.setItem(KEY, local);
      window.fetch = async (url, init) => {
        requests.push({ url, headers: { ...init.headers } });
        if (!online) throw new TypeError("Failed to fetch");
        window.document.cookie = `${KEY}=${new URL(url, window.location.href).searchParams.get("v")}`;
      };
    },
  });
  await settled();
  const { document } = window;
  return {
    requests,
    click: async (selector) => {
      document.querySelector(selector).click();
      await settled();
    },
    state: () => ({
      banner: !document.getElementById("ukeoono-consent").hidden,
      cookie: document.cookie,
      local: window.localStorage.getItem(KEY),
    }),
    // Google's tag is on the page, and hasn't been switched off.
    analytics: () =>
      document.querySelectorAll("script[src*=googletagmanager]").length === 1 &&
      !window["ga-disable-G-TEST"],
    tags: () => document.querySelectorAll("script[src]").length,
    setCookie: (cookie) => (document.cookie = cookie),
  };
}

test("a first visit shows the banner, with analytics off", async () => {
  const page = await visit();
  assert.deepEqual(page.state(), { banner: true, cookie: "", local: null });
  assert.equal(page.tags(), 0);
  assert.equal(page.requests.length, 0);
});

for (const [button, value] of [
  ["accept", "granted"],
  ["reject", "denied"],
]) {
  test(`${button} is saved to the cookie, not localStorage`, async () => {
    const page = await visit();
    await page.click(`[data-consent=${button}]`);
    assert.deepEqual(page.state(), { banner: false, cookie: `${KEY}=${value}`, local: null });
    assert.equal(page.analytics(), value === "granted");
    assert.deepEqual(page.requests, [
      { url: `/consent?v=${value}`, headers: { "x-ukeoono-consent": "1" } },
    ]);
  });

  test(`a returning visitor's ${value} cookie is honoured without asking`, async () => {
    const page = await visit({ cookie: value });
    assert.equal(page.state().banner, false);
    assert.equal(page.analytics(), value === "granted");
    assert.equal(page.requests.length, 0);
  });

  test(`${value} in localStorage moves to the cookie without asking`, async () => {
    const page = await visit({ local: value });
    assert.deepEqual(page.state(), { banner: false, cookie: `${KEY}=${value}`, local: null });
    assert.equal(page.analytics(), value === "granted");
  });
}

test("a choice that can't be saved is kept in localStorage", async () => {
  const page = await visit({ online: false });
  await page.click("[data-consent=accept]");
  assert.deepEqual(page.state(), { banner: false, cookie: "", local: "granted" });
});

test("an unsaved refusal beats an older acceptance in the cookie", async () => {
  const page = await visit({ cookie: "granted", local: "denied", online: false });
  assert.equal(page.state().banner, false);
  assert.equal(page.analytics(), false);
});

test("changing to reject stops analytics and deletes its cookies", async () => {
  const page = await visit({ cookie: "granted" });
  page.setCookie("_ga=GA1.1.1.1; Domain=example.com; Path=/");
  page.setCookie("_ga_TEST=GS2.1.1; Path=/");
  await page.click("[data-consent-reopen]");
  await page.click("[data-consent=reject]");
  assert.equal(page.analytics(), false);
  assert.equal(page.state().cookie, `${KEY}=denied`);

  await page.click("[data-consent-reopen]");
  await page.click("[data-consent=accept]");
  assert.equal(page.analytics(), true);
});
