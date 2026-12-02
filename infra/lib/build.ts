import { type App, Tags } from "aws-cdk-lib";
import { REGION, type AppConfig } from "./config";
import { PersonalRagChatbotStack } from "./stack";

export function buildApp(app: App, config: AppConfig) {
  // 公開リポジトリなのでアカウント ID は持たない。ARN はデプロイ時の AWS::AccountId から作る。
  const stack = new PersonalRagChatbotStack(app, "PersonalRagChatbot", {
    env: { region: REGION },
    description:
      "Personal RAG chatbot (CloudFront + Lambda Web Functions + AgentCore + Managed KB)",
    config,
  });
  Tags.of(stack).add("Project", "personal-rag-chatbot");
  Tags.of(stack).add("ManagedBy", "cdk");
  return stack;
}
