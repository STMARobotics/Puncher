import * as cdk from "aws-cdk-lib";
import {
  aws_dynamodb as ddb,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_apigatewayv2 as http,
  aws_apigatewayv2_authorizers as auth,
  aws_apigatewayv2_integrations as integrations,
  aws_iam as iam,
  aws_scheduler as scheduler,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import { resolve } from "node:path";
import type { Config } from "./config";
import {
  activityStream,
  configureActivityPublisher,
  activityOutboxPrefixes,
} from "./activity-publisher";
const projectRoot = resolve(__dirname, "../..");
export class BackendStack extends cdk.Stack {
  readonly table: ddb.Table;
  readonly api: http.HttpApi;
  constructor(scope: Construct, id: string, props: cdk.StackProps, c: Config) {
    super(scope, id, props);
    const prefix = "puncher";
    this.table = new ddb.Table(this, "UserRecords", {
      tableName: c.tableName,
      stream: activityStream(this),
      partitionKey: { name: "pk", type: ddb.AttributeType.STRING },
      sortKey: { name: "sk", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      timeToLiveAttribute: "ttl",
      encryption: ddb.TableEncryption.AWS_MANAGED,
    });
    this.table.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "gsi1pk", type: ddb.AttributeType.STRING },
      sortKey: { name: "gsi1sk", type: ddb.AttributeType.STRING },
      projectionType: ddb.ProjectionType.ALL,
    });
    const create = (
      name: string,
      entry: string,
      handler: string,
      extra: Record<string, string> = {},
    ) => {
      const logGroup = new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/puncher/${name}`,
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
      const f = new nodejs.NodejsFunction(this, name, {
        functionName: `${prefix}-${name.toLowerCase()}`,
        entry: resolve(projectRoot, entry),
        handler,
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: cdk.Duration.seconds(name === "Cleanup" ? 900 : 25),
        logGroup,
        bundling: {
          format: nodejs.OutputFormat.CJS,
          target: "node24",
          minify: true,
          sourceMap: true,
          externalModules: [],
        },
        environment: {
          APP_ENV: "prod",
          TABLE_NAME: this.table.tableName,
          GOOGLE_CLIENT_ID: c.googleClientId,
          ALLOWED_ORIGIN: `https://${c.domain}`,
          STATS_URL: c.statsUrl,
          ...extra,
        },
      });
      return f;
    };
    const humans = create(
      "HumanAuthorizer",
      "service/auth.ts",
      "humanAuthorizer",
    );
    const devices = create(
      "DeviceAuthorizer",
      "service/auth.ts",
      "deviceAuthorizer",
    );
    const staff = create("Staff", "service/api.ts", "handler", {
      API_SCOPE: "staff",
      GOOGLE_CLIENT_SECRET_PARAMETER: "/puncher/google-client-secret",
      GOOGLE_WALLET_CLASS_ID: c.googleWalletClassId,
      GOOGLE_WALLET_SERVICE_ACCOUNT_PARAMETER:
        "/puncher/google-wallet-service-account",
    });
    const kiosk = create("Kiosk", "service/api.ts", "handler", {
      API_SCOPE: "kiosk",
    });
    const cleanup = create("Cleanup", "service/cleanup.ts", "handler");
    const totals = create("ShopTotals", "service/shop-totals.ts", "handler");
    configureActivityPublisher(
      this,
      this.table,
      [staff, kiosk, cleanup],
      "puncher",
    );
    totals.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": [
              "DEVICE#*",
              "USER#*",
              "APP#PUNCHER",
              "SUMMARY#SHOP",
            ],
          },
        },
      }),
    );
    totals.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:ConditionCheckItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": ["USER#*"],
          },
        },
      }),
    );
    totals.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:Query"],
        resources: [this.table.tableArn, `${this.table.tableArn}/index/GSI1`],
        conditions: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": ["USERS", "ATTENDANCE#*"],
          },
        },
      }),
    );
    totals.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:ConditionCheckItem",
        ],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": [
              "DEVICE#*",
              "SUMMARY#SHOP",
              "RATE#device#*",
            ],
          },
        },
      }),
    );
    const permission = (
      f: lambda.Function,
      verbs: string[],
      prefixes?: string[],
      indexes = false,
    ) =>
      f.addToRolePolicy(
        new iam.PolicyStatement({
          actions: verbs.map((x) => `dynamodb:${x}`),
          resources: [
            this.table.tableArn,
            ...(indexes ? [`${this.table.tableArn}/index/*`] : []),
          ],
          ...(prefixes
            ? {
                conditions: {
                  "ForAllValues:StringLike": {
                    "dynamodb:LeadingKeys": prefixes,
                  },
                },
              }
            : {}),
        }),
      );
    permission(humans, ["GetItem"], ["USER#*", "SESSION#*"]);
    permission(devices, ["GetItem"], ["DEVICE#*", "USER#*"]);
    permission(kiosk, ["GetItem", "ConditionCheckItem"], ["USER#*"]);
    permission(
      staff,
      ["GetItem", "Query", "PutItem", "DeleteItem", "ConditionCheckItem"],
      undefined,
      true,
    );
    staff.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:${cdk.Aws.PARTITION}:ssm:${this.region}:${this.account}:parameter/puncher/google-client-secret`,
        ],
      }),
    );
    staff.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "kms:ViaService": `ssm.${this.region}.amazonaws.com`,
            "kms:EncryptionContext:PARAMETER_ARN": `arn:${cdk.Aws.PARTITION}:ssm:${this.region}:${this.account}:parameter/puncher/google-client-secret`,
          },
        },
      }),
    );
    staff.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:${cdk.Aws.PARTITION}:ssm:${this.region}:${this.account}:parameter/puncher/google-wallet-service-account`,
        ],
      }),
    );
    staff.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "kms:ViaService": `ssm.${this.region}.amazonaws.com`,
            "kms:EncryptionContext:PARAMETER_ARN": `arn:${cdk.Aws.PARTITION}:ssm:${this.region}:${this.account}:parameter/puncher/google-wallet-service-account`,
          },
        },
      }),
    );
    permission(
      kiosk,
      ["GetItem", "Query", "PutItem", "DeleteItem", "ConditionCheckItem"],
      [
        "DEVICE#*",
        "ATTENDANCE#*",
        "CARD#*",
        "OP#*",
        "RATE#device#*",
        "SHOP_CLOCK#*",
        "ACTIVE",
        "AUDIT",
        "APP#PUNCHER",
        ...activityOutboxPrefixes(this, "puncher"),
      ],
    );
    permission(
      cleanup,
      ["GetItem", "Query", "PutItem", "DeleteItem", "ConditionCheckItem"],
      [
        "ACTIVE",
        "ATTENDANCE#*",
        "AUDIT",
        ...activityOutboxPrefixes(this, "puncher"),
      ],
    );
    const humanAuth = new auth.HttpLambdaAuthorizer("HumanAuth", humans, {
      identitySource: ["$request.header.Cookie"],
      responseTypes: [auth.HttpLambdaResponseType.SIMPLE],
      resultsCacheTtl: cdk.Duration.seconds(0),
    });
    const deviceAuth = new auth.HttpLambdaAuthorizer("DeviceAuth", devices, {
      identitySource: [],
      responseTypes: [auth.HttpLambdaResponseType.SIMPLE],
      resultsCacheTtl: cdk.Duration.seconds(0),
    });
    this.api = new http.HttpApi(this, "Api", {
      apiName: `${prefix}-api`,
      createDefaultStage: true,
    });
    const staffIntegration = new integrations.HttpLambdaIntegration(
      "StaffIntegration",
      staff,
    );
    const kioskIntegration = new integrations.HttpLambdaIntegration(
      "KioskIntegration",
      kiosk,
    );
    // Opt-in service route. Reuse Staff, with its own token, never human/kiosk cookies.
    const battlestationParameter = this.node.tryGetContext(
      "battlestationTokenParameter",
    );
    if (
      battlestationParameter !== undefined &&
      battlestationParameter !== false
    ) {
      if (battlestationParameter !== "/puncher/battlestation-api-token")
        throw new Error(
          "Use /puncher/battlestation-api-token for the BattleStation service token.",
        );
      const parameterArn = `arn:${cdk.Aws.PARTITION}:ssm:${this.region}:${this.account}:parameter${battlestationParameter}`;
      staff.addEnvironment(
        "BATTLESTATION_TOKEN_PARAMETER",
        battlestationParameter,
      );
      staff.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter"],
          resources: [parameterArn],
        }),
      );
      staff.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["kms:Decrypt"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "kms:ViaService": `ssm.${this.region}.amazonaws.com`,
              "kms:EncryptionContext:PARAMETER_ARN": parameterArn,
            },
          },
        }),
      );
      this.api.addRoutes({
        path: "/api/integrations/battlestation/v1/snapshot",
        methods: [http.HttpMethod.GET],
        integration: staffIntegration,
      });
    }
    this.api.addRoutes({
      path: "/api/kiosk/{proxy+}",
      methods: [http.HttpMethod.ANY],
      integration: kioskIntegration,
      authorizer: deviceAuth,
    });
    this.api.addRoutes({
      path: "/api/kiosk/totals",
      methods: [http.HttpMethod.GET],
      integration: new integrations.HttpLambdaIntegration(
        "TotalsIntegration",
        totals,
      ),
      authorizer: deviceAuth,
    });
    this.api.addRoutes({
      path: "/api/kiosk/end",
      methods: [http.HttpMethod.POST],
      integration: kioskIntegration,
    });
    for (const [path, method] of [
      ["/api/kiosk/activate", http.HttpMethod.POST],
      ["/api/auth/login", http.HttpMethod.GET],
      ["/api/auth/callback", http.HttpMethod.GET],
      ["/api/auth/logout", http.HttpMethod.POST],
      ["/api/wallet/save", http.HttpMethod.GET],
    ] as const)
      this.api.addRoutes({
        path,
        methods: [method],
        integration: staffIntegration,
        ...(path === "/api/wallet/save" ? { authorizer: humanAuth } : {}),
      });
    this.api.addRoutes({
      path: "/api/health",
      methods: [http.HttpMethod.GET],
      integration: kioskIntegration,
    });
    for (const path of [
      "/api/me",
      "/api/events",
      "/api/events/{proxy+}",
      "/api/admin/{proxy+}",
      "/api/mentor/{proxy+}",
    ])
      this.api.addRoutes({
        path,
        methods: [http.HttpMethod.ANY],
        integration: staffIntegration,
        authorizer: humanAuth,
      });
    const stage = this.api.defaultStage!.node.defaultChild as http.CfnStage;
    stage.defaultRouteSettings = {
      throttlingBurstLimit: 30,
      throttlingRateLimit: 20,
      detailedMetricsEnabled: false,
    };
    const schedulerRole = new iam.Role(this, "SchedulerRole", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": this.account } },
      }),
    });
    cleanup.grantInvoke(schedulerRole);
    new scheduler.CfnSchedule(this, "Midnight", {
      name: `${prefix}-midnight`,
      scheduleExpression: "cron(0 0 * * ? *)",
      scheduleExpressionTimezone: "America/Chicago",
      flexibleTimeWindow: { mode: "OFF" },
      target: {
        arn: cleanup.functionArn,
        roleArn: schedulerRole.roleArn,
        retryPolicy: {
          maximumEventAgeInSeconds: 3600,
          maximumRetryAttempts: 2,
        },
        input: "{}",
      },
    });
    // Keep retries deliberately small: recoverability is not allowed to outrank low cost.
    cleanup.configureAsyncInvoke({
      retryAttempts: 2,
      maxEventAge: cdk.Duration.hours(6),
    });
    new cdk.CfnOutput(this, "TableName", { value: this.table.tableName });
    new cdk.CfnOutput(this, "TableArn", { value: this.table.tableArn });
    new cdk.CfnOutput(this, "TableRegion", { value: this.region });
    new cdk.CfnOutput(this, "ApiEndpoint", { value: this.api.apiEndpoint });
  }
}
