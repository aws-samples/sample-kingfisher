// OpenMetadata 加固的离线判据(CDK assertions,不碰 AWS):
//   ① OM 的 CloudFront 挂 WAF(OM 专用 ACL,不是平台那张)且回源带校验头;
//   ② ALB 监听器默认 403,只有带对回源头的规则才转发;
//   ③ 管理员口令 / 回源校验值两件密钥都 RETAIN;
//   ④ OM 专用 ACL 不含平台那张的体积限制 / 限速(否则会拦掉平台推给 OM 的大请求体与批量推送);
//   ⑥⑦ 服务端与采集任务的镜像都从本账号自己的 ECR 拉,不直接引用第三方镜像仓库;构建自各自那份 Dockerfile、架构 linux/amd64。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as kms from "aws-cdk-lib/aws-kms";
import { Template, Match } from "aws-cdk-lib/assertions";
import { WafStack } from "../../lib/waf-stack";
import { OmDatabaseStack } from "../../lib/om-database-stack";
import { OmServiceStack } from "../../lib/om-service-stack";
import { OmIngestionStack } from "../../lib/om-ingestion-stack";

const fails: string[] = [];
const check = (name: string, fn: () => void) => { try { fn(); console.log(`  ok  ${name}`); } catch (e) { fails.push(name); console.log(`  ✗  ${name}: ${String((e as Error).message).split("\n")[0].slice(0, 300)}`); } };

const env = { account: "123456789012", region: "us-east-1" };
const secretArn = (name: string) => `arn:aws:secretsmanager:${env.region}:${env.account}:secret:${name}-AbCdEf`;
const app = new cdk.App();
const vpcIn = (stack: cdk.Stack) => new ec2.Vpc(stack, "Vpc", { availabilityZones: ["us-east-1a", "us-east-1b"], natGateways: 1 });
const base = new cdk.Stack(app, "Base", { env });
const vpc = vpcIn(base);
const key = new kms.Key(base, "Key");
const waf = new WafStack(app, "Waf", { env });
const db = new OmDatabaseStack(app, "OmDb", { env, vpc, dataKey: key });
const om = new OmServiceStack(app, "Om", { env, vpc, db: db.db, searchEndpoint: "search.example", webAclArn: waf.omWebAclArn });
const t = Template.fromStack(om);
const w = Template.fromStack(waf);

check("① CloudFront 挂 WAF 且回源带校验头", () => {
  t.hasResourceProperties("AWS::CloudFront::Distribution", {
    DistributionConfig: Match.objectLike({
      WebACLId: Match.anyValue(),
      Origins: Match.arrayWith([Match.objectLike({ OriginCustomHeaders: Match.arrayWith([Match.objectLike({ HeaderName: "X-Bgp-Origin-Verify" })]) })]),
    }),
  });
});
check("② ALB 监听器默认 403", () => {
  t.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
    DefaultActions: [Match.objectLike({ Type: "fixed-response", FixedResponseConfig: Match.objectLike({ StatusCode: "403" }) })],
  });
});
check("② 只有带对回源头的规则才转发", () => {
  t.hasResourceProperties("AWS::ElasticLoadBalancingV2::ListenerRule", {
    Conditions: Match.arrayWith([Match.objectLike({ Field: "http-header", HttpHeaderConfig: Match.objectLike({ HttpHeaderName: "X-Bgp-Origin-Verify" }) })]),
    Actions: Match.arrayWith([Match.objectLike({ Type: "forward" })]),
  });
});
check("③ 两件密钥都 RETAIN(管理员口令 + 回源校验值)", () => {
  const secrets = t.findResources("AWS::SecretsManager::Secret");
  const byName = Object.values(secrets).map((r: any) => [r.Properties?.Name, r.DeletionPolicy, r.UpdateReplacePolicy]);
  for (const n of ["bgp/om/admin-password", "bgp/om/origin-verify"]) {
    const hit = byName.find((x) => x[0] === n);
    if (!hit) throw new Error(`没有密钥 ${n}`);
    if (hit[1] !== "Retain" || hit[2] !== "Retain") throw new Error(`${n} 不是 Retain(${hit[1]}/${hit[2]})`);
  }
});
check("④ OM 专用 ACL:只有 IP 信誉 + 已知恶意输入,无体积限制 / 限速", () => {
  const acls = Object.values(w.findResources("AWS::WAFv2::WebACL")) as any[];
  const omAcl = acls.find((a) => a.Properties.Name === "bgp-openmetadata-waf");
  if (!omAcl) throw new Error("没有 bgp-openmetadata-waf");
  const rules = omAcl.Properties.Rules.map((r: any) => r.Statement?.ManagedRuleGroupStatement?.Name || (r.Statement?.RateBasedStatement ? "RATE" : "?"));
  const want = ["AWSManagedRulesAmazonIpReputationList", "AWSManagedRulesKnownBadInputsRuleSet"];
  if (JSON.stringify(rules.sort()) !== JSON.stringify(want.sort())) throw new Error(`规则=${JSON.stringify(rules)}`);
});
// OM 库引擎 MySQL 8.4(RDS 标准支持,消掉 8.0 的扩展支持费)+ 允许大版本原地升级(没有它 CloudFormation 拒绝版本变更、整栈回滚)。
//   钉 "8.4" 这个字面:它是「只钉大版本、小版本由 RDS 选」的口径;谁把它改回 8.0 或钉死某个小版本都要在这里显式改。
check("⑤:OM 库引擎 MySQL 8.4 且 AllowMajorVersionUpgrade(存量 8.0 实例原地升上来)", () => {
  Template.fromStack(db).hasResourceProperties("AWS::RDS::DBInstance", {
    Engine: "mysql",
    EngineVersion: "8.4",
    AllowMajorVersionUpgrade: true,
    MultiAZ: true,
    DBInstanceIdentifier: "bgp-openmetadata-db",
  });
});

// 镜像来源:合成出来的容器定义里,镜像必须是本账号本区 ECR 里的 CDK 资产(仓库名由引导栈定),不是第三方仓库的地址。
//   模板里只看得到一个散列值 ⇒ 再拿它去资产清单里找回构建目录与架构,读那份真正会被构建的 Dockerfile。
const OWN_ECR = `${env.account}.dkr.ecr.${env.region}.`;
const containersOf = (stack: cdk.Stack) =>
  Object.values(Template.fromStack(stack).findResources("AWS::ECS::TaskDefinition")).flatMap((r: any) => r.Properties.ContainerDefinitions as any[]);
const assertOwnImage = (owner: cdk.App, stack: cdk.Stack, c: any, kind: "server" | "ingestion") => {
  const image = JSON.stringify(c.Image);
  if (!image.includes(OWN_ECR) || !image.includes("container-assets")) throw new Error(`${c.Name} 的镜像=${image}`);
  const dir = owner.synth().directory;
  const assets = JSON.parse(readFileSync(join(dir, `${stack.artifactId}.assets.json`), "utf8")).dockerImages as Record<string, any>;
  const hit = Object.entries(assets).find(([hash]) => image.includes(hash));
  if (!hit) throw new Error(`${c.Name} 的镜像在资产清单里找不到:${image}`);
  const { directory, dockerFile, platform } = hit[1].source;
  const built = readFileSync(join(dir, directory, dockerFile ?? "Dockerfile"), "utf8");
  const want = readFileSync(join(__dirname, "..", "..", "images", `openmetadata-${kind}`, "Dockerfile"), "utf8");
  if (built !== want) throw new Error(`${c.Name} 构建自 ${directory},不是 infra/images/openmetadata-${kind} 那一份`);
  if (platform !== "linux/amd64") throw new Error(`${c.Name} 的构建架构=${platform}`);
};
check("⑥ 服务端镜像在本账号的 ECR、构建自 server 那一份,启动参数没变、入口用镜像自带的", () => {
  const cs = containersOf(om);
  if (cs.length !== 1) throw new Error(`容器数=${cs.length}`);
  assertOwnImage(app, om, cs[0], "server");
  const want = ["-c", "./bootstrap/openmetadata-ops.sh migrate && /openmetadata-start.sh"];
  if (JSON.stringify(cs[0].Command) !== JSON.stringify(want)) throw new Error(`启动参数=${JSON.stringify(cs[0].Command)}`);
  if (cs[0].EntryPoint !== undefined) throw new Error(`入口被覆盖=${JSON.stringify(cs[0].EntryPoint)}`);
});
check("⑦ 采集任务的镜像都在本账号的 ECR、构建自 ingestion 那一份,且是同一个", () => {
  // 自己的 App:同一个 App 只认第一次合成,上面已经合成过,之后加的栈取不到。采集栈按上下文门控,三个值缺一个就拒绝合成。
  const own = new cdk.App({
    context: {
      "openmetadata-url": "https://om.example",
      "om-bot-secret-arn": secretArn("bgp/om/ingestion-bot-token"),
      "rs-admin-secret-arn": secretArn("redshift-admin"),
    },
  });
  const ingest = new OmIngestionStack(own, "OmIngest", { env, vpc: vpcIn(new cdk.Stack(own, "IngestBase", { env })) });
  const cs = containersOf(ingest);
  // 六类采集(redshift / glue / s3 / s3tables / sources / profiler)各一个任务定义
  if (cs.length !== 6) throw new Error(`采集容器数=${cs.length}`);
  cs.forEach((c) => assertOwnImage(own, ingest, c, "ingestion"));
  if (new Set(cs.map((c) => JSON.stringify(c.Image))).size !== 1) throw new Error("六个采集任务的镜像不是同一个");
});

if (fails.length) { console.log(`❌ OM 加固判据红 ${fails.length} 条`); process.exit(1); }
console.log("✅ OM 加固判据全过");
