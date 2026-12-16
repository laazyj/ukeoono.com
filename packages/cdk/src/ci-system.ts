import { RemovalPolicies } from "aws-cdk-lib";
import type { IConstruct } from "constructs";

import { outputs } from "@composurecdk/cloudformation";
import { at, compose, ref, wrap, type Lifecycle } from "@composurecdk/core";
import {
  cdkBootstrapGrants,
  createRoleBuilder,
  githubActions,
  type OpenIdConnectProviderBuilderResult,
  type RoleBuilderResult,
} from "@composurecdk/iam";

interface CiOptions {
  readonly githubOwner: string;
  readonly githubRepo: string;
  /** Every region the app deploys to: the roles reach the bootstrap roles there. */
  readonly regions: readonly string[];
}

/**
 * The CI system: GitHub's OIDC provider and two roles, one per trust level:
 *
 * - `GitHubActionsDeployRole` deploys. Only workflows running on `main` (merged,
 *   reviewed code) may assume it.
 * - `GitHubActionsDiffRole` previews. Pull-request workflows run unreviewed code
 *   (the PR's own workflow file, build and dependency install scripts), so this
 *   role can only reach CDK's read-only lookup role: enough for a template diff,
 *   nothing that can change the account.
 *
 * Keep the PR subject off the deploy role. The `cdk-diff` job's author gate lives
 * in a workflow file the PR itself can edit, so it is not a security boundary.
 *
 * Each component is pinned with `at()` to its id from before this was a
 * `compose()`, so the provider and the fixed-name roles keep their logical IDs:
 * CloudFormation can't replace them. Each is also `retained()`, so deleting the
 * stack or dropping one from the template can't lock CI out (#127). Only the
 * resources themselves: a role left behind keeps no permissions.
 */
export function createCiSystem(options: CiOptions) {
  const { githubOwner: owner, githubRepo: repo, regions } = options;

  // The subject claims scope each role to this exact repo. Other repos mint
  // tokens under their own `repo:<owner>/<name>:*` namespace. Pull requests from
  // forks do run in this repo's namespace, but GitHub withholds `id-token: write`
  // from them, so they cannot mint a token at all.
  const trusting = (subject: githubActions.SubjectFactory) =>
    ref("provider", (r: OpenIdConnectProviderBuilderResult) =>
      githubActions.principal({ owner, repo, provider: r.provider, subjects: [subject] }),
    );
  const roleArn = (key: string) => ref(key, (r: RoleBuilderResult) => r.role.roleArn);

  return compose(
    {
      // Library gap (@composurecdk/iam 0.18): githubActions.provider() wraps CDK's
      // custom-resource OpenIdConnectProvider, whose Lambda logs to a group with no
      // retention. Moving to the native AWS::IAM::OIDCProvider is #127; drop this
      // note when the custom resource is gone.
      provider: at(
        "GithubOidcProvider",
        retained(githubActions.provider(), (r) => r.provider),
      ),

      deployRole: at(
        "GitHubActionsDeployRole",
        retained(
          createRoleBuilder()
            .roleName("GitHubActionsDeployRole")
            .assumedBy(trusting(githubActions.Subject.branch("main")))
            .description(`GitHub Actions deploy role for ${owner}/${repo}.`)
            // The role's only direct permission is to assume the CDK bootstrap roles a
            // deploy uses, in this account and the app's regions. Those roles are the
            // actual permission boundary for deploys; this matches CDK's intended OIDC
            // pattern. No image-publishing: the app has no container assets.
            .grant(cdkBootstrapGrants.assume(["deploy", "file-publishing", "lookup"], { regions })),
          (r) => r.role,
        ),
      ),

      diffRole: at(
        "GitHubActionsDiffRole",
        retained(
          createRoleBuilder()
            .roleName("GitHubActionsDiffRole")
            .assumedBy(trusting(githubActions.Subject.pullRequest()))
            .description(
              `GitHub Actions read-only cdk diff role for ${owner}/${repo} pull requests.`,
            )
            // Lookup role only: it is read-only (and denied kms:Decrypt), and it is what
            // a template-only `cdk diff` reads the deployed templates with. Never add the
            // deploy or publishing roles here.
            .grant(cdkBootstrapGrants.assume(["lookup"], { regions })),
          (r) => r.role,
        ),
      ),
    },
    { provider: [], deployRole: ["provider"], diffRole: ["provider"] },
  ).afterBuild(
    outputs({
      GitHubActionsDeployRoleArn: {
        value: roleArn("deployRole"),
        description: "Set as the GitHub Actions secret `AWS_DEPLOY_ROLE_ARN`.",
      },
      GitHubActionsDiffRoleArn: {
        value: roleArn("diffRole"),
        description: "Set as the GitHub Actions secret `AWS_DIFF_ROLE_ARN`.",
      },
    }),
  );
}

/**
 * Retains the default child of the construct `select` picks from a component's
 * result. `wrap()` keeps the component's `at()` pin.
 */
function retained<T extends object>(
  inner: Lifecycle<T>,
  select: (result: T) => IConstruct,
): Lifecycle<T> {
  return wrap(inner, (scope, id, context) => {
    const result = inner.build(scope, id, context);
    // The default child, not the L2: the provider's applyRemovalPolicy throws
    // (its child is a CustomResource), and a role's subtree holds its policy.
    const { defaultChild } = select(result).node;
    if (!defaultChild) throw new Error(`retained(): ${id} has no default child.`);
    RemovalPolicies.of(defaultChild).retain();
    return result;
  });
}
