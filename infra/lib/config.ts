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

/**
 * Web Function のエンドポイントの RateLimit に指定できる値（CfnWebFunctionEndpoint.ThrottleConfig）。
 * 100〜1000 は 100 刻み、2000〜10000 は 1000 刻み。0（すべて拒否）は使わない。
 */
function webRateLimit(value: unknown): number {
  const n = positiveInteger("webRateLimit", value);
  const allowed = (n <= 1000 && n % 100 === 0) || (n >= 2000 && n <= 10000 && n % 1000 === 0);
  if (!allowed) {
    throw new Error(
      `context 'webRateLimit' must be 100-1000 in steps of 100 or 2000-10000 in steps of 1000 (got ${n})`,
    );
  }
  return n;
}

/** 実行環境の上限の最小値は 2（CfnWebFunctionEndpoint.ScalingConfig）。 */
function webMaxEnvironments(value: unknown): number {
  const n = positiveInteger("webMaxEnvironments", value);
  if (n < 2) throw new Error(`context 'webMaxEnvironments' must be at least 2 (got ${n})`);
  return n;
}

export function loadConfig(app: App, infraDir: string): AppConfig {
  const context = (key: string) => app.node.tryGetContext(key) as unknown;
  const repoRoot = resolve(infraDir, "..");
  return {
    modelId: String(context("modelId") ?? "jp.anthropic.claude-haiku-5-5"),
    webRateLimit: webRateLimit(context("webRateLimit") ?? 100),
    webMaxEnvironments: webMaxEnvironments(context("webMaxEnvironments") ?? 2),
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
