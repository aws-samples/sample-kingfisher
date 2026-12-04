// 「申请发布到受保护环境」的唯一作者:同一个对象、同一个目标环境,同一时刻只有一张在途的审批单。
//
// 【缺陷原形(2026-11-26 真实客户反馈 + 页面复现)】每点一次「发布到 prod(需审批)」就新建一张审批单:审批单的键是随机标识,
//   建单之前不查重;批准时发布的是对象当时的最新定义 ⇒ 同一对象的多张待审批单效果完全相同。批掉一张,其余仍待审批,
//   已发布的环境继续显示「审批中」。
// 【规则】
//   · 在途唯一靠一条**在途标记行**原子地占住,不靠先查后写:键 = 对象类型 + 链(lineage)+ 目标环境。
//     「占标记」与「写审批单」在同一个事务里 ⇒ 标记永远不会指向一张还没写出来的单。
//   · 「是不是同一份内容」按内容指纹认(`portable-definition.ts`),不按版本号认。
//   · 再点一次:在途的那张内容相同 ⇒ 指向它,不新建;内容不同(改过)⇒ 更新同一张(内容、申请人、申请时间换成最新)。
//   · 审批单记下申请(或最后一次更新)那一刻的内容指纹与版本号;批准时发布的就是那一版,不是批准那一刻的最新。
//   · 审批结束(批准 / 驳回 / 撤回)⇒ 放掉标记;同对象同目标环境其余还在待审批的重复单(升级前留下的)随之关闭并写明原因。
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TABLES } from "@/lib/aws/dynamodb";
import {
  approvalRow,
  decideApproval,
  getApproval,
  listApprovals,
  refreshPendingApproval,
  type Approval,
} from "@/lib/projects/project-service";
import {
  currentDefinitionVersion,
  getVersion,
  loadResource,
  snapshotVersion,
  type ResourceType,
} from "@/lib/versions/version-service";
import { APPROVALS_PK } from "@/lib/projects/constants";
import { definitionFingerprint } from "./portable-definition";

export const DEPLOY_APPROVAL_TYPE = "deploy";

/** 在途标记行与审批单同表、不同分区(审批列表按分区过滤,看不到标记行)。 */
export const INFLIGHT_PK = "approval-inflight";

/** 审批单 payload 的形状(升级前建的单没有后三项)。 */
export interface DeployApprovalPayload {
  resourceType: ResourceType;
  resourceId: string;
  fromEnv: string;
  toEnv: string;
  name: string;
  /** 对象所在的链:同一逻辑对象在各环境的那几份共用 */
  lineageId?: string;
  /** 申请(或最后一次更新)那一刻可发布内容的指纹 */
  contentHash?: string;
  /** 那一刻的内容对应的版本号(版本快照表里一定有这一版) */
  sourceVersion?: number;
}

export function inflightKey(type: ResourceType, lineageId: string, toEnv: string): string {
  return `${DEPLOY_APPROVAL_TYPE}#${type}#${lineageId}#${toEnv}`;
}

/**
 * 条件没满足,或同一行正被另一个事务写(都意味着「这一轮没抢到,重新看」)。
 * 事务被取消不一定是没抢到:取消原因里只有「条件没满足 / 与别的事务冲突」才算;限流、容量不足这类原样抛出去,不当成输赢。
 */
function lostTheRace(e: unknown): boolean {
  const err = e as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  const name = err?.name;
  if (name === "ConditionalCheckFailedException" || name === "TransactionConflictException") return true;
  if (name !== "TransactionCanceledException") return false;
  const codes = (err?.CancellationReasons ?? []).map((r) => r?.Code).filter((c) => c && c !== "None");
  return codes.length > 0 && codes.every((c) => c === "ConditionalCheckFailed" || c === "TransactionConflict");
}

/** 同一个对象发布到同一个环境的申请正被同时处理、几轮都没轮到自己:不是服务出错,稍后再点一次即可(路由回 409)。 */
export class PromoteRequestBusy extends Error {
  constructor() {
    super("同一个对象发布到同一个环境的申请正在被同时处理,请稍后再点一次");
    this.name = "PromoteRequestBusy";
  }
}

// 强一致读:「在途的是哪一张」是后面每一步判断的依据,不许读到一份还没追上的旧副本
async function readMarker(key: string): Promise<{ currentApprovalId: string } | null> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLES.APPROVALS, Key: { pk: INFLIGHT_PK, approvalId: key }, ConsistentRead: true })
  );
  return Item ? { currentApprovalId: String(Item.currentApprovalId ?? "") } : null;
}

function markerItem(key: string, approvalId: string, projectId: string) {
  return { pk: INFLIGHT_PK, approvalId: key, currentApprovalId: approvalId, projectId, claimedAt: new Date().toISOString() };
}

/** 把标记指向一张**已经存在**的待审批单(升级前留下的单没有标记)。此前没有标记才成立。 */
async function adoptIntoMarker(key: string, approvalId: string, projectId: string): Promise<boolean> {
  try {
    await docClient.send(
      new PutCommand({ TableName: TABLES.APPROVALS, Item: markerItem(key, approvalId, projectId), ConditionExpression: "attribute_not_exists(pk)" })
    );
    return true;
  } catch (e) {
    if (lostTheRace(e)) return false;
    throw e;
  }
}

/**
 * 一个事务里:占住标记(`staleApprovalId === null` ⇒ 此前没有标记;否则 ⇒ 标记仍指向那张已结束 / 不存在的单)+ 写出审批单。
 * 接管时同一个事务里再核一次「标记指的那张单确实不在待审批」:这个判断不许只靠事务之前读到的那一眼。
 * 没抢到回 null。
 */
async function createUnderMarker(key: string, input: DeployRequestInput, staleApprovalId: string | null): Promise<Approval | null> {
  const row = approvalRow({
    projectId: input.projectId,
    type: DEPLOY_APPROVAL_TYPE,
    payload: input.payload as unknown as Record<string, unknown>,
    targetIds: input.targetIds,
    requestedBy: input.requestedBy,
    requestedBySub: input.requestedBySub,
  });
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLES.APPROVALS,
              Item: markerItem(key, row.approvalId, input.projectId),
              ...(staleApprovalId === null
                ? { ConditionExpression: "attribute_not_exists(pk)" }
                : { ConditionExpression: "currentApprovalId = :old", ExpressionAttributeValues: { ":old": staleApprovalId } }),
            },
          },
          { Put: { TableName: TABLES.APPROVALS, Item: row, ConditionExpression: "attribute_not_exists(pk)" } },
          ...(staleApprovalId
            ? [
                {
                  ConditionCheck: {
                    TableName: TABLES.APPROVALS,
                    Key: { pk: APPROVALS_PK, approvalId: staleApprovalId },
                    ConditionExpression: "attribute_not_exists(pk) OR #s <> :pending",
                    ExpressionAttributeNames: { "#s": "status" },
                    ExpressionAttributeValues: { ":pending": "pending" },
                  },
                },
              ]
            : []),
        ],
      })
    );
    return row;
  } catch (e) {
    if (lostTheRace(e)) return null;
    throw e;
  }
}

/** 审批结束后放掉标记(只放指向这张单的;已被别人接管就不动)。 */
export async function releaseInflight(key: string, approvalId: string): Promise<void> {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLES.APPROVALS,
        Key: { pk: INFLIGHT_PK, approvalId: key },
        ConditionExpression: "currentApprovalId = :id",
        ExpressionAttributeValues: { ":id": approvalId },
      })
    );
  } catch (e) {
    if (!lostTheRace(e)) throw e;
  }
}

/**
 * 版本快照表里与这份内容对应的版本号:最新一版的内容就是它 ⇒ 用最新一版;否则现在拍一版。
 * (每次保存都会拍一版,但离线计算页「运行 / 试运行」等也会保存、内容没变也拍 ⇒ 版本号只是指针,内容以指纹为准。)
 */
export async function versionOfContent(
  type: ResourceType,
  id: string,
  row: Record<string, any>,
  contentHash: string,
  actor: string,
  note: string
): Promise<number> {
  const latest = await currentDefinitionVersion(type, id);
  if (latest > 0) {
    const snap = await getVersion(type, id, latest);
    if (snap?.config && definitionFingerprint(type, snap.config as Record<string, any>) === contentHash) return latest;
  }
  return snapshotVersion(type, id, row, actor, note);
}

export interface DeployRequestInput {
  projectId: string;
  payload: DeployApprovalPayload & { lineageId: string; contentHash: string; sourceVersion: number };
  targetIds: string[];
  requestedBy: string;
  requestedBySub?: string;
}

export type DeployRequestOutcome =
  /** 新建了一张 */
  | { kind: "created"; approval: Approval }
  /** 已有一张在途且内容相同 ⇒ 没有新建 */
  | { kind: "existing"; approval: Approval }
  /** 已有一张在途、内容不同(对象改过)⇒ 同一张单换成了最新内容 */
  | { kind: "updated"; approval: Approval };

/** 并发同时申请时各自最多重看这么多轮(每轮都是一次条件写的输赢)。 */
const CLAIM_ATTEMPTS = 5;

export async function requestDeployApproval(input: DeployRequestInput): Promise<DeployRequestOutcome> {
  const { payload } = input;
  const key = inflightKey(payload.resourceType, payload.lineageId, payload.toEnv);

  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const marker = await readMarker(key);
    if (!marker) {
      // 升级前建的待审批单没有标记:有的话认领最新的那张当在途(下一轮按「已有在途」处理),不再多建一张。
      //   其余几张是同一个对象发布到同一个环境的重复单 ⇒ 认领成功的这一下就把它们关掉并写明原因:
      //   留着的话,审批人批准其中一张没记版本的旧单,发布的就不是在途那张记下的那一版。
      const legacy = await pendingOfLineage(input.projectId, payload.resourceType, payload.lineageId, payload.toEnv);
      if (legacy.length) {
        if (await adoptIntoMarker(key, legacy[0].approvalId, input.projectId)) {
          for (const dup of legacy.slice(1)) {
            await decideApproval(dup.approvalId, "superseded", input.requestedBy, `同一个对象发布到 ${payload.toEnv} 的申请只保留最新的一张,这张重复的申请随之关闭`);
          }
        }
        continue;
      }
      const created = await createUnderMarker(key, input, null);
      if (created) return { kind: "created", approval: created };
      continue;
    }
    const current = marker.currentApprovalId ? await getApproval(marker.currentApprovalId) : null;
    if (current && current.status === "pending") {
      if ((current.payload as Partial<DeployApprovalPayload>).contentHash === payload.contentHash) return { kind: "existing", approval: current };
      const refreshed = await refreshPendingApproval(current.approvalId, {
        payload: payload as unknown as Record<string, unknown>,
        targetIds: input.targetIds,
        requestedBy: input.requestedBy,
        requestedBySub: input.requestedBySub,
      });
      if (refreshed) return { kind: "updated", approval: refreshed };
      continue; // 这一瞬间它被处理了 ⇒ 重新看
    }
    // 标记指向的单已经结束或不存在(放标记那一步半途中断留下的)⇒ 接管
    const created = await createUnderMarker(key, input, marker.currentApprovalId);
    if (created) return { kind: "created", approval: created };
  }
  throw new PromoteRequestBusy();
}

/** 一张 deploy 审批单属于哪条链(升级前建的单没记,按它指的对象现查)。 */
export async function lineageOfDeployApproval(approval: Approval): Promise<string | null> {
  const p = (approval.payload || {}) as Partial<DeployApprovalPayload>;
  if (typeof p.lineageId === "string" && p.lineageId) return p.lineageId;
  if (!p.resourceType || !p.resourceId) return null;
  const row = await loadResource(p.resourceType, p.resourceId).catch(() => null);
  return row ? String(row.lineageId || p.resourceId) : String(p.resourceId);
}

/** 本项目里这条链发布到这个环境、还在待审批的单(新的在前)。 */
async function pendingOfLineage(projectId: string, type: ResourceType, lineageId: string, toEnv: string): Promise<Approval[]> {
  const out: Approval[] = [];
  for (const a of await listApprovals({ projectId, status: "pending" })) {
    if (a.type !== DEPLOY_APPROVAL_TYPE) continue;
    const p = (a.payload || {}) as Partial<DeployApprovalPayload>;
    if (p.resourceType !== type || p.toEnv !== toEnv) continue;
    if ((await lineageOfDeployApproval(a)) === lineageId) out.push(a);
  }
  return out;
}

/** 这个对象发布到这个环境此刻在途的那张审批单(没有 = null)。只读。 */
export async function pendingDeployApproval(type: ResourceType, lineageId: string, toEnv: string): Promise<Approval | null> {
  const marker = await readMarker(inflightKey(type, lineageId, toEnv));
  if (!marker?.currentApprovalId) return null;
  const approval = await getApproval(marker.currentApprovalId);
  return approval && approval.status === "pending" ? approval : null;
}

/**
 * 一张 deploy 审批单结束之后的收口:放掉在途标记;同对象同目标环境其余还在待审批的单(升级前留下的重复单)随之关闭。
 * 返回被关闭的重复单的标识。
 *
 * 只关「在这张单有结论之前提出的」重复单。标记一放掉,申请人就可以再申请 ——
 *   这一步列出待审批单的时候,新提出的那张(在途标记此刻指着的、或申请时间晚于这张单的结论时间的)是合法的新申请,不许当成重复单关掉。
 * `closeDuplicates: false`(申请人撤回自己的单):只放标记,不替别人关单 —— 关别人的申请是审批人的事。
 */
export async function settleDeployApproval(approval: Approval, actor: string, opts: { closeDuplicates?: boolean } = {}): Promise<string[]> {
  const p = (approval.payload || {}) as Partial<DeployApprovalPayload>;
  if (approval.type !== DEPLOY_APPROVAL_TYPE || !p.resourceType || !p.toEnv) return [];
  const lineageId = await lineageOfDeployApproval(approval);
  if (!lineageId) return [];
  const key = inflightKey(p.resourceType, lineageId, p.toEnv);
  await releaseInflight(key, approval.approvalId);
  if (opts.closeDuplicates === false) return [];
  const decidedAt = String(approval.decidedAt || "");
  const inflightNow = (await readMarker(key))?.currentApprovalId || "";
  const closed: string[] = [];
  for (const other of await pendingOfLineage(approval.projectId, p.resourceType, lineageId, p.toEnv)) {
    if (other.approvalId === approval.approvalId) continue;
    if (other.approvalId === inflightNow) continue;
    if (!decidedAt || String(other.requestedAt) >= decidedAt) continue;
    const done = await decideApproval(
      other.approvalId,
      "superseded",
      actor,
      `同一个对象发布到 ${p.toEnv} 的另一张申请已处理,这张重复的申请随之关闭`
    );
    if (done) closed.push(other.approvalId);
  }
  return closed;
}
