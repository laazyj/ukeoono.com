# `@uke-o-ono/cdk`

AWS CDK app that owns the CDN, S3 bucket, monitoring, and CI deploy role for
[uke-o-ono.com](https://uke-o-ono.com/).

**DNS lives at Cloudflare, not AWS.** The domain is registered with Cloudflare
Registrar, which pins the domain to Cloudflare's nameservers — so this app owns
no Route 53 hosted zone. The TLS certificate is validated by hand in Cloudflare
and **imported by ARN**, and the apex / `www` records are CNAMEs in Cloudflare
pointing at the CloudFront distribution. See [DNS & certificate](#dns--certificate).

Built with [composureCDK](https://github.com/laazyj/composureCDK): one
composed system in [`src/app.ts`](./src/app.ts) holds two subsystems, the site
([`src/site-system.ts`](./src/site-system.ts)) and CI
([`src/ci-system.ts`](./src/ci-system.ts)), each placed on its own stacks.

## File map

| File                                                                 | Role                                                                                                                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/config.ts`](./src/config.ts)                                   | Configuration: `CONFIG` (domain, regions, GitHub repo) and `readSettings`, the one place that reads the environment and checks the account.                            |
| [`src/app.ts`](./src/app.ts)                                         | Entry point. Builds the `App`, installs the app-wide policies, and composes the site and CI systems.                                                                   |
| [`src/stacks.ts`](./src/stacks.ts)                                   | The four stacks: an environment and a description each, no resources.                                                                                                  |
| [`src/site-system.ts`](./src/site-system.ts)                         | The site system: the `compose(...)` call that wires the bucket, CDN, health check, alarms and alert topic.                                                             |
| [`src/ci-system.ts`](./src/ci-system.ts)                             | The CI system: the account's GitHub OIDC provider and the deploy and diff roles `.github/workflows/` assume.                                                           |
| [`src/viewer-request-function.ts`](./src/viewer-request-function.ts) | The CloudFront viewer-request function source: `www`→apex 301 + pretty-URL → `index.html` rewrite + `/consent` cookie. Only the string in backticks ships to the edge. |
| [`scripts/`](./scripts/)                                             | Post-deploy operational scripts: the live-site smoke test.                                                                                                             |
| [`test/`](./test/)                                                   | Vitest snapshot tests + functional assertions. Snapshots are committed and reviewed in PRs.                                                                            |

## Stack architecture

```
Cross-region edge (auto-wired by `crossRegionReferences: true`):

  SiteStack  (eu-west-2) ── distribution id ─▶ CdnAlarmsStack (us-east-1)

Same-region edge (us-east-1):

  UsEast1AlertsStack ── alarm actions ──▶ CdnAlarmsStack

Standalone (no edges to the application stacks):

  CiOidcStack
```

Three application stacks plus a standalone CI stack:

- **`UkeOOnoSiteStack`** (`eu-west-2`) — S3 bucket, CloudFront distribution
  (TLS via the imported us-east-1 ACM cert), CloudFront Function (`www`→apex
  301 + pretty-URL rewrite + `/consent` cookie), bucket deployment of the Eleventy output, a
  Route 53 health check on the public apex. The cert is referenced with
  `Certificate.fromCertificateArn(...)` — a plain ARN reference, so no resource
  and no cross-region plumbing.
- **`UkeOOnoUsEast1AlertsStack`** (`us-east-1`) — SNS topic shared by every
  us-east-1 alarm (CloudFront, health check) plus the monthly Budget. No
  downstream deps so any us-east-1 stack can target it without creating a cycle.
- **`UkeOOnoCdnAlarmsStack`** (`us-east-1`) — CloudFront and Route 53
  health-check CloudWatch alarms. Both metric streams emit **only** in
  `us-east-1`, so the alarms must live there too (this is the only reason the
  app still spans two regions).
- **`UkeOOnoCiOidcStack`** (`eu-west-2`) — the account's GitHub OIDC
  provider (a native `AWS::IAM::OIDCProvider`, retained) and the CI roles
  (`GitHubActionsDeployRole`, `GitHubActionsDiffRole`) that trust it.
  Standalone; deployed only from a workstation, never by CI, with the
  workstation's own credentials rather than CDK's execution role (#186).

Every stack opts in to `crossRegionReferences: true` for the single
`SiteStack → CdnAlarmsStack` edge; deployment order is inferred from the
references, so no `addDependency` calls are needed.

## DNS & certificate

Because the domain is on Cloudflare Registrar (nameservers locked to
Cloudflare), AWS cannot be authoritative for the zone. So two things are done
**by hand in the Cloudflare dashboard**, and the cert ARN is passed to the app
via the `CERT_ARN` environment variable / GitHub repo variable.

### 1. Request + validate the certificate (one-time)

In **ACM, us-east-1** (CloudFront requires us-east-1), request a public cert for
`uke-o-ono.com` with `www.uke-o-ono.com` as a SAN, DNS validation:

```sh
aws acm request-certificate --region us-east-1 \
  --domain-name uke-o-ono.com \
  --subject-alternative-names www.uke-o-ono.com \
  --validation-method DNS \
  --query CertificateArn --output text
```

Read the two validation `CNAME` records ACM wants:

```sh
aws acm describe-certificate --region us-east-1 --certificate-arn <ARN> \
  --query "Certificate.DomainValidationOptions[].ResourceRecord" --output table
```

Add both as **CNAME** records in Cloudflare (DNS-only / grey cloud). Within a
few minutes the cert flips to `ISSUED`. That `<ARN>` is the value for `CERT_ARN`.

### 2. Point the domain at CloudFront (after the first deploy)

After `SiteStack` deploys, read the distribution domain:

```sh
aws cloudformation describe-stacks --region eu-west-2 --stack-name UkeOOnoSiteStack \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" --output text
```

In Cloudflare add, both **DNS-only / grey cloud**:

| Type  | Name            | Target                   |
| ----- | --------------- | ------------------------ |
| CNAME | `uke-o-ono.com` | `<dxxxx>.cloudfront.net` |
| CNAME | `www`           | `<dxxxx>.cloudfront.net` |

Cloudflare flattens the apex CNAME automatically. Grey-cloud so CloudFront
terminates TLS with the ACM cert and the `www`→apex function runs at the edge.

## Deploying

Pushes to `main` deploy automatically (see [Continuous deployment](#continuous-deployment)).
The manual flow is the fallback for first-time bootstrap or emergencies
(see [If CI can't assume its role](#if-ci-cant-assume-its-role)).

Required env: `ALERT_EMAIL` (subscribed to the alarm topic) and `CERT_ARN`
(the issued us-east-1 cert ARN). Synth fails if either is unset, or if your
credentials are for another account than the cert's. Authenticate to
the account first (`aws sso login`), then:

```sh
export ALERT_EMAIL=alert@jasonduffett.org
export CERT_ARN=arn:aws:acm:us-east-1:<account>:certificate/<id>
npm run site:build   # build site content
npm run cdk:diff     # preview changes
npm run cdk:deploy   # apply (all stacks)
```

After the first deploy, AWS sends an SNS confirmation email for the us-east-1
alerts topic. Click the confirm link — alerts only flow once the subscription
is `Confirmed`.

### First-time setup

1. **Bootstrap** both regions with `npm run cdk:bootstrap`, with your workstation
   credentials (pick a profile with `AWS_PROFILE`). Use it for every
   re-bootstrap too: it applies the permissions boundary every role the app
   creates must carry (#186), and a bare `cdk bootstrap` would remove it. See
   `src/bootstrap.ts`.
2. **Certificate** — do [DNS & certificate step 1](#1-request--validate-the-certificate-one-time)
   and note the ARN.
3. **GitHub OIDC provider.** AWS allows one per issuer per account. If
   `aws iam list-open-id-connect-providers` already lists
   `token.actions.githubusercontent.com`, import it first:
   `ALERT_EMAIL=… CERT_ARN=… npm run cdk:import:stack -- UkeOOnoCiOidcStack`
   (give its ARN when asked). Otherwise step 5 creates it.
4. **`production` environment** in GitHub (Settings → Environments), with
   deployment branches limited to `main`. Do this before step 5: GitHub creates
   an unprotected one the first time a workflow names it. The deploy role also
   checks the workflow and branch, but this keeps GitHub's own gate in place.
5. **CI OIDC stack** — `ALERT_EMAIL=… CERT_ARN=… npm run cdk:deploy:stack -- UkeOOnoCiOidcStack`;
   note the `GitHubActionsDeployRoleArn` and `GitHubActionsDiffRoleArn` outputs.
   CloudFormation acts as you here, not as CDK's execution role, so your
   credentials need CloudFormation and IAM rights (an admin permission set has
   them).
   CI never deploys this stack (it holds CI's own trust policy), so rerun this
   step by hand whenever `src/ci-system.ts` changes. Until you do, each `deploy`
   run on `main` ends with a warning that the stack has undeployed changes.
6. **GitHub config** (see [CI bootstrap](#ci-bootstrap-one-time)).
7. **Deploy** the rest (push to `main`, or `npm run cdk:deploy`).
8. **DNS** — do [DNS & certificate step 2](#2-point-the-domain-at-cloudfront-after-the-first-deploy).

## CDK scripts

Run from the repo root (each runs the cdk + site build first via Nx):

- `npm run cdk:synth` / `npm run cdk:diff` — render / preview all stacks.
- `npm run cdk:deploy` — deploy the three application stacks (not
  `UkeOOnoCiOidcStack`, which is deployed by hand; see First-time setup).
- `npm run cdk:deploy:stack -- <StackName>` — single stack.
- `npm run cdk:import:stack -- <StackName>` — import existing resources into a stack (`cdk import`).
- `npm run site:smoke` — post-deploy smoke (homepage, sitemap, sample, 404, www→apex).

## Continuous deployment

`main` auto-deploys via GitHub Actions, authenticating to AWS via OpenID
Connect (no long-lived keys):

- **`.github/workflows/pr.yml`** — on every PR: lint, format, build, test, plus
  `cdk diff` posted as a comment. The diff builds the site with the base
  commit's SHA in its `build-sha` tag (`BUILD_SHA`), so a PR that doesn't change
  the site shows no change to `UkeOOnoSiteStack` (as long as that base commit is
  what's deployed).
- **`.github/workflows/deploy.yml`** — on push to `main`: a `verify` job, then
  a `deploy` job with a fresh `site:build` (with `GITHUB_SHA` in a
  `<meta name="build-sha">` tag), `cdk deploy` of the application stacks, and
  the smoke test. Only the `deploy` job can mint an OIDC token, and it installs
  with `npm ci --ignore-scripts`, so dependency install scripts never run where
  AWS credentials can be had.

### CI bootstrap (one-time)

Configure GitHub (Settings → Secrets and variables → Actions, except where noted):

- **Environment `production`**, limited to `main`: created in
  [First-time setup](#first-time-setup) step 4, before the CI stack. Holds
  the `AWS_DEPLOY_ROLE_ARN` secret (Settings → Environments → `production`), an
  OIDC stack output. Don't add it as a repository secret too: that would expose
  it outside the `main`-only environment.
- **Repository secrets:** `AWS_DIFF_ROLE_ARN` (the other OIDC stack output) and
  `ALERT_EMAIL`. PR jobs, which run outside the environment, need both.
- **Variables:** `CERT_ARN` (the issued cert ARN — not secret), and optionally
  `GA_MEASUREMENT_ID` (unset = no analytics tag / cookie banner).
- **Branch protection on `main`:** require a PR and the `verify` + `zizmor`
  checks.

There are two roles, one per trust level. Each trusts one subject claim from
this repo, matched by the repo's and owner's IDs as well as by name. Each accepts
both `sub` forms, legacy (`repo:laazyj/ukeoono.com:…`) and immutable
(`repo:*@762145/*@1276126636:…`), so opting in to immutable subjects can't lock
CI out. The immutable entry leaves the names to `*`: the ID pins decide the
repo, so a rename needs no redeploy.

- `GitHubActionsDeployRole` trusts the `environment:production` subject, and
  only from `deploy.yml` run on `main` (the token's `job_workflow_ref` and
  `ref`). So AWS, not just the environment's settings, keeps out other
  workflows and branches, such as `claude.yml` on `main`. It may assume CDK's
  deploy, file-publishing and lookup roles.
- `GitHubActionsDiffRole` trusts the `pull_request` subject and may assume only
  CDK's read-only lookup role. `pr.yml` uses it, with a template-only diff (a
  change-set diff needs the deploy role).

Each role names exact bootstrap role ARNs for this account and the app's
regions. A new region in `CONFIG` reaches the roles only after a manual deploy
of `UkeOOnoCiOidcStack`.

Both `sub` forms and `job_workflow_ref` carry the owner and repo names, so
renaming or transferring the repo needs the roles redeployed: update
`CONFIG.github` (a transfer changes `ownerId` too), deploy `UkeOOnoCiOidcStack`
from a workstation, then rename straight away (CI can't assume either role in
between). Renaming `deploy.yml` locks deploys out the same way.

PR jobs run unreviewed code: the PR's own copy of `pr.yml` (so the author gate
on `cdk-diff` is not a boundary), its build, and its dependencies' install
scripts. So never give the PR subject anything that can write. Other repos mint
tokens under their own subject, and GitHub gives fork PRs no OIDC token.
`test/app.test.ts` pins both policies exactly.

### If CI can't assume its role

The symptom is a `configure-aws-credentials` step failing with
`Not authorized to perform sts:AssumeRoleWithWebIdentity`, in `deploy` or in a
PR's `cdk diff`. CI never deploys `UkeOOnoCiOidcStack`, so recover from a
workstation: `aws sso login`, and export `ALERT_EMAIL` and `CERT_ARN` as in
[Deploying](#deploying).

1. **Diff the CI stack against `main`**, from an up-to-date `main` checkout:
   ```sh
   npm run cdk:diff -- UkeOOnoCiOidcStack --method=template
   ```
   - **It shows changes:** a trust change merged but was never deployed. This
     is the usual cause, and recent `deploy` runs will have warned about it.
     Deploy it ([First-time setup](#first-time-setup) step 5), then go to step 4.
   - **No changes, but a recent change to `src/ci-system.ts` broke it:** go to
     step 3.
   - **No changes, and no recent trust change:** go to step 2.
2. **Check the settings outside this repo.** Compare the stack's outputs with
   the `AWS_DEPLOY_ROLE_ARN` and `AWS_DIFF_ROLE_ARN` secrets
   ([CI bootstrap](#ci-bootstrap-one-time) says where each lives), and check the
   `production` environment ([First-time setup](#first-time-setup) step 4):
   ```sh
   aws cloudformation describe-stacks --region eu-west-2 --stack-name UkeOOnoCiOidcStack \
     --query "Stacks[0].Outputs" --output table
   ```
   Fix whichever is wrong, then go to step 4.
3. **Roll back** to the commit before the one that broke it
   (`git log --oneline -- packages/cdk/src/ci-system.ts`). Use a throwaway
   worktree, so your checkout is untouched, and make sure no CI job is running:
   ```sh
   git worktree add ../ci-rollback <sha>
   cd ../ci-rollback && npm ci
   npm run cdk:deploy:stack -- UkeOOnoCiOidcStack
   cd - && git worktree remove ../ci-rollback
   ```
   Then fix forward in a PR, and deploy the CI stack by hand once it merges.
4. **Re-run the failed job**: `gh run rerun <run-id> --failed`.

## Tests

```sh
npx nx run @uke-o-ono/cdk:test
```

### Template text is ASCII-only

CloudFormation stores template text as ASCII and silently transliterates
anything else (an em-dash, a curly quote) to `?` at deploy time, so the deployed
template stops matching the synthesised one and `cdk diff` reports a change on
every run forever after. composureCDK's `templateTextPolicy`, applied to the
`App` in [`src/app.ts`](./src/app.ts), fails synth instead. If a test dies
naming a `U+XXXX` character, replace it with its ASCII equivalent rather than
regenerating the snapshot. Its default fields include the distribution's and
the CloudFront Functions' comments, and the functions' code.

[`test/app.test.ts`](./test/app.test.ts) synthesises every stack, snapshots the
CloudFormation, and adds functional assertions for invariants that must hold
regardless of refactors (distribution aliases + imported cert ARN, budget limit,
alarm coverage, every alarm notifying the alerts topic, no synth warnings, OIDC
trust policy). Regenerate snapshots after intentional infra
changes with `npx nx run @uke-o-ono/cdk:test -- -u`.

## See also

- [Top-level README](../../README.md) — repo overview.
- [`@uke-o-ono/site`](../site/README.md) — the Eleventy site this CDK app hosts.
- [composureCDK](https://github.com/laazyj/composureCDK) — the framework used here.
