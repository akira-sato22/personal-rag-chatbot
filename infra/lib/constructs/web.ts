import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import type * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { DOCS_PREFIX } from "./knowledge";

export interface WebProps {
  webDir: string;
  rateLimit: number;
  maxEnvironments: number;
  runtime: agentcore.Runtime;
  bucket: s3.Bucket;
  knowledgeBase: bedrock.CfnKnowledgeBase;
  dataSource: bedrock.CfnDataSource;
}

/** 画面と API を配る Web Function と、その前に置く CloudFront。 */
export class Web extends Construct {
  readonly function: lambda.WebFunction;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: WebProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const { runtime, bucket, knowledgeBase, dataSource } = props;

    // CDK が自動で作るロググループは無期限・Retain になり、削除のあとに残るため、自前で作る。
    const logGroup = (id: string) =>
      new logs.LogGroup(this, id, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      });
    const appLogs = logGroup("AppLogs");
    // 既定のロールは AWS 管理ポリシー（全ロググループへの書き込み）を付けるため、自前のロールで絞る。
    const role = new iam.Role(this, "Role", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    });
    appLogs.grantWrite(role);

    this.function = new lambda.WebFunction(this, "Function", {
      role,
      code: lambda.WebFunctionCode.fromAssetToManagedBucket(props.webDir, {
        copyOptions: { logGroup: logGroup("CodeCopyLogs") },
      }),
      runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
      timeout: Duration.seconds(300),
      environment: {
        AGENT_RUNTIME_ARN: runtime.agentRuntimeArn,
        KNOWLEDGE_BASE_ID: knowledgeBase.attrKnowledgeBaseId,
        DATA_SOURCE_ID: dataSource.attrDataSourceId,
        DOCS_BUCKET: bucket.bucketName,
      },
      logGroup: appLogs,
      defaultEndpointAuth: lambda.WebFunctionAuthType.IAM_AUTH,
      defaultEndpoint: { rateLimit: props.rateLimit, maxEnvironments: props.maxEnvironments },
    });

    // grantInvokeRuntime は Runtime 配下のすべてのエンドポイント（ARN/*）を許すため、DEFAULT だけに絞る。
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["bedrock-agentcore:InvokeAgentRuntime"],
        resources: [runtime.agentRuntimeArn, `${runtime.agentRuntimeArn}/runtime-endpoint/DEFAULT`],
      }),
    );
    // 署名付き POST はこのロールの権限で署名するので、置き場所を docs/ に限る。
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [bucket.arnForObjects(`${DOCS_PREFIX}*`)],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [bucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [DOCS_PREFIX, `${DOCS_PREFIX}*`] } },
      }),
    );
    const dataSourceArn = `${knowledgeBase.attrKnowledgeBaseArn}/data-source/${dataSource.attrDataSourceId}`;
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:StartIngestionJob",
          "bedrock:ListIngestionJobs",
          "bedrock:ListKnowledgeBaseDocuments",
        ],
        resources: [knowledgeBase.attrKnowledgeBaseArn, dataSourceArn],
      }),
    );

    const oac = new cloudfront.FunctionUrlOriginAccessControl(this, "Oac", {
      signing: cloudfront.Signing.SIGV4_ALWAYS_AMZ_AUTH,
    });
    const origin = new origins.HttpOrigin(this.function.endpoint.domainName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      readTimeout: Duration.seconds(60),
      originAccessControlId: oac.originAccessControlId,
    });
    // AllViewer だと Host がディストリビューションのドメインになり、Web Function が 404 を返す。
    const dynamic = {
      origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };
    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: "personal-rag-chatbot",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      defaultBehavior: dynamic,
      additionalBehaviors: {
        "/api/*": { ...dynamic, allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL },
        // Vite が出すファイルは名前にハッシュが付くので、長くキャッシュしてよい。
        "/assets/*": {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
      },
    });

    this.function.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("cloudfront.amazonaws.com")],
        actions: ["lambda:InvokeWebFunctionEndpoint"],
        resources: [this.function.endpoint.endpointArn],
        conditions: {
          StringEquals: {
            "AWS:SourceArn": `arn:${stack.partition}:cloudfront::${stack.account}:distribution/${this.distribution.distributionId}`,
          },
        },
      }),
    );
  }
}
