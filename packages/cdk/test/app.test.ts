import { CfnOutput, CfnResource, Stack, type App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { buildApp, type BuildAppOptions } from "../src/app.js";

// A fixed dummy ARN so snapshots stay stable; shape matches a real us-east-1
// ACM cert ARN (the kind you'd validate in Cloudflare and import).
const CERT_ARN =
  "arn:aws:acm:us-east-1:111111111111:certificate/11111111-1111-1111-1111-111111111111";

// One set of pinned inputs for every synth in this file.
const APP_OPTIONS: BuildAppOptions = {
  account: "111111111111",
  siteContentPath: resolve(import.meta.dirname, "fixtures", "site"),
  alertEmail: "alerts@example.invalid",
  certArn: CERT_ARN,
};

const STACK_NAMES = [
  "UkeOOnoUsEast1AlertsStack",
  "UkeOOnoSiteStack",
  "UkeOOnoCdnAlarmsStack",
  "UkeOOnoCiOidcStack",
] as const;

const stackNamed = (app: App, name: (typeof STACK_NAMES)[number]) =>
  Stack.of(app.node.findChild(name));

const stackTemplate = (app: App, name: (typeof STACK_NAMES)[number]) =>
  Template.fromStack(stackNamed(app, name));

describe("app synthesis", () => {
  let app: App;
  let templates: Record<(typeof STACK_NAMES)[number], unknown>;
  let assembly: CloudAssembly;

  beforeAll(() => {
    app = buildApp(APP_OPTIONS);
    templates = Object.fromEntries(
      STACK_NAMES.map((name) => [name, stackTemplate(app, name).toJSON()]),
    ) as typeof templates;
    // The assembly the templates above came from, not a second synth.
    assembly = app.synth();
  });

  // One snapshot file per stack — keeps PR diffs scoped to the stacks that
  // actually changed instead of bundling all four into a single .snap file.
  // The template object is handed to the matcher directly so vitest's snapshot
  // serializer pipeline runs; CDK asset hashes are normalised to a stable
  // placeholder there (see vitest.setup.ts).
  it.each(STACK_NAMES)("%s matches snapshot", async (name) => {
    await expect(templates[name]).toMatchFileSnapshot(`./__snapshots__/${name}.snap`);
  });

  // A CDK or library upgrade that starts warning (a deprecation, an alarm in a
  // region its metric never reaches) fails here, naming the stack, instead of
  // scrolling past in the synth output.
  it.each(STACK_NAMES)("%s synthesizes without warnings or errors", (name) => {
    const messages = assembly
      .getStackByName(name)
      .messages.filter((m) => m.entry.type !== "aws:cdk:info");
    expect(messages).toEqual([]);
  });

  // Functional assertions sit alongside the snapshots for two reasons. (1) A
  // snapshot diff tells you "something changed" but not whether the change is
  // safe — the assertions below pin properties that *must* hold regardless of
  // refactors. (2) They also illustrate the kinds of checks worth writing
  // against composureCDK output beyond the synth snapshot.

  describe("CloudFront distribution", () => {
    it("serves apex + www on the imported us-east-1 certificate", () => {
      stackTemplate(app, "UkeOOnoSiteStack").hasResourceProperties(
        "AWS::CloudFront::Distribution",
        {
          DistributionConfig: Match.objectLike({
            Aliases: ["uke-o-ono.com", "www.uke-o-ono.com"],
            ViewerCertificate: Match.objectLike({ AcmCertificateArn: CERT_ARN }),
          }),
        },
      );
    });

    it("sets Cache-Control on every response with a viewer-response function", () => {
      const template = stackTemplate(app, "UkeOOnoSiteStack");
      template.hasResourceProperties("AWS::CloudFront::Distribution", {
        DistributionConfig: Match.objectLike({
          DefaultCacheBehavior: Match.objectLike({
            FunctionAssociations: Match.arrayWith([
              Match.objectLike({ EventType: "viewer-request" }),
              Match.objectLike({ EventType: "viewer-response" }),
            ]),
          }),
        }),
      });
    });
  });

  describe("budget", () => {
    it("limits monthly spend to 4 USD", () => {
      stackTemplate(app, "UkeOOnoUsEast1AlertsStack").hasResourceProperties(
        "AWS::Budgets::Budget",
        {
          Budget: Match.objectLike({
            BudgetLimit: { Amount: 4, Unit: "USD" },
            BudgetType: "COST",
            TimeUnit: "MONTHLY",
          }),
        },
      );
    });

    it("lets AWS Budgets publish to the alerts topic", () => {
      const template = stackTemplate(app, "UkeOOnoUsEast1AlertsStack");
      for (const Sid of ["AllowBudgetsPublish", "AllowPublishThroughSSLOnly"]) {
        template.hasResourceProperties("AWS::SNS::TopicPolicy", {
          PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Sid })]) },
        });
      }
    });
  });

  describe("health check", () => {
    it("polls the apex from the limited checker regions without paid latency measurement", () => {
      stackTemplate(app, "UkeOOnoSiteStack").hasResourceProperties("AWS::Route53::HealthCheck", {
        HealthCheckConfig: Match.objectLike({
          MeasureLatency: false,
          Regions: ["us-east-1", "us-west-2", "eu-west-1"],
        }),
      });
    });
  });

  describe("CDN alarms", () => {
    // Recommended-alarm coverage from composureCDK — if this drops to zero,
    // someone has flipped `recommendedAlarms(false)` on the cdn builder.
    it("creates multiple CloudWatch alarms in the edge region", () => {
      const template = stackTemplate(app, "UkeOOnoCdnAlarmsStack");
      const alarmCount = Object.keys(template.findResources("AWS::CloudWatch::Alarm")).length;
      expect(alarmCount).toBeGreaterThanOrEqual(5);
    });
  });

  describe("alarm routing", () => {
    // However an alarm is added, it must notify someone: the alerts topic, by
    // whatever reference CDK renders for it in the alarm's own stack.
    it("sends every alarm in every stack to the alerts topic", () => {
      const topics = app.node
        .findAll()
        .filter(
          (c): c is CfnResource =>
            CfnResource.isCfnResource(c) && c.cfnResourceType === "AWS::SNS::Topic",
        );
      expect(topics).toHaveLength(1);

      const alarms = STACK_NAMES.flatMap((name) => {
        const stack = stackNamed(app, name);
        const expected = [stack.resolve(topics[0].ref)];
        const found = Template.fromStack(stack).findResources("AWS::CloudWatch::Alarm") as Record<
          string,
          { Properties: { AlarmActions?: unknown } }
        >;
        return Object.entries(found).map(([id, alarm]) => ({
          alarm: `${name}/${id}`,
          actions: alarm.Properties.AlarmActions,
          expected,
        }));
      });
      expect(alarms.length).toBeGreaterThan(0);
      for (const { alarm, actions, expected } of alarms) {
        expect(actions, alarm).toEqual(expected);
      }
    });
  });

  // These are deployed, and replacing one would fail on its alias or fixed name
  // (the distribution, the functions, the budget), orphan a retained bucket and
  // its data, or drop the topic's confirmed email subscription. A refactor that
  // moves one, by renaming a key or the system id, fails here instead.
  describe("logical IDs", () => {
    const PINNED: {
      stack: (typeof STACK_NAMES)[number];
      type: string;
      ids: string[];
    }[] = [
      {
        stack: "UkeOOnoSiteStack",
        type: "AWS::S3::Bucket",
        ids: [
          "ukeoonocombucket7278B393",
          "ukeoonocombucketAccessLogs28AAD960",
          "ukeoonocomcdnAccessLogsE0B1A89D",
        ],
      },
      {
        stack: "UkeOOnoSiteStack",
        type: "AWS::CloudFront::Distribution",
        ids: ["ukeoonocomcdn77D9C41B"],
      },
      {
        stack: "UkeOOnoSiteStack",
        type: "AWS::CloudFront::Function",
        ids: [
          "ukeoonocomcdnDefaultBehaviorViewerRequestFn1CA51F0E",
          "ukeoonocomcdnDefaultBehaviorViewerResponseFn41F5B764",
        ],
      },
      {
        stack: "UkeOOnoUsEast1AlertsStack",
        type: "AWS::SNS::Topic",
        ids: ["ukeoonocomusEast1Alerts510483E2"],
      },
      {
        stack: "UkeOOnoUsEast1AlertsStack",
        type: "AWS::SNS::Subscription",
        ids: ["ukeoonocomusEast1AlertsEmailSubscription9B53E3A1"],
      },
      {
        stack: "UkeOOnoUsEast1AlertsStack",
        type: "AWS::Budgets::Budget",
        ids: ["ukeoonocombudget"],
      },
    ];

    it.each(PINNED)("$stack keeps its $type logical IDs", ({ stack, type, ids }) => {
      const found = Object.keys(stackTemplate(app, stack).findResources(type));
      expect(found.sort()).toEqual(ids);
    });
  });

  // The four snapshots above are all ASCII today, so nothing else in this file
  // fails if the `templateTextPolicy` call is dropped from `buildApp`. This
  // pins it: synth must reject text CloudFormation would transliterate, which
  // is what keeps `cdk diff` quiet on stacks nobody touched.
  describe("template text policy", () => {
    it("fails synth on a character CloudFormation cannot store", () => {
      const policed = buildApp(APP_OPTIONS);
      const stack = stackNamed(policed, "UkeOOnoSiteStack");
      new CfnOutput(stack, "EmDash", { value: "x", description: "an em-dash — here" });

      expect(() => Template.fromStack(stack)).toThrow(/U\+2014/);
    });
  });

  describe("CI OIDC", () => {
    // Exact matches on purpose: any widening of who may assume a CI role, or of
    // what it may do, must fail here and be argued for in review, not just show
    // up as a snapshot diff.
    const GITHUB = "token.actions.githubusercontent.com";
    const bootstrapRole = (kind: string) =>
      `arn:aws:iam::${APP_OPTIONS.account}:role/cdk-hnb659fds-${kind}-role-*`;
    const lookupRole = bootstrapRole("lookup");

    let roles: Record<string, { Properties: Record<string, unknown> }>;
    let providerRef: { Ref: string };

    beforeAll(() => {
      const template = stackTemplate(app, "UkeOOnoCiOidcStack");
      const providers = Object.keys(template.findResources("Custom::AWSCDKOpenIdConnectProvider"));
      expect(providers).toHaveLength(1);
      providerRef = { Ref: providers[0] };
      roles = template.findResources("AWS::IAM::Role") as typeof roles;
    });

    const roleNamed = (name: string) => {
      const matches = Object.values(roles).filter((r) => r.Properties.RoleName === name);
      expect(matches).toHaveLength(1);
      return matches[0].Properties;
    };

    const trustFor = (subject: string) => ({
      Version: "2012-10-17",
      Statement: [
        {
          Action: "sts:AssumeRoleWithWebIdentity",
          Effect: "Allow",
          Principal: { Federated: providerRef },
          Condition: {
            StringEquals: { [`${GITHUB}:aud`]: "sts.amazonaws.com" },
            StringLike: { [`${GITHUB}:sub`]: [subject] },
          },
        },
      ],
    });

    const assumeOnly = (policyName: string, resource: string | string[]) => [
      {
        PolicyName: policyName,
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [{ Action: "sts:AssumeRole", Effect: "Allow", Resource: resource }],
        },
      },
    ];

    it("lets only main assume the deploy role", () => {
      const role = roleNamed("GitHubActionsDeployRole");
      expect(role.AssumeRolePolicyDocument).toEqual(
        trustFor("repo:laazyj/ukeoono.com:ref:refs/heads/main"),
      );
      expect(role.Policies).toEqual(
        assumeOnly("AssumeCdkBootstrapRoles", [
          bootstrapRole("deploy"),
          bootstrapRole("file-publishing"),
          bootstrapRole("image-publishing"),
          lookupRole,
        ]),
      );
      expect(role.ManagedPolicyArns).toBeUndefined();
    });

    it("gives pull requests only the read-only lookup role", () => {
      const role = roleNamed("GitHubActionsDiffRole");
      expect(role.AssumeRolePolicyDocument).toEqual(
        trustFor("repo:laazyj/ukeoono.com:pull_request"),
      );
      expect(role.Policies).toEqual(assumeOnly("AssumeCdkLookupRole", lookupRole));
      expect(role.ManagedPolicyArns).toBeUndefined();
    });

    it("has no other role that GitHub can assume", () => {
      const federated = Object.values(roles)
        .filter((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes("Federated"))
        .map((r) => r.Properties.RoleName);
      expect(federated.sort()).toEqual(["GitHubActionsDeployRole", "GitHubActionsDiffRole"]);
    });

    // The pipeline's role must not redeploy its own trust policy, so the cdk
    // `deploy` script (what deploy.yml runs) names every stack except this one.
    it("leaves the CI stack out of the pipeline deploy", () => {
      const pkg = JSON.parse(
        readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"),
      ) as { scripts: Record<string, string> };
      const [cmd, verb, ...stacks] = pkg.scripts.deploy.split(/\s+/);
      expect([cmd, verb]).toEqual(["cdk", "deploy"]);
      expect(stacks.sort()).toEqual(
        STACK_NAMES.filter((name) => name !== "UkeOOnoCiOidcStack").sort(),
      );
      // Every stack in the app is accounted for, so a new one can't be left out
      // of the deploy without this test noticing.
      expect(
        app.node.children
          .filter((c) => c instanceof Stack)
          .map((s) => s.node.id)
          .sort(),
      ).toEqual([...STACK_NAMES].sort());
    });
  });
});
