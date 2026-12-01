import { Aws, RemovalPolicy } from "aws-cdk-lib";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

export const DOCS_PREFIX = "docs/";

/** 資料用バケットと、それを読む Managed Knowledge Base。 */
export class Knowledge extends Construct {
  readonly bucket: s3.Bucket;
  readonly knowledgeBase: bedrock.CfnKnowledgeBase;
  readonly dataSource: bedrock.CfnDataSource;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    this.bucket = new s3.Bucket(this, "DocsBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      cors: [
        {
          // CloudFront のドメインを名指しすると、バケット → CloudFront → Web Function → KB → バケット
          // と参照が循環する。S3 の CORS はオリジンにワイルドカードを 1 つ使えるので、CloudFront の
          // ドメイン全体に絞る。署名付き POST の払い出し自体が認証なしの API なので、守りは弱くならない。
          allowedOrigins: ["https://*.cloudfront.net"],
          allowedMethods: [s3.HttpMethods.POST],
          allowedHeaders: ["*"],
          maxAge: 3000,
        },
      ],
    });

    const role = new iam.Role(this, "ServiceRole", {
      assumedBy: new iam.ServicePrincipal("bedrock.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": Aws.ACCOUNT_ID },
          ArnLike: {
            "aws:SourceArn": `arn:${Aws.PARTITION}:bedrock:${Aws.REGION}:${Aws.ACCOUNT_ID}:knowledge-base/*`,
          },
        },
      }),
    });
    role.addToPolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn] }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [this.bucket.arnForObjects(`${DOCS_PREFIX}*`)],
      }),
    );

    this.knowledgeBase = new bedrock.CfnKnowledgeBase(this, "KnowledgeBase", {
      name: `personal-rag-chatbot-${Aws.REGION}`,
      roleArn: role.roleArn,
      knowledgeBaseConfiguration: {
        type: "MANAGED",
        managedKnowledgeBaseConfiguration: { embeddingModelType: "MANAGED" },
      },
    });
    // 作成時にサービスロールの権限で資料を読むので、ポリシーが付いてから作る。
    this.knowledgeBase.node.addDependency(role);

    this.dataSource = new bedrock.CfnDataSource(this, "DataSource", {
      knowledgeBaseId: this.knowledgeBase.attrKnowledgeBaseId,
      name: "docs",
      dataSourceConfiguration: {
        type: "MANAGED_KNOWLEDGE_BASE_CONNECTOR",
        managedKnowledgeBaseConnectorConfiguration: {
          connectorParameters: {
            type: "S3",
            version: "1",
            connectionConfiguration: {
              bucketName: this.bucket.bucketName,
              bucketOwnerAccountId: Aws.ACCOUNT_ID,
            },
            filterConfiguration: { inclusionPrefixes: [DOCS_PREFIX] },
          },
          // 同期で文書が減ったときに、削除の段階を飛ばされて古い文書が索引に残らないようにする。
          deletionProtectionConfiguration: { deletionProtectionStatus: "DISABLED" },
        },
      },
    });
  }
}
