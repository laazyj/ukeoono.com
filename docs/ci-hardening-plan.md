# CI hardening: delivery plan

Covers the follow-ups from the #155 step 8 research: #185, #186, #187 and #188, including every comment on them. Facts below were checked on 2026-12-17 against `origin/main` (`86a66be`), the GitHub API, `@composurecdk/*@0.18.1` and `~/workspaces/aws-management-cdk` (`f8473b4`).

Work in **this repo** is planned to the level of a PR. Work in the **AWS management account** (sections M0 to M4) is written as specs for a separate agent working in `aws-management-cdk`. Each spec says what it needs from this repo first and what this repo needs from it.

## New facts from this review

These change or sharpen what the issues say.

| Finding                                                                                                                                                                                                                                                     | Effect                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `production` environment has `can_admins_bypass: true`.                                                                                                                                                                                                 | #187's "no admin bypass" item is **open**, not just unchecked. An admin can deploy from any ref.                                                                                                          |
| `production`'s branch policy is `protected_branches: true`, not a custom policy naming `main`. Only `main` is protected today (ruleset `main`, `~DEFAULT_BRANCH`).                                                                                          | Any branch that gains protection later can deploy as `GitHubActionsDeployRole`. Strengthens #185's `ref` and `job_workflow_ref` pins.                                                                     |
| Repo ID `1276126636`, owner ID `762145` confirmed with the API. Repo is public.                                                                                                                                                                             | Values in #185 are right.                                                                                                                                                                                 |
| The SCP quota is now **10 per target and 10,240 characters** (raised May 2026; `SERVICE_CONTROL_POLICY_QUOTAS`).                                                                                                                                            | #186's open question quotes 5 and 5,120. Slot pressure is low: this plan uses 3 of 10.                                                                                                                    |
| `@composurecdk/organizations@0.18.1` has `createServiceControlPolicyBuilder()` with `exceptPrincipals()`, `attachTo([target.*])`, `detached()`, `guardrails.*` and a synth-time size check. Statements are `@composurecdk/iam` `createStatementBuilder()`s. | M1 and M2 need no hand-written `CfnPolicy`.                                                                                                                                                               |
| No RCP builder: laazyj/composureCDK#681 is open with no comments. No CloudTrail package. `@composurecdk/events` exists at 0.18.1.                                                                                                                           | M4 is parked on #681. M3's trail is a plain CDK L2. The alert rule can be composed.                                                                                                                       |
| `aws-management-cdk` is on `@composurecdk/*@^0.3.0`, uses a hand-rolled `createScpPolicyBuilder`, and defines six SCPs with **no `TargetIds`**. Its `RestrictRegions` allows only `eu-west-2`, and its stack description says "agent sandbox account".      | Upgrade first (M0). Its `RestrictRegions` must never reach the ukeoono account: the alert topic, alarms and budget deploy to `us-east-1`. Whether these SCPs are deployed or attached by hand is unknown. |
| `iam@0.18.1` `githubActions.principal()` takes `conditions` (bare claim keys are qualified with the issuer host). `Subject.*` builds only the legacy `repo:owner/repo:…` form, and `SubjectFactory` is `(ownerRepo) => string`.                             | #185 needs one small hand-written `SubjectFactory` for the immutable form, as the issue says.                                                                                                             |
| The local branch `claude/issue-129-env-trust` is already merged (#184).                                                                                                                                                                                     | Start each PR from `origin/main`.                                                                                                                                                                         |

## Order of delivery

Quick wins first. After that the order follows the dependencies the issues and comments set out.

| #   | Item                                                                           | Issue              | Where                          | Needs                              | Size      | Live AWS change                  |
| --- | ------------------------------------------------------------------------------ | ------------------ | ------------------------------ | ---------------------------------- | --------- | -------------------------------- |
| Q1  | Turn off admin bypass; limit `production` to `main`                            | #187               | GitHub settings                | none                               | XS        | none                             |
| Q2  | Shrink the job that can mint an OIDC token                                     | #187               | `deploy.yml`                   | none                               | S         | none                             |
| Q3  | Warn on an undeployed CI-stack change                                          | #188               | `deploy.yml`                   | none                               | S         | none                             |
| Q4  | Break-glass runbook (first version)                                            | #187               | README                         | none                               | XS        | none                             |
| P1a | Pin the **diff** role to IDs and both `sub` forms                              | #185               | `ci-system.ts`                 | Q1                                 | S         | hand deploy of the CI stack      |
| P1b | Pin the **deploy** role to IDs, both `sub` forms, `job_workflow_ref` and `ref` | #185               | `ci-system.ts`                 | P1a, Q2                            | S         | hand deploy of the CI stack      |
| P2  | `CliCredentialsStackSynthesizer` for the CI stack, plus `GetTemplate` grants   | #186 §2, #188      | `stacks.ts`, `ci-system.ts`    | Q3                                 | S         | hand deploy of the CI stack      |
| M0  | Modernise `aws-management-cdk`                                                 | (enables M1 to M4) | management                     | none (run in parallel with Q to P) | M         | in-place update of existing SCPs |
| M1  | `CiIdentityGuard` SCP on the ukeoono account                                   | #186 §1, §3        | management                     | **P2**, M0                         | S         | SCP attach                       |
| P3  | Permissions boundary: re-bootstrap and app context                             | #186 comment 1     | workstation, `cdk.json`, tests | P2                                 | M         | re-bootstrap both regions        |
| Q4b | Runbook: add the SCP and boundary steps                                        | #187               | README                         | M1, P3                             | XS        | none                             |
| M2  | Account baseline SCP (regions, security services, leave org, IAM users)        | #187               | management                     | M0                                 | S         | SCP attach                       |
| M3  | CloudTrail check and org trail, then IAM-change alerts                         | #187               | management, then this repo     | M0                                 | M         | org trail; EventBridge rule      |
| M4  | RCP investigation                                                              | #187               | management                     | laazyj/composureCDK#681            | S (spike) | none until decided               |

**Why P2 must land before M1.** With the default synthesizer, a workstation deploy of `UkeOOnoCiOidcStack` still runs as `cdk-hnb659fds-cfn-exec-role`, the same principal as the pipeline. Once M1 is attached it would deny the deploy, and the CI identity could no longer be changed by anyone. Only detaching the SCP would get it back.

**Why P1 comes before P2 and M1.** Changing the trust while the roles are unprotected keeps rollback simple: redeploy the CI stack from the previous commit. Both P1 changes also need hand deploys, so doing them before P2 avoids testing the new synthesizer path and a trust change at the same time.

---

## Phase Q: quick wins (no AWS change)

### Q1. `production` environment settings (#187)

An owner setting. It can't be done from a PR.

1. Settings › Environments › `production`: untick **Allow administrators to bypass configured protection rules**.
2. Deployment branches: change **Protected branches only** to **Selected branches and tags**, with one rule: branch `main`.

Or with the API, run by the owner:

```bash
gh api -X PUT repos/laazyj/ukeoono.com/environments/production -F can_admins_bypass=false -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
```

```bash
gh api -X POST repos/laazyj/ukeoono.com/environments/production/deployment-branch-policies -f name=main -f type=branch
```

**Done when** `gh api repos/laazyj/ukeoono.com/environments/production` shows `can_admins_bypass: false` and `custom_branch_policies: true`, and a `workflow_dispatch` of `deploy` on `main` still runs.

### Q2. Shrink the credentialed job (#187)

`deploy.yml` grants `id-token: write` at the workflow level, and `npm ci` (with dependency install scripts) and `verify` run in the job that assumes the deploy role.

Change:

- Workflow-level `permissions: contents: read` only.
- New job `verify`: checkout, setup-node, `npm ci`, `npm run verify`. No `id-token`, no environment, no secrets.
- Job `deploy`: `needs: verify`, `environment: production`, job-level `permissions: { contents: read, id-token: write }`. Install with **`npm ci --ignore-scripts`**. Install scripts are how the August 2025 nx compromise ran, so this is the part that actually narrows exposure.
- Keep `concurrency` at the workflow level.

Check before merging: `nx run @uke-o-ono/cdk:deploy` builds the site and the CDK app. Confirm both build with `--ignore-scripts` (native optional deps such as esbuild or `@nx/nx-*` binaries). Run the deploy job's steps locally after `rm -rf node_modules && npm ci --ignore-scripts`, up to `cdk synth`. If something needs its install script, run only that package's script by name (`npm rebuild <pkg>`), not all of them.

Say in the PR what this doesn't fix: the CDK CLI, nx and the build still run with credentials. A later option, not planned: synth in the uncredentialed job with the account from a repo variable (#155 F2) and `cdk deploy --app cdk.out` in the credentialed job.

`job_workflow_ref` stays `…/deploy.yml@refs/heads/main`, so this doesn't affect P1b.

### Q3. Warn on an undeployed CI-stack change (#188)

Add a last step to the `deploy` job (the one holding the deploy role's credentials; the diff role trusts only `pull_request`):

```yaml
- name: check the hand-deployed CI stack
  if: success()
  continue-on-error: true
  env:
    CDK_DEFAULT_ACCOUNT: ${{ steps.aws.outputs.aws-account-id }}
    CDK_DEFAULT_REGION: ${{ env.AWS_REGION }}
  run: <script below>
```

- Run `npx cdk diff UkeOOnoCiOidcStack --method=template --app cdk.out` from `packages/cdk`, reusing the assembly the deploy just synthesised. The CLI in `node_modules` supports `--method=template`.
- `cdk diff` exits 0 when it finds differences unless given `--fail`, and with `--fail` it can't tell "differences" from "error" by exit code. Capture the output and look for `Number of stacks with differences: 0`. On anything else, write `::warning title=UkeOOnoCiOidcStack::…` and a short `$GITHUB_STEP_SUMMARY` note pointing to the README's manual deploy step. Word it "has undeployed changes, or the check failed", and include the tail of the output.
- Never fail the job.

**Done when** a run with no pending change shows nothing, and a run after merging a CI-stack change (P1a will be one) shows the warning until the hand deploy.

**P2 knock-on:** once the CI stack uses `CliCredentialsStackSynthesizer`, the manifest names no lookup role. The diff then runs with the deploy role's own credentials, so P2 must grant the deploy role `cloudformation:GetTemplate` and `DescribeStacks` on that one stack.

### Q4. Break-glass runbook, first version (#187)

A short `packages/cdk/README.md` section, "If CI can't assume its role":

1. Symptom: `configure-aws-credentials` fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity`.
2. Find the last commit where CI worked, and `git switch --detach <sha>`.
3. `aws sso login`, then `npm run cdk:deploy:stack -- UkeOOnoCiOidcStack`.
4. Re-run the failed workflow.

Test it once during P1a's rollout, which naturally redeploys the CI stack. Q4b adds the SCP and boundary steps after M1 and P3.

---

## Phase P: trust and synthesizer changes in this repo

### P1. Pin CI trust to IDs and the deploy workflow (#185, plus its rollout comment)

**Verify the claims first** with a throwaway workflow on a branch (deleted after) that requests a token with audience `sts.amazonaws.com` and prints only the decoded payload's `sub`, `repository_id`, `repository_owner_id`, `job_workflow_ref`, `ref` and `environment`, never the token. Run it twice: as a `pull_request` job, and as a `production` job on `main` via `workflow_dispatch`. The second needs Q1 in place and is a real `production` deployment record. [actions-oidc-debugger](https://github.com/github/actions-oidc-debugger) does the same. Record the values in the PR.

**Code** (`packages/cdk/src/ci-system.ts`). Sketch:

```ts
const IDS = { owner: "762145", repo: "1276126636" }; // from the GitHub API; put in CONFIG.github

// Gap (composureCDK): Subject.* builds only the legacy `repo:<owner>/<repo>:…`
// form. Repos renamed, transferred or opted in after 15 July 2026 emit
// `repo:<owner>@<ownerId>/<repo>@<repoId>:…`. Accepting both is safe because the
// ID conditions below must also match.
const immutable =
  (suffix: string): githubActions.SubjectFactory =>
  () =>
    `repo:${owner}@${IDS.owner}/${repo}@${IDS.repo}:${suffix}`;

const idConditions = {
  StringEquals: { repository_id: IDS.repo, repository_owner_id: IDS.owner },
};
```

- `trusting()` takes a list of subjects and optional extra conditions, and passes `conditions` to `githubActions.principal()`.
- **P1a (diff role only):** subjects `[Subject.pullRequest(), immutable("pull_request")]`, conditions `idConditions`. Optional and low value: `StringLike job_workflow_ref = laazyj/ukeoono.com/.github/workflows/pr.yml@refs/pull/*/merge`. Leave it out unless the debugger confirms the value.
- **P1b (deploy role):** subjects `[Subject.environment("production"), immutable("environment:production")]`, conditions `StringEquals` on `repository_id`, `repository_owner_id`, `job_workflow_ref = laazyj/ukeoono.com/.github/workflows/deploy.yml@refs/heads/main` and `ref = refs/heads/main`.
- Tests: extend `trustFor()` in `packages/cdk/test/app.test.ts` to take the expected `StringEquals` and `sub` list, and assert exact documents for both roles. Update the snapshot.
- README CI bootstrap: a repo or owner rename needs a CI-stack redeploy **before** the rename, because `CONFIG.github` and `job_workflow_ref` are names.
- Gap-ledger comment at the `immutable` factory (composureCDK#784 §5).

**Rollout**, split as the #185 comment asks, because `StringEquals` on a claim key fails closed:

1. **P1a PR.** Check the PR's `cdk diff` shows only `GitHubActionsDiffRole`'s trust changing. Merge, then `npm run cdk:deploy:stack -- UkeOOnoCiOidcStack` from a workstation with no CI job running. Push a trivial PR: its `cdk diff` job must assume the role. If it can't, follow Q4. This proves IAM evaluates the ID keys for this provider. Q3's warning should appear on the merge's deploy run and clear after the hand deploy.
2. **P1b PR**, after P1a is proven. Same checks, then the hand deploy, then `deploy` with `workflow_dispatch` on `main`. If it can't assume the role, follow Q4.

**Upstream (needs your OK to file):** a composureCDK feature request for `githubActions.principal({ ownerId, repoId })` that emits both `sub` forms and the ID conditions. Remove the gap-ledger comment when it is adopted.

### P2. Deploy the CI stack with workstation credentials (#186 §2, #188 knock-on)

- `packages/cdk/src/stacks.ts`: `synthesizer: new CliCredentialsStackSynthesizer()` on `UkeOOnoCiOidcStack` only. CloudFormation then acts as the caller (the workstation's SSO role), not the exec role, which is what lets M1 exempt it. The stack has no assets, so nothing else is needed.
- No lookup role in that stack's manifest any more, so:
  - **diff role:** add `cloudformation:GetTemplate` and `cloudformation:DescribeStacks` on `arn:aws:cloudformation:eu-west-2:<account>:stack/UkeOOnoCiOidcStack/*`, for the PR `cdk diff`;
  - **deploy role:** the same, for Q3's warning.

  Build the statement once with `createStatementBuilder()` and `.grant()` it on both roles. Use `Stack.of(...).formatArn` or `${AWS::AccountId}`, not a literal account.

- Tests: assert the CI stack's synthesizer (no `BootstrapVersion` rule or parameter in its template, no `lookupRole` in its manifest artifact), and the exact new statement on both roles. Update the existing assertion that the diff role reaches only the lookup role, and its comment, to say "plus read-only template access to the CI stack".
- Rollout: hand deploy from the workstation (it now acts as the SSO role, so check that role has CloudFormation and IAM rights, which an admin permission set does). Then push a trivial PR that touches the CI stack to see its diff, and watch the next `deploy` run's Q3 step.

### P3. Cap new roles with the permissions boundary (#186 comment 1)

After P2. It can land before or after M1, since `cdk bootstrap` runs as the workstation principal, which M1 exempts.

1. **Re-bootstrap** both regions from the workstation:
   ```bash
   npx cdk bootstrap aws://<account>/eu-west-2 aws://<account>/us-east-1 --example-permissions-boundary
   ```
   Check the result: `cdk-hnb659fds-cfn-exec-role-*` has the boundary `cdk-hnb659fds-permissions-boundary-<account>-<region>`.
2. **App context** in `packages/cdk/cdk.json`:
   ```json
   "@aws-cdk/core:permissionsBoundary": {
     "name": "cdk-${Qualifier}-permissions-boundary-${AWS::AccountId}-${AWS::Region}"
   }
   ```
   The test app must see the same context: set it in `buildApp`'s `new App({ context })`, or read `cdk.json` in the test, so the snapshot and the real synth agree.
3. **Test:** every `AWS::IAM::Role` in every stack has a `PermissionsBoundary`. The context will also reach the two CI roles. That is harmless: they only assume bootstrap roles, and the stack is hand-deployed. Assert it everywhere rather than carve out the CI stack, unless synth shows a reason not to. CDK's own custom-resource provider roles (bucket deployment, cross-region exports) are the ones to watch.
4. Rollout: PR diff (expect `PermissionsBoundary` added in place on the site stacks' roles), merge, pipeline deploy, then hand deploy the CI stack. A pipeline deploy that fails with `iam:CreateRole … permissions boundary` means a role escaped the context: fix the app, never the boundary.

---

## Phase M: AWS management account (specs for the separate agent)

**Shared rules for the management agent**

- Repo: `~/workspaces/aws-management-cdk` (`laazyj/aws-management-cdk`). Branch per item, Conventional Commits, open a PR, never merge.
- Double quotes everywhere. Add Prettier with `"singleQuote": false` and convert the existing single-quoted files in M0. ESLint as in `ukeoono.com`.
- Read `@composurecdk/core`'s `docs/agent-rules.md` and `@composurecdk/organizations`' README before writing code.
- Each SCP: `aws accessanalyzer validate-policy --policy-type SERVICE_CONTROL_POLICY` on the synthesised content (or `cfn-policy-validator` over the template). Run it in the PR and paste the result.
- Config (account IDs, SSO permission-set name) in one typed `config.ts` or CDK context, not scattered literals. Account IDs aren't secret, but keep them in one place.
- SCPs don't apply to the management account itself. Recovery for any SCP here is "detach it from the management account", which nothing in a member account can block.

**Inputs the agent needs from the owner** (see "Open questions"): the ukeoono account ID, the workstation permission-set name, whether `OrganizationAccountAccessRole` exists in the ukeoono account, the org's OU layout and any test account, whether the current stack is deployed and what its SCPs are attached to, and whether an org trail exists.

### M0. Modernise `aws-management-cdk` (prerequisite for M1 to M4)

Goal: same deployed resources, current library, tests in place. No behaviour change.

1. **Discover first, change nothing:** `npx cdk ls`; `aws cloudformation describe-stacks` for that name; for each of the six policies, `aws organizations list-policies --filter SERVICE_CONTROL_POLICY` and `list-targets-for-policy`. Record in the PR whether the stack is deployed and what each policy is attached to (possibly by hand, since the template sets no `TargetIds`).
2. Upgrade to `@composurecdk/{core,cloudformation,iam,organizations}@^0.18.1` and current `aws-cdk-lib`/`aws-cdk`. API changes since 0.3.0: `singleStack` is exported from `@composurecdk/core` and takes a stack builder directly (`singleStack(createStackBuilder()…)`). `toScopeFactory()` is gone (laazyj/composureCDK#78).
3. Replace `lib/scp/scp-policy-builder.ts` with `createServiceControlPolicyBuilder()`, and the hand-written statements with `guardrails.*` where one matches (`denyLeaveOrganization`, `denyIamUsers`, `denyDisablingSecurityServices`, `restrictRegions(["eu-west-2"])`, `restrictInstanceTypes`). Keep:
   - every compose key and the build id `ManagementAccount`, so logical IDs don't change (the builder creates `CfnPolicy` at the id it's given);
   - every policy `name`. A replacement would try to create a second policy with the same name, and fail.
4. Every policy now needs `.attachTo([...])` or `.detached()`. Mirror what step 1 found. If a policy is attached by hand today, **don't** add `TargetIds` in this PR. Use `.detached()` with a comment, and move the attachment into code in a separate, tested change. Letting CloudFormation take over an existing attachment is unproven.
5. Tests (vitest, `Template.fromStack`): snapshot, plus per-policy content assertions. `cdk diff` against the deployed stack must show only in-place `Content` changes, such as the guardrails' wider action lists. List them in the PR.
6. Keep termination protection on.

### M1. `CiIdentityGuard` SCP (#186 §1 and §3, plus comment 2's proof)

**Needs:** P2 deployed (else the hand deploy of the CI stack is blocked), M0 merged.

```ts
import { createStatementBuilder } from "@composurecdk/iam";
import { createServiceControlPolicyBuilder, target } from "@composurecdk/organizations";

const CI_IDENTITY = [
  "arn:aws:iam::*:role/GitHubActions*",
  "arn:aws:iam::*:role/cdk-hnb659fds-*",
  "arn:aws:iam::*:oidc-provider/token.actions.githubusercontent.com",
];

export const ciIdentityGuard = createServiceControlPolicyBuilder()
  .name("CiIdentityGuard")
  .description(
    "Only the workstation principal may change CI's roles, OIDC provider and CDK bootstrap roles.",
  )
  .addStatements([
    createStatementBuilder()
      .sid("ProtectCiIdentity")
      .deny()
      .actions([
        "iam:UpdateAssumeRolePolicy",
        "iam:PutRolePolicy",
        "iam:AttachRolePolicy",
        "iam:DeleteRolePolicy",
        "iam:DetachRolePolicy",
        "iam:DeleteRole",
        "iam:UpdateRole",
        "iam:UpdateRoleDescription",
        "iam:PutRolePermissionsBoundary",
        "iam:DeleteRolePermissionsBoundary",
        "iam:TagRole",
        "iam:UntagRole",
        "iam:CreateOpenIDConnectProvider",
        "iam:DeleteOpenIDConnectProvider",
        "iam:UpdateOpenIDConnectProviderThumbprint",
        "iam:AddClientIDToOpenIDConnectProvider",
        "iam:RemoveClientIDFromOpenIDConnectProvider",
        "iam:TagOpenIDConnectProvider",
        "iam:UntagOpenIDConnectProvider",
      ])
      .resources(CI_IDENTITY),
    createStatementBuilder()
      .sid("NoAdminPolicyAttach")
      .deny()
      .actions(["iam:AttachRolePolicy", "iam:AttachUserPolicy", "iam:AttachGroupPolicy"])
      .resources(["*"]) // the wildcard guard applies to Allow only
      .conditions({
        ArnLike: {
          "iam:PolicyARN": [
            "arn:aws:iam::aws:policy/AdministratorAccess",
            "arn:aws:iam::aws:policy/IAMFullAccess",
          ],
        },
      }),
  ])
  // Merged onto every Deny as ArnNotLike aws:PrincipalArn.
  .exceptPrincipals([
    `arn:aws:iam::${UKEOONO_ACCOUNT}:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_${WORKSTATION_PERMISSION_SET}_*`,
    // Only if it exists in the account (open question): break-glass from the management account.
    `arn:aws:iam::${UKEOONO_ACCOUNT}:role/OrganizationAccountAccessRole`,
  ])
  .attachTo([target.account(UKEOONO_ACCOUNT)]);
```

Notes for the implementer:

- `#186`'s third statement (`NoIamUsers`) moves to M2's baseline as `guardrails.denyIamUsers()`, with no exemption. If M2 isn't attached at the same time, add it here instead, so it doesn't fall through the gap.
- Find the exempt ARN from a workstation: `aws sts get-caller-identity`, then `aws iam get-role --role-name <name>` for the full path. `aws:PrincipalArn` for an SSO session is the role ARN, path included, so the pattern must allow the `aws-reserved/sso.amazonaws.com/[region/]` path.
- After P3, add `arn:aws:iam::*:policy/cdk-hnb659fds-permissions-boundary-*` with `iam:CreatePolicyVersion`, `iam:SetDefaultPolicyVersion`, `iam:DeletePolicyVersion` and `iam:DeletePolicy` as a second protected resource. The example boundary only stops _bounded_ principals editing it. This also stops anything unbounded.
- If a second CDK qualifier is ever bootstrapped, widen `cdk-hnb659fds-*`.
- Known gap, closed by P3: an SCP can't read policy documents, so a new role with an inline `*:*` policy isn't blocked here.

**Rollout**

1. PR with tests: exact statement content, the merged `ArnNotLike`, the target, and the size under the quota. Run Access Analyzer validation.
2. Deploy with `.detached()` first, if the owner wants a staged step, and inspect the policy in the console.
3. Attach (`attachTo`) and deploy.
4. **Negative proof** (from #186 comment 2, run from the ukeoono workstation): synthesise the CI stack with one harmless change (a new tag on `GitHubActionsDiffRole`). Then run `aws cloudformation create-change-set --stack-name UkeOOnoCiOidcStack --role-arn arn:aws:iam::<account>:role/cdk-hnb659fds-cfn-exec-role-<account>-eu-west-2 --template-body file://… --change-set-name scp-proof`, and execute it. Expect `UPDATE_ROLLBACK_COMPLETE`, with an explicit SCP deny on `iam:TagRole` in the stack events. Delete the change set.
5. **Positive proofs:** a normal `deploy` run on `main`; a PR's `cdk diff`; a workstation `cdk:deploy:stack UkeOOnoCiOidcStack` with no changes.
6. Then tick #155 step 8 as "decided: stays manual, enforced by SCP" and close #186 (after P3).

### M2. Account baseline SCP (#187 "optional SCPs")

**Needs:** M0.

```ts
createServiceControlPolicyBuilder()
  .name("UkeOOnoBaseline")
  .description("Region, audit and org-membership guardrails for the ukeoono account.")
  .addStatements([
    guardrails.restrictRegions(["eu-west-2", "us-east-1"]),
    guardrails.denyDisablingSecurityServices(),
    guardrails.denyLeaveOrganization(),
    guardrails.denyIamUsers(),
  ])
  .attachTo([target.account(UKEOONO_ACCOUNT)]);
```

- No `exceptPrincipals`: nothing here needs a workstation exemption. The workstation uses SSO, not IAM users.
- `GLOBAL_SERVICE_ACTIONS` covers CloudFront, Route 53, IAM, STS and `budgets:*`. ACM, SNS and CloudWatch for the edge stacks live in `us-east-1`, which is allowed.
- One policy holds all four (attachment slots). The account then holds `FullAWSAccess`, `CiIdentityGuard` and `UkeOOnoBaseline`: 3 of 10.
- Don't attach M0's existing `RestrictRegions` (eu-west-2 only) to this account. Say so in a comment next to it.
- Rollout: attach to a test account or OU first if one exists. Then attach to ukeoono, and run a pipeline deploy, a PR diff and the smoke test.

### M3. CloudTrail, then IAM-change alerts (#187 "alert on IAM changes")

**Step 1, discovery (management agent):** does an org trail cover the ukeoono account? In the management account, `aws cloudtrail describe-trails` (look for `IsOrganizationTrail: true`, multi-region, management events on). In the ukeoono account, `aws cloudtrail describe-trails --include-shadow-trails`.

**Step 2, if there is none:** an org trail in the management account.

- `aws-cdk-lib/aws-cloudtrail` `Trail` with `isOrganizationTrail: true`, `isMultiRegionTrail: true`, `includeGlobalServiceEvents: true`, management events only. There is no composureCDK CloudTrail builder: wrap it in a small `Lifecycle` in the same style, and note the gap (a candidate upstream request).
- Log bucket from `@composurecdk/s3` (secure defaults), with an expiry lifecycle rule and the bucket policy CloudTrail requires for org trails.
- One-time, not in CloudFormation: `aws organizations enable-aws-service-access --service-principal cloudtrail.amazonaws.com`.
- Protected by M2's `denyDisablingSecurityServices` in member accounts. Member accounts can't change an org trail anyway.
- Cost: the first copy of management events is free; S3 storage is small.

**Step 3, verify delivery before building alerts:** in the ukeoono account, create an EventBridge rule in `us-east-1` with pattern `{"source":["aws.iam"],"detail-type":["AWS API Call via CloudTrail"]}` targeting a CloudWatch Logs group. Then tag and untag a scratch role. If nothing arrives, CloudTrail events aren't reaching this account's bus from the org trail, and a single-region account trail in the ukeoono account is needed (owned by this repo; ask first). Remove the scratch rule.

**Step 4, in this repo (not the management agent):** an EventBridge rule in `UkeOOnoUsEast1AlertsStack`, composed with `@composurecdk/events`:

- Pattern: `source: aws.iam`, `detail-type: AWS API Call via CloudTrail`, `detail.eventSource: iam.amazonaws.com`, and any of:
  - `detail.requestParameters.roleName` prefix `GitHubActions` or `cdk-hnb659fds-`;
  - `detail.requestParameters.openIDConnectProviderArn` suffix `token.actions.githubusercontent.com`;
  - `detail.eventName` `CreateOpenIDConnectProvider`.
- Target: the `usEast1Alerts` topic, by `ref`. The topic needs an `events.amazonaws.com` publish grant. Add it to the topic's existing policy, not a second `TopicPolicy` (`topicPolicyConflictPolicy` would fail synth).
- Test: the exact pattern and target. Prove it live by re-running M1's negative proof, which emits a denied `TagRole`. Whether denied calls match depends on `errorCode` handling; decide whether to alert on both.

### M4. RCP backstop (#187 "investigate an RCP")

**Parked** until laazyj/composureCDK#681 has a builder, or the owner accepts a raw `CfnPolicy` with `type: "RESOURCE_CONTROL_POLICY"`. The spike answers these questions, and writes nothing to the org:

1. Do RCPs apply to `sts:AssumeRoleWithWebIdentity`? STS is on the supported list; confirm for web identity specifically.
2. Can an RCP condition read `token.actions.githubusercontent.com:repository_owner_id`? Test with a role in a test account and an RCP attached to that account only.
3. Shape to test: Deny `sts:AssumeRoleWithWebIdentity`, `Principal: "*"`, `Resource: "*"`, when the token is from GitHub's issuer and `repository_owner_id` isn't `762145`. How to say "from GitHub's issuer" in an RCP is the open point.
4. Prerequisite: enable the `RESOURCE_CONTROL_POLICY` type on the root, one-time and by hand, like SCPs.

Output: a comment on #187 with the findings and a go or no-go.

---

## Open questions for the owner

These block the management-account specs, not the Q and P phases.

1. **Workstation principal:** which IAM Identity Center permission set do you deploy with? It becomes M1's exemption.
2. **Accounts and OUs:** the ukeoono account ID, whether it sits in an OU, and whether a test account or OU exists for staging SCPs.
3. **`aws-management-cdk` state:** is the stack deployed, from which account, and are its six SCPs attached anywhere, by hand or not? Which is the "agent sandbox account"?
4. **Break-glass:** does `OrganizationAccountAccessRole` exist in the ukeoono account, and should M1 exempt it?
5. **CloudTrail:** is there an org trail today? (M3 step 1 answers it if you don't know.)
6. **Upstream:** OK to file composureCDK requests (immutable subjects for `githubActions.principal`; a CloudTrail builder)?
