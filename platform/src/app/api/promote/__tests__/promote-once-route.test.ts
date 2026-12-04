// 「发布到环境」三条路由的装配层判据(发布 / 审批决策与撤回 / 各环境状态):只 mock 真外部
//   —— DynamoDB 文档客户端(内存版,带条件写与事务)、登录身份(令牌校验)、审计落库;
//   路由、项目守卫、审批服务、版本服务、发布服务、申请服务之间**不 mock**。钉的是用户按一次得到什么、库里落了什么:
//   ① 发布到受保护环境:连点两次只有一张待审批单;改过再点还是那一张、内容换成最新;
//   ② 批准发布的是申请时的那一版;发布之后没改再点 ⇒ 明说目标环境已是这份内容,不建单;
//   ③ 撤回:申请人本人或能审批的人可以;别人 403(不回答这张单存不存在);撤回之后没改也能再申请;
//   ④ 批准之前零写预检:申请时的那一版拿不到 ⇒ 409,审批单保持待审批;
//   ⑤ 不需要审批的环境:立即发布;没改再点 ⇒ 不重复发布;
//   ⑥ 各环境状态里「能不能撤回」与撤回路由同一条规则;
//   ⑦ 审批人下结论的必须是他看到的那一版:页面带上它显示的那一版的内容指纹,对不上 ⇒ 409、零写、说清是谁换的;
//   ⑧ 升级前留下的没记版本的单:另有在途申请时不许批准它绕过去;没有在途申请时与升级前相同;
//   ⑨ 同一对象的申请正被同时处理 ⇒ 409、请稍后再点,不是 500。
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const H = vi.hoisted(() => ({
  db: null as any,
  // 个别判据要在某一次存储调用之前动手脚(模拟「读到之后、写之前被别人改了」);回 undefined = 照常走内存表
  intercept: null as null | ((cmd: any) => unknown),
  audits: [] as Array<{ action: string; opts: any }>,
  users: {
    alice: { groups: ["bgp-developer"] },
    bob: { groups: ["bgp-developer"] },
    carol: { groups: ["bgp-developer"] },
    boss: { groups: ["bgp-manager"] },
    root: { groups: ["bgp-admin"] },
  } as Record<string, { groups: string[] }>,
}));

vi.mock("@/lib/aws/dynamodb", async (orig) => {
  const real = (await orig()) as { TABLES: Record<string, string> };
  const { createMemoryDdb } = await import("@/lib/env/__tests__/ddb-memory");
  const db = createMemoryDdb();
  const T = real.TABLES;
  db.keys = {
    [T.ETL_JOBS]: ["userId", "jobId"], [T.SYNC_TASKS]: ["userId", "taskId"], [T.WORKFLOWS]: ["userId", "workflowId"],
    [T.ENGINE_JOBS]: ["userId", "jobId"], [T.REDSHIFT_TASKS]: ["userId", "taskId"],
    [T.RESOURCE_VERSIONS]: ["pk", "version"], [T.APPROVALS]: ["pk", "approvalId"], [T.PROJECT_MEMBERS]: ["projectId", "username"],
  };
  H.db = db;
  return {
    ...real,
    docClient: {
      send: async (cmd: unknown) => {
        const forced = H.intercept ? await H.intercept(cmd) : undefined;
        return forced !== undefined ? forced : db.send(cmd);
      },
    },
  };
});
vi.mock("@/lib/auth/identity", async (orig) => ({
  ...((await orig()) as object),
  resolveIdentity: async (req: Request) => {
    const username = req.headers.get("x-test-user") || "";
    const def = H.users[username];
    if (!def) return null;
    const admin = def.groups.includes("bgp-admin");
    return {
      sub: `sub-${username}`, username, groups: def.groups, isPlatformAdmin: admin,
      isManager: admin || def.groups.includes("bgp-manager"), isDeveloper: admin || def.groups.includes("bgp-developer"), demo: false,
    };
  },
}));
vi.mock("@/lib/audit", () => ({ recordAudit: async (_r: unknown, action: string, opts: unknown) => { H.audits.push({ action, opts }); } }));

import { TABLES } from "@/lib/aws/dynamodb";
import { POST as PROMOTE } from "@/app/api/promote/route";
import { GET as LINEAGE } from "@/app/api/promote/lineage/route";
import { POST as DECIDE } from "@/app/api/approvals/[id]/route";
import { loadResource, snapshotVersion } from "@/lib/versions/version-service";
import { INFLIGHT_PK } from "@/lib/env/promote-request";

type Item = Record<string, any>;
const approvals = (): Item[] => H.db.all(TABLES.APPROVALS).filter((x: Item) => x.pk === "approval");
const markers = (): Item[] => H.db.all(TABLES.APPROVALS).filter((x: Item) => x.pk === INFLIGHT_PK);
const jobsIn = (env: string): Item[] => H.db.all(TABLES.ETL_JOBS).filter((x: Item) => x.env === env);

const post = (url: string, user: string, body: unknown) =>
  new NextRequest(`http://x${url}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "x-test-user": user } });
const promote = async (user: string, toEnv = "prod", id = "job-dev") => {
  const r = await PROMOTE(post("/api/promote", user, { type: "etl-job", id, toEnv }));
  return { status: r.status, body: await r.json() };
};
const decide = async (user: string, approvalId: string, decision: string, reason?: string, extra: Item = {}) => {
  const r = await DECIDE(post(`/api/approvals/${approvalId}`, user, { decision, ...(reason ? { reason } : {}), ...extra }), { params: Promise.resolve({ id: approvalId }) });
  return { status: r.status, body: await r.json() };
};
/** 审批人的页面此刻显示的那一版的内容指纹(页面从审批清单里拿到,下结论时原样带上)。 */
const hashOnPage = (approvalId: string): string => String(approvals().find((a) => a.approvalId === approvalId)!.payload.contentHash);
/** 升级前留下的待审批单的样子:没有在途标记,单上没记这条链、内容指纹与版本号。 */
const legacyApproval = (id: string, at: string): Item => ({
  pk: "approval", approvalId: id, projectId: "proj-x", type: "deploy", status: "pending", requestedBy: "alice",
  requestedAt: at, payload: { resourceType: "etl-job", resourceId: "job-dev", fromEnv: "dev", toEnv: "prod", name: "J" },
});
const lineageProd = async (user: string) => {
  const r = await LINEAGE(new NextRequest("http://x/api/promote/lineage?type=etl-job&id=job-dev", { headers: { "x-test-user": user } }));
  const body = await r.json();
  return (body.data.envs as Item[]).find((e) => e.env === "prod")!;
};
/** 页面保存一次:改行 + 拍一版(与保存路由做的两件事相同)。 */
const save = async (patch: Item, actor = "alice") => {
  const row = { ...(await loadResource("etl-job", "job-dev"))!, ...patch };
  H.db.put(TABLES.ETL_JOBS, row);
  await snapshotVersion("etl-job", "job-dev", row, actor);
};

beforeEach(async () => {
  H.intercept = null;
  H.db.reset();
  H.audits = [];
  const job = { userId: "default-user", jobId: "job-dev", projectId: "proj-x", env: "dev", name: "J", type: "redshift", script: "select 1", targets: ["tgt_home"], status: "active" };
  H.db.put(TABLES.ETL_JOBS, job);
  await snapshotVersion("etl-job", "job-dev", job, "alice");
  for (const [username, role] of [["alice", "editor"], ["bob", "editor"], ["carol", "editor"], ["boss", "owner"]]) {
    H.db.put(TABLES.PROJECT_MEMBERS, { projectId: "proj-x", username, role });
  }
});

describe("① 发布到受保护环境:同一对象同一目标环境在途只有一张", () => {
  it("连点两次 ⇒ 第一次新建,第二次指向同一张、没有新建;库里只有一张待审批;申请只记一次审计", async () => {
    const first = await promote("alice");
    expect(first.status).toBe(202);
    expect(first.body.data).toMatchObject({ pending: true, toEnv: "prod", outcome: "created", requestedBy: "alice", sourceVersion: 1 });
    const again = await promote("alice");
    expect(again.status).toBe(202);
    expect(again.body.data).toMatchObject({ pending: true, outcome: "existing", approvalId: first.body.data.approvalId, requestedBy: "alice", sourceVersion: 1 });
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]).toMatchObject({ status: "pending", type: "deploy", projectId: "proj-x", targetIds: ["tgt_home"] });
    expect(H.audits.filter((a) => a.action === "promote.request")).toHaveLength(1);
  });

  it("别人对同一个对象再点(内容没变)⇒ 也指向那一张,申请人还是第一个人", async () => {
    const first = await promote("alice");
    const other = await promote("bob");
    expect(other.body.data).toMatchObject({ outcome: "existing", approvalId: first.body.data.approvalId, requestedBy: "alice" });
    expect(approvals()).toHaveLength(1);
  });

  it("改过再点 ⇒ 还是同一张单,内容换成最新一版,申请人换成这次点的人", async () => {
    const first = await promote("alice");
    await save({ script: "select 2" }, "bob");
    const again = await promote("bob");
    expect(again.status).toBe(202);
    expect(again.body.data).toMatchObject({ outcome: "updated", approvalId: first.body.data.approvalId, requestedBy: "bob", sourceVersion: 2 });
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0].payload).toMatchObject({ sourceVersion: 2 });
    expect(H.audits.filter((a) => a.action === "promote.request").map((a) => a.opts.detail.outcome)).toEqual(["created", "updated"]);
  });
});

describe("② 批准发布的是申请时的那一版;同一份内容不重复发布", () => {
  it("申请之后又改了没再申请 ⇒ 批准发布的是申请时的内容;在途标记放掉", async () => {
    const req = await promote("alice");
    await save({ script: "select 999" });
    const done = await decide("boss", req.body.data.approvalId, "approve");
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: "approved", decidedBy: "boss" });
    expect(done.body.data.promote).toMatchObject({ created: true, toEnv: "prod", sourceVersion: 1 });
    expect(jobsIn("prod")).toHaveLength(1);
    expect(jobsIn("prod")[0]).toMatchObject({ script: "select 1", status: "draft", promotedBy: "boss", sourceVersion: 1 });
    expect(markers()).toHaveLength(0);
  });

  it("发布之后没改再点 ⇒ 200、明说目标环境已是这份内容,不建单;改过之后又可以申请", async () => {
    const req = await promote("alice");
    await decide("boss", req.body.data.approvalId, "approve");
    const again = await promote("alice");
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ pending: false, upToDate: true, toEnv: "prod", promotedBy: "boss", sourceVersion: 1 });
    expect(approvals()).toHaveLength(1);
    expect(jobsIn("prod")).toHaveLength(1);
    await save({ script: "select 2" });
    const next = await promote("alice");
    expect(next.body.data).toMatchObject({ pending: true, outcome: "created", sourceVersion: 2 });
    expect(approvals().map((a) => a.status).sort()).toEqual(["approved", "pending"]);
  });

  it("同一张单被两个审批人先后处理 ⇒ 后到的那个 400「已处理」,结论还是第一个人的,目标环境只发布了一次", async () => {
    const req = await promote("alice");
    expect((await decide("boss", req.body.data.approvalId, "approve")).status).toBe(200);
    const second = await decide("root", req.body.data.approvalId, "reject");
    expect(second.status).toBe(400);
    expect(approvals()[0]).toMatchObject({ status: "approved", decidedBy: "boss" });
    expect(jobsIn("prod")).toHaveLength(1);
  });
});

describe("③ 撤回", () => {
  it("申请人本人 ⇒ 200,单是「已撤回」,在途标记放掉;之后没改也能再申请(新的一张)", async () => {
    const req = await promote("alice");
    const done = await decide("alice", req.body.data.approvalId, "withdraw");
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: "withdrawn", decidedBy: "alice" });
    expect(markers()).toHaveLength(0);
    expect(jobsIn("prod")).toHaveLength(0);
    expect(H.audits.some((a) => a.action === "approval.withdraw")).toBe(true);
    const again = await promote("alice");
    expect(again.body.data.outcome).toBe("created");
    expect(again.body.data.approvalId).not.toBe(req.body.data.approvalId);
    expect(approvals().map((a) => a.status).sort()).toEqual(["pending", "withdrawn"]);
  });

  it("同项目里不是申请人、也不能审批的人 ⇒ 403,单没动", async () => {
    const req = await promote("alice");
    const r = await decide("carol", req.body.data.approvalId, "withdraw");
    expect(r.status).toBe(403);
    expect(approvals()[0]).toMatchObject({ status: "pending" });
    expect(markers()).toHaveLength(1);
  });

  it("能审批这张单的人(研发经理且是本项目负责人 / 平台管理员)⇒ 可以撤回", async () => {
    const one = await promote("alice");
    expect((await decide("boss", one.body.data.approvalId, "withdraw")).body.data).toMatchObject({ status: "withdrawn", decidedBy: "boss" });
    const two = await promote("alice");
    expect((await decide("root", two.body.data.approvalId, "withdraw")).body.data).toMatchObject({ status: "withdrawn", decidedBy: "root" });
  });

  it("不存在的单:不能审批的人 ⇒ 403(先判权,不回答存不存在);平台管理员 ⇒ 404", async () => {
    expect((await decide("carol", "no-such-approval", "withdraw")).status).toBe(403);
    expect((await decide("root", "no-such-approval", "withdraw")).status).toBe(404);
  });

  it("没登录 ⇒ 401", async () => {
    const req = await promote("alice");
    expect((await decide("", req.body.data.approvalId, "withdraw")).status).toBe(401);
    expect(approvals()[0]).toMatchObject({ status: "pending" });
  });

  it("只有「发布到环境」的申请可以撤回(入组申请 ⇒ 400);已经处理过的单 ⇒ 400", async () => {
    H.db.put(TABLES.APPROVALS, { pk: "approval", approvalId: "m-1", projectId: "proj-x", type: "membership", status: "pending", requestedBy: "alice",
      requestedAt: "2026-11-26T00:00:00.000Z", payload: { role: "viewer" } });
    expect((await decide("alice", "m-1", "withdraw")).status).toBe(400);
    expect(approvals().find((a) => a.approvalId === "m-1")).toMatchObject({ status: "pending" });
    const req = await promote("alice");
    await decide("boss", req.body.data.approvalId, "reject", "先别发");
    expect((await decide("alice", req.body.data.approvalId, "withdraw")).status).toBe(400);
    expect(approvals().find((a) => a.approvalId === req.body.data.approvalId)).toMatchObject({ status: "rejected", reason: "先别发" });
  });
});

describe("④ 批准之前的零写预检", () => {
  it("申请时的那一版已经不在版本记录里 ⇒ 409 说明原因;审批单仍待审批、目标环境一个字没写;之后照常可以驳回", async () => {
    const req = await promote("alice");
    H.db.store[TABLES.RESOURCE_VERSIONS].clear();
    const r = await decide("boss", req.body.data.approvalId, "approve");
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain("没有发布");
    expect(approvals()[0]).toMatchObject({ status: "pending" });
    expect(jobsIn("prod")).toHaveLength(0);
    expect(markers()).toHaveLength(1);
    const rejected = await decide("boss", req.body.data.approvalId, "reject", "版本找不到了");
    expect(rejected.status).toBe(200);
    expect(markers()).toHaveLength(0);
  });
});

describe("⑤ 不需要审批的环境", () => {
  it("dev → staging 立即发布;没改再点 ⇒ 明说已是这份内容,目标环境仍只有一份、没有审批单", async () => {
    const first = await promote("alice", "staging");
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ pending: false, created: true, toEnv: "staging" });
    const again = await promote("alice", "staging");
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ pending: false, upToDate: true, toEnv: "staging", targetId: first.body.data.targetId });
    expect(jobsIn("staging")).toHaveLength(1);
    expect(approvals()).toHaveLength(0);
    await save({ script: "select 2" });
    const next = await promote("alice", "staging");
    expect(next.body.data).toMatchObject({ pending: false, created: false, targetId: first.body.data.targetId });
    expect(jobsIn("staging")[0].script).toBe("select 2");
  });
});

describe("⑥ 各环境状态里「能不能撤回」与撤回路由同一条规则", () => {
  it("申请人与能审批的人看到可以撤回;同项目的别人看到不可以", async () => {
    await promote("alice");
    expect((await lineageProd("alice")).pendingApproval).toMatchObject({ requestedBy: "alice", sourceVersion: 1, sameAsCurrent: true, canWithdraw: true });
    expect((await lineageProd("carol")).pendingApproval.canWithdraw).toBe(false);
    expect((await lineageProd("boss")).pendingApproval.canWithdraw).toBe(true);
    expect((await lineageProd("root")).pendingApproval.canWithdraw).toBe(true);
  });
});

describe("⑦ 审批人下结论的必须是他看到的那一版", () => {
  it("申请人改过再点之后审批人的页面还停在旧的一版 ⇒ 批准与驳回都是 409(说清谁换的、现在第几版、请刷新),零写;刷新后再批准 ⇒ 发布的是新的一版", async () => {
    const req = await promote("alice");
    const id = req.body.data.approvalId;
    const seenOld = hashOnPage(id);
    await save({ script: "select 2" }, "bob");
    expect((await promote("bob")).body.data).toMatchObject({ outcome: "updated", approvalId: id });

    const stale = await decide("boss", id, "approve", undefined, { seenContentHash: seenOld });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: "CONFLICT" });
    for (const piece of ["bob", "第 2 版", "刷新"]) expect(stale.body.error.message).toContain(piece);
    const staleReject = await decide("boss", id, "reject", "脚本有问题", { seenContentHash: seenOld });
    expect(staleReject.status).toBe(409);
    expect(approvals()[0]).toMatchObject({ status: "pending", requestedBy: "bob" });
    expect(approvals()[0].decidedBy).toBeUndefined();
    expect(jobsIn("prod")).toHaveLength(0);
    expect(markers()).toHaveLength(1);
    expect(H.audits.filter((a) => a.action === "approval.decide")).toHaveLength(0);

    const ok = await decide("boss", id, "approve", undefined, { seenContentHash: hashOnPage(id) });
    expect(ok.status).toBe(200);
    expect(jobsIn("prod")).toHaveLength(1);
    expect(jobsIn("prod")[0]).toMatchObject({ script: "select 2", sourceVersion: 2, promotedBy: "boss" });
    expect(markers()).toHaveLength(0);
  });

  it("审批人这边读到这张单之后、落结论之前,申请人换了内容 ⇒ 409 说清是谁刚换的,单仍待审批、目标环境一个字没写(不靠页面带指纹:条件写兜住)", async () => {
    const req = await promote("alice");
    const id = req.body.data.approvalId;
    let fired = false;
    H.intercept = (cmd) => {
      if (!fired && cmd.constructor.name === "UpdateCommand" && cmd.input.ExpressionAttributeValues?.[":s"] === "approved") {
        fired = true;
        const row = approvals().find((a) => a.approvalId === id)!;
        H.db.put(TABLES.APPROVALS, { ...row, requestedBy: "bob", payload: { ...row.payload, contentHash: "content-of-v2", sourceVersion: 2 } });
      }
      return undefined;
    };
    const r = await decide("boss", id, "approve");
    expect(fired).toBe(true);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "CONFLICT" });
    expect(r.body.error.message).toContain("刚被 bob 更新成新的内容(第 2 版)");
    expect(approvals()[0]).toMatchObject({ status: "pending", requestedBy: "bob" });
    expect(approvals()[0].decidedBy).toBeUndefined();
    expect(jobsIn("prod")).toHaveLength(0);
    expect(markers()).toHaveLength(1);
  });

  it("申请人撤回自己的申请:读到之后、落结论之前这张单被别人更新过(申请人换了)⇒ 409,单仍待审批;审批人撤回不受这一条限制", async () => {
    const req = await promote("alice");
    const id = req.body.data.approvalId;
    let swapTo: string | null = "bob";
    H.intercept = (cmd) => {
      if (swapTo && cmd.constructor.name === "UpdateCommand" && cmd.input.ExpressionAttributeValues?.[":s"] === "withdrawn") {
        const row = approvals().find((a) => a.approvalId === id)!;
        H.db.put(TABLES.APPROVALS, { ...row, requestedBy: swapTo, requestedBySub: `sub-${swapTo}`, payload: { ...row.payload, contentHash: `content-by-${swapTo}`, sourceVersion: 2 } });
        swapTo = null;
      }
      return undefined;
    };
    const r = await decide("alice", id, "withdraw");
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain("bob");
    expect(approvals()[0]).toMatchObject({ status: "pending", requestedBy: "bob" });
    expect(markers()).toHaveLength(1);

    swapTo = "carol";
    const byApprover = await decide("boss", id, "withdraw");
    expect(byApprover.status).toBe(200);
    expect(approvals()[0]).toMatchObject({ status: "withdrawn", decidedBy: "boss", requestedBy: "carol" });
    expect(markers()).toHaveLength(0);
  });

  it("申请人撤回只放掉在途标记,不替别人关单;审批人驳回在途的那张 ⇒ 较早的重复单随之关闭并在应答里带出", async () => {
    const one = await promote("alice");
    H.db.put(TABLES.APPROVALS, legacyApproval("dup-old", "2026-11-01T00:00:00.000Z"));
    const withdrawn = await decide("alice", one.body.data.approvalId, "withdraw");
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data.closedDuplicates).toBeUndefined();
    expect(approvals().find((a) => a.approvalId === "dup-old")).toMatchObject({ status: "pending" });
    expect(markers()).toHaveLength(0);

    // 再点一次:认领那张较早的单并换成当前内容(它成了在途的那张);另放一张更早的重复单,驳回在途的那张时随之关闭
    const two = await promote("alice");
    expect(two.body.data).toMatchObject({ outcome: "updated", approvalId: "dup-old" });
    H.db.put(TABLES.APPROVALS, legacyApproval("dup-older", "2026-10-30T00:00:00.000Z"));
    const rejected = await decide("boss", "dup-old", "reject", "先别发", { seenContentHash: hashOnPage("dup-old") });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.closedDuplicates).toEqual(["dup-older"]);
    expect(approvals().find((a) => a.approvalId === "dup-older")).toMatchObject({ status: "superseded", decidedBy: "boss" });
    expect(markers()).toHaveLength(0);
  });
});

describe("⑧ 升级前留下的、没记版本的待审批单", () => {
  it("这个对象另有一张记了版本的在途申请 ⇒ 批准旧单 409 并指路去处理在途的那张;旧单可以驳回,驳回不动在途的那张与它的标记", async () => {
    const req = await promote("alice");
    H.db.put(TABLES.APPROVALS, legacyApproval("old-1", "2026-11-01T00:00:00.000Z"));
    const r = await decide("boss", "old-1", "approve");
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "CONFLICT" });
    for (const piece of ["较早提交的重复申请", "alice", "prod"]) expect(r.body.error.message).toContain(piece);
    expect(approvals().find((a) => a.approvalId === "old-1")).toMatchObject({ status: "pending" });
    expect(jobsIn("prod")).toHaveLength(0);

    const rejected = await decide("boss", "old-1", "reject", "重复的");
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.closedDuplicates).toBeUndefined();
    expect(approvals().find((a) => a.approvalId === req.body.data.approvalId)).toMatchObject({ status: "pending" });
    expect(markers()).toEqual([expect.objectContaining({ currentApprovalId: req.body.data.approvalId })]);
  });

  it("没有别的在途申请 ⇒ 与升级前相同:批准时发布的是批准那一刻的最新内容", async () => {
    H.db.put(TABLES.APPROVALS, legacyApproval("old-1", "2026-11-01T00:00:00.000Z"));
    await save({ script: "select 7" });
    const r = await decide("boss", "old-1", "approve");
    expect(r.status).toBe(200);
    expect(jobsIn("prod")).toHaveLength(1);
    expect(jobsIn("prod")[0]).toMatchObject({ script: "select 7", sourceVersion: 2, promotedBy: "boss" });
  });

  it("各环境状态:这张旧单「申请的内容与当前是否相同」是不知道(null)", async () => {
    H.db.put(TABLES.APPROVALS, legacyApproval("old-1", "2026-11-01T00:00:00.000Z"));
    const row = await lineageProd("alice");
    expect(row.pendingApproval).toMatchObject({ approvalId: "old-1", sameAsCurrent: null, canWithdraw: true });
    expect(row.pendingApproval.sourceVersion).toBeUndefined();
  });
});

describe("⑨ 同一个对象的申请正被同时处理", () => {
  const cancelled = (codes: string[]) =>
    Object.assign(new Error("Transaction cancelled"), { name: "TransactionCanceledException", CancellationReasons: codes.map((Code) => ({ Code })) });

  it("几轮都没轮到自己 ⇒ 409「请稍后再点一次」,没有留下单;存储服务限流这一类 ⇒ 仍是 500,不冒充「没轮到」", async () => {
    H.intercept = (cmd) => {
      if (cmd.constructor.name === "TransactWriteCommand") throw cancelled(["ConditionalCheckFailed", "None"]);
      return undefined;
    };
    const busy = await promote("alice");
    expect(busy.status).toBe(409);
    expect(busy.body.error).toMatchObject({ code: "CONFLICT" });
    expect(busy.body.error.message).toContain("稍后再点一次");
    expect(approvals()).toHaveLength(0);
    expect(markers()).toHaveLength(0);

    H.intercept = (cmd) => {
      if (cmd.constructor.name === "TransactWriteCommand") throw cancelled(["ThrottlingError", "None"]);
      return undefined;
    };
    expect((await promote("alice")).status).toBe(500);
    expect(approvals()).toHaveLength(0);
  });
});
