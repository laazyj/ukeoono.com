import { Duration, type Stack } from "aws-cdk-lib";
import type { ICertificate } from "aws-cdk-lib/aws-certificatemanager";
import {
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  PriceClass,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { HealthCheckType } from "aws-cdk-lib/aws-route53";
import { Source } from "aws-cdk-lib/aws-s3-deployment";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";

import { compose, ref } from "@composurecdk/core";
import { createBudgetBuilder } from "@composurecdk/budgets";
import {
  createHealthCheckAlarmBuilder,
  createHealthCheckBuilder,
  type HealthCheckBuilderResult,
} from "@composurecdk/route53";
import {
  createBucketBuilder,
  createBucketDeploymentBuilder,
  type BucketBuilderResult,
} from "@composurecdk/s3";
import {
  createCloudFrontAlarmBuilder,
  createDistributionBuilder,
  type DistributionBuilderResult,
} from "@composurecdk/cloudfront";
import { createTopicBuilder, type TopicBuilderResult } from "@composurecdk/sns";
import { outputs } from "@composurecdk/cloudformation";

import { buildCacheControlFunctionCode, CACHE_CONTROL } from "./cache-control-function.js";
import { buildViewerRequestFunctionCode } from "./viewer-request-function.js";

// 90 days: ample audit runway for a flyer site, well under the 731-day default.
const LOG_BUCKET_LIFECYCLE_RULES = [{ expiration: Duration.days(90) }];

interface SiteStacks {
  /** SNS topic shared by every us-east-1 alarm. No downstream deps to avoid cycles. */
  readonly usEast1AlertsStack: Stack;
  /** S3 bucket, CloudFront distribution, bucket deployment, Route 53 health check. */
  readonly siteStack: Stack;
  /**
   * Alarms whose underlying CloudWatch metrics emit only in `us-east-1`:
   * CloudFront distribution metrics and AWS/Route53 health-check metrics.
   */
  readonly cdnAlarmsStack: Stack;
}

interface SiteOptions {
  /** Apex domain — e.g. `uke-o-ono.com`. `www.{domain}` is computed from it. */
  readonly domain: string;
  /** Directory whose contents are uploaded to the site bucket. */
  readonly siteContentPath: string;
  /** Email address subscribed to the alarm topic. */
  readonly alertEmail: string;
  /**
   * The pre-validated ACM certificate (in `us-east-1`) covering the apex and
   * `www`. DNS is hosted at Cloudflare, so the certificate is validated there
   * by hand, and the app layer imports it by ARN rather than creating it here.
   */
  readonly certificate: ICertificate;
}

/**
 * The site system: bucket, CDN, health check, their alarms and the alert
 * topic, wired with composureCDK's `compose()` builder and placed on its three
 * stacks.
 *
 * DNS lives at Cloudflare (the domain is on Cloudflare Registrar, which pins the
 * nameservers), so this app owns no hosted zone or records. The apex/`www`
 * CNAMEs and the ACM validation record are added in Cloudflare by hand; the
 * certificate is then imported by ARN.
 *
 * The `compose()` pattern in three parts:
 *
 *  1. **Builders block** — first arg. Each key is a builder; `ref<T>("name")`
 *     refers to another builder's result lazily.
 *  2. **Dependency block** — second arg. Drives topological ordering and
 *     attaches cross-stack references when a dependency lives in another stack.
 *  3. **`.withStacks()` + `.afterBuild()`** — routes each builder to a Stack and
 *     adds the stack outputs.
 *
 * Cross-region note: CloudFront/Route53 metrics only emit in `us-east-1`, so
 * every alarm lives in `cdnAlarmsStack` and targets the standalone
 * `usEast1Alerts` topic (no downstream deps) to keep the graph acyclic.
 */
export function createSiteSystem(stacks: SiteStacks, options: SiteOptions) {
  const { usEast1AlertsStack, siteStack, cdnAlarmsStack } = stacks;
  const { domain, siteContentPath, alertEmail, certificate } = options;
  const www = `www.${domain}`;

  const bucket = ref<BucketBuilderResult>("bucket").get("bucket");
  const distribution = ref<DistributionBuilderResult>("cdn").get("distribution");
  const alertsTopic = ref<TopicBuilderResult>("usEast1Alerts").get("topic");

  return compose(
    {
      // No recommended alarms on the topic itself: they fire when it can't
      // deliver, so their email would never arrive.
      usEast1Alerts: createTopicBuilder()
        .displayName(`${domain} us-east-1 alerts`)
        .addSubscription("email", new EmailSubscription(alertEmail))
        .recommendedAlarms(false),

      budget: createBudgetBuilder()
        .budgetName(`${domain}-monthly`)
        .limit({ amount: 4, unit: "USD" })
        .withRecommendedThresholds({ sns: alertsTopic })
        // The budget's own threshold notifications already reach usEast1Alerts;
        // an EstimatedCharges CloudWatch alarm on top would only duplicate them.
        .recommendedAlarms(false),

      // SITE
      bucket: createBucketBuilder()
        .serverAccessLogs({
          prefix: "logs/",
          configure: (sub) => sub.lifecycleRules(LOG_BUCKET_LIFECYCLE_RULES),
        })
        .lifecycleRules([{ noncurrentVersionExpiration: Duration.days(30) }]),
      cdn: createDistributionBuilder()
        .comment(domain)
        .domainNames([domain, www])
        .certificate(certificate)
        .defaultRootObject("index.html")
        .priceClass(PriceClass.PRICE_CLASS_100)
        .accessLogs({
          prefix: "logs/",
          configure: (sub) => sub.lifecycleRules(LOG_BUCKET_LIFECYCLE_RULES),
        })
        .origin(bucket.map((b) => S3BucketOrigin.withOriginAccessControl(b)))
        // CloudFront skips the cache-control function on error responses (an
        // origin 400+ or the custom 404 page), so their Cache-Control comes from
        // this policy. The function overwrites it on every other response.
        .responseHeaders((h) =>
          h
            .comment("Security headers + Cache-Control for error pages")
            .customHeader("Cache-Control", CACHE_CONTROL.revalidate),
        )
        .defaultBehavior({
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          functions: [
            {
              eventType: FunctionEventType.VIEWER_REQUEST,
              functionName: `${siteStack.stackName}-redirect`,
              runtime: FunctionRuntime.JS_2_0,
              code: FunctionCode.fromInline(buildViewerRequestFunctionCode(domain)),
              comment: "www to apex 301 + pretty-URL rewrite + consent cookie",
            },
            {
              eventType: FunctionEventType.VIEWER_RESPONSE,
              functionName: `${siteStack.stackName}-cache-control`,
              runtime: FunctionRuntime.JS_2_0,
              code: FunctionCode.fromInline(buildCacheControlFunctionCode()),
              comment: "Cache-Control and font Content-Type by file type",
            },
          ],
        })
        .errorResponses([
          {
            httpStatus: 403,
            responseHttpStatus: 404,
            responsePagePath: "/404.html",
            ttl: Duration.seconds(60),
          },
          {
            httpStatus: 404,
            responseHttpStatus: 404,
            responsePagePath: "/404.html",
            ttl: Duration.seconds(60),
          },
        ])
        // CloudFront metrics only emit in us-east-1; alarms must live there too.
        .recommendedAlarms(false),
      cdnAlarms: createCloudFrontAlarmBuilder().distribution(ref<DistributionBuilderResult>("cdn")),

      // HEALTHCHECK — pings the public apex (which resolves via Cloudflare).
      healthCheck: createHealthCheckBuilder()
        .type(HealthCheckType.HTTPS)
        // Latency measurement is a paid option and nothing reads its metrics.
        .measureLatency(false)
        .fqdn(domain)
        // Every region by default: ~1.4M requests a month, each running both
        // CloudFront Functions. Three is the fewest Route 53 accepts.
        .regions(["us-east-1", "us-west-2", "eu-west-1"])
        // AWS/Route53 metrics emit only in us-east-1, so these alarms would never
        // fire from siteStack; healthCheckAlarms builds them in cdnAlarmsStack.
        .recommendedAlarms(false),
      healthCheckAlarms: createHealthCheckAlarmBuilder().healthCheck(
        ref<HealthCheckBuilderResult>("healthCheck"),
      ),

      deploy: createBucketDeploymentBuilder()
        .sources([Source.asset(siteContentPath)])
        .destinationBucket(bucket)
        .distribution(distribution)
        .distributionPaths(["/*"])
        .prune(true),
    },
    {
      usEast1Alerts: [],
      budget: ["usEast1Alerts"],
      bucket: [],
      cdn: ["bucket"],
      cdnAlarms: ["cdn"],
      healthCheck: [],
      healthCheckAlarms: ["healthCheck"],
      deploy: ["bucket", "cdn"],
    },
  )
    .withStacks({
      usEast1Alerts: usEast1AlertsStack,
      budget: usEast1AlertsStack,
      bucket: siteStack,
      cdn: siteStack,
      cdnAlarms: cdnAlarmsStack,
      healthCheck: siteStack,
      healthCheckAlarms: cdnAlarmsStack,
      deploy: siteStack,
    })
    .afterBuild(
      outputs({
        DistributionDomainName: {
          value: distribution.map((d) => d.distributionDomainName),
          description: "CloudFront domain. Point the apex and www CNAMEs at this in Cloudflare.",
          scope: "cdn",
        },
        SiteBucketName: {
          value: bucket.map((b) => b.bucketName),
          description: "S3 bucket backing the distribution.",
          scope: "bucket",
        },
        UsEast1AlertsTopicArn: {
          value: alertsTopic.map((t) => t.topicArn),
          description: "Subscribe here to receive alarm notifications.",
          scope: "usEast1Alerts",
        },
      }),
    );
}
