import { type App, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import type { IConstruct } from "constructs";

/** AWS Solutions のルールで合成時に検査する。除外していない指摘があると合成が失敗する。 */
export function enableNag(app: App): void {
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
}

/** 指摘を 1 件ずつ、理由を添えて除外する（cdk-nag v3 は接頭辞でまとめて除外できない）。 */
export function acknowledge(scope: IConstruct, reason: string, ids: string[]): void {
  for (const id of ids) Validations.of(scope).acknowledge({ id, reason });
}
