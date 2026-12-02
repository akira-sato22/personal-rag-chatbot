import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, RemovalPolicy } from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/build";
import { enableNag } from "../lib/nag";
import { cdkJsonContext, testConfig } from "./helpers";

function nagApp() {
  const app = new App({
    context: cdkJsonContext(),
    outdir: mkdtempSync(join(tmpdir(), "prc-nag-")),
  });
  const stack = buildApp(app, testConfig());
  enableNag(app);
  return { app, stack };
}

describe("cdk-nag (AwsSolutions)", () => {
  it("除外していない指摘が無く合成できる", () => {
    expect(() => nagApp().app.synth()).not.toThrow();
  });

  it("理由を書かずに足したリソースの指摘は、合成を失敗させる", () => {
    const { app, stack } = nagApp();
    new s3.Bucket(stack, "UnreviewedBucket", { removalPolicy: RemovalPolicy.DESTROY });

    expect(() => app.synth()).toThrow(
      /UnreviewedBucket[\s\S]*AwsSolutions-S1|AwsSolutions-S1[\s\S]*UnreviewedBucket/,
    );
  });
});
