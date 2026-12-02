import { Aws } from "aws-cdk-lib";
import * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import type * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";

export interface ToolsProps {
  knowledgeBase: bedrock.CfnKnowledgeBase;
}

const RETRIEVE_RESULTS = 5;

/** エージェントに渡す MCP の口。資料の検索（Managed KB）と Web Search の 2 つのツールを持つ。 */
export class Tools extends Construct {
  readonly gateway: agentcore.Gateway;

  constructor(scope: Construct, id: string, { knowledgeBase }: ToolsProps) {
    super(scope, id);

    this.gateway = new agentcore.Gateway(this, "Gateway", {
      // 名前を固定すると、既定のサービスロールの信頼ポリシーがこの Gateway だけに絞られる。
      gatewayName: "personal-rag-chatbot",
      description: "Retrieve (Managed KB) and WebSearch for the personal RAG chatbot",
      // 既定は Cognito の JWT 認証。Runtime の実行ロールから SigV4 で呼ぶので IAM にする。
      authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
      // 既定は意味検索のツール（x_amz_bedrock_agentcore_search）を足すが、ツールは 2 つだけなので要らない。
      protocolConfiguration: agentcore.GatewayProtocol.mcp({
        supportedVersions: [
          agentcore.MCPProtocolVersion.MCP_2025_11_25,
          agentcore.MCPProtocolVersion.MCP_2025_06_18,
          agentcore.MCPProtocolVersion.MCP_2025_03_26,
        ],
      }),
    });

    const role = this.gateway.role;
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        // GetKnowledgeBase は、ターゲットの作成時に Gateway が KB を検証するために使う。
        // 無いとターゲットが FAILED になる（Bedrock のユーザーガイドの頁には Retrieve しか載っていない）。
        actions: ["bedrock:GetKnowledgeBase", "bedrock:Retrieve"],
        resources: [knowledgeBase.attrKnowledgeBaseArn],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["bedrock-agentcore:InvokeWebSearch"],
        resources: [`arn:${Aws.PARTITION}:bedrock-agentcore:${Aws.REGION}:aws:tool/web-search.v1`],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["bedrock-agentcore:InvokeGateway"],
        resources: [this.gateway.gatewayArn],
      }),
    );

    const credentialProviderConfigurations = [{ credentialProviderType: "GATEWAY_IAM_ROLE" }];
    // L2 にはコネクタ用のメソッドが無いので L1 で書く。ターゲット名がツール名の接頭辞になる（kb___Retrieve）。
    const kbTarget = new agentcore.CfnGatewayTarget(this, "KnowledgeBaseTarget", {
      gatewayIdentifier: this.gateway.gatewayId,
      name: "kb",
      description: "Search the documents uploaded by the user",
      credentialProviderConfigurations,
      targetConfiguration: {
        mcp: {
          connector: {
            source: { connectorId: "bedrock-knowledge-bases" },
            // 指定しないとコネクタのツールが全部公開される。AgenticRetrieveStream は単価が高いので出さない。
            enabled: ["Retrieve"],
            configurations: [
              {
                name: "Retrieve",
                parameterValues: {
                  knowledgeBaseId: knowledgeBase.attrKnowledgeBaseId,
                  retrievalConfiguration: {
                    managedSearchConfiguration: { numberOfResults: RETRIEVE_RESULTS },
                  },
                },
              },
            ],
          },
        },
      },
    });
    const webTarget = new agentcore.CfnGatewayTarget(this, "WebSearchTarget", {
      gatewayIdentifier: this.gateway.gatewayId,
      name: "web",
      description: "Search the web when the documents are not enough",
      credentialProviderConfigurations,
      targetConfiguration: {
        mcp: {
          connector: {
            source: { connectorId: "web-search" },
            enabled: ["WebSearch"],
            configurations: [{ name: "WebSearch", parameterValues: {} }],
          },
        },
      },
    });
    // ターゲットの作成時に Gateway のロールで接続を確かめるので、ポリシーが付いてから作る。
    for (const target of [kbTarget, webTarget]) target.node.addDependency(role);
  }
}
