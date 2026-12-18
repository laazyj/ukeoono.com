import { CfnOutput, Stack, type App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CfnTopic, CfnTopicPolicy } from "aws-cdk-lib/aws-sns";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { bootstrapArgs } from "../src/bootstrap.js";
import { CACHE_CONTROL } from "../src/cache-control-function.js";
import type { Settings } from "../src/config.js";

// A fixed dummy ARN so snapshots stay stable; shape matches a real us-east-1
// ACM cert ARN (the kind you'd validate in Cloudflare and import).
const CERT_ARN =
  "arn:aws:acm:us-east-1:111111111111:certificate/11111111-1111-1111-1111-111111111111";

// One set of pinned inputs for every synth in this file.
const SETTINGS: Settings = {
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

type StackName = (typeof STACK_NAMES)[number];

const stackNamed = (app: App, name: StackName) => Stack.of(app.node.findChild(name));

// An IAM ARN in this account, as CDK renders it.
const iamArn = (resource: string) => ({
  "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:iam::${SETTINGS.account}:${resource}`]],
});

// A bootstrap role's ARN, e.g. `role/cdk-hnb659fds-lookup-role`, in `region`.
const bootstrapArn = (resource: string, region: string) =>
  iamArn(`${resource}-${SETTINGS.account}-${region}`);

describe("app synthesis", () => {
  let app: App;
  // Built once per stack: each `Template.fromStack` re-reads and re-checks the
  // synthesized template.
  let templates: Record<StackName, Template>;
  let assembly: CloudAssembly;

  beforeAll(() => {
    app = buildApp(SETTINGS);
    templates = Object.fromEntries(
      STACK_NAMES.map((name) => [name, Template.fromStack(stackNamed(app, name))]),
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
    await expect(templates[name].toJSON()).toMatchFileSnapshot(`./__snapshots__/${name}.snap`);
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

  interface Resource {
    Properties: Record<string, unknown>;
    DeletionPolicy?: string;
    UpdateReplacePolicy?: string;
  }
  const resourcesIn = (name: StackName, type: string) =>
    Object.entries(templates[name].findResources(type) as Record<string, Resource>);

  // The one resource of `type` in a stack, so a duplicate fails rather than
  // passing unseen.
  const onlyResource = (name: StackName, type: string) => {
    const found = resourcesIn(name, type);
    expect(found, `${name}: ${type}`).toHaveLength(1);
    const [id, { Properties }] = found[0];
    return { id, props: Properties };
  };

  // Every resource of `type` in every stack, so one added to any stack is
  // checked too.
  const everywhere = (type: string) =>
    STACK_NAMES.flatMap((stack) =>
      resourcesIn(stack, type).map(([id, resource]) => ({ stack, id, ...resource })),
    );

  describe("CloudFront distribution", () => {
    const distribution = () => onlyResource("UkeOOnoSiteStack", "AWS::CloudFront::Distribution");

    it("serves apex + www on the imported us-east-1 certificate, over TLS 1.2 or later", () => {
      expect(distribution().props.DistributionConfig).toMatchObject({
        Aliases: ["uke-o-ono.com", "www.uke-o-ono.com"],
        ViewerCertificate: {
          AcmCertificateArn: CERT_ARN,
          MinimumProtocolVersion: "TLSv1.2_2021",
          SslSupportMethod: "sni-only",
        },
      });
    });

    it("sets Cache-Control on every response with a viewer-response function", () => {
      const { DefaultCacheBehavior } = distribution().props.DistributionConfig as {
        DefaultCacheBehavior: {
          FunctionAssociations: { EventType: string; FunctionARN: { "Fn::GetAtt": string[] } }[];
        };
      };
      const names = Object.fromEntries(
        resourcesIn("UkeOOnoSiteStack", "AWS::CloudFront::Function").map(([id, f]) => [
          id,
          f.Properties.Name,
        ]),
      );
      const byEvent = Object.fromEntries(
        DefaultCacheBehavior.FunctionAssociations.map((a) => [
          a.EventType,
          names[a.FunctionARN["Fn::GetAtt"][0]],
        ]),
      );
      expect(byEvent).toEqual({
        "viewer-request": "UkeOOnoSiteStack-redirect",
        "viewer-response": "UkeOOnoSiteStack-cache-control",
      });
    });

    it("revalidates error pages via the response headers policy, keeping the security headers", () => {
      const policy = onlyResource("UkeOOnoSiteStack", "AWS::CloudFront::ResponseHeadersPolicy");
      expect(distribution().props.DistributionConfig).toMatchObject({
        DefaultCacheBehavior: { ResponseHeadersPolicyId: { Ref: policy.id } },
      });
      const config = policy.props.ResponseHeadersPolicyConfig;
      expect(config).toMatchObject({
        CustomHeadersConfig: {
          Items: [{ Header: "Cache-Control", Value: CACHE_CONTROL.revalidate, Override: false }],
        },
      });
      expect(config).toHaveProperty("SecurityHeadersConfig.StrictTransportSecurity");
    });
  });

  describe("S3 buckets", () => {
    // Library defaults, pinned so a change to one fails here and not only in
    // the snapshot.
    it("blocks public access, and keeps every bucket and bucket policy on delete", () => {
      const buckets = everywhere("AWS::S3::Bucket");
      expect(buckets.length).toBeGreaterThan(0);
      for (const { stack, id, DeletionPolicy, UpdateReplacePolicy, Properties } of buckets) {
        expect(
          {
            DeletionPolicy,
            UpdateReplacePolicy,
            PublicAccessBlockConfiguration: Properties.PublicAccessBlockConfiguration,
          },
          `${stack}/${id}`,
        ).toEqual({
          DeletionPolicy: "Retain",
          UpdateReplacePolicy: "Retain",
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true,
          },
        });
      }

      const policies = everywhere("AWS::S3::BucketPolicy");
      expect(policies.length).toBeGreaterThan(0);
      for (const { stack, id, DeletionPolicy } of policies) {
        expect(DeletionPolicy, `${stack}/${id}`).toBe("Retain");
      }
    });
  });

  describe("budget", () => {
    it("limits monthly spend to 4 USD", () => {
      expect(
        onlyResource("UkeOOnoUsEast1AlertsStack", "AWS::Budgets::Budget").props.Budget,
      ).toMatchObject({
        BudgetLimit: { Amount: 4, Unit: "USD" },
        BudgetType: "COST",
        TimeUnit: "MONTHLY",
      });
    });

    it("lets only AWS Budgets publish to the alerts topic, and only over TLS", () => {
      const topic = { Ref: onlyResource("UkeOOnoUsEast1AlertsStack", "AWS::SNS::Topic").id };
      const { props } = onlyResource("UkeOOnoUsEast1AlertsStack", "AWS::SNS::TopicPolicy");
      const { Statement, ...document } = props.PolicyDocument as { Statement: unknown[] };
      expect(props.Topics).toEqual([topic]);
      expect(document).toEqual({ Version: "2012-10-17" });
      // Statement order means nothing to IAM.
      expect(Statement).toHaveLength(2);
      expect(Statement).toEqual(
        expect.arrayContaining([
          {
            Sid: "AllowPublishThroughSSLOnly",
            Action: "sns:Publish",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
            Effect: "Deny",
            Principal: "*",
            Resource: topic,
          },
          {
            Sid: "AllowBudgetsPublish",
            Action: "SNS:Publish",
            Effect: "Allow",
            Principal: { Service: "budgets.amazonaws.com" },
            Resource: topic,
          },
        ]),
      );
    });
  });

  describe("health check", () => {
    it("polls the apex from the limited checker regions without paid latency measurement", () => {
      expect(
        onlyResource("UkeOOnoSiteStack", "AWS::Route53::HealthCheck").props.HealthCheckConfig,
      ).toMatchObject({
        MeasureLatency: false,
        Regions: ["us-east-1", "us-west-2", "eu-west-1"],
      });
    });
  });

  // See buildApp: a deploy can't create a role without it (#186).
  it("caps every role in every stack with the bootstrap permissions boundary", () => {
    const roles = everywhere("AWS::IAM::Role");
    expect(roles.length).toBeGreaterThan(0);
    for (const { stack, id, Properties } of roles) {
      expect(Properties.PermissionsBoundary, `${stack}/${id}`).toEqual(
        iamArn("policy/cdk-hnb659fds-permissions-boundary"),
      );
    }
  });

  describe("alarms", () => {
    const alarms = () => everywhere("AWS::CloudWatch::Alarm");

    // Every alarm in the app, by stack and what it watches (and which
    // CloudFront Function, for a function's alarms). Losing one, gaining one,
    // or a library default moving a threshold fails here. Each row: stack,
    // namespace, metric, function, statistic, comparison, threshold,
    // datapoints/evaluation periods, period, missing data.
    it("watches the CDN and the health check from the edge region", () => {
      const rows = alarms().map(({ stack, Properties }) => {
        const { Dimensions, ...p } = Properties as Record<string, string | number | undefined> & {
          Dimensions: { Name: string; Value: string }[];
        };
        const fn = Dimensions.find((d) => d.Name === "FunctionName")?.Value;
        return [
          stack,
          p.Namespace,
          p.MetricName,
          fn,
          p.Statistic ?? p.ExtendedStatistic,
          p.ComparisonOperator,
          p.Threshold,
          [p.DatapointsToAlarm, p.EvaluationPeriods].join("/"),
          p.Period,
          p.TreatMissingData,
        ]
          .filter((field) => field !== undefined)
          .join(" ");
      });
      expect(rows.sort()).toEqual([
        "UkeOOnoCdnAlarmsStack AWS/CloudFront 5xxErrorRate Average GreaterThanThreshold 5 5/5 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront FunctionExecutionErrors UkeOOnoSiteStack-cache-control Sum GreaterThanThreshold 0 1/1 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront FunctionExecutionErrors UkeOOnoSiteStack-redirect Sum GreaterThanThreshold 0 1/1 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront FunctionThrottles UkeOOnoSiteStack-cache-control Sum GreaterThanThreshold 0 1/1 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront FunctionThrottles UkeOOnoSiteStack-redirect Sum GreaterThanThreshold 0 1/1 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront FunctionValidationErrors UkeOOnoSiteStack-cache-control Sum GreaterThanThreshold 0 1/1 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront FunctionValidationErrors UkeOOnoSiteStack-redirect Sum GreaterThanThreshold 0 1/1 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/CloudFront OriginLatency p90 GreaterThanThreshold 5000 5/5 60 notBreaching",
        "UkeOOnoCdnAlarmsStack AWS/Route53 HealthCheckStatus Minimum LessThanThreshold 1 1/1 60 breaching",
      ]);
    });

    // However an alarm is added, it must notify someone: the alerts topic, by
    // whatever reference CDK renders for it in the alarm's own stack.
    it("sends every alarm in every stack to the alerts topic", () => {
      const topics = app.node.findAll().filter((c) => c instanceof CfnTopic);
      expect(topics).toHaveLength(1);

      const found = alarms();
      expect(found.length).toBeGreaterThan(0);
      for (const { stack, id, Properties } of found) {
        expect(Properties.AlarmActions, `${stack}/${id}`).toEqual([
          stackNamed(app, stack).resolve(topics[0].ref),
        ]);
      }
    });
  });

  // The four snapshots above are all ASCII today, so nothing else in this file
  // fails if the `templateTextPolicy` call is dropped from `buildApp`. This
  // pins it: synth must reject text CloudFormation would transliterate, which
  // is what keeps `cdk diff` quiet on stacks nobody touched.
  describe("template text policy", () => {
    it("fails synth on a character CloudFormation cannot store", () => {
      const policed = buildApp(SETTINGS);
      const stack = stackNamed(policed, "UkeOOnoSiteStack");
      new CfnOutput(stack, "EmDash", { value: "x", description: "an em-dash — here" });

      expect(() => Template.fromStack(stack)).toThrow(/U\+2014/);
    });
  });

  // Like the template text policy, nothing else fails if the
  // `topicPolicyConflictPolicy` call is dropped from `buildApp`.
  describe("topic policy conflict policy", () => {
    it("fails synth on a second policy for the alerts topic", () => {
      const policed = buildApp(SETTINGS);
      const stack = stackNamed(policed, "UkeOOnoUsEast1AlertsStack");
      const topic = stack.node.findAll().find((c) => c instanceof CfnTopic);
      if (!topic) throw new Error("no alerts topic");
      new CfnTopicPolicy(stack, "Rival", {
        topics: [topic.ref],
        policyDocument: { Version: "2012-10-17", Statement: [] },
      });

      expect(() => Template.fromStack(stack)).toThrow(/another topic policy/);
    });
  });

  describe("CI OIDC", () => {
    // Exact matches on purpose: any widening of who may assume a CI role, or of
    // what it may do, must fail here and be argued for in review, not just show
    // up as a snapshot diff.
    const GITHUB = "token.actions.githubusercontent.com";
    const REGIONS = ["eu-west-2", "us-east-1"];
    // One exact ARN per bootstrap role and region.
    const bootstrapRoles = (kinds: string[]) =>
      REGIONS.flatMap((region) =>
        kinds.map((kind) => bootstrapArn(`role/cdk-hnb659fds-${kind}-role`, region)),
      );

    let template: Template;
    let roles: Record<string, { Properties: Record<string, unknown> }>;
    let provider: { id: string; props: Record<string, unknown> };

    beforeAll(() => {
      template = templates.UkeOOnoCiOidcStack;
      roles = template.findResources("AWS::IAM::Role") as typeof roles;
      provider = onlyResource("UkeOOnoCiOidcStack", "AWS::IAM::OIDCProvider");
    });

    it("declares the GitHub OIDC provider natively, with no custom resource", () => {
      template.resourceCountIs("Custom::AWSCDKOpenIdConnectProvider", 0);
      template.resourceCountIs("AWS::Lambda::Function", 0);
      // A changed Url would replace it, and AWS allows only one per issuer.
      const { props } = provider;
      expect(props.Url).toBe(`https://${GITHUB}`);
      expect(props.ClientIdList).toEqual(["sts.amazonaws.com"]);
    });

    // A CI role and the one policy attached to it: its permissions live there,
    // not inline.
    const ciRole = (name: string) => {
      const matches = Object.entries(roles).filter(([, r]) => r.Properties.RoleName === name);
      expect(matches).toHaveLength(1);
      const [id, role] = matches[0];
      const attached = Object.values(
        template.findResources("AWS::IAM::Policy", { Properties: { Roles: [{ Ref: id }] } }),
      ) as { Properties: { PolicyDocument: unknown } }[];
      expect(attached).toHaveLength(1);
      return { role: role.Properties, policy: attached[0].Properties.PolicyDocument };
    };

    // A stack added in another region fails here, rather than at its first CI
    // deploy with AccessDenied.
    it("reaches the bootstrap roles in every region the app deploys to", () => {
      const regions = app.node.children.filter(Stack.isStack).map((s) => s.region);
      expect([...new Set(regions)].sort()).toEqual(REGIONS);
    });

    const trustFor = (suffix: string, claims: Record<string, string> = {}) => ({
      Version: "2012-10-17",
      Statement: [
        {
          Action: "sts:AssumeRoleWithWebIdentity",
          Effect: "Allow",
          Principal: {
            Federated: { Ref: provider.id },
          },
          Condition: {
            StringEquals: Object.fromEntries(
              Object.entries({
                aud: "sts.amazonaws.com",
                repository_id: "1276126636",
                repository_owner_id: "762145",
                ...claims,
              }).map(([k, v]) => [`${GITHUB}:${k}`, v]),
            ),
            StringLike: {
              [`${GITHUB}:sub`]: [
                `repo:laazyj/ukeoono.com:${suffix}`,
                // The immutable form: the ID pins above decide the repo, so a
                // rename can't lock CI out.
                `repo:*@762145/*@1276126636:${suffix}`,
              ],
            },
          },
        },
      ],
    });

    const assumeOnly = (resources: unknown[]) => ({
      Version: "2012-10-17",
      Statement: [{ Action: "sts:AssumeRole", Effect: "Allow", Resource: resources }],
    });

    it("lets only deploy.yml on main, in the production environment, assume the deploy role", () => {
      const { role, policy } = ciRole("GitHubActionsDeployRole");
      expect(role.AssumeRolePolicyDocument).toEqual(
        trustFor("environment:production", {
          job_workflow_ref: "laazyj/ukeoono.com/.github/workflows/deploy.yml@refs/heads/main",
          ref: "refs/heads/main",
        }),
      );
      expect(policy).toEqual(assumeOnly(bootstrapRoles(["deploy", "file-publishing", "lookup"])));
      expect(role.Policies).toBeUndefined();
      expect(role.ManagedPolicyArns).toBeUndefined();
    });

    it("gives pull requests from this repo, by name and ID, only the read-only lookup role", () => {
      const { role, policy } = ciRole("GitHubActionsDiffRole");
      expect(role.AssumeRolePolicyDocument).toEqual(trustFor("pull_request"));
      expect(policy).toEqual(assumeOnly(bootstrapRoles(["lookup"])));
      expect(role.Policies).toBeUndefined();
      expect(role.ManagedPolicyArns).toBeUndefined();
    });

    // CloudFormation acts as the workstation deploying this stack, not CDK's
    // execution role, so an SCP can tell the two apart (#186). The lookup role
    // stays, for CI's template-only diff.
    it("deploys the CI stack with CLI credentials, keeping the lookup role for diffs", () => {
      const ci = assembly.getStackByName("UkeOOnoCiOidcStack");
      expect(ci.assumeRoleArn).toBeUndefined();
      expect(ci.cloudFormationExecutionRoleArn).toBeUndefined();
      expect(ci.lookupRole).toEqual(assembly.getStackByName("UkeOOnoSiteStack").lookupRole);
    });

    it("has no other role that GitHub can assume", () => {
      const federated = Object.values(roles)
        .filter((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes("Federated"))
        .map((r) => r.Properties.RoleName);
      expect(federated.sort()).toEqual(["GitHubActionsDeployRole", "GitHubActionsDiffRole"]);
    });

    // Not the roles' policies: a role left behind keeps no permissions.
    it("retains the OIDC provider and both CI roles, and nothing else", () => {
      interface Policies {
        DeletionPolicy?: string;
        UpdateReplacePolicy?: string;
      }
      const resources = (template.toJSON() as { Resources: Record<string, Policies> }).Resources;
      const policies = ({ DeletionPolicy, UpdateReplacePolicy }: Policies) => ({
        DeletionPolicy,
        UpdateReplacePolicy,
      });
      const retained = Object.entries(resources)
        .filter(([, r]) => r.DeletionPolicy === "Retain" || r.UpdateReplacePolicy === "Retain")
        .map(([id, r]) => [id, policies(r)]);
      const roleId = (name: string) =>
        Object.keys(roles).find((id) => roles[id].Properties.RoleName === name);
      const both = { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" };
      expect(Object.fromEntries(retained)).toEqual({
        [provider.id]: both,
        [roleId("GitHubActionsDeployRole") ?? "deploy role"]: both,
        [roleId("GitHubActionsDiffRole") ?? "diff role"]: both,
      });
    });

    // The deploy role trusts one workflow by path. Renaming it, or deploying
    // from another, would lock deploys out, so fail here instead.
    it("trusts the only workflow that uses the deploy role", () => {
      const { AssumeRolePolicyDocument: trust } = ciRole("GitHubActionsDeployRole").role as {
        AssumeRolePolicyDocument: {
          Statement: { Condition: Record<string, Record<string, string>> }[];
        };
      };
      const condition = trust.Statement[0].Condition.StringEquals;
      const trusted = /^laazyj\/ukeoono\.com\/(.+)@refs\/heads\/main$/.exec(
        condition[`${GITHUB}:job_workflow_ref`],
      )?.[1];
      const root = resolve(import.meta.dirname, "..", "..", "..");
      const workflows = readdirSync(resolve(root, ".github", "workflows")).map(
        (f) => `.github/workflows/${f}`,
      );
      const users = workflows.filter((f) =>
        readFileSync(resolve(root, f), "utf8").includes("secrets.AWS_DEPLOY_ROLE_ARN"),
      );
      expect(users).toEqual([trusted]);
      expect(readFileSync(resolve(root, users[0]), "utf8")).toMatch(
        /^\s+environment: production$/m,
      );
    });

    // The cdk package's npm scripts, which deploy.yml and the README run.
    const { scripts } = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };

    // A bootstrap without the boundary removes it from CDK's execution role,
    // and with it the cap on every role a deploy creates (#186).
    it("bootstraps every region the app deploys to, with the boundary its roles carry", () => {
      expect(scripts.bootstrap).toBe("node dist/bootstrap.js");
      const regions = [
        ...new Set(app.node.children.filter(Stack.isStack).map((s) => s.region)),
      ].sort();
      const { account } = SETTINGS;
      expect(bootstrapArgs(account)).toEqual([
        ...regions.map((region) => `aws://${account}/${region}`),
        "--custom-permissions-boundary",
        "cdk-hnb659fds-permissions-boundary",
        "--app",
        "",
      ]);
    });

    // The pipeline's role must not redeploy its own trust policy, so the cdk
    // `deploy` script (what deploy.yml runs) names every stack except this one.
    it("leaves the CI stack out of the pipeline deploy", () => {
      const [cmd, verb, ...stacks] = scripts.deploy.split(/\s+/);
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
