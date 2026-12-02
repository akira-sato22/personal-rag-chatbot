import { join } from "node:path";
import { BedrockAgentClient } from "@aws-sdk/client-bedrock-agent";
import { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";
import { S3Client } from "@aws-sdk/client-s3";
import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { FileAssets } from "./assets";
import { BedrockKnowledgeBase } from "./knowledge";
import { jsonLogger } from "./log";
import { AgentCoreInvoker } from "./runtime";
import { S3DocumentStorage } from "./storage";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const app = createApp({
  // RetryableConflictException は SDK も自動で再試行するため、回数と待ち時間を app 側の 1 か所に寄せる。
  invoker: new AgentCoreInvoker(
    new BedrockAgentCoreClient({ maxAttempts: 1 }),
    required("AGENT_RUNTIME_ARN"),
  ),
  knowledge: new BedrockKnowledgeBase(
    new BedrockAgentClient({}),
    required("KNOWLEDGE_BASE_ID"),
    required("DATA_SOURCE_ID"),
  ),
  storage: new S3DocumentStorage(new S3Client({}), required("DOCS_BUCKET")),
  // esbuild で 1 ファイル（dist/index.js）にまとめ、画面のビルド結果を dist/public に置く。
  assets: new FileAssets(process.env.PUBLIC_DIR ?? join(__dirname, "public")),
  log: jsonLogger,
});

const [hostname = "127.0.0.1", port = "3000"] = (
  process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? "127.0.0.1:3000"
).split(":");

serve({ fetch: app.fetch, hostname, port: Number(port) });
