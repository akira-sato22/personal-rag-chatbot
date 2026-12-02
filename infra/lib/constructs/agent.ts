import { Duration, Stack } from "aws-cdk-lib";
import * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { modelInvokeArns } from "../config";

export interface AgentProps {
  agentDir: string;
  modelId: string;
  gateway: agentcore.Gateway;
}

const MODEL_INVOKE_ACTIONS = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"];

/** Strands Agents のエージェントを載せる AgentCore Runtime。 */
export class Agent extends Construct {
  readonly runtime: agentcore.Runtime;

  constructor(scope: Construct, id: string, { agentDir, modelId, gateway }: AgentProps) {
    super(scope, id);
    const stack = Stack.of(this);

    this.runtime = new agentcore.Runtime(this, "Runtime", {
      runtimeName: "personal_rag_chatbot",
      description: "Personal RAG chatbot agent (Strands Agents)",
      agentRuntimeArtifact: agentcore.AgentRuntimeArtifact.fromCodeAsset({
        path: agentDir,
        runtime: agentcore.AgentCoreRuntime.PYTHON_3_12,
        entrypoint: ["main.py"],
      }),
      networkConfiguration: agentcore.RuntimeNetworkConfiguration.usingPublicNetwork(),
      lifecycleConfiguration: {
        idleRuntimeSessionTimeout: Duration.seconds(900),
        maxLifetime: Duration.seconds(7200),
      },
      environmentVariables: {
        MODEL_ID: modelId,
        // Strands はリージョンが無いと us-west-2 を使い、jp. のプロファイルを呼べないため明示する。
        BEDROCK_REGION: stack.region,
        GATEWAY_URL: gateway.gatewayUrl!,
      },
    });

    this.runtime.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["bedrock-agentcore:InvokeGateway"],
        resources: [gateway.gatewayArn],
      }),
    );

    const model = modelInvokeArns(modelId, stack.account);
    this.runtime.addToRolePolicy(
      new iam.PolicyStatement({ actions: MODEL_INVOKE_ACTIONS, resources: [model.profileArn] }),
    );
    this.runtime.addToRolePolicy(
      new iam.PolicyStatement({
        actions: MODEL_INVOKE_ACTIONS,
        resources: model.foundationModelArns,
        conditions: { StringEquals: { "bedrock:InferenceProfileArn": model.profileArn } },
      }),
    );
  }
}
