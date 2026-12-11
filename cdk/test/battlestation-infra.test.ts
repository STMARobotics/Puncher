import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { expect, it } from "vitest";
import { BackendStack } from "../lib/backend-stack";
import { config } from "../lib/config";

it("adds only an opt-in service route and scoped token access, reusing Staff and the existing table", () => {
  const synth = (enabled: boolean) => {
    const app = new App({
      context: enabled
        ? { battlestationTokenParameter: "/puncher/battlestation-api-token" }
        : {},
    });
    return Template.fromStack(
      new BackendStack(
        app,
        enabled ? "connected" : "disabled",
        { env: { account: config.account, region: "us-east-2" } },
        config,
      ),
    );
  };
  const disabled = synth(false),
    enabled = synth(true);
  const route = "GET /api/integrations/battlestation/v1/snapshot";
  expect(JSON.stringify(disabled.toJSON())).not.toContain(route);
  expect(JSON.stringify(disabled.toJSON())).not.toContain(
    "battlestation-api-token",
  );
  const routes = Object.values(
    enabled.findResources("AWS::ApiGatewayV2::Route"),
  ) as any[];
  expect(routes.filter((r) => r.Properties.RouteKey === route)).toHaveLength(1);
  // Authorization is mandatory inside battlestationApi, independent of human/kiosk cookies.
  expect(
    routes.find((r) => r.Properties.RouteKey === route).Properties
      .AuthorizationType,
  ).toBe("NONE");
  for (const type of [
    "AWS::Lambda::Function",
    "AWS::DynamoDB::Table",
    "AWS::Scheduler::Schedule",
    "AWS::Logs::LogGroup",
  ])
    expect(Object.keys(enabled.findResources(type))).toHaveLength(
      Object.keys(disabled.findResources(type)).length,
    );
  const functions = Object.entries(
    enabled.findResources("AWS::Lambda::Function"),
  ) as [string, any][];
  for (const [id, fn] of functions)
    expect(
      fn.Properties.Environment?.Variables?.BATTLESTATION_TOKEN_PARAMETER,
    ).toBe(
      id.startsWith("Staff") ? "/puncher/battlestation-api-token" : undefined,
    );
  const policies = Object.entries(
    enabled.findResources("AWS::IAM::Policy"),
  ) as [string, any][];
  for (const [id, policy] of policies) {
    const tokenGrants = policy.Properties.PolicyDocument.Statement.filter(
      (s: any) => JSON.stringify(s).includes("battlestation-api-token"),
    );
    if (!id.startsWith("Staff")) expect(tokenGrants).toHaveLength(0);
    else {
      expect(
        [...new Set(tokenGrants.flatMap((s: any) => [s.Action].flat()))].sort(),
      ).toEqual(["kms:Decrypt", "ssm:GetParameter"]);
      expect(JSON.stringify(tokenGrants)).not.toContain("dynamodb:");
    }
  }
  enabled.resourceCountIs("AWS::SSM::Parameter", 0);
}, 60000);
