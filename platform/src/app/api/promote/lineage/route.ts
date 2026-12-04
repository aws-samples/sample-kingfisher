export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiOk, apiError } from "@/lib/api-response";
import { guardResourceAccess } from "@/lib/projects/guard";
import { isResourceType, loadResource, ResourceType } from "@/lib/versions/version-service";
import { lineageStatus } from "@/lib/env/promote-service";
import { canManageProjectConfig } from "@/lib/projects/config-permissions";

// GET /api/promote/lineage?type=&id=  —— 这份资源(按 lineageId)在 dev / staging / prod 各有没有一份、哪一版、谁何时发布的、
//   内容与当前这一份是否相同、有没有待批准的发布审批(第几版、看的人能不能撤回)、最近一次是否被驳回。
//   只读;项目成员(viewer)即可看。资源不存在 ⇒ 404。
//   「能不能撤回」与撤回路由同一条规则:申请人本人,或能审批这张单的人(平台管理员,或研发经理且是本项目负责人)。
export async function GET(req: NextRequest) {
  const type = req.nextUrl.searchParams.get("type") || "";
  const id = req.nextUrl.searchParams.get("id") || "";
  if (!isResourceType(type) || !id) return apiError("缺少或非法的 type / id");
  const source = await loadResource(type as ResourceType, id);
  if (!source) return apiError("资源不存在", 404);
  const ctx = await guardResourceAccess(req, source, "viewer");
  if (ctx instanceof NextResponse) return ctx;
  const status = await lineageStatus(type as ResourceType, id, {
    username: ctx.identity.username,
    canDecide: canManageProjectConfig(ctx.identity.groups, ctx.role),
  });
  return apiOk(status);
}
