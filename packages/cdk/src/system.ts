import { Duration, type Stack } from "aws-cdk-lib";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import {
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { HealthCheckType } from "aws-cdk-lib/aws-route53";
import { Source } from "aws-cdk-lib/aws-s3-deployment";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";

import { compose, ref } from "@composurecdk/core";
import { createBudgetBuilder } from "@composurecdk/budgets";
import { alarmActionsPolicy } from "@composurecdk/cloudwatch";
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
import { constraints, outputs } from "@composurecdk/cloudformation";

import { buildCacheControlFunctionCode, CACHE_CONTROL } from "./cache-control-function.js";
import { buildRedirectFunctionCode } from "./redirect-function.js";

// 90 days: ample audit runway for a flyer site, well under the 731-day default.
const LOG_BUCKET_LIFECYCLE_RULES = [{ expiration: Duration.days(90) }];

export interface SystemStacks {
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

/**
 * The CloudFront Function's own comment lands at `FunctionConfig.Comment`, a
 * nested path `templateTextPolicy` documents as out of its reach, so the ASCII
 * rule is applied here by hand instead. Without it the one field that actually
 * held a non-ASCII character is the one field nothing guards.
 */
const REDIRECT_FUNCTION_COMMENT = "www to apex 301 + pretty-URL rewrite";
constraints.validate.templateText(REDIRECT_FUNCTION_COMMENT, "redirect function comment");
const CACHE_CONTROL_FUNCTION_COMMENT = "Cache-Control and font Content-Type by file type";
constraints.validate.templateText(CACHE_CONTROL_FUNCTION_COMMENT, "cache-control function comment");

export interface SystemOptions {
  /** Apex domain — e.g. `uke-o-ono.com`. `www.{domain}` is computed from it. */
  readonly domain: string;
  /** Directory whose contents are uploaded to the site bucket. */
  readonly siteContentPath: string;
  /** Email address subscribed to the alarm topic. */
  readonly alertEmail: string;
  /**
   * ARN of a pre-validated ACM certificate (in `us-east-1`) covering the apex
   * and `www`. DNS is hosted at Cloudflare, so the certificate is validated
   * there by hand and imported here by ARN rather than created/validated in
   * Route 53.
   */
  readonly certArn: string;
}

/**
 * Wires the multi-stack system using composureCDK's `compose()` builder.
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
export function createSystem(stacks: SystemStacks, options: SystemOptions) {
  const { usEast1AlertsStack, siteStack, cdnAlarmsStack } = stacks;
  const { domain, siteContentPath, alertEmail, certArn } = options;
  const www = `www.${domain}`;

  const bucket = ref<BucketBuilderResult>("bucket").get("bucket");
  const distribution = ref<DistributionBuilderResult>("cdn").get("distribution");
  const alertsTopic = ref<TopicBuilderResult>("usEast1Alerts").get("topic");
  // Imported, not created: the cert is validated in Cloudflare and referenced by
  // ARN. fromCertificateArn is a plain reference (no resource, no cross-stack
  // ref); CloudFront requires the ARN to be us-east-1, which it must already be.
  const certificate = Certificate.fromCertificateArn(siteStack, "SiteCert", certArn);

  // CloudFront never runs the cache-control function on an error response (an
  // origin 400+ or the custom 404 page), so the 404 page's Cache-Control comes
  // from here. On every other response CloudFront adds these headers before the
  // viewer-response function runs, and the function overwrites Cache-Control.
  // Unlike S3 object metadata, policy headers don't change CloudFront's own
  // caching. The security headers repeat the managed SECURITY_HEADERS policy
  // this replaces: a behavior takes one policy, and a managed one can't be
  // extended.
  const responseHeadersPolicy = new ResponseHeadersPolicy(siteStack, "ResponseHeaders", {
    comment: "Security headers + Cache-Control for error pages",
    securityHeadersBehavior: {
      strictTransportSecurity: { accessControlMaxAge: Duration.days(365), override: false },
      contentTypeOptions: { override: false },
      frameOptions: { frameOption: HeadersFrameOption.SAMEORIGIN, override: false },
      referrerPolicy: {
        referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
        override: false,
      },
      xssProtection: { protection: true, modeBlock: true, override: false },
    },
    customHeadersBehavior: {
      customHeaders: [
        { header: "Cache-Control", value: CACHE_CONTROL.revalidate, override: false },
      ],
    },
  });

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
        .defaultBehavior({
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          responseHeadersPolicy,
          functions: [
            {
              eventType: FunctionEventType.VIEWER_REQUEST,
              functionName: `${siteStack.stackName}-redirect`,
              runtime: FunctionRuntime.JS_2_0,
              code: FunctionCode.fromInline(buildRedirectFunctionCode(domain)),
              comment: REDIRECT_FUNCTION_COMMENT,
            },
            {
              eventType: FunctionEventType.VIEWER_RESPONSE,
              functionName: `${siteStack.stackName}-cache-control`,
              runtime: FunctionRuntime.JS_2_0,
              code: FunctionCode.fromInline(buildCacheControlFunctionCode()),
              comment: CACHE_CONTROL_FUNCTION_COMMENT,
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

/**
 * Sends every alarm to `usEast1Alerts`. All of them live in `cdnAlarmsStack`,
 * because the metrics they watch only emit in us-east-1, and CloudWatch alarms
 * can only target same-region topics. App-level policy rather than an
 * `afterBuild` hook (composureCDK#784 §0/§1e): the call registers an Aspect,
 * so it reaches every alarm in the stack, however late that alarm is created.
 */
export function applyAlarmActions(
  stacks: SystemStacks,
  topics: Record<"usEast1Alerts", TopicBuilderResult>,
): void {
  alarmActionsPolicy(stacks.cdnAlarmsStack, {
    defaults: { alarmActions: [new SnsAction(topics.usEast1Alerts.topic)] },
  });
}
