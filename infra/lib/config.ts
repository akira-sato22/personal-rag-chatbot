import { resolve } from "node:path";
import type { App } from "aws-cdk-lib";

export interface Artifacts {
  /** `make build-agent` が作る、Linux arm64 向けの依存込みのエージェント。 */
  agentDir: string;
  /** `make build-web` が作る、Web Function のコード（画面のビルド結果を public/ に同梱）。 */
  webDir: string;
}

export interface AppConfig {
  modelId: string;
  webRateLimit: number;
  webMaxEnvironments: number;
  artifacts: Artifacts;
}

export const REGION = "ap-northeast-1";

function positiveInteger(key: string, value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`context '${key}' must be a positive integer (got ${JSON.stringify(value)})`);
  }
  return n;
}

export function loadConfig(app: App, infraDir: string): AppConfig {
  const context = (key: string) => app.node.tryGetContext(key) as unknown;
  const repoRoot = resolve(infraDir, "..");
  return {
    modelId: String(context("modelId") ?? "jp.anthropic.claude-haiku-5-5"),
    webRateLimit: positiveInteger("webRateLimit", context("webRateLimit") ?? 5),
    webMaxEnvironments: positiveInteger("webMaxEnvironments", context("webMaxEnvironments") ?? 2),
    artifacts: {
      agentDir: resolve(repoRoot, "agent/dist"),
      webDir: resolve(repoRoot, "web/dist"),
    },
  };
}

/** 推論プロファイルの転送先リージョンは、プロファイルの接頭辞ごとに公式ドキュメントで確かめたものだけを書く。 */
const PROFILE_DESTINATIONS: Record<string, { source: string; destinations: string[] }> = {
  jp: { source: "ap-northeast-1", destinations: ["ap-northeast-1", "ap-northeast-3"] },
};

export function modelInvokeArns(modelId: string, account: string) {
  const [prefix, ...rest] = modelId.split(".");
  const route = prefix ? PROFILE_DESTINATIONS[prefix] : undefined;
  const foundationModelId = rest.join(".");
  if (!route || !foundationModelId) {
    throw new Error(
      `model '${modelId}' is not supported: only jp. inference profiles are mapped to IAM resources`,
    );
  }
  return {
    profileArn: `arn:aws:bedrock:${route.source}:${account}:inference-profile/${modelId}`,
    foundationModelArns: route.destinations.map(
      (region) => `arn:aws:bedrock:${region}::foundation-model/${foundationModelId}`,
    ),
  };
}
