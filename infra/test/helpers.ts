import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import type { AppConfig } from "../lib/config";
import { buildApp } from "../lib/build";

/** cdk.json の context（feature flag）を、テストの App にも同じく効かせる。 */
export function cdkJsonContext(): Record<string, unknown> {
  const cdkJson = JSON.parse(readFileSync(join(import.meta.dirname, "..", "cdk.json"), "utf8")) as {
    context: Record<string, unknown>;
  };
  return cdkJson.context;
}

export function fakeArtifacts() {
  const root = mkdtempSync(join(tmpdir(), "prc-"));
  const agentDir = join(root, "agent");
  const webDir = join(root, "web");
  mkdirSync(agentDir);
  mkdirSync(join(webDir, "public"), { recursive: true });
  writeFileSync(join(agentDir, "main.py"), "print('stub')\n");
  writeFileSync(join(webDir, "index.js"), "module.exports = {};\n");
  writeFileSync(join(webDir, "public", "index.html"), "<!doctype html>\n");
  return { agentDir, webDir };
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    modelId: "jp.anthropic.claude-haiku-5-5",
    webRateLimit: 100,
    webMaxEnvironments: 2,
    artifacts: fakeArtifacts(),
    ...overrides,
  };
}

export function synth(overrides: Partial<AppConfig> = {}) {
  const app = new App({ context: cdkJsonContext() });
  const stack = buildApp(app, testConfig(overrides));
  return { app, stack, template: Template.fromStack(stack) };
}

export type Resource = { Type: string; Properties: Record<string, any> };

export function resourcesOf(template: Template, type: string): Resource[] {
  return Object.values(template.findResources(type)) as Resource[];
}

/** IAM のポリシーの文を、ロールの論理 ID ごとに集める。 */
export function statementsForRole(template: Template, roleLogicalId: string): any[] {
  const policies = Object.values(template.findResources("AWS::IAM::Policy")) as Resource[];
  const inline = (
    Object.entries(template.findResources("AWS::IAM::Role")) as Array<[string, Resource]>
  )
    .filter(([id]) => id === roleLogicalId)
    .flatMap(([, role]) => role.Properties.Policies ?? [])
    .flatMap((p: any) => p.PolicyDocument.Statement);
  const attached = policies
    .filter((p) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleLogicalId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);
  return [...inline, ...attached];
}

export function logicalIdOf(template: Template, type: string, match: (r: Resource) => boolean) {
  const found = (Object.entries(template.findResources(type)) as Array<[string, Resource]>).filter(
    ([, r]) => match(r),
  );
  if (found.length !== 1) throw new Error(`expected one ${type}, found ${found.length}`);
  return found[0]![0];
}

export const actionsOf = (statement: any): string[] =>
  Array.isArray(statement.Action) ? statement.Action : [statement.Action];
