import { App } from "aws-cdk-lib";
import { describe, expect, it } from "vitest";
import { loadConfig, modelInvokeArns } from "../lib/config";

describe("loadConfig", () => {
  it("context の値を読み、成果物の場所をリポジトリから決める", () => {
    const app = new App({
      context: {
        modelId: "jp.anthropic.claude-haiku-5-5",
        webRateLimit: 200,
        webMaxEnvironments: 3,
      },
    });
    const config = loadConfig(app, "/repo/infra");
    expect(config).toEqual({
      modelId: "jp.anthropic.claude-haiku-5-5",
      webRateLimit: 200,
      webMaxEnvironments: 3,
      artifacts: { agentDir: "/repo/agent/dist", webDir: "/repo/web/dist" },
    });
  });

  it.each([
    ["webRateLimit", 0],
    ["webRateLimit", "x"],
    // Web Function のエンドポイントが受け付けない値（5 で ValidationException になった）
    ["webRateLimit", 5],
    ["webRateLimit", 150],
    ["webRateLimit", 1500],
    ["webRateLimit", 11000],
    ["webMaxEnvironments", 1],
    ["webMaxEnvironments", -1],
  ])("%s=%j は合成の時点でエラー", (key, value) => {
    const app = new App({ context: { modelId: "jp.anthropic.claude-haiku-5-5", [key]: value } });
    expect(() => loadConfig(app, "/repo/infra")).toThrow(key);
  });
});

describe("webRateLimit に指定できる値", () => {
  it.each([100, 500, 1000, 2000, 10000])("%i は通る", (value) => {
    const app = new App({ context: { webRateLimit: value } });
    expect(loadConfig(app, "/repo/infra").webRateLimit).toBe(value);
  });
});

describe("modelInvokeArns", () => {
  it("jp. の推論プロファイルから、プロファイルと東京・大阪の基盤モデルの ARN を作る", () => {
    expect(modelInvokeArns("jp.anthropic.claude-haiku-5-5", "ACCOUNT")).toEqual({
      profileArn:
        "arn:aws:bedrock:ap-northeast-1:ACCOUNT:inference-profile/jp.anthropic.claude-haiku-5-5",
      foundationModelArns: [
        "arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-haiku-5-5",
        "arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.claude-haiku-5-5",
      ],
    });
  });

  it.each(["global.anthropic.claude-haiku-5-5", "anthropic.claude-haiku-5-5", "jp."])(
    "%s は IAM の対応が未確認なのでエラー",
    (modelId) => {
      expect(() => modelInvokeArns(modelId, "ACCOUNT")).toThrow(/not supported/);
    },
  );
});
