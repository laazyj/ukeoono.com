import { App } from "aws-cdk-lib";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { fileURLToPath } from "node:url";

import { tagPolicy, templateTextPolicy } from "@composurecdk/cloudformation";
import { alarmActionsPolicy } from "@composurecdk/cloudwatch";
import { at, BUILD_SCOPE, compose, ref } from "@composurecdk/core";
import { permissionsBoundaryPolicy } from "@composurecdk/iam";
import { topicPolicyConflictPolicy, type TopicBuilderResult } from "@composurecdk/sns";

import { createCiSystem } from "./ci-system.js";
import { CONFIG, readSettings, type Settings } from "./config.js";
import { createSiteSystem } from "./site-system.js";
import { createStacks } from "./stacks.js";

/**
 * The id the system builds under, and the prefix of every logical ID in the
 * site system's stacks, so changing it replaces nearly every resource. Kept
 * apart from `CONFIG.domain` so a domain change doesn't.
 */
const SYSTEM_ID = "uke-o-ono.com";

/**
 * Constructs the App + stacks but does not call `synth()`. Tests import this
 * to snapshot the same wiring CDK actually deploys.
 */
export function buildApp({ account, siteContentPath, alertEmail, certArn }: Settings): App {
  const app = new App();

  // Fail synth on template text CloudFormation would transliterate, rather than
  // live with the `cdk diff` noise it causes forever after. The default fields
  // cover the CloudFront Functions' code and comments, and the distribution's
  // comment.
  templateTextPolicy(app);

  // Fail synth on a tag AWS would reject at deploy. The app sets none today.
  tagPolicy(app);

  // Every role carries its region's `cdk bootstrap --example-permissions-boundary`
  // policy: CDK's execution role can't create one without it, so a deploy can't
  // mint an unbounded admin role (#186). A policy, because a stack's
  // `permissionsBoundary` misses CDK's cross-region reference roles.
  permissionsBoundaryPolicy(app, {
    name: "cdk-${Qualifier}-permissions-boundary-${AWS::AccountId}-${AWS::Region}",
  });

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

  const stacks = createStacks(app, account);

  // Imported, not created: the cert is validated in Cloudflare and referenced by
  // ARN. fromCertificateArn is a plain reference (no resource, no cross-stack
  // ref); CloudFront requires the ARN to be us-east-1, which it must already be.
  const certificate = Certificate.fromCertificateArn(stacks.siteStack, "SiteCert", certArn);

  // The site and CI systems share no edges, and each places itself on its own
  // stacks. The site was the whole system before CI joined it, so it is pinned
  // to SYSTEM_ID to keep its construct paths, and so its logical IDs.
  compose(
    {
      site: at(
        SYSTEM_ID,
        createSiteSystem(stacks, {
          domain: CONFIG.domain,
          siteContentPath,
          alertEmail,
          certificate,
        }),
      ),
      ci: createCiSystem({
        github: CONFIG.github,
        regions: [CONFIG.primaryRegion, CONFIG.edgeRegion],
      }),
    },
    { site: [], ci: [] },
  )
    .withStacks({ site: BUILD_SCOPE, ci: stacks.ciStack })
    .build(app, SYSTEM_ID);

  return app;
}

// Synth only when invoked as the cdk app entry. Importing from tests doesn't
// trigger synth — keeps the wiring in one file without side-effecting on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  buildApp(readSettings(process.env)).synth();
}
