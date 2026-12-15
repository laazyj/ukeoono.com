import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { URL } from "node:url";

const STYLESHEET = "/assets/styles.css";

export default function (eleventyConfig) {
  eleventyConfig.amendLibrary("md", (md) => {
    md.set({ typographer: true });
    md.enable(["replacements", "smartquotes"]);
  });

  // The stylesheet is built by a template instead (see "version-assets").
  eleventyConfig.addPassthroughCopy(
    { assets: "assets" },
    { filter: ["**", `!${path.basename(STYLESHEET)}`] },
  );
  eleventyConfig.addPassthroughCopy({ static: "/" });

  // Past gigs, one Markdown file each, newest first by their `date`.
  eleventyConfig.addCollection("backCatalogue", (api) =>
    api.getFilteredByGlob("./content/back-catalogue/*.md").reverse(),
  );

  eleventyConfig.addGlobalData("currentYear", () => new Date().getFullYear());
  eleventyConfig.addGlobalData("analytics", () => ({
    measurementId: process.env.GA_MEASUREMENT_ID || null,
  }));
  // <meta name="build-sha">, checked by the post-deploy smoke test. BUILD_SHA
  // overrides GITHUB_SHA (workflows can't set GITHUB_*); see pr.yml's cdk diff.
  eleventyConfig.addGlobalData("build", () => ({
    sha: process.env.BUILD_SHA || process.env.GITHUB_SHA || "dev",
  }));

  // Convert a root-absolute path ("/assets/x.css") into a path relative to the
  // current page. Lets the site render under any URL prefix without a
  // build-time pathPrefix flag.
  eleventyConfig.addFilter("rel", function (target) {
    if (typeof target !== "string" || !target.startsWith("/")) return target;
    const pageUrl =
      (this.page && this.page.url) || (this.ctx && this.ctx.page && this.ctx.page.url) || "/";
    const depth = pageUrl.split("/").filter(Boolean).length;
    const prefix = depth === 0 ? "./" : "../".repeat(depth);
    return prefix + target.replace(/^\//, "");
  });

  // Version every local file a page links to by a hash of its contents
  // (`src="./band/1.jpg"` -> `src="./band/1.jpg?v=36de6bf14a"`). The URL only
  // changes when the file does, so browsers can keep it for a year (the CDN
  // marks ?v= responses immutable) yet never pair a new page with an old copy.
  // Runs on every HTML page, so templates don't need to opt in. /assets/*
  // comes from assets/, everything else from static/ (the passthrough copies
  // above). Pages (.html, pretty URLs) and external links are left alone.
  //
  // The stylesheet's `url()`s are versioned the same way, and its own hash is
  // taken after that rewrite, so a changed font or texture changes the
  // stylesheet's URL too.
  const HTML_REF = /(?<=\b(?:src|href)=")[^"?#:]+\.[a-z0-9]+(?=")/gi;
  const CSS_REF = /(?<=\burl\(["']?)[^"'?#:()]+\.[a-z0-9]+(?=["']?\))/gi;
  const files = new Map();
  eleventyConfig.on("eleventy.before", () => files.clear());
  // The bytes a site path is served with, and their hash; null if no such file.
  const fileAt = (sitePath) => {
    if (!files.has(sitePath)) {
      const dir = sitePath.startsWith("/assets/") ? "" : "static";
      const source = path.join(import.meta.dirname, dir, sitePath);
      let file = null;
      if (existsSync(source)) {
        const body = sitePath.endsWith(".css")
          ? versionRefs(readFileSync(source, "utf8"), CSS_REF, sitePath)
          : readFileSync(source);
        file = { body, hash: createHash("sha256").update(body).digest("hex").slice(0, 10) };
      }
      files.set(sitePath, file);
    }
    return files.get(sitePath);
  };
  // Append ?v=<hash> to every reference `pattern` matches, resolving each one
  // against `fromUrl`, the site URL of the file the reference is in.
  const versionRefs = (text, pattern, fromUrl) => {
    const base = new URL(fromUrl, "https://site.invalid");
    return text.replace(pattern, (ref) => {
      if (ref.endsWith(".html")) return ref;
      const file = fileAt(decodeURIComponent(new URL(ref, base).pathname));
      return file ? `${ref}?v=${file.hash}` : ref;
    });
  };
  eleventyConfig.addTransform("version-assets", function (content) {
    if (!this.page.outputPath?.endsWith(".html")) return content;
    return versionRefs(content, HTML_REF, this.page.url);
  });
  // Serve the rewritten stylesheet in place of the passthrough copy.
  eleventyConfig.addTemplate("assets/styles.11ty.js", {
    data: { permalink: STYLESHEET, eleventyExcludeFromCollections: true },
    render: () => fileAt(STYLESHEET).body,
  });

  // Base64-encode a string. Used to keep the contact email out of the page
  // source as scrapeable plaintext — the email-link partial ships the encoded
  // address and the decoder in base.njk turns it back into a mailto client-side.
  eleventyConfig.addFilter("base64", (s) => Buffer.from(String(s), "utf8").toString("base64"));

  // Drop falsy entries. Used to build the JSON-LD sameAs list from the
  // (optionally empty) social links in site.json.
  eleventyConfig.addFilter("compact", (arr) => (Array.isArray(arr) ? arr.filter(Boolean) : arr));

  // A schema.org Person node for the JSON-LD @graph. site.json `team` is a list
  // of people, each with a `roles` list ("builder" | "maintainer").
  eleventyConfig.addFilter("personNode", (p) => {
    const node = { "@type": "Person", "@id": p.url, name: p.name, url: p.url };
    if (p.sameAs && p.sameAs.length) node.sameAs = p.sameAs;
    return node;
  });

  return {
    dir: {
      input: "content",
      output: "dist",
      includes: "../_includes",
      data: "../_data",
    },
    templateFormats: ["njk", "md", "html", "11ty.js"],
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
  };
}
