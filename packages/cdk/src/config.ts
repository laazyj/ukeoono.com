import { resolve } from "node:path";

/**
 * Edit-points for forking this app to a different domain or repository.
 * Everything domain-specific lives here; the rest of the code reads from the
 * values passed down from the app layer.
 *
 * `edgeRegion` is fixed to `us-east-1` because that's where CloudFront and
 * Route 53 health-check metrics emit, so the alarms watching them must live
 * there. `primaryRegion` is otherwise free. (The ACM cert is created by hand
 * in us-east-1 and imported by ARN — see `certArn` — so it needs no stack.)
 */
export const CONFIG = {
  domain: "uke-o-ono.com",
  primaryRegion: "eu-west-2",
  edgeRegion: "us-east-1",
  /**
   * The repository whose workflows the CI roles trust. The IDs are from the
   * GitHub API (`gh api repos/<owner>/<repo>`: `.owner.id`, `.id`). Unlike the
   * names they can't be reused, so a renamed or deleted repo's name can't be
   * claimed to mint matching tokens (#185).
   */
  github: { owner: "laazyj", repo: "ukeoono.com", ownerId: "762145", repoId: "1276126636" },
  /**
   * The account-wide permissions boundary on CDK's execution role and on every
   * role the app creates (#186). `npm run cdk:bootstrap` creates and applies it.
   */
  permissionsBoundary: "cdk-hnb659fds-permissions-boundary",
} as const;

/** Everything the app takes from outside its code: the environment and the site build. */
export interface Settings {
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
 * Reads the app's settings from `env`, once. Nothing else reads `process.env`,
 * and tests pass their own `env`.
 */
export function readSettings(env: Readonly<Record<string, string | undefined>>): Settings {
  const required = (name: string, hint: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required: ${hint}`);
    return value;
  };

  const account = required("CDK_DEFAULT_ACCOUNT", "log in to the target account first.");
  const certArn = required(
    "CERT_ARN",
    "the ARN of the us-east-1 ACM cert (validated in Cloudflare).",
  );

  // The cdk CLI sets CDK_DEFAULT_ACCOUNT from the active credentials, so on its
  // own it only says where they point. CERT_ARN says where they should point:
  // CloudFront only uses a certificate in its own account, so the certificate's
  // account is the one the app deploys to. A shell signed in to the wrong
  // account fails here, rather than deploying the site there.
  const [, region, expected] = /^arn:[^:]+:acm:([^:]+):(\d{12}):certificate\//.exec(certArn) ?? [];
  if (!region || !expected) {
    throw new Error(`CERT_ARN is not an ACM certificate ARN: ${certArn}`);
  }
  if (region !== CONFIG.edgeRegion) {
    throw new Error(
      `CERT_ARN is in ${region}, but CloudFront only uses certificates in ${CONFIG.edgeRegion}.`,
    );
  }
  if (account !== expected) {
    throw new Error(
      `The credentials are for account ${account}, but CERT_ARN is in account ${expected}. ` +
        "Log in to that account, or correct CERT_ARN.",
    );
  }

  return {
    account,
    siteContentPath: resolve(import.meta.dirname, "..", "..", "site", "dist"),
    alertEmail: required("ALERT_EMAIL", "e.g. `export ALERT_EMAIL=you@example.com`."),
    certArn,
  };
}
