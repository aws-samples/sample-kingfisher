export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiOk, apiError } from "@/lib/api-response";
import { guardResourceAccess } from "@/lib/projects/guard";
import { getResourceMeta, isResourceType, loadResource, resourceLabel, ResourceType } from "@/lib/versions/version-service";
import { isEnv, isProtectedEnv, DEFAULT_ENV } from "@/lib/projects/constants";
import { executePromote, planPromotion } from "@/lib/env/promote-service";
import { pendingDeployApproval, PromoteRequestBusy, requestDeployApproval, versionOfContent, type DeployApprovalPayload } from "@/lib/env/promote-request";
import { bindingTargets } from "@/lib/exec-env/data-plane-target";
import { recordAudit } from "@/lib/audit";

// POST /api/promote  body { type, id, toEnv }
// Promote a config resource into another environment.
//   - into a protected env (prod): a "deploy" approval; the project owner approves it in
//     /api/approvals/[id], which then executes the promotion.
//   - otherwise (dev/staging): executes immediately (caller must be editor+).
//
// 同一个对象的同一份内容只发布一次(2026-11-26 真实客户反馈:每点一次就多一张审批单):
//   · 目标环境上次发布的就是这份内容 ⇒ 不再发布,回 `upToDate`(改过之后才有东西可发);
//   · 发布到受保护环境:同一对象同一目标环境在途只有一张审批单 —— 没改又点 ⇒ 指向已有的那张(`outcome: "existing"`);
//     改过又点 ⇒ 同一张单换成最新内容(`outcome: "updated"`);否则新建(`outcome: "created"`)。
//   「是不是同一份内容」按可发布内容的指纹认(lib/env/portable-definition.ts),不按版本号认。
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const { type, id, toEnv } = body || {};
  if (!isResourceType(type) || !id) return apiError("缺少或非法的 type / id");
  if (!isEnv(toEnv)) return apiError("toEnv 必须是 dev / staging / prod");
  const rtype = type as ResourceType;

  const source = await loadResource(rtype, id);
  if (!source) return apiError("源资源不存在", 404);

  const ctx = await guardResourceAccess(req, source, "editor");
  if (ctx instanceof NextResponse) return ctx;

  const fromEnv = source.env || DEFAULT_ENV;
  if (fromEnv === toEnv) return apiError("源环境与目标环境相同");

  try {
    const plan = await planPromotion(rtype, source, toEnv);
    const upToDate = () => {
      const target = plan.target as Record<string, any>;
      return apiOk({
        pending: false,
        upToDate: true,
        toEnv,
        targetId: String(target[getResourceMeta(rtype).sk]),
        promotedAt: target.promotedAt,
        promotedBy: target.promotedBy,
        promotedFrom: target.promotedFrom,
        sourceVersion: target.sourceVersion,
        label: resourceLabel(rtype),
      });
    };

    // Protected target → require approval (unless the immediate executor would also be the
    // approver; we still record an approval for an audit trail and require an explicit
    // approve step, matching production "prod change needs sign-off" expectations).
    if (isProtectedEnv(toEnv)) {
      const pendingView = (a: { approvalId: string; requestedBy: string; requestedAt: string; payload: Record<string, unknown> }, outcome: string) =>
        apiOk(
          {
            pending: true,
            approvalId: a.approvalId,
            toEnv,
            outcome,
            requestedBy: a.requestedBy,
            requestedAt: a.requestedAt,
            sourceVersion: (a.payload as Partial<DeployApprovalPayload>).sourceVersion,
          },
          202
        );
      const inflight = await pendingDeployApproval(rtype, plan.lineageId, toEnv);
      if (inflight && (inflight.payload as Partial<DeployApprovalPayload>).contentHash === plan.contentHash) return pendingView(inflight, "existing");
      if (!inflight && plan.upToDate) return upToDate();

      // 审批单要记下「这一刻的内容是第几版」:批准时发布的就是这一版
      const sourceVersion = await versionOfContent(rtype, id, source, plan.contentHash, ctx.identity.username, `申请发布到 ${toEnv} 时的内容`);
      const outcome = await requestDeployApproval({
        projectId: plan.projectId,
        payload: {
          resourceType: rtype,
          resourceId: id,
          fromEnv,
          toEnv,
          name: source.name || "",
          lineageId: plan.lineageId,
          contentHash: plan.contentHash,
          sourceVersion,
        },
        // 🔴 从**被晋升的那个作业行**派生执行区
        // 「把一个只在 us-west-2 跑的作业晋升到 prod」这件事,审批人需要知道它落在哪个区。
        // 派生而不是让请求方传:传的话就能传错,而审批是权限边界动作,错了没人看得出来。
        targetIds: bindingTargets(source as { targets?: unknown; targetId?: unknown }),
        requestedBy: ctx.identity.username,
        requestedBySub: ctx.identity.sub,
      });
      if (outcome.kind !== "existing") {
        recordAudit(req, "promote.request", {
          resourceType: type,
          resourceId: id,
          detail: { fromEnv, toEnv, approvalId: outcome.approval.approvalId, outcome: outcome.kind, sourceVersion },
        }).catch(() => {});
      }
      return pendingView(outcome.approval, outcome.kind);
    }

    // Non-protected target → execute now(目标环境已是这份内容 ⇒ 没有东西可发).
    if (plan.upToDate) return upToDate();
    const result = await executePromote(rtype, id, toEnv, ctx.identity.username);
    recordAudit(req, "promote.execute", {
      resourceType: type,
      resourceId: id,
      detail: { fromEnv, toEnv, targetId: result.targetId, created: result.created },
    }).catch(() => {});
    return apiOk({ pending: false, ...result, label: resourceLabel(rtype) });
  } catch (e: any) {
    // 几个人同时对同一个对象点发布、这一次没轮到:不是服务出错,稍后再点一次即可
    if (e instanceof PromoteRequestBusy) return apiError(e.message, 409, { code: "CONFLICT" });
    return apiError(e.message, 500);
  }
}
