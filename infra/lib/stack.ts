import { type CfnElement, CfnOutput, Stack, type StackProps } from "aws-cdk-lib";
import type { Construct, IConstruct } from "constructs";
import type { AppConfig } from "./config";
import { Agent } from "./constructs/agent";
import { Knowledge } from "./constructs/knowledge";
import { Tools } from "./constructs/tools";
import { Web } from "./constructs/web";
import { acknowledge } from "./nag";

export interface PersonalRagChatbotStackProps extends StackProps {
  config: AppConfig;
}

export class PersonalRagChatbotStack extends Stack {
  readonly knowledge: Knowledge;
  readonly tools: Tools;
  readonly agent: Agent;
  readonly web: Web;

  constructor(scope: Construct, id: string, { config, ...props }: PersonalRagChatbotStackProps) {
    super(scope, id, props);

    this.knowledge = new Knowledge(this, "Knowledge");
    this.tools = new Tools(this, "Tools", { knowledgeBase: this.knowledge.knowledgeBase });
    this.agent = new Agent(this, "Agent", {
      agentDir: config.artifacts.agentDir,
      modelId: config.modelId,
      gateway: this.tools.gateway,
    });
    this.web = new Web(this, "Web", {
      webDir: config.artifacts.webDir,
      rateLimit: config.webRateLimit,
      maxEnvironments: config.webMaxEnvironments,
      runtime: this.agent.runtime,
      bucket: this.knowledge.bucket,
      knowledgeBase: this.knowledge.knowledgeBase,
      dataSource: this.knowledge.dataSource,
    });

    new CfnOutput(this, "AppUrl", {
      value: `https://${this.web.distribution.distributionDomainName}`,
    });
    new CfnOutput(this, "DocsBucketName", { value: this.knowledge.bucket.bucketName });
    new CfnOutput(this, "KnowledgeBaseId", {
      value: this.knowledge.knowledgeBase.attrKnowledgeBaseId,
    });
    new CfnOutput(this, "AgentRuntimeArn", { value: this.agent.runtime.agentRuntimeArn });

    this.acknowledgeNagFindings();
  }

  /**
   * cdk-nag（AwsSolutions）の指摘のうち、CDK の L2 や内部の Lambda が既定で作るもの、
   * サンプルとして意図したものを、該当するリソースにだけ理由つきで除外する。
   */
  private acknowledgeNagFindings(): void {
    const scope = `${this.region}:<AWS::AccountId>`;
    const cdkAssets = `Resource::arn:aws:s3:::cdk-hnb659fds-assets-<AWS::AccountId>-${this.region}/*`;
    const arnOf = (construct: IConstruct) =>
      `<${this.resolve(this.getLogicalId(construct.node.defaultChild as CfnElement))}.Arn>`;
    const child = (prefix: string) => {
      const found = this.node.children.find((c) => c.node.id.startsWith(prefix));
      if (!found) throw new Error(`construct not found: ${prefix}`);
      return found;
    };
    const docsObjects = `AwsSolutions-IAM5[Resource::${arnOf(this.knowledge.bucket)}/docs/*]`;
    const s3Wildcards = ["GetBucket*", "GetObject*", "List*"].map(
      (action) => `AwsSolutions-IAM5[Action::s3:${action}]`,
    );

    acknowledge(
      this.agent.runtime,
      "AgentCore Runtime の L2 が既定で付ける権限。ログは /aws/bedrock-agentcore/runtimes/ 配下、" +
        "X-Ray と cloudwatch:PutMetricData はリソース単位の指定に対応しない。" +
        "Workload Identity は L2 の既定。S3 は CDK のアセットからコードを読むためのもの",
      [
        `AwsSolutions-IAM5[Resource::arn:aws:logs:${scope}:log-group:/aws/bedrock-agentcore/runtimes/*]`,
        `AwsSolutions-IAM5[Resource::arn:aws:logs:${scope}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*]`,
        `AwsSolutions-IAM5[Resource::arn:aws:logs:${scope}:log-group:*]`,
        "AwsSolutions-IAM5[Resource::*]",
        `AwsSolutions-IAM5[Resource::arn:aws:bedrock-agentcore:${scope}:workload-identity-directory/default/workload-identity/*]`,
        ...s3Wildcards,
        `AwsSolutions-IAM5[${cdkAssets}]`,
      ],
    );

    acknowledge(
      child("Custom::S3ObjectCopy"),
      "WebFunctionCode.fromAssetToManagedBucket が内部で作る Lambda。Web Function のコードを " +
        "CDK のアセットから Web Function 用のバケットへコピーする。ランタイムは CDK が管理する",
      [
        "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]",
        "AwsSolutions-IAM5[Action::s3:Abort*]",
        "AwsSolutions-IAM5[Action::s3:DeleteObject*]",
        ...s3Wildcards,
        `AwsSolutions-IAM5[${cdkAssets}]`,
        `AwsSolutions-IAM5[Resource::${arnOf(child("AWSCDKWebFunctionAssetBucket"))}/web-function/*]`,
        "AwsSolutions-L1",
      ],
    );

    for (const bucket of [this.knowledge.bucket, child("AWSCDKWebFunctionAssetBucket")]) {
      acknowledge(
        bucket,
        "ブログ用のサンプルのため S3 のサーバーアクセスログは取らない（試したあと全部消す）",
        ["AwsSolutions-S1"],
      );
    }

    acknowledge(
      this.knowledge,
      "ナレッジベースは資料用バケットの docs/ 配下のファイルをすべて読む",
      [docsObjects],
    );
    acknowledge(
      this.web,
      "署名付き POST で docs/ 配下に置かせるため、その配下への PutObject を持つ",
      [docsObjects],
    );

    const distribution = this.web.distribution;
    acknowledge(
      distribution,
      "利用者の指定（2026-12-01）で、認証も WAF も付けないプロトタイプにした。" +
        "費用は Web Function のレート制限とエージェントの上限で抑える",
      ["AwsSolutions-CFR1", "AwsSolutions-CFR2"],
    );
    acknowledge(distribution, "ブログ用のサンプルのため CloudFront のアクセスログは取らない", [
      "AwsSolutions-CFR3",
    ]);
    acknowledge(
      distribution,
      "独自ドメインと証明書を使わず CloudFront の既定の証明書を使うため、最低 TLS バージョンを指定できない",
      ["AwsSolutions-CFR4"],
    );
  }
}
