// 接线判据(「写了」≠「接上了」):发布到环境的可发现性改造必须真的挂到每个入口页上。
//   读源文件钉调用点,不钉样式。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../../..");
const read = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");

describe("PromoteButton(发布到环境)", () => {
  const s = read("components/common/PromoteButton.tsx");
  it("按钮与菜单项有 testid;成功后给「切到目标环境查看」;待审批给「去项目空间审批」;广播 bgp:promoted", () => {
    expect(s).toContain('data-testid="promote-btn"');
    expect(s).toContain("data-testid={`promote-to-${e}`}");
    expect(s).toContain('data-testid="promote-goto-env"');
    expect(s).toContain('"data-testid": "promote-goto-approvals"');
    // 跳转函数的唯一作者在普通模块里;按钮从它引并真的调用(项目空间页只要这个跳转,不必引入按钮组件)
    expect(read("lib/env/goto-env-resource.ts")).toContain("export function gotoEnvResource");
    expect(s).toContain('import { gotoEnvResource } from "@/lib/env/goto-env-resource"');
    expect(s).toContain("gotoEnvResource(toEnv, type, targetId)");
    expect(s).not.toContain("function gotoEnvResource");
    expect(s).toContain('export const PROMOTED_EVENT = "bgp:promoted"');
    expect(s).toMatch(/notification\.success\(/);
    expect(s).not.toMatch(/t\("晋升"\)/);
  });
});

describe("四类资源详情都挂了环境标签与各环境发布状态;同步任务新增发布入口", () => {
  const mounts: Array<[string, string]> = [
    ["app/etl-jobs/page.tsx", 'type="etl-job"'],
    ["app/workflow/[id]/page.tsx", 'type="workflow"'],
    ["components/engines/EmrJobPanel.tsx", 'type="engine-job"'],
    ["app/sync/[id]/page.tsx", 'type="sync"'],
  ];
  for (const [file, typeAttr] of mounts) {
    it(file, () => {
      const s = read(file);
      expect(s).toContain("<EnvTag env=");
      expect(s).toContain(`<EnvPromotionStatus ${typeAttr}`);
      expect(s).toContain(`<PromoteButton ${typeAttr}`);
    });
  }
  it("编排页的「发布」改叫「发布到调度」,与「发布到环境」区分", () => {
    const s = read("app/workflow/[id]/page.tsx");
    expect(s).toContain('t("发布到调度")');
    expect(s).not.toMatch(/>\{t\("发布"\)\}</);
  });
});

describe("审批后反馈与顶栏", () => {
  it("项目空间页两条批准路径都经 notifyPromoted(给「切到 {toEnv} 环境查看」)", () => {
    const s = read("app/projects/page.tsx");
    expect(s).toContain('data-testid="approval-goto-env"');
    expect((s.match(/notifyPromoted\(d\)/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(s).toContain("gotoEnvResource(");
    // 这一页只要跳转函数:从普通模块引,不引入按钮组件的文件(按钮自己会读各环境的状态,引了它那次读取就算到这一页头上)
    expect(s).toContain('import { gotoEnvResource } from "@/lib/env/goto-env-resource"');
    expect(s).not.toContain("@/components/common/PromoteButton");
  });
  it("顶栏环境切换器有 testid,颜色来自单一作者 ENV_COLOR(不再本地写死)", () => {
    const s = read("components/layout/Header.tsx");
    expect(s).toContain('data-testid="env-switcher"');
    expect(s).toContain('data-testid="header-env-tag"');
    expect(s).toContain("ENV_COLOR");
    expect(s).not.toMatch(/\{\s*dev:\s*"green"/);
  });
  it("lineage 路由存在且以 viewer 守卫", () => {
    const s = read("app/api/promote/lineage/route.ts");
    expect(s).toContain('guardResourceAccess(req, source, "viewer")');
    expect(s).toContain("lineageStatus(");
  });
});

describe("审批人下结论时带上页面显示的那一版(批准的必须是看到的那一版)", () => {
  const s = read("app/projects/page.tsx");
  it("项目空间页的四个入口(收件箱批准 / 驳回、抽屉批准 / 驳回)请求体都带 seenContent(a);没有不带它的批准 / 驳回请求", () => {
    expect((s.match(/decision: "approve", \.\.\.seenContent\(a\)/g) || []).length).toBe(1);
    expect((s.match(/decision: "reject", \.\.\.seenContent\(a\)/g) || []).length).toBe(1);
    expect(s).toContain("JSON.stringify({ decision, ...seenContent(a) })");
    expect((s.match(/handleDecide\(a, "(approve|reject)"\)/g) || []).length).toBe(2);
    expect(s).not.toMatch(/JSON\.stringify\(\{\s*decision(: "(approve|reject)")?\s*\}\)/);
  });
  it("只有记了内容指纹的「发布到环境」申请才带;带的是这一页拿到的那张单上的指纹", () => {
    expect(s).toMatch(/a\.type === "deploy" && typeof a\.payload\?\.contentHash === "string" && a\.payload\.contentHash \? \{ seenContentHash: a\.payload\.contentHash as string \} : \{\}/);
  });
  it("失败(含「已被更新,请刷新」)时把服务端的话原样给审批人,并刷新清单", () => {
    expect(s).toContain('if (!d?.success) { message.error(d?.error?.message || t("操作失败")); refreshDrawer(); fetchInbox(); return; }');
    expect((s.match(/!d\?\.success \? message\.error\(d\?\.error\?\.message \|\| t\("失败"\)\)/g) || []).length).toBe(2);
  });
});

describe("较早提交、没记申请内容的待审批单在页面上的说法", () => {
  it("各环境状态:单独一句(不说「申请之后又改过」),有自己的 testid", () => {
    const s = read("components/common/EnvPromotionStatus.tsx");
    expect(s).toContain("{p.sameAsCurrent === false && (");
    expect(s).toContain("{p.sameAsCurrent == null && (");
    expect(s).toContain("data-testid={`env-status-pending-legacy-${env}`}");
    expect(s).toContain("没有记下申请时的内容;批准时发布的是批准那一刻的最新内容");
  });
  it("发布菜单:只有「申请的就是现在这份内容」才算没有新的改动;不同或不知道 ⇒ 再点一次会换成现在的内容", async () => {
    const { promoteMenuState } = await import("@/components/common/PromoteButton");
    const row = (pendingSame: boolean | null | undefined, extra: Record<string, unknown> = {}) =>
      ({
        env: "prod", id: null, current: false, sameAsCurrent: null, lastRejected: null,
        pendingApproval: pendingSame === undefined ? null : { approvalId: "a-1", requestedBy: "alice", requestedAt: "2026-11-27T00:00:00.000Z", sameAsCurrent: pendingSame, canWithdraw: false },
        ...extra,
      }) as any;
    expect(promoteMenuState(row(true))).toBe("pending-same");
    expect(promoteMenuState(row(false))).toBe("pending-changed");
    expect(promoteMenuState(row(null))).toBe("pending-changed");
    expect(promoteMenuState(row(undefined, { id: "job-prod", sameAsCurrent: true }))).toBe("up-to-date");
    expect(promoteMenuState(row(undefined, { id: "job-prod", sameAsCurrent: false }))).toBe("ready");
    expect(promoteMenuState(row(undefined, { id: "job-prod", sameAsCurrent: null }))).toBe("ready");
    expect(promoteMenuState(undefined)).toBe("ready");
  });
});
