import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { CONFIG } from "./config.js";

/**
 * Bootstraps every region the app deploys to, with the permissions boundary
 * (#186). Run it as `npm run cdk:bootstrap`, with your workstation credentials,
 * for the first bootstrap and every re-bootstrap: a bare `cdk bootstrap` would
 * remove the boundary. Choose a profile with `AWS_PROFILE`, which the `aws` calls
 * here read too. Extra arguments go to `cdk bootstrap` only.
 *
 * It creates the boundary policy first if the account lacks it. `cdk bootstrap
 * --example-permissions-boundary` is meant to, but its check for a missing
 * policy expects an error named `NoSuchEntity` and the AWS SDK throws
 * `NoSuchEntityException`, so it fails instead (aws-cdk 2.1149 to at least
 * 2.1151). The policy is CDK's example document, and it denies its own edit
 * or deletion, so creating it is one-off.
 */

const boundaryArn = (account: string) =>
  `arn:aws:iam::${account}:policy/${CONFIG.permissionsBoundary}`;

/** CDK's example boundary: everything except unbounding a role or user. */
function boundaryPolicy(account: string) {
  const arn = boundaryArn(account);
  return {
    Version: "2012-10-17",
    Statement: [
      { Sid: "ExplicitAllowAll", Effect: "Allow", Action: ["*"], Resource: "*" },
      {
        Sid: "DenyAccessIfRequiredPermBoundaryIsNotBeingApplied",
        Effect: "Deny",
        Action: [
          "iam:CreateUser",
          "iam:CreateRole",
          "iam:PutRolePermissionsBoundary",
          "iam:PutUserPermissionsBoundary",
        ],
        Resource: "*",
        Condition: { StringNotEquals: { "iam:PermissionsBoundary": arn } },
      },
      {
        Sid: "DenyPermBoundaryIAMPolicyAlteration",
        Effect: "Deny",
        Action: [
          "iam:CreatePolicyVersion",
          "iam:DeletePolicy",
          "iam:DeletePolicyVersion",
          "iam:SetDefaultPolicyVersion",
        ],
        Resource: arn,
      },
      {
        Sid: "DenyRemovalOfPermBoundaryFromAnyUserOrRole",
        Effect: "Deny",
        Action: ["iam:DeleteUserPermissionsBoundary", "iam:DeleteRolePermissionsBoundary"],
        Resource: "*",
      },
    ],
  };
}

/** The `cdk bootstrap` arguments: every region, and the existing boundary. */
export function bootstrapArgs(account: string): string[] {
  return [
    ...[CONFIG.primaryRegion, CONFIG.edgeRegion].map((region) => `aws://${account}/${region}`),
    // The policy exists by now (see above).
    "--custom-permissions-boundary",
    CONFIG.permissionsBoundary,
    // No app: aws-cdk 2.1149 synthesizes it even with explicit environments,
    // and ours needs its deploy settings (CERT_ARN and friends) to synthesize.
    "--app",
    "",
  ];
}

const aws = (...args: string[]) =>
  execFileSync("aws", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function ensureBoundaryPolicy(account: string) {
  const arn = boundaryArn(account);
  try {
    aws("iam", "get-policy", "--policy-arn", arn);
    console.log(`Using the permissions boundary ${arn}.`);
  } catch (error) {
    if (!String((error as { stderr?: unknown }).stderr).includes("NoSuchEntity")) throw error;
    console.log(`Creating the permissions boundary ${arn}.`);
    aws(
      "iam",
      "create-policy",
      "--policy-name",
      CONFIG.permissionsBoundary,
      "--policy-document",
      JSON.stringify(boundaryPolicy(account)),
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const account = aws("sts", "get-caller-identity", "--query", "Account", "--output", "text");
  ensureBoundaryPolicy(account);
  execFileSync("cdk", ["bootstrap", ...bootstrapArgs(account), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
}
