// 可发布内容与内容指纹的判据(纯函数,不 mock)。
//   钉的是事实:哪些字段随发布走、哪些不走;什么样的变化算「改过」、什么样的不算。
import { describe, it, expect } from "vitest";
import {
  ENV_IDENTITY_FIELDS,
  RUNTIME_FIELDS_BY_TYPE,
  RUNTIME_FIELDS_COMMON,
  canonicalJson,
  definitionFingerprint,
  isPortableField,
  portableDefinition,
} from "../portable-definition";

// 行形态照真落库的同步任务 / 作业行写(属性名取自测试账号上真实行的属性清单,值是编的)
const syncRow = () => ({
  userId: "default-user",
  taskId: "task-dev-a1",
  projectId: "proj-x",
  env: "dev",
  lineageId: "task-dev-a1",
  name: "orders 同步",
  datasourceId: "ds-1",
  sourceDatabase: "shop",
  sourceTables: ["orders"],
  targetType: "redshift",
  redshiftConfig: { workgroupName: "wg", database: "dev", schema: "ods", sortKeys: [], distKey: "", distStyle: "auto" },
  s3Config: { tableBucketArn: "", namespace: "", partitionFields: [] },
  syncMode: "incremental",
  writeMode: "merge",
  mergeKeys: ["id"],
  channel: "glue",
  targets: ["tgt_home"],
  cronExpression: "0 2 * * *",
  // —— 以下都是平台回写的 ——
  status: "succeeded",
  glueJobName: "bgp-sync-task-dev-a1",
  lastRunId: "run-9",
  scheduleEnabled: true,
  incrementalValue: "2026-11-25 23:59:59",
  realtimeConfig: { replicationTaskArn: "arn-of-dev-task", startRunId: "r1" },
  integrationArn: "arn-of-dev-integration",
  zeroEtlConfig: { destDb: "x" },
  zeroEtlError: "boom",
  foreignGuardAdoptedAt: "2026-11-20T00:00:00.000Z",
  overwriteConfirmedTables: ["ods.orders"],
  configSavedAt: "2026-11-26T01:00:00.000Z",
  runLockToken: "tok",
  runLockExpiresAt: 1,
  "runLock-tgt_usw2Token": "tok2",
  "runLock-tgt_usw2ExpiresAt": 2,
  deployments: { tgt_home: { ok: true } },
  promotedFrom: "staging",
  promotedAt: "2026-11-01T00:00:00.000Z",
  promotedBy: "someone",
  sourceId: "task-stg",
  sourceVersion: 3,
  sourceContentHash: "abc",
  createdBy: "alice",
  createdBySub: "sub-1",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-26T01:00:00.000Z",
});

describe("可发布内容:用户写的定义随发布走,环境身份 / 发布痕迹 / 运行期状态不走", () => {
  it("同步任务:定义字段全在;增量水位、实时通道与 Zero-ETL 标识、守卫确认记录、运行锁、状态与上次运行一个都不带", () => {
    const def = portableDefinition("sync", syncRow());
    expect(Object.keys(def).sort()).toEqual(
      [
        "channel", "cronExpression", "datasourceId", "mergeKeys", "name", "redshiftConfig", "s3Config", "sourceDatabase",
        "sourceTables", "syncMode", "targetType", "targets", "writeMode",
      ].sort()
    );
    expect(def.cronExpression).toBe("0 2 * * *");
  });

  it("EMR 作业:这个环境的应用标识与建应用的错误不带", () => {
    const def = portableDefinition("engine-job", {
      userId: "default-user", jobId: "j1", env: "dev", name: "J", engine: "emr", script: "print(1)", spec: { a: 1 }, targets: ["tgt_home"],
      applicationId: "app-dev", applicationIdByTarget: { tgt_home: "app-dev" }, applicationCreateError: "x", status: "active",
    });
    expect(Object.keys(def).sort()).toEqual(["engine", "name", "script", "spec", "targets"]);
  });

  it("同一个字段名在别的类型上不是运行期字段时照常带走(清单按类型分,不串)", () => {
    expect(isPortableField("etl-job", "incrementalValue")).toBe(true);
    expect(isPortableField("sync", "incrementalValue")).toBe(false);
    expect(isPortableField("workflow", "applicationId")).toBe(true);
    expect(isPortableField("engine-job", "applicationId")).toBe(false);
  });

  it("不改入参", () => {
    const row = syncRow();
    const before = JSON.stringify(row);
    portableDefinition("sync", row);
    expect(JSON.stringify(row)).toBe(before);
  });

  it("三张清单互不重叠(一个字段只有一个归类)", () => {
    const all = [...ENV_IDENTITY_FIELDS, ...RUNTIME_FIELDS_COMMON, ...Object.values(RUNTIME_FIELDS_BY_TYPE).flat()];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("内容指纹:只有可发布内容变了才变", () => {
  it("运行一次(状态、上次运行、水位、运行锁、保存时刻都变了)⇒ 指纹不变", () => {
    const a = syncRow();
    const b = { ...syncRow(), status: "running", lastRunId: "run-10", incrementalValue: "2026-11-26 10:00:00", runLockToken: "other", configSavedAt: "2026-11-26T09:00:00.000Z", updatedAt: "2026-11-26T09:00:00.000Z" };
    expect(definitionFingerprint("sync", b)).toBe(definitionFingerprint("sync", a));
  });

  it("改了定义里的任何一处(表清单 / 写入方式 / 定时表达式 / 嵌套配置里的一个值)⇒ 指纹变", () => {
    const base = definitionFingerprint("sync", syncRow());
    expect(definitionFingerprint("sync", { ...syncRow(), sourceTables: ["orders", "users"] })).not.toBe(base);
    expect(definitionFingerprint("sync", { ...syncRow(), writeMode: "append" })).not.toBe(base);
    expect(definitionFingerprint("sync", { ...syncRow(), cronExpression: "0 3 * * *" })).not.toBe(base);
    const nested = syncRow();
    nested.redshiftConfig = { ...nested.redshiftConfig, schema: "dwd" };
    expect(definitionFingerprint("sync", nested)).not.toBe(base);
  });

  it("键的先后不同、内容相同 ⇒ 指纹相同;数组的先后不同 ⇒ 指纹不同(数组顺序是内容)", () => {
    const a = { userId: "u", jobId: "j", name: "J", script: "select 1", glueConfig: { a: 1, b: 2 } };
    const b = { glueConfig: { b: 2, a: 1 }, script: "select 1", name: "J", jobId: "j", userId: "u" };
    expect(definitionFingerprint("etl-job", b)).toBe(definitionFingerprint("etl-job", a));
    expect(canonicalJson({ x: [1, 2] })).not.toBe(canonicalJson({ x: [2, 1] }));
  });

  it("两个环境的两份(键、环境、发布痕迹各不相同)内容相同 ⇒ 指纹相同", () => {
    const dev = syncRow();
    const prod = { ...syncRow(), taskId: "task-prod-b2", env: "prod", status: "draft", promotedFrom: "dev", sourceId: "task-dev-a1", sourceVersion: 7, sourceContentHash: "whatever", incrementalValue: undefined };
    expect(definitionFingerprint("sync", prod)).toBe(definitionFingerprint("sync", dev));
  });

  it("快照里的 config(已经去掉键与元字段)与原行 ⇒ 指纹相同", () => {
    const row = syncRow();
    const { userId: _u, taskId: _t, projectId: _p, createdBy: _cb, createdBySub: _cs, createdAt: _ca, updatedAt: _ua, deployments: _d, ...config } = row;
    expect(definitionFingerprint("sync", config)).toBe(definitionFingerprint("sync", row));
  });

  it("编排:只动了画布的瞬时字段(选中 / 拖动 / 量出来的尺寸 / 亚像素位移)⇒ 指纹不变;改了节点数据或连线 ⇒ 变", () => {
    const wf = (nodes: any[], edges: any[]) => ({ userId: "u", workflowId: "w", name: "W", dagDefinition: { nodes, edges } });
    const n1 = { id: "a", type: "sql", position: { x: 10, y: 20 }, data: { sql: "select 1" } };
    const n2 = { id: "b", type: "sql", position: { x: 110, y: 20 }, data: { sql: "select 2" } };
    const e = { id: "e1", source: "a", target: "b" };
    const base = definitionFingerprint("workflow", wf([n1, n2], [e]));
    const jitter = definitionFingerprint("workflow", wf(
      [{ ...n1, selected: true, dragging: false, measured: { width: 180, height: 40 }, position: { x: 10.2, y: 19.8 } }, { ...n2, width: 180, height: 40 }],
      [{ ...e, selected: true, animated: true }]
    ));
    expect(jitter).toBe(base);
    expect(definitionFingerprint("workflow", wf([{ ...n1, data: { sql: "select 3" } }, n2], [e]))).not.toBe(base);
    expect(definitionFingerprint("workflow", wf([n1, n2], []))).not.toBe(base);
    expect(definitionFingerprint("workflow", wf([n1, n2], [{ ...e, sourceHandle: "yes" }]))).not.toBe(base);
  });
});
