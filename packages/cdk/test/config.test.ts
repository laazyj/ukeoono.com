import { describe, expect, it } from "vitest";

import { readSettings } from "../src/config.js";

const CERT_ARN =
  "arn:aws:acm:us-east-1:111111111111:certificate/11111111-1111-1111-1111-111111111111";

const ENV = {
  CDK_DEFAULT_ACCOUNT: "111111111111",
  ALERT_EMAIL: "alerts@example.invalid",
  CERT_ARN,
};

describe("readSettings", () => {
  it("reads the settings when the credentials are for the certificate's account", () => {
    expect(readSettings(ENV)).toEqual({
      account: ENV.CDK_DEFAULT_ACCOUNT,
      siteContentPath: expect.stringMatching(/\/packages\/site\/dist$/) as unknown,
      alertEmail: ENV.ALERT_EMAIL,
      certArn: CERT_ARN,
    });
  });

  it("fails when the credentials are for another account", () => {
    expect(() => readSettings({ ...ENV, CDK_DEFAULT_ACCOUNT: "222222222222" })).toThrow(
      "The credentials are for account 222222222222, but CERT_ARN is in account 111111111111.",
    );
  });

  it("fails on a certificate outside us-east-1", () => {
    const certArn = CERT_ARN.replace("us-east-1", "eu-west-2");
    expect(() => readSettings({ ...ENV, CERT_ARN: certArn })).toThrow("CERT_ARN is in eu-west-2");
  });

  it("fails on a CERT_ARN that isn't an ACM certificate ARN", () => {
    expect(() => readSettings({ ...ENV, CERT_ARN: "111111111111" })).toThrow(
      "CERT_ARN is not an ACM certificate ARN",
    );
  });

  it.each(Object.keys(ENV))("fails when %s is unset", (name) => {
    expect(() => readSettings({ ...ENV, [name]: undefined })).toThrow(`${name} is required`);
  });
});
