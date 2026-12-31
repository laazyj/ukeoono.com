---
layout: layouts/base.njk
title: "Privacy"
permalink: /privacy/
---

<article class="prose">

# Privacy

Short version: we don't track you unless you say so, we don't run ads, and we
don't sell anything.

## Analytics, only if you allow it

uke-o-ono.com uses Google Analytics to see how many people find the gig list.
It's off by default. Nothing loads from Google until you choose **Accept** on the
cookie banner. Choose **Reject** (or press Escape) and no analytics cookies are
set and no analytics data is sent.

If you do accept, Google Analytics sets cookies and collects standard usage
data: the pages you visit, rough (city-level) location, and basic device and
browser information, with your IP address anonymised. Its cookies (their names
start with `_ga`) can last up to two years.

The legal basis is your consent, under UK GDPR and PECR.

## Changing your mind

You can change your choice whenever you like, or clear this site's cookies in
your browser. Switch to **Reject** and analytics stops there and then, and its
cookies are deleted.

{% if analytics.measurementId %}

<p><button type="button" class="btn btn--ghost" data-consent-reopen>Reopen the cookie banner</button></p>
{% endif %}

## The technical bits

- Your choice, yes or no, is remembered for six months in a cookie called
  `ukeoono-consent-v1`. It holds your answer and nothing else, so it can't track
  you. After that, we ask again. If the cookie can't be saved, your browser's
  local storage keeps your answer instead, until it can or the six months are up.
- The site is served through Amazon CloudFront and S3, which keep standard
  access logs (including IP addresses) for security and reliability.
- There is no advertising, no profiling, and no third-party tracking beyond the
  analytics described above.

## Contact

Questions, or a takedown request? {% include "partials/email-link.njk" %}

</article>
