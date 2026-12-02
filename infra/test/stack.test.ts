import { Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import {
  actionsOf,
  logicalIdOf,
  resourcesOf,
  statementsForRole,
  synth,
  type Resource,
} from "./helpers";

const { app, stack, template } = synth();
const json = JSON.stringify(template.toJSON());

const getAtt = (logicalId: string, attr: string) => ({ "Fn::GetAtt": [logicalId, attr] });
const kbId = logicalIdOf(template, "AWS::Bedrock::KnowledgeBase", () => true);
const dsId = logicalIdOf(template, "AWS::Bedrock::DataSource", () => true);
const gatewayId = logicalIdOf(template, "AWS::BedrockAgentCore::Gateway", () => true);
const runtimeId = logicalIdOf(template, "AWS::BedrockAgentCore::Runtime", () => true);
const docsBucketId = logicalIdOf(
  template,
  "AWS::S3::Bucket",
  (r) => r.Properties?.CorsConfiguration !== undefined,
);
const distributionId = logicalIdOf(template, "AWS::CloudFront::Distribution", () => true);
const roleIdOf = (resource: Resource, key = "RoleArn") => resource.Properties[key]["Fn::GetAtt"][0];

describe("スタック", () => {
  it("東京リージョンの 1 スタックだけ", () => {
    expect(app.node.children.filter((c) => "templateOptions" in c)).toHaveLength(1);
    expect(stack.region).toBe("ap-northeast-1");
  });

  it("テンプレートにアカウント ID の文字列が無く、ARN は AWS::AccountId から作る", () => {
    expect(json).not.toMatch(/\b\d{12}\b/);
    expect(json).toContain("AWS::AccountId");
  });

  it("使うリソースの型が決めた集合と一致する（増えたら cdkd で扱えるかを確かめる）", () => {
    const types = [
      ...new Set(
        Object.values(template.toJSON().Resources as Record<string, Resource>).map((r) => r.Type),
      ),
    ].sort();
    expect(types).toEqual(
      [
        "AWS::Bedrock::DataSource",
        "AWS::Bedrock::KnowledgeBase",
        "AWS::BedrockAgentCore::Gateway",
        "AWS::BedrockAgentCore::GatewayTarget",
        "AWS::BedrockAgentCore::Runtime",
        "AWS::CloudFront::Distribution",
        "AWS::CloudFront::OriginAccessControl",
        "AWS::IAM::Policy",
        "AWS::IAM::Role",
        "AWS::Lambda::Function",
        "AWS::Lambda::ResourcePolicy",
        "AWS::Lambda::WebFunction",
        "AWS::Lambda::WebFunctionEndpoint",
        "AWS::Lambda::WebFunctionRevision",
        "AWS::Logs::LogGroup",
        "AWS::S3::Bucket",
        "AWS::S3::BucketPolicy",
        "Custom::S3AutoDeleteObjects",
        "Custom::S3ObjectCopy",
      ].sort(),
    );
  });

  it("全リソースにプロジェクトのタグが付く", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      Tags: Match.arrayWith([{ Key: "Project", Value: "personal-rag-chatbot" }]),
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      Tags: Match.arrayWith([{ Key: "ManagedBy", Value: "cdk" }]),
    });
  });
});

describe("ナレッジベース", () => {
  it("Managed KB で、埋め込みもサービス管理", () => {
    template.hasResourceProperties("AWS::Bedrock::KnowledgeBase", {
      KnowledgeBaseConfiguration: {
        Type: "MANAGED",
        ManagedKnowledgeBaseConfiguration: { EmbeddingModelType: "MANAGED" },
      },
    });
  });

  it("データソースは資料用バケットの docs/ を読み、削除保護は無効", () => {
    template.hasResourceProperties("AWS::Bedrock::DataSource", {
      KnowledgeBaseId: getAtt(kbId, "KnowledgeBaseId"),
      DataSourceConfiguration: {
        Type: "MANAGED_KNOWLEDGE_BASE_CONNECTOR",
        ManagedKnowledgeBaseConnectorConfiguration: {
          ConnectorParameters: {
            type: "S3",
            version: "1",
            connectionConfiguration: {
              bucketName: { Ref: docsBucketId },
              bucketOwnerAccountId: { Ref: "AWS::AccountId" },
            },
            filterConfiguration: { inclusionPrefixes: ["docs/"] },
          },
          DeletionProtectionConfiguration: { DeletionProtectionStatus: "DISABLED" },
        },
      },
    });
  });

  it("サービスロールは Bedrock だけが、このアカウントの KB からだけ使え、権限は資料の読み取りだけ", () => {
    const kb = resourcesOf(template, "AWS::Bedrock::KnowledgeBase")[0]!;
    const roleId = roleIdOf(kb);
    const role = template.toJSON().Resources[roleId] as Resource;
    expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([
      expect.objectContaining({
        Principal: { Service: "bedrock.amazonaws.com" },
        Condition: {
          StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
          ArnLike: { "aws:SourceArn": expect.anything() },
        },
      }),
    ]);
    const actions = statementsForRole(template, roleId).flatMap(actionsOf).sort();
    expect(actions).toEqual(["s3:GetObject", "s3:ListBucket"]);
  });
});

describe("Gateway", () => {
  it("受け口は IAM 認証で、意味検索のツールを足さない", () => {
    const gateway = resourcesOf(template, "AWS::BedrockAgentCore::Gateway")[0]!;
    expect(gateway.Properties.AuthorizerType).toBe("AWS_IAM");
    expect(gateway.Properties.ProtocolType).toBe("MCP");
    expect(gateway.Properties.ProtocolConfiguration?.Mcp?.SearchType).toBeUndefined();
  });

  it("KB のターゲットは Retrieve だけを公開し、KB と件数を固定する", () => {
    template.hasResourceProperties("AWS::BedrockAgentCore::GatewayTarget", {
      Name: "kb",
      GatewayIdentifier: getAtt(gatewayId, "GatewayIdentifier"),
      CredentialProviderConfigurations: [{ CredentialProviderType: "GATEWAY_IAM_ROLE" }],
      TargetConfiguration: {
        Mcp: {
          Connector: {
            Source: { ConnectorId: "bedrock-knowledge-bases" },
            // 指定しないとコネクタのツールが全部（AgenticRetrieveStream も）公開される。
            Enabled: ["Retrieve"],
            Configurations: [
              {
                Name: "Retrieve",
                ParameterValues: {
                  knowledgeBaseId: getAtt(kbId, "KnowledgeBaseId"),
                  retrievalConfiguration: { managedSearchConfiguration: { numberOfResults: 5 } },
                },
              },
            ],
          },
        },
      },
    });
  });

  it("Web Search のターゲットを持つ", () => {
    template.hasResourceProperties("AWS::BedrockAgentCore::GatewayTarget", {
      Name: "web",
      CredentialProviderConfigurations: [{ CredentialProviderType: "GATEWAY_IAM_ROLE" }],
      TargetConfiguration: {
        Mcp: {
          Connector: {
            Source: { ConnectorId: "web-search" },
            Enabled: ["WebSearch"],
            Configurations: [{ Name: "WebSearch" }],
          },
        },
      },
    });
  });

  it("Gateway のロールは、この KB の検証（GetKnowledgeBase）と Retrieve、Web Search だけを呼べる", () => {
    const gateway = resourcesOf(template, "AWS::BedrockAgentCore::Gateway")[0]!;
    const statements = statementsForRole(template, roleIdOf(gateway));
    const retrieve = statements.find((s) => actionsOf(s).includes("bedrock:Retrieve"));
    expect(retrieve.Resource).toEqual(getAtt(kbId, "KnowledgeBaseArn"));
    // ターゲットの作成時に Gateway が GetKnowledgeBase で KB を検証する。無いとターゲットが FAILED になる。
    const validate = statements.find((s) => actionsOf(s).includes("bedrock:GetKnowledgeBase"));
    expect(validate?.Resource).toEqual(getAtt(kbId, "KnowledgeBaseArn"));
    expect(statements.flatMap(actionsOf)).not.toContain("bedrock:AgenticRetrieveStream");
    const web = statements.find((s) => actionsOf(s).includes("bedrock-agentcore:InvokeWebSearch"));
    expect(JSON.stringify(web.Resource)).toContain(":aws:tool/web-search.v1");
    expect(statements.flatMap(actionsOf).filter((a) => a.includes("*"))).toEqual([]);
  });
});

describe("AgentCore Runtime", () => {
  const runtime = resourcesOf(template, "AWS::BedrockAgentCore::Runtime")[0]!;
  const statements = statementsForRole(template, roleIdOf(runtime));

  it("環境変数でモデル・リージョン・Gateway の URL を渡す", () => {
    expect(runtime.Properties.EnvironmentVariables).toEqual({
      MODEL_ID: "jp.anthropic.claude-haiku-5-5",
      BEDROCK_REGION: "ap-northeast-1",
      GATEWAY_URL: getAtt(gatewayId, "GatewayUrl"),
    });
  });

  it("アイドル 900 秒・寿命 2 時間", () => {
    expect(runtime.Properties.LifecycleConfiguration).toEqual({
      IdleRuntimeSessionTimeout: 900,
      MaxLifetime: 7200,
    });
  });

  it("この Gateway だけを呼べる", () => {
    const invoke = statements.filter((s) =>
      actionsOf(s).includes("bedrock-agentcore:InvokeGateway"),
    );
    expect(invoke).toHaveLength(1);
    expect(invoke[0].Resource).toEqual(getAtt(gatewayId, "GatewayArn"));
  });

  it("jp. の推論プロファイルと、東京・大阪の基盤モデル（プロファイル経由に限る）だけを呼べる", () => {
    const model = statements.filter((s) => actionsOf(s).includes("bedrock:InvokeModel"));
    const resources = JSON.stringify(model.map((s) => s.Resource));
    expect(resources).toContain("inference-profile/jp.anthropic.claude-haiku-5-5");
    expect(resources).toContain(
      "arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-haiku-5-5",
    );
    expect(resources).toContain(
      "arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.claude-haiku-5-5",
    );
    const foundation = model.find((s) => JSON.stringify(s.Resource).includes("foundation-model"));
    expect(foundation.Condition.StringEquals["bedrock:InferenceProfileArn"]).toBeDefined();
  });

  it("aws-marketplace の権限を持たない", () => {
    expect(statements.flatMap(actionsOf).some((a) => a.startsWith("aws-marketplace:"))).toBe(false);
  });
});

describe("Web Function", () => {
  const endpoint = resourcesOf(template, "AWS::Lambda::WebFunctionEndpoint")[0]!;
  const fn = resourcesOf(template, "AWS::Lambda::WebFunction")[0]!;
  const revision = resourcesOf(template, "AWS::Lambda::WebFunctionRevision")[0]!;

  it("エンドポイントは IamAuth で、入口全体の上限を持つ", () => {
    expect(endpoint.Properties).toMatchObject({
      AuthType: "IamAuth",
      ThrottleConfig: { RateLimit: 100 },
      ScalingConfig: { MaxEnvironments: 2 },
    });
  });

  it("タイムアウト 300 秒、Node.js 24、環境変数で各 ID を渡す", () => {
    const props = JSON.stringify({ ...fn.Properties, ...revision.Properties });
    expect(props).toContain("nodejs24.x");
    expect(props).toContain("300");
    for (const name of [
      "AGENT_RUNTIME_ARN",
      "KNOWLEDGE_BASE_ID",
      "DATA_SOURCE_ID",
      "DOCS_BUCKET",
    ]) {
      expect(props).toContain(name);
    }
  });

  it("CloudFront の、このディストリビューションからだけ呼べる", () => {
    const policy = resourcesOf(template, "AWS::Lambda::ResourcePolicy")[0]!;
    const statement = JSON.stringify(policy.Properties);
    expect(statement).toContain("lambda:InvokeWebFunctionEndpoint");
    expect(statement).toContain("cloudfront.amazonaws.com");
    expect(statement).toContain("AWS:SourceArn");
    expect(statement).toContain(distributionId);
  });

  it("ロールの権限は、この Runtime・資料用バケット・この KB とデータソースに限る", () => {
    const roleId = revision.Properties.ServiceConfig.ExecutionRoleArn["Fn::GetAtt"][0];
    const statements = statementsForRole(template, roleId);
    const byAction = (action: string) => statements.filter((s) => actionsOf(s).includes(action));

    expect(byAction("bedrock-agentcore:InvokeAgentRuntime")[0].Resource).toEqual([
      getAtt(runtimeId, "AgentRuntimeArn"),
      { "Fn::Join": ["", [getAtt(runtimeId, "AgentRuntimeArn"), "/runtime-endpoint/DEFAULT"]] },
    ]);
    expect(byAction("s3:PutObject")[0].Resource).toEqual({
      "Fn::Join": ["", [getAtt(docsBucketId, "Arn"), "/docs/*"]],
    });
    expect(byAction("s3:ListBucket")[0]).toMatchObject({
      Resource: getAtt(docsBucketId, "Arn"),
      Condition: { StringLike: { "s3:prefix": ["docs/", "docs/*"] } },
    });
    const kbActions = [
      "bedrock:StartIngestionJob",
      "bedrock:GetIngestionJob",
      "bedrock:ListKnowledgeBaseDocuments",
    ];
    for (const action of kbActions) {
      expect(JSON.stringify(byAction(action)[0].Resource)).toContain(kbId);
    }
    const all = statements.flatMap(actionsOf);
    expect(all).not.toContain("bedrock:ListIngestionJobs");
    expect(all.filter((a) => a.startsWith("s3:Delete"))).toEqual([]);
  });
});

describe("CloudFront", () => {
  const distribution = resourcesOf(template, "AWS::CloudFront::Distribution")[0]!;
  const config = distribution.Properties.DistributionConfig;

  it("オリジンは Web Function だけで、OAC（lambda・always-amz-auth）で署名する", () => {
    expect(config.Origins).toHaveLength(1);
    expect(config.Origins[0].CustomOriginConfig).toMatchObject({
      OriginProtocolPolicy: "https-only",
      OriginReadTimeout: 60,
    });
    template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: {
        OriginAccessControlOriginType: "lambda",
        SigningBehavior: "always-amz-auth",
        SigningProtocol: "sigv4",
      },
    });
  });

  it("WAF を付けず、HTTPS にリダイレクトする", () => {
    expect(config.WebACLId).toBeUndefined();
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe("redirect-to-https");
  });

  it("/api/* はキャッシュせず、/assets/* はキャッシュし、Host 以外のヘッダーを渡す", () => {
    const byPath = Object.fromEntries(
      (config.CacheBehaviors as any[]).map((b) => [b.PathPattern, b]),
    );
    const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
    const CACHING_OPTIMIZED = "658327ea-f89d-4fab-a63d-7e88639e58f6";
    const ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";
    expect(byPath["/api/*"]).toMatchObject({
      CachePolicyId: CACHING_DISABLED,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST,
      AllowedMethods: expect.arrayContaining(["POST"]),
    });
    expect(byPath["/assets/*"]).toMatchObject({ CachePolicyId: CACHING_OPTIMIZED });
    expect(config.DefaultCacheBehavior).toMatchObject({
      CachePolicyId: CACHING_DISABLED,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST,
    });
  });
});

describe("資料用バケット", () => {
  const bucket = template.toJSON().Resources[docsBucketId] as Resource;

  it("パブリックアクセスを全部ブロックし、暗号化する", () => {
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.Properties.BucketEncryption).toBeDefined();
  });

  it("CORS は CloudFront のドメイン（*.cloudfront.net）からの POST だけ", () => {
    expect(bucket.Properties.CorsConfiguration.CorsRules).toEqual([
      expect.objectContaining({
        AllowedMethods: ["POST"],
        AllowedOrigins: ["https://*.cloudfront.net"],
      }),
    ]);
  });

  it("バケットは CloudFront に依存しない（依存すると Web Function との間で循環する）", () => {
    expect(JSON.stringify(bucket)).not.toContain(distributionId);
  });

  it("SSL 必須で、スタックの削除で中身ごと消える", () => {
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      Bucket: { Ref: docsBucketId },
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
    expect(json).toContain("Custom::S3AutoDeleteObjects");
    expect((template.toJSON().Resources[docsBucketId] as any).DeletionPolicy).toBe("Delete");
  });
});

describe("ロググループ", () => {
  it("すべて保持 14 日で、スタックと一緒に消える", () => {
    const groups = Object.values(template.findResources("AWS::Logs::LogGroup")) as any[];
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      expect(group.Properties.RetentionInDays).toBe(14);
      expect(group.DeletionPolicy).toBe("Delete");
    }
  });
});

describe("出力", () => {
  it("画面の URL と、手作業の後片付けに使う ID を出す", () => {
    const outputs = Object.keys(template.toJSON().Outputs ?? {});
    expect(outputs).toEqual(
      expect.arrayContaining(["AppUrl", "DocsBucketName", "AgentRuntimeArn"]),
    );
  });
});

describe("dsId を参照する", () => {
  it("データソース ID を Web Function に渡す", () => {
    expect(json).toContain(dsId);
  });
});
