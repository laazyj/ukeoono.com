import { App, RemovalPolicies, RemovalPolicy, Stack } from "aws-cdk-lib";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { tagPolicy, templateTextPolicy } from "@composurecdk/cloudformation";
import { alarmActionsPolicy } from "@composurecdk/cloudwatch";
import { ref } from "@composurecdk/core";
import { topicPolicyConflictPolicy, type TopicBuilderResult } from "@composurecdk/sns";

import { createCiOidc } from "./ci-system.js";
import { createSystem } from "./system.js";

/**
 * Edit-points for forking this app to a different domain. Everything domain-
 * specific lives here; the rest of the code reads from the values passed
 * through `createSystem()`.
 *
 * `edgeRegion` is fixed to `us-east-1` because that's where CloudFront and
 * Route 53 health-check metrics emit, so the alarms watching them must live
 * there. `primaryRegion` is otherwise free. (The ACM cert is created by hand
 * in us-east-1 and imported by ARN — see `certArn` — so it needs no stack.)
 */
const CONFIG = {
  domain: "uke-o-ono.com",
  primaryRegion: "eu-west-2",
  edgeRegion: "us-east-1",
} as const;

/**
 * Prefix of every logical ID in the site system's stacks, so changing it
 * replaces nearly every resource. Kept apart from `CONFIG.domain` so a domain
 * change doesn't.
 */
const SYSTEM_ID = "uke-o-ono.com";

export interface BuildAppOptions {
  /** AWS account ID. Required, so every stack has an explicit environment. */
  readonly account: string;
  /** Directory whose contents are uploaded to the site bucket. */
  readonly siteContentPath: string;
  /** Email address subscribed to the alarm topic. */
  readonly alertEmail: string;
  /** ARN of the pre-validated us-east-1 ACM cert (validated in Cloudflare). */
  readonly certArn: string;
}

/**
 * Constructs the App + stacks but does not call `synth()`. Tests import this
 * to snapshot the same wiring CDK actually deploys.
 */
export function buildApp({ account, siteContentPath, alertEmail, certArn }: BuildAppOptions): App {
  const app = new App();

  // Fail synth on template text CloudFormation would transliterate, rather than
  // live with the `cdk diff` noise it causes forever after. The default fields
  // cover the CloudFront Functions' code and comments, and the distribution's
  // comment.
  templateTextPolicy(app);

  // Fail synth on a tag AWS would reject at deploy. The app sets none today.
  tagPolicy(app);

  // Every alarm notifies usEast1Alerts. The alarms all live in us-east-1, where
  // CloudFront and Route 53 health-check metrics emit. An alarm can only notify
  // a topic in its own region, so the policy fails synth on an alarm anywhere
  // else, rather than create one that notifies no one.
  alarmActionsPolicy(app, {
    defaults: {
      alarmActions: ref("usEast1Alerts", (r: TopicBuilderResult) => [new SnsAction(r.topic)]),
    },
  });

  // An SNS topic holds one access policy and each TopicPolicy replaces it
  // outright, so two policy resources on one topic silently race. Fail synth on
  // that, rather than find out when an alert never arrives.
  topicPolicyConflictPolicy(app);

  // Both ends of a cross-region ref must opt in, so every stack sets the flag.
  const stackProps = (region: string) => ({
    env: { account, region },
    crossRegionReferences: true,
  });

  // Dedicated topic stack so it has no downstream deps and every us-east-1
  // stack (cdnAlarms, future) can target the same topic without cycles.
  const usEast1AlertsStack = new Stack(app, "UkeOOnoUsEast1AlertsStack", {
    ...stackProps(CONFIG.edgeRegion),
    description: "Notification topic + budget for us-east-1 alarms (CloudFront, health check).",
  });

  const siteStack = new Stack(app, "UkeOOnoSiteStack", {
    ...stackProps(CONFIG.primaryRegion),
    description: `Static site for ${CONFIG.domain} on CloudFront + S3.`,
  });

  // CloudFront and Route 53 health-check metrics emit only in us-east-1, so
  // their alarms must live there. Reads the distribution id from siteStack.
  const cdnAlarmsStack = new Stack(app, "UkeOOnoCdnAlarmsStack", {
    ...stackProps(CONFIG.edgeRegion),
    description: "CloudWatch alarms for site metrics that AWS only emits in us-east-1.",
  });

  // Standalone, and deployed only from a workstation: it holds CI's own trust
  // policy, so the pipeline leaves it out (see the cdk `deploy` script and its
  // test). No wiring through createSystem.
  const ciOidcStack = new Stack(app, "UkeOOnoCiOidcStack", {
    ...stackProps(CONFIG.primaryRegion),
    description: "GitHub Actions OIDC provider + deploy and diff roles for laazyj/ukeoono.com.",
  });
  const ci = createCiOidc({
    githubOwner: "laazyj",
    githubRepo: "ukeoono.com",
    regions: [CONFIG.primaryRegion, CONFIG.edgeRegion],
  }).build(ciOidcStack, "ci");
  // Retain the account's one GitHub OIDC provider and the two fixed-name roles,
  // so deleting the stack or dropping one from the template can't lock CI out
  // (#127). Not the roles' policies: a role left behind keeps no permissions.
  // The provider is a custom resource, whose applyRemovalPolicy throws.
  RemovalPolicies.of(ci.provider.provider).retain();
  for (const { role } of [ci.deployRole, ci.diffRole])
    role.applyRemovalPolicy(RemovalPolicy.RETAIN);

  createSystem(
    { usEast1AlertsStack, siteStack, cdnAlarmsStack },
    { domain: CONFIG.domain, siteContentPath, alertEmail, certArn },
  ).build(app, SYSTEM_ID);

  return app;
}

// Synth only when invoked as the cdk app entry. Importing from tests doesn't
// trigger synth — keeps the wiring in one file without side-effecting on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const requireEnv = (name: string, hint: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required: ${hint}`);
    return value;
  };
  buildApp({
    // The cdk CLI sets this from the active credentials. Fail here rather than
    // silently synthesise an env-agnostic app nobody intended to deploy.
    account: requireEnv("CDK_DEFAULT_ACCOUNT", "log in to the target account first."),
    siteContentPath: resolve(import.meta.dirname, "..", "..", "site", "dist"),
    alertEmail: requireEnv("ALERT_EMAIL", "e.g. `export ALERT_EMAIL=you@example.com`."),
    certArn: requireEnv("CERT_ARN", "the ARN of the us-east-1 ACM cert (validated in Cloudflare)."),
  }).synth();
}
