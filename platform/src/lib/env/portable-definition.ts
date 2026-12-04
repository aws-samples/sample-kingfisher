// 「发布到环境」时带到目标环境的那份定义(下称**可发布内容**)的唯一作者,和它的内容指纹。
//
// 【缺陷原形(2026-11-26 读代码)】可发布内容原来 = 资源行去掉键、元字段与一张手写的排除清单。平台在运行期回写到行上的字段
//   (运行锁、同步任务的增量水位与实时通道标识、EMR 作业的应用标识……)不在清单里 ⇒ 一起被拷到目标环境那一份:
//   目标环境的同步任务从源环境的水位读起,目标环境的 EMR 作业拿着源环境的应用标识。新增一个运行期回写字段时,没有任何东西提醒人来登记。
// 【规则】行上的字段分三类:
//   ① 环境身份与发布痕迹 —— 每个环境那一份各有各的,不随发布走;
//   ② 运行期状态 —— 平台在运行 / 发布调度 / 启停通道时回写的,不随发布走(目标环境那一份保持自己的,新建的那一份从头开始);
//   ③ 其余 = 用户写的定义,随发布走。
//   判据钉住:平台代码里对这五张资源表的字面回写字段,必须在 ① / ② 或「回写但属于定义」的清单里,新字段不归类即红。
// 【指纹】「是不是同一份内容」按内容认,不按版本号认(每次保存都多一个版本号,哪怕什么都没改):
//   可发布内容规范化(键排序;编排画布按 `lib/workflow/normalize-dag.ts` 的口径,与编排页判断「有没有未保存的改动」同一份)后取 sha256。
import { createHash } from "node:crypto";
import { getResourceConfig, type ResourceType } from "@/lib/versions/version-service";
import { normalizedDag } from "@/lib/workflow/normalize-dag";

/** ① 环境身份与发布痕迹。 */
export const ENV_IDENTITY_FIELDS: readonly string[] = [
  "env",
  "lineageId",
  "promotedFrom",
  "promotedAt",
  "promotedBy",
  "sourceId",
  "sourceVersion",
  "sourceContentHash",
  // 发布完那一刻这一份自己的内容指纹(用来认「发布之后有没有在这个环境里被直接改过」)
  "targetContentHash",
];

/** ② 运行期状态:五类对象都有的。 */
export const RUNTIME_FIELDS_COMMON: readonly string[] = [
  "status",
  "glueJobName",
  "airflowDagId",
  "glueJobRunId",
  "lastRunId",
  "lastRunStatus",
  "lastRunAt",
  "testResult",
  "downstreamFired",
  "scheduleEnabled",
];

/** ② 运行期状态:各类对象自己的。 */
export const RUNTIME_FIELDS_BY_TYPE: Readonly<Record<ResourceType, readonly string[]>> = {
  sync: [
    // 增量水位:每次成功的增量运行往前推,不随发布走。定义里的起始值(`incrementalConfig.startValue`)随定义走:
    //   目标环境那一份还没有水位时从它读起(`lib/sync/incremental-defaults.ts`),已有水位的那一份不动
    "incrementalValue",
    // 实时通道在这个环境里的端点 / 复制任务标识、启动阶段与错误
    "realtimeConfig",
    // Zero-ETL 集成在这个环境里的标识、配置回执与错误
    "integrationArn",
    "zeroEtlConfig",
    "zeroEtlError",
    // 「目标表不是平台建的」那道守卫在这个环境里的确认记录(确认的是这个环境的那张表)
    "foreignGuardAdoptedAt",
    "overwriteConfirmedTables",
    // 最近一次保存配置的时刻(页面草稿用它判断草稿是否过期)
    "configSavedAt",
  ],
  "engine-job": [
    // 这个环境里的 EMR Serverless 应用标识与上一次建应用的错误
    "applicationId",
    "applicationIdByTarget",
    "applicationCreateError",
  ],
  "etl-job": [],
  workflow: [],
  "redshift-task": [],
};

/**
 * 平台代码用字面更新表达式回写、但属于用户写的定义的字段(随发布走)。登记在这里是为了让判据分得清
 * 「回写的运行期状态忘了归类」与「回写的就是定义」:
 *   · `cronExpression`:调度配置页填的定时表达式(启用标记 `scheduleEnabled` 是运行期状态,不随发布走)。
 */
export const WRITTEN_BACK_DEFINITION_FIELDS: readonly string[] = ["cronExpression"];

/** ② 运行锁:属性名按执行区 / 节点拼出来(`lib/etl/run-lock.ts`),只能按形态认。 */
export function isRunLockField(field: string): boolean {
  return field.startsWith("runLock");
}

/** 这个字段随不随「发布到环境」走。 */
export function isPortableField(type: ResourceType, field: string): boolean {
  return (
    !ENV_IDENTITY_FIELDS.includes(field) &&
    !RUNTIME_FIELDS_COMMON.includes(field) &&
    !RUNTIME_FIELDS_BY_TYPE[type].includes(field) &&
    !isRunLockField(field)
  );
}

/**
 * 一行资源(或它的一版快照里的 `config`)的可发布内容:去掉键与元字段(版本服务的口径),再去掉 ① ②。
 * 返回的是新对象,不改入参。
 */
export function portableDefinition(type: ResourceType, row: Record<string, any>): Record<string, any> {
  const cfg = getResourceConfig(type, row);
  for (const k of Object.keys(cfg)) if (!isPortableField(type, k)) delete cfg[k];
  return cfg;
}

/** 键排序、去掉 undefined 的 JSON(数组保持顺序)。 */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : norm(x)));
    if (v instanceof Set) return Array.from(v).map(norm).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x !== undefined) out[k] = norm(x);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

/** 指纹用的规整:画布只留定义(节点 id / 类型 / 位置取整 / 数据、边的端点与出口),选中 / 拖动 / 尺寸这些瞬时字段不算改动。 */
function normalizedForFingerprint(type: ResourceType, def: Record<string, any>): Record<string, any> {
  if (type !== "workflow" || !def.dagDefinition || typeof def.dagDefinition !== "object") return def;
  const dag = def.dagDefinition as { nodes?: unknown; edges?: unknown };
  return {
    ...def,
    dagDefinition: normalizedDag(Array.isArray(dag.nodes) ? dag.nodes : [], Array.isArray(dag.edges) ? dag.edges : []),
  };
}

/** 可发布内容的指纹(sha256 十六进制)。两行资源指纹相同 ⇔ 发布过去的内容相同。 */
export function definitionFingerprint(type: ResourceType, row: Record<string, any>): string {
  const def = normalizedForFingerprint(type, portableDefinition(type, row));
  return createHash("sha256").update(canonicalJson(def), "utf8").digest("hex");
}
