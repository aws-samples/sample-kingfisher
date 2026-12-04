// 多环境晋升服务 (v1.6.0)
//
// Promote a config resource from one environment to another within the same project.
// Each environment holds an independent physical resource; the same logical resource is
// tied across environments by `lineageId`. Promoting copies the AUTHORED definition (script,
// DAG, cron, mapping, ...) but NOT env-specific runtime bindings (Glue job name, Airflow DAG
// id, last-run state) — those are (re)created when the promoted resource is published/run in
// its own environment, so e.g. prod never triggers dev's Glue job.
//
// Promotion into a protected environment (prod) goes through the module-13 approval flow
// (type "deploy"); see /api/promote and /api/approvals/[id].
//
// 「随发布走的是哪些字段」与「是不是同一份内容」的唯一作者是 `portable-definition.ts`;
// 「同一对象同一目标环境在途只有一张审批单」的唯一作者是 `promote-request.ts`。

import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "@/lib/aws/dynamodb";
import { scanAll } from "@/lib/aws/read-all";
import { ulid } from "ulid";
import {
  ResourceType,
  loadResource,
  getResourceMeta,
  getVersion,
  snapshotVersion,
  currentDefinitionVersion,
} from "@/lib/versions/version-service";
import { DEFAULT_ENV, DEFAULT_PROJECT_ID, ENVS } from "@/lib/projects/constants";
import { listApprovals, type Approval } from "@/lib/projects/project-service";
import { definitionFingerprint, portableDefinition } from "./portable-definition";
import { DEPLOY_APPROVAL_TYPE, type DeployApprovalPayload } from "./promote-request";
import { initialWatermarkOf } from "@/lib/sync/incremental-defaults";

const PARTITION = "default-user";

// Find the resource that represents the same logical resource (lineageId) in `env` within a
// project. Low volume → Scan+filter, consistent with the list endpoints.
export async function findTargetByLineage(
  type: ResourceType,
  projectId: string,
  lineageId: string,
  env: string
): Promise<Record<string, any> | null> {
  const m = getResourceMeta(type);
  // 读到完为止:只读第一页时,目标环境那一份落在后面的页里就找不到 ⇒ 每次发布都再建一份
  const Items = await scanAll({
    TableName: m.table,
    FilterExpression: "lineageId = :lid AND #env = :env AND projectId = :pid",
    ExpressionAttributeNames: { "#env": "env" },
    ExpressionAttributeValues: { ":lid": lineageId, ":env": env, ":pid": projectId },
  });
  return (Items[0] as Record<string, any>) || null;
}

export interface PromoteResult {
  created: boolean;
  targetId: string;
  fromEnv: string;
  toEnv: string;
  lineageId: string;
  // 页面要告诉用户「发了哪一版、什么时候」
  promotedAt: string;
  sourceId: string;
  sourceVersion: number;
}

/** 发布之前要回答的事:这个对象在哪条链上、要发布的内容是哪一份、目标环境是不是已经是它。只读。 */
export interface PromotionPlan {
  fromEnv: string;
  projectId: string;
  lineageId: string;
  /** 源对象此刻可发布内容的指纹 */
  contentHash: string;
  /** 目标环境里同一条链的那一份(null = 还没发布过) */
  target: Record<string, any> | null;
  /** 目标环境那一份上次发布的就是这份内容、而且发布之后没有在目标环境里被直接改过(升级前发布的没有记指纹 ⇒ false) */
  upToDate: boolean;
}

/**
 * 目标环境那一份(`target`)现在是不是「就是这份内容」(`contentHash` = 源对象此刻的内容指纹):
 *   上次发布过去的是这份内容,**而且**那一份自发布以来没有在目标环境里被直接改过。
 * 只看前一半不够(2026-11-27 读代码):有人在目标环境直接改了那一份之后,源环境没改就再也发布不回去 —— 页面说「已是这份内容」,其实不是。
 * 「没被直接改过」的认法:发布那一刻记下目标那一份的内容指纹(`targetContentHash`),现在再算一次,相同才算。
 *   不直接拿目标那一份与源对象比:目标环境可以有源环境没有的配置项(在目标环境单独填的),它们不随发布走也不被清掉,两边本来就不要求逐项相同。
 * 发布时还没有记这枚指纹的(升级前发布的)⇒ 只看前一半,与此前相同。
 */
export function targetIsThisContent(type: ResourceType, target: Record<string, any> | null, contentHash: string): boolean {
  if (!target || typeof target.sourceContentHash !== "string" || target.sourceContentHash !== contentHash) return false;
  if (typeof target.targetContentHash !== "string") return true;
  return definitionFingerprint(type, target) === target.targetContentHash;
}

export async function planPromotion(type: ResourceType, source: Record<string, any>, toEnv: string): Promise<PromotionPlan> {
  const m = getResourceMeta(type);
  const fromEnv: string = source.env || DEFAULT_ENV;
  const projectId: string = source.projectId || DEFAULT_PROJECT_ID;
  const lineageId: string = source.lineageId || source[m.sk];
  const contentHash = definitionFingerprint(type, source);
  const target = await findTargetByLineage(type, projectId, lineageId, toEnv);
  const upToDate = targetIsThisContent(type, target, contentHash);
  return { fromEnv, projectId, lineageId, contentHash, target, upToDate };
}

/** 要发布的内容拿不到:源对象没了、审批单记下的那一版不在版本记录里、或那一版的内容与申请时记下的指纹对不上(不许静默发布别的内容)。 */
export class PromoteContentUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PromoteContentUnavailable";
  }
}

export interface PromotePin {
  /** 发布源对象的这一版(版本快照表);不给 = 发布此刻的最新定义 */
  version: number;
  /** 申请时记下的内容指纹;给了就核对快照内容确实是它 */
  contentHash?: string;
}

/** 这次发布要带过去的内容(只读):钉了版本就取那一版快照,否则取此刻的行。 */
async function contentToPromote(type: ResourceType, sourceId: string, pin?: PromotePin) {
  const source = await loadResource(type, sourceId);
  if (!source) throw new PromoteContentUnavailable("源资源不存在");
  let content: Record<string, any> = source;
  let sourceVersion: number;
  if (pin) {
    const snap = await getVersion(type, sourceId, pin.version);
    if (!snap?.config) throw new PromoteContentUnavailable(`申请发布的那一版(v${pin.version})已经不在版本记录里,没有发布;请申请人先撤回这张申请、再重新申请`);
    content = snap.config as Record<string, any>;
    sourceVersion = pin.version;
  } else {
    // 发的是源资源的第几版(快照表是版本的唯一真值源;没快照过 = 0)
    sourceVersion = await currentDefinitionVersion(type, sourceId).catch(() => 0);
  }
  const contentHash = definitionFingerprint(type, content);
  if (pin?.contentHash && pin.contentHash !== contentHash) {
    throw new PromoteContentUnavailable(`申请发布的那一版(v${pin.version})的内容与申请时记下的不一致,没有发布;请申请人先撤回这张申请、再重新申请`);
  }
  return { source, config: portableDefinition(type, content), sourceVersion, contentHash };
}

/** 批准之前的零写预检:钉了版本的发布此刻能不能成立。不成立抛 PromoteContentUnavailable(审批单应保持待审批)。 */
export async function assertPromotable(type: ResourceType, sourceId: string, pin?: PromotePin): Promise<void> {
  await contentToPromote(type, sourceId, pin);
}

// Execute a promotion (already authorized / approved by the caller). Idempotent per
// (project, lineageId, toEnv): updates the existing target if present, else creates one.
//
// `pin`:经审批的发布传它 —— 发布的是申请(或最后一次更新)时的那一版,不是批准那一刻的最新。
export async function executePromote(
  type: ResourceType,
  sourceId: string,
  toEnv: string,
  actor: string,
  pin?: PromotePin
): Promise<PromoteResult> {
  const m = getResourceMeta(type);
  const { source, config, sourceVersion, contentHash } = await contentToPromote(type, sourceId, pin);
  const fromEnv = source.env || DEFAULT_ENV;
  const projectId = source.projectId || DEFAULT_PROJECT_ID;
  if (toEnv === fromEnv) throw new Error("源环境与目标环境相同");

  // Anchor the lineage on the source's own id the first time it's promoted.
  let lineageId: string = source.lineageId;
  if (!lineageId) {
    lineageId = source[m.sk];
    await docClient.send(
      new UpdateCommand({
        TableName: m.table,
        Key: { userId: PARTITION, [m.sk]: sourceId },
        UpdateExpression: "SET lineageId = :l",
        ExpressionAttributeValues: { ":l": lineageId },
      })
    );
  }

  const now = new Date().toISOString();
  const trace = { promotedFrom: fromEnv, promotedAt: now, promotedBy: actor, sourceId, sourceVersion, sourceContentHash: contentHash };
  const existing = await findTargetByLineage(type, projectId, lineageId, toEnv);
  // 增量同步任务的起点:目标环境那一份还没有水位时,从定义里的起始值读起(与在那个环境用向导新建同一份定义时一样);
  //   没填起始值 ⇒ 不补(从头读)。已经有水位的那一份不动 —— 水位是它自己的运行期状态。
  const watermark0 = type === "sync" ? initialWatermarkOf(config) : undefined;

  if (existing) {
    // 目标环境已有那一份:只写可发布内容与发布痕迹;它自己的运行期状态(状态、上次运行、水位、通道标识……)一个都不碰
    const targetId: string = existing[m.sk];
    const fields = Object.keys(config);
    // 「从来没有过水位」= 行上没有这个属性。属性在、值是空(用户清空过)算有过,不补 —— 与下面 if_not_exists 的语义是同一条线
    const seed = watermark0 !== undefined && existing.incrementalValue === undefined;
    // 发布完那一刻目标那一份的内容指纹:这次写的是 config 里的字段,它别的定义字段不动 ⇒ 写之前就能算出来,与内容同一次写入
    const targetContentHash = definitionFingerprint(type, { ...existing, ...config });
    const expr = [
      ...fields.map((_, i) => `#f${i} = :v${i}`),
      // 条件写在表达式里:读到「没有水位」之后、写之前它恰好跑完一次,也不会把刚推进的水位盖回起始值
      ...(seed ? ["incrementalValue = if_not_exists(incrementalValue, :wm0)"] : []),
      "#upd = :now", "promotedFrom = :pf", "promotedAt = :pa", "promotedBy = :pb", "sourceId = :sid", "sourceVersion = :sv", "sourceContentHash = :sh",
      "targetContentHash = :th",
    ].join(", ");
    const names = Object.fromEntries(fields.map((k, i) => [`#f${i}`, k]));
    const values = Object.fromEntries(fields.map((k, i) => [`:v${i}`, config[k]]));
    await docClient.send(
      new UpdateCommand({
        TableName: m.table,
        Key: { userId: PARTITION, [m.sk]: targetId },
        UpdateExpression: `SET ${expr}`,
        ExpressionAttributeNames: { ...names, "#upd": "updatedAt" },
        ExpressionAttributeValues: {
          ...values, ...(seed ? { ":wm0": watermark0 } : {}),
          ":now": now, ":pf": fromEnv, ":pa": now, ":pb": actor, ":sid": sourceId, ":sv": sourceVersion, ":sh": contentHash, ":th": targetContentHash,
        },
      })
    );
    const updated = await loadResource(type, targetId);
    if (updated) await snapshotVersion(type, targetId, updated, actor, `晋升自 ${fromEnv}(v${sourceVersion})`).catch(() => {});
    return { created: false, targetId, fromEnv, toEnv, lineageId, promotedAt: now, sourceId, sourceVersion };
  }

  // Create a fresh target in the destination env(源环境的运行期状态一个都不带;增量同步任务从定义里的起始值读起).
  const targetId = ulid();
  const item: Record<string, any> = {
    ...config,
    ...(watermark0 !== undefined ? { incrementalValue: watermark0 } : {}),
    userId: PARTITION,
    [m.sk]: targetId,
    projectId,
    env: toEnv,
    lineageId,
    status: "draft",
    ...trace,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
  };
  item.targetContentHash = definitionFingerprint(type, item);
  await docClient.send(new PutCommand({ TableName: m.table, Item: item }));
  await snapshotVersion(type, targetId, item, actor, `晋升自 ${fromEnv}(v${sourceVersion})`).catch(() => {});
  return { created: true, targetId, fromEnv, toEnv, lineageId, promotedAt: now, sourceId, sourceVersion };
}

// ─────────────────────────────────────────────────────────────────────────────
// 一份资源在三个环境里的发布状态(页面「各环境」一行与「发布到环境」菜单的唯一数据源)。
//   以 lineageId 为枢纽逐环境找同源资源;再把本项目里这条链的 deploy 审批按目标环境挂上:
//   在途的那张(谁、何时、第几版、内容与当前是否相同、看的人能不能撤回),以及最近一次被驳回的记录。
//   只读、不改任何行。
export interface LineageEnvRow {
  env: string;
  id: string | null;
  current: boolean;
  status?: string;
  name?: string;
  promotedFrom?: string;
  promotedAt?: string;
  promotedBy?: string;
  sourceVersion?: number;
  updatedAt?: string;
  /** 这个环境那一份上次发布的内容与当前对象此刻的内容是否相同;null = 不知道(当前环境那一行、没发布过、发布时还没有记录内容指纹) */
  sameAsCurrent: boolean | null;
  pendingApproval: {
    approvalId: string;
    requestedBy: string;
    requestedAt: string;
    /** 申请的是第几版(升级前建的单没有) */
    sourceVersion?: number;
    /** 申请的内容与当前对象此刻的内容相同;null = 不知道(升级前建的单没有记申请时的内容,批准时发布的是批准那一刻的最新内容) */
    sameAsCurrent: boolean | null;
    /** 看这一页的人能不能撤回(申请人本人,或能审批的人) */
    canWithdraw: boolean;
  } | null;
  /** 最近一次发布申请被驳回,且之后没有再发布成功 */
  lastRejected: { by: string; at: string; reason: string } | null;
}

export interface LineageStatus {
  type: ResourceType;
  lineageId: string;
  projectId: string;
  current: { env: string; id: string };
  envs: LineageEnvRow[];
}

/** 看这一页的人:用来回答「能不能撤回」。不传 = 都不能(只读场景)。 */
export interface LineageViewer {
  username: string;
  canDecide: boolean;
}

export async function lineageStatus(type: ResourceType, id: string, viewer?: LineageViewer): Promise<LineageStatus> {
  const m = getResourceMeta(type);
  const source = await loadResource(type, id);
  if (!source) throw new Error("资源不存在");
  const projectId: string = source.projectId || DEFAULT_PROJECT_ID;
  const curEnv: string = source.env || DEFAULT_ENV;
  const lineageId: string = source.lineageId || source[m.sk];
  const currentHash = definitionFingerprint(type, source);

  const rows: LineageEnvRow[] = [];
  for (const env of ENVS) {
    const hit = env === curEnv ? source : await findTargetByLineage(type, projectId, lineageId, env);
    rows.push({
      env,
      id: hit ? String(hit[m.sk]) : null,
      current: env === curEnv,
      status: hit?.status,
      name: hit?.name,
      promotedFrom: hit?.promotedFrom,
      promotedAt: hit?.promotedAt,
      promotedBy: hit?.promotedBy,
      sourceVersion: typeof hit?.sourceVersion === "number" ? hit.sourceVersion : undefined,
      updatedAt: hit?.updatedAt,
      sameAsCurrent: env !== curEnv && hit && typeof hit.sourceContentHash === "string" ? targetIsThisContent(type, hit, currentHash) : null,
      pendingApproval: null,
      lastRejected: null,
    });
  }
  const ids = new Set(rows.map((r) => r.id).filter(Boolean) as string[]);
  const ofThisLineage = (a: Approval): Partial<DeployApprovalPayload> | null => {
    if (a.type !== DEPLOY_APPROVAL_TYPE) return null;
    const p = (a.payload || {}) as Partial<DeployApprovalPayload>;
    if (p.resourceType !== type || !p.resourceId) return null;
    return p.lineageId === lineageId || ids.has(p.resourceId) ? p : null;
  };
  const approvals = await listApprovals({ projectId }).catch(() => [] as Approval[]); // 新的在前
  for (const a of approvals) {
    const p = ofThisLineage(a);
    if (!p) continue;
    const row = rows.find((r) => r.env === p.toEnv);
    if (!row) continue;
    if (a.status === "pending") {
      if (row.pendingApproval) continue;
      row.pendingApproval = {
        approvalId: a.approvalId,
        requestedBy: a.requestedBy,
        requestedAt: a.requestedAt,
        ...(typeof p.sourceVersion === "number" ? { sourceVersion: p.sourceVersion } : {}),
        sameAsCurrent: typeof p.contentHash === "string" ? p.contentHash === currentHash : null,
        canWithdraw: !!viewer && (viewer.canDecide || viewer.username === a.requestedBy),
      };
    }
  }
  // 最近一次有结论的申请是驳回、且在它之后没有发布成功 ⇒ 如实显示「已驳回」(撤回 / 被合并关闭的不算结论)
  for (const row of rows) {
    if (row.current || row.pendingApproval) continue;
    const decided = approvals
      .filter((a) => (a.status === "approved" || a.status === "rejected") && ofThisLineage(a)?.toEnv === row.env && a.decidedAt)
      .sort((x, y) => (String(x.decidedAt) < String(y.decidedAt) ? 1 : -1))[0];
    if (decided && decided.status === "rejected" && String(decided.decidedAt) > String(row.promotedAt || "")) {
      row.lastRejected = { by: decided.decidedBy || "", at: String(decided.decidedAt), reason: decided.reason || "" };
    }
  }
  return { type, lineageId, projectId, current: { env: curEnv, id }, envs: rows };
}
