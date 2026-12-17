import {
  CliCredentialsStackSynthesizer,
  DefaultStackSynthesizer,
  PermissionsBoundary,
  Stack,
  type App,
  type ISynthesisSession,
  type SynthesizeStackArtifactOptions,
} from "aws-cdk-lib";

import { CONFIG } from "./config.js";

/**
 * The deployment units. Each stack carries an environment and a description,
 * and nothing else: the systems place their components on them.
 */
export function createStacks(app: App, account: string) {
  // Every role carries its region's `cdk bootstrap --example-permissions-boundary`
  // policy: CDK's execution role can't create one without it, so a deploy can't
  // mint an unbounded admin role (#186).
  const permissionsBoundary = PermissionsBoundary.fromName(
    "cdk-${Qualifier}-permissions-boundary-${AWS::AccountId}-${AWS::Region}",
  );
  // Both ends of a cross-region ref must opt in, so every stack sets the flag.
  const stackProps = (region: string) => ({
    env: { account, region },
    crossRegionReferences: true,
    permissionsBoundary,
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

  // Deployed only from a workstation: it holds CI's own trust policy, so the
  // pipeline leaves it out (see the cdk `deploy` script and its test). With CLI
  // credentials, CloudFormation acts as the workstation principal rather than
  // CDK's execution role, the pipeline's principal, so an SCP can deny the
  // pipeline any change to CI's identity and still let this deploy through
  // (#186). The stack has no assets to publish.
  const ciStack = new Stack(app, "UkeOOnoCiOidcStack", {
    ...stackProps(CONFIG.primaryRegion),
    synthesizer: new CliCredentialsWithLookupSynthesizer(),
    description: `GitHub Actions deploy and diff roles for ${CONFIG.github.owner}/${CONFIG.github.repo}.`,
  });

  return { usEast1AlertsStack, siteStack, cdnAlarmsStack, ciStack };
}

/**
 * Deploys with the caller's credentials, but still names CDK's read-only lookup
 * role in the manifest, as `DefaultStackSynthesizer` does. A template-only `cdk
 * diff` reads the deployed template through that role, so CI's diff and drift
 * checks keep working without the CI roles reaching anything new.
 */
class CliCredentialsWithLookupSynthesizer extends CliCredentialsStackSynthesizer {
  protected override emitArtifact(
    session: ISynthesisSession,
    options: SynthesizeStackArtifactOptions = {},
  ) {
    const { account, region } = this.boundStack;
    const qualifier = DefaultStackSynthesizer.DEFAULT_QUALIFIER;
    super.emitArtifact(session, {
      ...options,
      lookupRole: {
        arn: DefaultStackSynthesizer.DEFAULT_LOOKUP_ROLE_ARN.replace("${Qualifier}", qualifier)
          .replaceAll("${AWS::AccountId}", account)
          .replace("${AWS::Region}", region),
        // DefaultStackSynthesizer's own minimum for the lookup role.
        requiresBootstrapStackVersion: 8,
        bootstrapStackVersionSsmParameter: `/cdk-bootstrap/${qualifier}/version`,
      },
    });
  }
}
