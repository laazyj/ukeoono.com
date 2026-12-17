import { RemovalPolicy, type IResource } from "aws-cdk-lib";

import { outputs } from "@composurecdk/cloudformation";
import { at, compose, ref, wrap, type Lifecycle } from "@composurecdk/core";
import {
  cdkBootstrapGrants,
  createRoleBuilder,
  githubActions,
  type OidcProviderNativeBuilderResult,
  type RoleBuilderResult,
} from "@composurecdk/iam";

interface CiOptions {
  /** The repository whose workflows may assume the roles, by name and by ID. */
  readonly github: {
    readonly owner: string;
    readonly repo: string;
    readonly ownerId: string;
    readonly repoId: string;
  };
  /** Every region the app deploys to: the roles reach the bootstrap roles there. */
  readonly regions: readonly string[];
}

/**
 * The CI system: GitHub's OIDC provider and two roles that trust it, one per
 * trust level:
 *
 * - `GitHubActionsDeployRole` deploys. Only jobs in the `production` GitHub
 *   environment may assume it; that environment must be limited to `main`
 *   (merged, reviewed code). See the README's CI bootstrap for why (#129).
 * - `GitHubActionsDiffRole` previews. Pull-request workflows run unreviewed code
 *   (the PR's own workflow file, build and dependency install scripts), so this
 *   role can only reach CDK's read-only lookup role: enough for a template diff,
 *   nothing that can change the account.
 *
 * Keep the PR subject off the deploy role. The `cdk-diff` job's author gate lives
 * in a workflow file the PR itself can edit, so it is not a security boundary.
 *
 * The provider is the native `AWS::IAM::OIDCProvider`, retained by its builder's
 * default: AWS allows one per issuer per account, and every federated role
 * depends on it.
 *
 * Each role is pinned with `at()` to its id from before this was a `compose()`,
 * so the fixed-name roles keep their logical IDs: CloudFormation can't replace
 * them. Each is also `retained()`, so deleting the stack or dropping one from the
 * template can't lock CI out. Only the roles themselves: a role left behind keeps
 * no permissions.
 */
export function createCiSystem(options: CiOptions) {
  const {
    github: { owner, repo, ownerId, repoId },
    regions,
  } = options;

  // The subject claims scope each role to this exact repo. Other repos mint
  // tokens under their own `repo:<owner>/<name>:*` namespace. Pull requests from
  // forks do run in this repo's namespace, but GitHub withholds `id-token: write`
  // from them, so they cannot mint a token at all.
  const trusting = (
    subjects: githubActions.SubjectFactory[],
    conditions?: githubActions.PrincipalOptions["conditions"],
  ) =>
    ref("provider", (r: OidcProviderNativeBuilderResult) =>
      githubActions.principal({ owner, repo, provider: r.provider, subjects, conditions }),
    );

  // Gap (@composurecdk/iam 0.18.1, laazyj/composureCDK#1053): `Subject.*` builds
  // only the legacy `repo:<owner>/<repo>:…` form. A repo created, renamed or
  // transferred after 15 July 2026, or opted in, emits the immutable
  // `<owner>@<ownerId>/<repo>@<repoId>` form instead. Once `principal()` takes
  // `ownerId` and `repoId`, pass them in `trusting` (once every role is pinned),
  // replace each `pinned(s)` with `trusting([s])`, and delete these two helpers.
  const immutable =
    (subject: githubActions.SubjectFactory): githubActions.SubjectFactory =>
    () =>
      subject(`${owner}@${ownerId}/${repo}@${repoId}`);

  // Also pins the repo and owner IDs, which can't be reused like names (#185).
  // That makes trusting both `sub` forms safe, so opting in to the immutable
  // form can't lock CI out.
  const pinned = (subject: githubActions.SubjectFactory) =>
    trusting([subject, immutable(subject)], {
      StringEquals: { repository_id: repoId, repository_owner_id: ownerId },
    });

  const roleArn = (key: string) => ref(key, (r: RoleBuilderResult) => r.role.roleArn);

  return compose(
    {
      provider: at("GithubOidcProvider", githubActions.nativeProvider()),

      deployRole: at(
        "GitHubActionsDeployRole",
        retained(
          createRoleBuilder()
            .roleName("GitHubActionsDeployRole")
            .assumedBy(trusting([githubActions.Subject.environment("production")]))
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
            .assumedBy(pinned(githubActions.Subject.pullRequest()))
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
 * Retains the resource `select` picks from a component's result: its
 * `applyRemovalPolicy` reaches only its own CloudFormation resource, so a role's
 * attached policy stays deletable. `wrap()` keeps the component's `at()` pin.
 */
function retained<T extends object>(
  inner: Lifecycle<T>,
  select: (result: T) => IResource,
): Lifecycle<T> {
  return wrap(inner, (scope, id, context) => {
    const result = inner.build(scope, id, context);
    select(result).applyRemovalPolicy(RemovalPolicy.RETAIN);
    return result;
  });
}
