export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiOk, apiError } from "@/lib/api-response";
import { requireProjectConfigAdmin } from "@/lib/projects/guard";
import { DEFAULT_PROJECT_ID } from "@/lib/projects/constants";
import {
  getApproval,
  decideApproval,
  putMember,
  type Approval,
} from "@/lib/projects/project-service";
import { isProjectRole } from "@/lib/projects/constants";
import { resolveIdentity } from "@/lib/auth/identity";
import { isResourceType, ResourceType } from "@/lib/versions/version-service";
import { assertPromotable, executePromote, PromoteContentUnavailable, type PromotePin } from "@/lib/env/promote-service";
import { DEPLOY_APPROVAL_TYPE, lineageOfDeployApproval, pendingDeployApproval, settleDeployApproval } from "@/lib/env/promote-request";
import { grantAccess } from "@/lib/governance/classification";
import { recordAudit } from "@/lib/audit";
// 删除执行环境的审批(平台 admin 专属;批准 ⇒ 写删除计划 + broker 销毁)
import { EXEC_ENV_DELETE_APPROVAL_TYPE, preflightApprovedDelete, startApprovedDestroy } from "@/lib/exec-env/decommission";
import { decommissionErrorResponse } from "@/lib/exec-env/decommission-http";
// prod 环境的数据目录建表 / 改表审批(批准 ⇒ 由批准人身份执行同一份编排)
import { DDL_APPROVAL_TYPE, isDdlApprovalPayload } from "@/lib/governance/catalog-ddl";
// 批准后的建表 / 改表执行是长操作(目标区数仓冷时 >45s)⇒ 主体在 lib/governance/long-ops.ts(approval-execute-ddl),
//   decideApproval 仍在路由里先做;45s 未终态 ⇒ 202(协议 long-op/1)+ 客户端传输层轮询,终态 data = `{ ...decided, ddl }` 与同步分支同形。
import { submitLongOp, longOpResponse, longOpErrorResponse } from "@/lib/long-ops/driver";
import { getCorrelationId } from "@/lib/observability/logger";

/** 「发布到环境」的审批单记下的那一版(升级前建的单没记 ⇒ undefined ⇒ 发布批准那一刻的最新定义,与升级前相同)。 */
function pinOf(payload: Record<string, unknown> | undefined): PromotePin | undefined {
  const v = payload?.sourceVersion;
  if (typeof v !== "number" || !(v > 0)) return undefined;
  return { version: v, ...(typeof payload?.contentHash === "string" ? { contentHash: payload.contentHash } : {}) };
}

/** 审批结束后的收口(放掉在途标记、关闭重复单)。收口失败不改变已经落库的结论;下一次申请会接管残留的标记。 */
async function settle(approval: Approval, actor: string, opts: { closeDuplicates?: boolean } = {}): Promise<string[]> {
  try {
    return await settleDeployApproval(approval, actor, opts);
  } catch {
    return [];
  }
}

/** 「发布到环境」的单记下的内容指纹(升级前建的单没记 ⇒ undefined)。 */
function contentHashOf(approval: Approval | null): string | undefined {
  const h = approval?.payload?.contentHash;
  return approval?.type === DEPLOY_APPROVAL_TYPE && typeof h === "string" && h ? h : undefined;
}

/**
 * 条件写没成立(回了 null)之后说清是哪一种:这张单刚被申请人换成了新的内容,还是已经被处理了。
 * 重读一次(强一致):仍在待审批 ⇒ 是内容 / 申请人变了。
 */
async function staleDecisionResponse(approvalId: string) {
  const now = await getApproval(approvalId).catch(() => null);
  if (now && now.status === "pending") {
    const v = now.payload?.sourceVersion;
    return apiError(
      `这张申请刚被 ${now.requestedBy} 更新成新的内容${typeof v === "number" ? `(第 ${v} 版)` : ""},你看到的已经不是最新的那一版;请刷新后再决定`,
      409,
      { code: "CONFLICT" }
    );
  }
  return apiError("审批状态已变更，请刷新", 409);
}

// 撤回一张待审批的「发布到环境」申请:申请人本人,或能审批这张单的人。
//   授权在存在性之前:既不是申请人、也不能审批的人,不论这张单存不存在,得到的都是 403
//   (与批准 / 驳回同一条约定:读不到这张单时按默认空间判权)。
async function withdraw(req: NextRequest, approvalId: string, approval: Approval | null, reason: unknown) {
  const identity = await resolveIdentity(req);
  if (!identity) return apiError("未认证", 401);
  const isRequester =
    !!approval && (approval.requestedBySub && identity.sub ? approval.requestedBySub === identity.sub : approval.requestedBy === identity.username);
  if (!isRequester) {
    const ctx = await requireProjectConfigAdmin(req, approval?.projectId ?? DEFAULT_PROJECT_ID);
    if (ctx instanceof NextResponse) return ctx;
  }
  if (!approval) return apiError("审批不存在", 404);
  if (approval.type !== DEPLOY_APPROVAL_TYPE) return apiError("只有「发布到环境」的申请可以撤回", 400);
  if (approval.status !== "pending") return apiError("该审批已处理", 400);
  try {
    // 申请人撤回的是「自己的」申请:期间这张单被别人更新过(申请人换了)⇒ 不成立,请他刷新后再看
    const done = await decideApproval(
      approvalId,
      "withdrawn",
      identity.username,
      typeof reason === "string" && reason ? reason : "申请人撤回",
      isRequester ? { requestedBy: approval.requestedBy } : undefined
    );
    if (!done) return staleDecisionResponse(approvalId);
    // 撤回只放掉在途标记;同对象同环境别的待审批单(升级前留下的重复单)不由撤回的人来关
    const closedDuplicates = await settle(done, identity.username, { closeDuplicates: false });
    recordAudit(req, "approval.withdraw", {
      resourceType: "approval",
      resourceId: approvalId,
      detail: { projectId: approval.projectId, type: approval.type, requestedBy: approval.requestedBy, closedDuplicates },
    }).catch(() => {});
    return apiOk({ ...done, ...(closedDuplicates.length ? { closedDuplicates } : {}) });
  } catch (e: any) {
    return apiError(e.message, 500);
  }
}

// POST /api/approvals/[id] — approve or reject a request。
// Body: { decision: "approve" | "reject" | "withdraw", reason? }
// Approving a `membership` request writes the requester's membership row (real effect).
// `withdraw`:只对「发布到环境」的申请,申请人本人或审批人。
//
// 🔴 **D4 收紧**:决策人由「项目 owner」改为 **平台 admin ∨(manager ∧ 该项目 owner)**
//    (交互 §1.2:developer-owner 的「待我审批」收件箱同步不再包含本项目 —— 见 approvals/route.ts)。
// 🔴 **顺手修一处存在性预言机**:改动前先回答"审批不存在 / 已处理"、**之后**才鉴权 ⇒
//    任一登录用户可用 approvalId 探测审批是否存在/状态。现在**授权在存在性之前**
//    (审批读出来只为拿到它的归属项目;读不到时按 `guardResourceAccess` 同款约定落到默认空间判权)。
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const approval = await getApproval(params.id);
  const body = await req.json().catch(() => ({}));
  if (body?.decision === "withdraw") return withdraw(req, params.id, approval, body?.reason);

  const ctx = await requireProjectConfigAdmin(req, approval?.projectId ?? DEFAULT_PROJECT_ID);
  if (ctx instanceof NextResponse) return ctx;
  if (!approval) return apiError("审批不存在", 404);
  if (approval.status !== "pending") return apiError("该审批已处理", 400);

  const decision = body?.decision === "approve" ? "approved" : body?.decision === "reject" ? "rejected" : null;
  if (!decision) return apiError("decision 必须是 approve 或 reject");

  // 🔴 删除执行环境:**只许平台管理员**决策(本项目 owner ∧ 研发经理也不行
  //   这张单毁的是一整个区,不属于任何项目的配置权);批准前**先零写预检**(影响预览必须仍等于申请时那一份、仍为 0),
  //   预检不过 ⇒ 409,审批单保持待审(审批人可以驳回)。批准后写删除计划 + 起销毁;起不来 ⇒ 审批照样成立,页面给「重试销毁」。
  if (approval.type === EXEC_ENV_DELETE_APPROVAL_TYPE) {
    if (!ctx.identity.isPlatformAdmin) {
      return apiError("删除执行环境的审批只有平台管理员(bgp-admin)可以决策", 403, { code: "RBAC_DENIED" });
    }
    if (decision === "approved") {
      try {
        await preflightApprovedDelete(approval);
      } catch (e) {
        return decommissionErrorResponse(e, "删除审批预检");
      }
    }
    const decided = await decideApproval(params.id, decision, ctx.identity.username, body.reason);
    if (!decided) return apiError("审批状态已变更，请刷新", 409);
    const targetId = String(approval.payload?.targetId ?? "");
    let destroy: Record<string, unknown> | undefined;
    if (decision === "approved") {
      try {
        destroy = { started: true, ...(await startApprovedDestroy(decided, { username: ctx.identity.username })) };
      } catch (e) {
        destroy = { started: false, error: String((e as Error)?.message ?? e).slice(0, 400), hint: "审批已通过;请在执行环境详情页点「重试销毁」" };
      }
    }
    recordAudit(req, "approval.decide", {
      resourceType: "approval",
      resourceId: params.id,
      targetId,
      detail: { decision, type: approval.type, targetId, previewHash: approval.payload?.previewHash, snapshot: approval.payload?.snapshot, requestedBy: approval.requestedBy, destroy },
    }).catch(() => {});
    return apiOk({ ...decided, ...(destroy ? { destroy } : {}) });
  }

  try {
    // 「发布到环境」:批准之前先零写预检 —— 申请时的那一版还拿得到、内容没被换过。预检不过 ⇒ 409,审批单保持待审批
    //   (审批人可以驳回,申请人可以撤回或重新申请);此前是先置「已批准」再发布,发布失败就留下一张批了却没发的单。
    const deploy =
      approval.type === DEPLOY_APPROVAL_TYPE &&
      isResourceType(approval.payload?.resourceType) &&
      typeof approval.payload?.resourceId === "string" &&
      typeof approval.payload?.toEnv === "string"
        ? { type: approval.payload.resourceType as ResourceType, resourceId: approval.payload.resourceId, toEnv: approval.payload.toEnv, pin: pinOf(approval.payload) }
        : null;
    // 审批人下结论的必须是他看到的那一版:页面把它显示的那一版的内容指纹带上来(`seenContentHash`),
    //   这张单在他打开页面之后被申请人换成了新内容 ⇒ 409、零写,请他刷新后再决定(批准与驳回同理:驳回的理由是对着旧内容写的)。
    const recordedHash = contentHashOf(approval);
    if (recordedHash && typeof body?.seenContentHash === "string" && body.seenContentHash && body.seenContentHash !== recordedHash) {
      const v = approval.payload?.sourceVersion;
      return apiError(
        `这张申请在你打开页面之后被 ${approval.requestedBy} 更新成了新的内容${typeof v === "number" ? `(现在是第 ${v} 版)` : ""};请刷新后再决定`,
        409,
        { code: "CONFLICT" }
      );
    }
    if (decision === "approved" && deploy) {
      // 升级前留下的单没记版本(批准时发布的是批准那一刻的最新内容)。这个对象此刻另有一张记了版本的在途申请 ⇒ 不许绕过它:
      //   批准这张旧单发布出去的,不是在途那张记下的那一版。
      if (!deploy.pin) {
        const lineageId = await lineageOfDeployApproval(approval);
        const inflight = lineageId ? await pendingDeployApproval(deploy.type, lineageId, deploy.toEnv) : null;
        if (inflight && inflight.approvalId !== approval.approvalId) {
          return apiError(
            `这是一张较早提交的重复申请,没有记下申请时的内容;这个对象发布到 ${deploy.toEnv} 现在在途的是 ${inflight.requestedBy} 的另一张申请,请处理那一张(这一张可以驳回)`,
            409,
            { code: "CONFLICT" }
          );
        }
      }
      try {
        await assertPromotable(deploy.type, deploy.resourceId, deploy.pin);
      } catch (e) {
        if (e instanceof PromoteContentUnavailable) return apiError(e.message, 409);
        throw e;
      }
    }

    // 条件写:仍在待审批,而且记的还是上面读到(并预检过)的那份内容 —— 读到之后、落结论之前被申请人换了内容 ⇒ 不成立
    const updated = await decideApproval(params.id, decision, ctx.identity.username, body.reason, recordedHash ? { contentHash: recordedHash } : undefined);
    if (!updated) return staleDecisionResponse(params.id);

    // Apply the effect of an approved membership request.
    if (decision === "approved" && approval.type === "membership") {
      const role = approval.payload?.role;
      if (isProjectRole(role)) {
        await putMember(
          approval.projectId,
          {
            username: approval.requestedBy,
            sub: approval.requestedBySub,
            role,
          },
          ctx.identity.username
        );
      }
    }

    // Apply the effect of an approved deploy (cross-env promotion) request (module 15):
    //   发布的是申请(或最后一次更新)时的那一版,不是批准这一刻的最新定义。
    //   先发布、再收口:标记一放掉申请人就能再申请;先收口的话,这一小段里「没改再点」既不算在途、也还不算已发布,会多建一张内容马上就要发布的申请。
    let promoteResult: any = undefined;
    let promoteError: unknown = undefined;
    if (decision === "approved" && deploy) {
      try {
        promoteResult = await executePromote(deploy.type, deploy.resourceId, deploy.toEnv, ctx.identity.username, pinOf(updated.payload));
      } catch (e) {
        promoteError = e;
      }
    }

    // 「发布到环境」的单一旦有了结论(批准 / 驳回)就收口:放掉在途标记,升级前留下的同对象同环境重复单随之关闭(发布失败也照样收口)
    const closedDuplicates = approval.type === DEPLOY_APPROVAL_TYPE ? await settle(updated, ctx.identity.username) : [];
    if (promoteError) throw promoteError;

    // 批准 prod 环境的建表 / 改表 ⇒ 现在执行(失败如实回 4xx/5xx;审批单已置 approved,申请人重新提交即可)
    // 执行 + 审计记录在执行体里;这里只提交并按混合响应回(同步 200 `{ ...updated, ddl }` 与接入前逐字相同)
    if (decision === "approved" && approval.type === DDL_APPROVAL_TYPE) {
      if (!isDdlApprovalPayload(approval.payload)) return apiError("审批单 payload 不是合法的建表 / 改表请求", 400);
      try {
        const result = await submitLongOp(
          { kind: "approval-execute-ddl", params: { approvalId: params.id, payload: approval.payload, decided: updated as unknown as Record<string, unknown> }, correlationId: getCorrelationId(req) },
          { req, identity: ctx.identity },
        );
        return longOpResponse(req, result);
      } catch (e) {
        const lo = longOpErrorResponse(e);
        if (lo) return lo;
        throw e;
      }
    }

    // Apply the effect of an approved data-access request (module 18): grant the requester
    // access to the table → masking is lifted for that user on that table.
    if (decision === "approved" && approval.type === "data-access") {
      const fqn = approval.payload?.fqn;
      if (typeof fqn === "string" && fqn) {
        await grantAccess(approval.requestedBy, fqn, ctx.identity.username, params.id);
      }
    }

    recordAudit(req, "approval.decide", {
      resourceType: "approval",
      resourceId: params.id,
      detail: { decision, projectId: approval.projectId, type: approval.type, ...(closedDuplicates.length ? { closedDuplicates } : {}) },
    }).catch(() => {});
    return apiOk({ ...updated, ...(promoteResult ? { promote: promoteResult } : {}), ...(closedDuplicates.length ? { closedDuplicates } : {}) });
  } catch (e: any) {
    return apiError(e.message, 500);
  }
}
