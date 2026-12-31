/**
 * Builds the source for a CloudFront Function (viewer-request stage) that
 * canonicalises `www.{domain}` → apex and rewrites pretty URLs to their
 * `index.html` so S3 can serve them.
 *
 * It also answers `/consent?v=granted|denied` itself, storing the cookie
 * banner's choice in a cookie. The page can't do that job: Safari deletes
 * localStorage and script-set cookies after seven days of browser use without
 * interaction with the site, so the banner kept coming back. Cookies the site
 * sets in an HTTP response are exempt. The page reads this one (`analytics.njk`), so it isn't `HttpOnly`.
 *
 * The custom header stops other sites forging a choice: a cross-origin request
 * carrying one needs a CORS preflight, which this site never grants.
 *
 * **Runtime:** requires `cloudfront-js-2.0`.
 *
 * **Deploy boundary:** only the string between the backticks below ships to
 * CloudFront. Everything else in this file (and any module it imports) runs
 * at synth time on the build host.
 */
export const CONSENT = {
  path: "/consent",
  header: "x-ukeoono-consent",
  cookie: "ukeoono-consent-v1",
  // 180 days from the choice, and not extended by later visits.
  attributes: "Max-Age=15552000; Path=/; Secure; SameSite=Lax",
} as const;

export function buildViewerRequestFunctionCode(domain: string): string {
  const wwwHost = JSON.stringify(`www.${domain}`);
  const apexOrigin = JSON.stringify(`https://${domain}`);

  return `
var WWW_HOST = ${wwwHost};
var APEX_ORIGIN = ${apexOrigin};
var CONSENT = ${JSON.stringify(CONSENT)};

function saveConsent(req) {
  var value = req.querystring.v && req.querystring.v.value;
  var res = { statusCode: 400, headers: { "cache-control": { value: "no-store" } } };
  if (req.headers[CONSENT.header] && (value === "granted" || value === "denied")) {
    res.statusCode = 204;
    res.cookies = {};
    res.cookies[CONSENT.cookie] = { value: value, attributes: CONSENT.attributes };
  }
  return res;
}

function handler(event) {
  var req = event.request;
  var host = req.headers.host && req.headers.host.value;
  var uri = req.uri;

  if (host === WWW_HOST) {
    return {
      statusCode: 301,
      statusDescription: "Moved Permanently",
      headers: {
        location: { value: APEX_ORIGIN + uri }
      }
    };
  }

  if (uri === CONSENT.path) return saveConsent(req);

  var lastSlash = uri.lastIndexOf("/");
  var lastDot = uri.lastIndexOf(".");
  var hasExtension = lastDot > lastSlash;

  // Eleventy emits pretty URLs as <path>/index.html. CloudFront's
  // defaultRootObject only rewrites "/" to "/index.html", so map directory-
  // style requests onto their index file before the S3 origin sees them.
  if (uri.endsWith("/")) {
    req.uri = uri + "index.html";
  } else if (!hasExtension) {
    req.uri = uri + "/index.html";
  }

  return req;
}
`.trim();
}
