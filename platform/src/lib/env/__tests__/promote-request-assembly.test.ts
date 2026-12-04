// 「发布到环境」的装配层判据:只 mock 真外部(DynamoDB 文档客户端,内存版带条件写),
//   版本服务 / 审批服务 / 发布服务 / 申请服务之间**不 mock**。钉的是落库事实:
//   ① 同一对象同一目标环境在途只有一张审批单:没改再申请 ⇒ 还是那一张;改过再申请 ⇒ 同一张换成新内容;并发两个申请 ⇒ 一张;
//      改过再申请的那一瞬间这张单刚有结论 ⇒ 有结论的单不被改写,申请重新看;
//   ② 批准时发布的是申请(或最后一次更新)时的那一版,不是批准那一刻的最新;
//   ③ 审批结束 ⇒ 在途标记放掉,升级前留下的重复待审批单随之关闭,别的对象的单不动;
//   ④ 目标环境已是这份内容 ⇒ 认得出来;改过 ⇒ 认得出不是;
//   ⑤ 源环境的运行期状态不带到目标环境;目标环境自己的运行期状态不被覆盖;
//   ⑥ 各环境状态:在途的那张带版本号 / 内容是否与当前相同 / 谁能撤回;最近一次被驳回如实带出,驳回之后又发布成功就不再带出;
//   ⑦ 下结论的条件:这张单必须仍是下结论的人看到的那个样子(内容指纹 / 申请人),不是 ⇒ 不成立、零写。
import { describe, it, expect, beforeEach, vi } from "vitest";

// `intercept`:个别判据要在某一次存储调用上动手脚(让一次读读不到、让一次事务按指定原因取消);回 undefined = 照常走内存表
const H = vi.hoisted(() => ({ db: null as any, intercept: null as null | ((cmd: any) => unknown) }));

vi.mock("@/lib/aws/dynamodb", async (orig) => {
  const real = (await orig()) as { TABLES: Record<string, string> };
  const { createMemoryDdb } = await import("./ddb-memory");
  const db = createMemoryDdb();
  const T = real.TABLES;
  db.keys = {
    [T.ETL_JOBS]: ["userId", "jobId"], [T.SYNC_TASKS]: ["userId", "taskId"], [T.WORKFLOWS]: ["userId", "workflowId"],
    [T.ENGINE_JOBS]: ["userId", "jobId"], [T.REDSHIFT_TASKS]: ["userId", "taskId"],
    [T.RESOURCE_VERSIONS]: ["pk", "version"], [T.APPROVALS]: ["pk", "approvalId"],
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

import { TABLES } from "@/lib/aws/dynamodb";
import { decideApproval, getApproval, type Approval } from "@/lib/projects/project-service";
import { loadResource, snapshotVersion } from "@/lib/versions/version-service";
import { executePromote, lineageStatus, planPromotion, PromoteContentUnavailable, targetIsThisContent } from "../promote-service";
import {
  INFLIGHT_PK, inflightKey, pendingDeployApproval, PromoteRequestBusy, requestDeployApproval, settleDeployApproval, versionOfContent,
} from "../promote-request";
import { definitionFingerprint } from "../portable-definition";

type Item = Record<string, any>;
const approvals = (): Approval[] => H.db.all(TABLES.APPROVALS).filter((x: Item) => x.pk === "approval");
const markers = (): Item[] => H.db.all(TABLES.APPROVALS).filter((x: Item) => x.pk === INFLIGHT_PK);
const jobs = (): Item[] => H.db.all(TABLES.ETL_JOBS);

const devJob = (): Item => ({
  userId: "default-user", jobId: "job-dev", projectId: "proj-x", env: "dev", name: "J", type: "redshift", script: "select 1",
  targets: ["tgt_home"], status: "active", glueJobName: "glue-dev", lastRunId: "run-1",
});

/** 页面保存一次:改行 + 拍一版(与保存路由做的两件事相同)。 */
async function save(patch: Item, actor = "alice") {
  const row = { ...(await loadResource("etl-job", "job-dev"))!, ...patch };
  H.db.put(TABLES.ETL_JOBS, row);
  await snapshotVersion("etl-job", "job-dev", row, actor);
}

/** 页面点一次「发布到 prod」:路由做的三步(计划 → 这份内容对应的版本 → 申请)。 */
async function request(by = "alice") {
  const source = (await loadResource("etl-job", "job-dev"))!;
  const plan = await planPromotion("etl-job", source, "prod");
  const sourceVersion = await versionOfContent("etl-job", "job-dev", source, plan.contentHash, by, "申请发布到 prod 时的内容");
  return requestDeployApproval({
    projectId: plan.projectId,
    payload: { resourceType: "etl-job", resourceId: "job-dev", fromEnv: "dev", toEnv: "prod", name: source.name, lineageId: plan.lineageId, contentHash: plan.contentHash, sourceVersion },
    targetIds: ["tgt_home"],
    requestedBy: by,
    requestedBySub: `sub-${by}`,
  });
}

/** 审批人批准:路由做的三步(置已批准 → 按审批单记下的那一版发布 → 收口)。 */
async function approve(approvalId: string, by = "boss") {
  const decided = (await decideApproval(approvalId, "approved", by))!;
  const p = decided.payload as Item;
  const result = await executePromote("etl-job", p.resourceId, p.toEnv, by, typeof p.sourceVersion === "number" ? { version: p.sourceVersion, contentHash: p.contentHash } : undefined);
  const closed = await settleDeployApproval(decided, by);
  return { decided, result, closed };
}

/** 升级前留下的待审批单的样子:没有在途标记,单上没记这条链、内容指纹与版本号。 */
const legacyApproval = (id: string, resourceId: string, at: string): Item => ({
  pk: "approval", approvalId: id, projectId: "proj-x", type: "deploy", status: "pending", requestedBy: "alice",
  requestedAt: at, payload: { resourceType: "etl-job", resourceId, fromEnv: "dev", toEnv: "prod", name: "J" },
});

/** 与真服务同形的「事务被取消」:取消原因逐项给。 */
const cancelled = (codes: string[]) =>
  Object.assign(new Error("Transaction cancelled"), { name: "TransactionCanceledException", CancellationReasons: codes.map((Code) => ({ Code })) });

beforeEach(async () => {
  H.intercept = null;
  H.db.reset();
  H.db.put(TABLES.ETL_JOBS, devJob());
  await snapshotVersion("etl-job", "job-dev", devJob(), "alice");
});

describe("① 同一对象同一目标环境在途只有一张审批单", () => {
  it("第一次申请 ⇒ 新建一张;单上记着这条链、内容指纹与版本号;在途标记指向它", async () => {
    const r = await request();
    expect(r.kind).toBe("created");
    expect(approvals()).toHaveLength(1);
    const a = approvals()[0];
    expect(a).toMatchObject({ status: "pending", type: "deploy", projectId: "proj-x", requestedBy: "alice", targetIds: ["tgt_home"] });
    expect(a.payload).toMatchObject({ resourceType: "etl-job", resourceId: "job-dev", toEnv: "prod", lineageId: "job-dev", sourceVersion: 1 });
    expect(a.payload.contentHash).toBe(definitionFingerprint("etl-job", devJob()));
    expect(markers()).toEqual([expect.objectContaining({ approvalId: inflightKey("etl-job", "job-dev", "prod"), currentApprovalId: a.approvalId })]);
  });

  it("没改再申请(哪怕中间又保存过、版本号涨了)⇒ 指向已有的那张,不新建,单上的内容不动", async () => {
    const first = await request();
    await save({}); // 内容没变,只是多了一个版本号
    const again = await request("bob");
    expect(again.kind).toBe("existing");
    expect(again.approval.approvalId).toBe(first.approval.approvalId);
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]).toMatchObject({ requestedBy: "alice" });
    expect(approvals()[0].payload.sourceVersion).toBe(1);
  });

  it("改过再申请 ⇒ 还是同一张单,内容指纹 / 版本号 / 申请人 / 申请时间换成最新", async () => {
    const first = await request();
    await save({ script: "select 2" });
    const again = await request("bob");
    expect(again.kind).toBe("updated");
    expect(again.approval.approvalId).toBe(first.approval.approvalId);
    expect(approvals()).toHaveLength(1);
    const a = approvals()[0];
    expect(a).toMatchObject({ status: "pending", requestedBy: "bob", requestedBySub: "sub-bob" });
    expect(a.payload.sourceVersion).toBe(2);
    expect(a.payload.contentHash).not.toBe(first.approval.payload.contentHash);
    expect(a.payload.contentHash).toBe(definitionFingerprint("etl-job", { ...devJob(), script: "select 2" }));
  });

  it("两个申请同时到 ⇒ 只有一张单(一个新建,另一个指向它)", async () => {
    const [x, y] = await Promise.all([request("alice"), request("bob")]);
    expect(approvals()).toHaveLength(1);
    expect([x.kind, y.kind].sort()).toEqual(["created", "existing"]);
    expect(x.approval.approvalId).toBe(y.approval.approvalId);
    expect(markers()).toHaveLength(1);
  });

  it("标记指向的单已经结束(放标记那一步半途中断留下的)⇒ 接管,新建一张", async () => {
    const first = await request();
    await decideApproval(first.approval.approvalId, "rejected", "boss"); // 只置了结论,没有收口
    const again = await request();
    expect(again.kind).toBe("created");
    expect(again.approval.approvalId).not.toBe(first.approval.approvalId);
    expect(approvals().filter((a) => a.status === "pending")).toHaveLength(1);
    expect(markers()[0].currentApprovalId).toBe(again.approval.approvalId);
  });

  it("升级前留下的待审批单(没有标记、单上没有指纹)⇒ 再申请时认领最新的那张并换成当前内容,不多建;其余几张重复单当场关掉并写明原因", async () => {
    H.db.put(TABLES.APPROVALS, legacyApproval("old-1", "job-dev", "2026-11-01T00:00:00.000Z"));
    H.db.put(TABLES.APPROVALS, legacyApproval("old-2", "job-dev", "2026-11-02T00:00:00.000Z"));
    H.db.put(TABLES.APPROVALS, legacyApproval("old-0", "job-dev", "2026-10-30T00:00:00.000Z"));
    H.db.put(TABLES.APPROVALS, legacyApproval("other-obj", "job-else", "2026-11-01T00:00:00.000Z"));
    H.db.put(TABLES.ETL_JOBS, { ...devJob(), jobId: "job-else", name: "E" });
    const r = await request("bob");
    expect(r.kind).toBe("updated");
    expect(r.approval.approvalId).toBe("old-2");
    expect(approvals()).toHaveLength(4);
    expect((await getApproval("old-2"))!.payload).toMatchObject({ lineageId: "job-dev", sourceVersion: 1 });
    // 留着的话,审批人批准其中一张没记版本的旧单,发布的就不是在途那张记下的那一版
    for (const id of ["old-1", "old-0"]) {
      const dup = (await getApproval(id))!;
      expect(dup).toMatchObject({ status: "superseded", decidedBy: "bob" });
      expect(dup.reason).toContain("只保留最新的一张");
    }
    expect(await getApproval("other-obj")).toMatchObject({ status: "pending" });
    expect(approvals().filter((a) => a.status === "pending").map((a) => a.approvalId).sort()).toEqual(["old-2", "other-obj"]);
  });

  it("标记读到了、它指的那张单这一眼没读到 ⇒ 不许接管:事务里再核一次那张单确实不在待审批,核不过就重新看 ⇒ 还是那一张", async () => {
    const first = await request();
    let reads = 0;
    H.intercept = (cmd) => {
      const hit = cmd.constructor.name === "GetCommand" && cmd.input.Key?.pk === "approval" && cmd.input.Key?.approvalId === first.approval.approvalId;
      return hit && reads++ === 0 ? { Item: undefined } : undefined;
    };
    const again = await request("bob");
    expect(reads).toBeGreaterThanOrEqual(2); // 第一眼没读到,重新看的那一眼读到了
    expect(again.kind).toBe("existing");
    expect(again.approval.approvalId).toBe(first.approval.approvalId);
    expect(approvals()).toHaveLength(1);
    expect(markers()).toEqual([expect.objectContaining({ currentApprovalId: first.approval.approvalId })]);
  });

  it("改过再点的那一瞬间这张单刚被处理(读到的还是待审批,换内容之前它已有结论)⇒ 有结论的单一个字不改:内容与申请人原样;申请重新看 ⇒ 新建一张", async () => {
    const first = await request("alice");
    const seen = String(first.approval.payload.contentHash);
    await save({ script: "select 2" });
    let raced = false;
    H.intercept = async (cmd) => {
      const onThisApproval = cmd.constructor.name === "UpdateCommand" && cmd.input.Key?.pk === "approval" && cmd.input.Key?.approvalId === first.approval.approvalId;
      if (onThisApproval && !raced) {
        raced = true; // 审批人抢先一步:这一下落在申请流程「读到待审批」与「把这张单换成新内容」之间
        await decideApproval(first.approval.approvalId, "rejected", "boss", "先别发");
      }
      return undefined;
    };
    const again = await request("bob");
    expect(raced).toBe(true);
    expect(again.kind).toBe("created");
    expect(again.approval.approvalId).not.toBe(first.approval.approvalId);
    const old = (await getApproval(first.approval.approvalId))!;
    expect(old).toMatchObject({ status: "rejected", decidedBy: "boss", reason: "先别发", requestedBy: "alice", requestedBySub: "sub-alice" });
    expect(old.payload).toMatchObject({ contentHash: seen, sourceVersion: 1 });
    expect(again.approval).toMatchObject({ status: "pending", requestedBy: "bob" });
    expect(again.approval.payload).toMatchObject({ sourceVersion: 2, contentHash: definitionFingerprint("etl-job", { ...devJob(), script: "select 2" }) });
    expect(approvals().filter((a) => a.status === "pending").map((a) => a.approvalId)).toEqual([again.approval.approvalId]);
    expect(markers()).toEqual([expect.objectContaining({ currentApprovalId: again.approval.approvalId })]);
  });

  it("副本落后一拍(不带强一致的读读到的是上一次写之前的样子)⇒ 在途的那张照样认得出来:没改再点还是那一张;改过再点之后再点,认的是换上去的新内容", async () => {
    const first = await request();
    H.db.lagging = true;
    const again = await request("bob");
    expect(again.kind).toBe("existing");
    expect(again.approval.approvalId).toBe(first.approval.approvalId);
    await save({ script: "select 2" });
    expect((await request("bob")).kind).toBe("updated");
    const third = await request("carol");
    expect(third.kind).toBe("existing");
    expect(third.approval.payload.contentHash).toBe(definitionFingerprint("etl-job", { ...devJob(), script: "select 2" }));
    expect(third.approval.requestedBy).toBe("bob");
    expect(approvals()).toHaveLength(1);
    expect(markers()).toHaveLength(1);
  });

  it("事务被取消:原因是限流这一类 ⇒ 原样抛出去,不当成没抢到;每一轮都是没抢到 ⇒ 明确的「正被同时处理」;两种都不留下单与标记", async () => {
    for (const codes of [["ThrottlingError", "None"], ["ConditionalCheckFailed", "ProvisionedThroughputExceeded"]]) {
      H.intercept = (cmd) => {
        if (cmd.constructor.name === "TransactWriteCommand") throw cancelled(codes);
        return undefined;
      };
      await expect(request()).rejects.toMatchObject({ name: "TransactionCanceledException" });
    }
    let attempts = 0;
    H.intercept = (cmd) => {
      if (cmd.constructor.name !== "TransactWriteCommand") return undefined;
      attempts++;
      throw cancelled(["ConditionalCheckFailed", "None"]);
    };
    await expect(request()).rejects.toBeInstanceOf(PromoteRequestBusy);
    expect(attempts).toBeGreaterThan(1);
    expect(approvals()).toHaveLength(0);
    expect(markers()).toHaveLength(0);
  });
});

describe("② 批准时发布的是申请时的那一版", () => {
  it("申请之后又改了没再申请 ⇒ 批准发布的是申请时的内容;目标环境那份记下它的指纹与版本号", async () => {
    const r = await request();
    await save({ script: "select 999 -- 申请之后的改动" });
    const { result } = await approve(r.approval.approvalId);
    expect(result).toMatchObject({ created: true, toEnv: "prod", sourceVersion: 1 });
    const prod = jobs().find((x) => x.env === "prod")!;
    expect(prod.script).toBe("select 1");
    expect(prod).toMatchObject({ sourceVersion: 1, sourceContentHash: r.approval.payload.contentHash, promotedBy: "boss", status: "draft" });
  });

  it("申请时的那一版找不到 / 内容与单上记的指纹对不上 ⇒ 抛出可识别的错误,目标环境一个字没写", async () => {
    await expect(executePromote("etl-job", "job-dev", "prod", "boss", { version: 42 })).rejects.toBeInstanceOf(PromoteContentUnavailable);
    await expect(executePromote("etl-job", "job-dev", "prod", "boss", { version: 1, contentHash: "not-the-hash" })).rejects.toBeInstanceOf(PromoteContentUnavailable);
    expect(jobs().filter((x) => x.env === "prod")).toHaveLength(0);
  });
});

describe("③ 审批结束后的收口", () => {
  it("批准 ⇒ 标记放掉;升级前留下的同对象同环境重复单随之关闭并写明原因;别的对象的单不动", async () => {
    H.db.put(TABLES.APPROVALS, legacyApproval("dup-1", "job-dev", "2026-11-01T00:00:00.000Z"));
    H.db.put(TABLES.APPROVALS, legacyApproval("other-obj", "job-else", "2026-11-01T00:00:00.000Z"));
    H.db.put(TABLES.ETL_JOBS, { ...devJob(), jobId: "job-else", name: "E" });
    const r = await request(); // 认领 dup-1
    expect(r.approval.approvalId).toBe("dup-1");
    H.db.put(TABLES.APPROVALS, legacyApproval("dup-2", "job-dev", "2026-10-30T00:00:00.000Z"));
    const { closed } = await approve("dup-1");
    expect(closed).toEqual(["dup-2"]);
    expect(await getApproval("dup-2")).toMatchObject({ status: "superseded", decidedBy: "boss" });
    expect((await getApproval("dup-2"))!.reason).toContain("另一张申请已处理");
    expect(await getApproval("other-obj")).toMatchObject({ status: "pending" });
    expect(markers()).toHaveLength(0);
    expect(await pendingDeployApproval("etl-job", "job-dev", "prod")).toBeNull();
  });

  it("驳回并收口之后,没改也能再申请(新的一张)", async () => {
    const first = await request();
    const decided = (await decideApproval(first.approval.approvalId, "rejected", "boss", "先别发"))!;
    await settleDeployApproval(decided, "boss");
    const again = await request();
    expect(again.kind).toBe("created");
    expect(approvals().map((a) => a.status).sort()).toEqual(["pending", "rejected"]);
  });

  it("撤回并收口 ⇒ 单是「已撤回」,标记放掉", async () => {
    const first = await request();
    const decided = (await decideApproval(first.approval.approvalId, "withdrawn", "alice", "申请人撤回"))!;
    await settleDeployApproval(decided, "alice");
    expect(await getApproval(first.approval.approvalId)).toMatchObject({ status: "withdrawn", decidedBy: "alice" });
    expect(markers()).toHaveLength(0);
  });

  it("同一张单被处理第二次 ⇒ 不成立(回 null),结论还是第一次的", async () => {
    const first = await request();
    expect(await decideApproval(first.approval.approvalId, "approved", "boss")).toMatchObject({ status: "approved" });
    expect(await decideApproval(first.approval.approvalId, "rejected", "other")).toBeNull();
    expect(await getApproval(first.approval.approvalId)).toMatchObject({ status: "approved", decidedBy: "boss" });
  });

  it("结论落下之后、收口之前,申请人改了再申请(接管了标记)⇒ 收口不把这张新申请当重复单关掉,标记仍指向它", async () => {
    const first = await request();
    const decided = (await decideApproval(first.approval.approvalId, "approved", "boss"))!;
    await save({ script: "select 2" });
    const second = await request("bob");
    expect(second.kind).toBe("created");
    expect(await settleDeployApproval(decided, "boss")).toEqual([]);
    expect(await getApproval(second.approval.approvalId)).toMatchObject({ status: "pending", requestedBy: "bob" });
    expect(markers()).toEqual([expect.objectContaining({ currentApprovalId: second.approval.approvalId })]);
    expect((await pendingDeployApproval("etl-job", "job-dev", "prod"))?.approvalId).toBe(second.approval.approvalId);
  });

  it("收口只关「这张单有结论之前提出的」重复单:晚于结论提出的那张不动", async () => {
    const first = await request();
    const decided = (await decideApproval(first.approval.approvalId, "rejected", "boss", "先别发"))!;
    const later = new Date(Date.parse(String(decided.decidedAt)) + 1000).toISOString();
    H.db.put(TABLES.APPROVALS, legacyApproval("early", "job-dev", "2026-11-01T00:00:00.000Z"));
    H.db.put(TABLES.APPROVALS, legacyApproval("late", "job-dev", later));
    expect(await settleDeployApproval(decided, "boss")).toEqual(["early"]);
    expect(await getApproval("early")).toMatchObject({ status: "superseded", decidedBy: "boss" });
    expect(await getApproval("late")).toMatchObject({ status: "pending" });
    expect(markers()).toHaveLength(0);
  });

  it("申请人撤回自己的单(不替别人关单)⇒ 只放掉标记;同对象同环境别的待审批单原样留着", async () => {
    const first = await request();
    H.db.put(TABLES.APPROVALS, legacyApproval("dup-old", "job-dev", "2026-11-01T00:00:00.000Z"));
    const decided = (await decideApproval(first.approval.approvalId, "withdrawn", "alice", "申请人撤回", { requestedBy: "alice" }))!;
    expect(await settleDeployApproval(decided, "alice", { closeDuplicates: false })).toEqual([]);
    expect(await getApproval("dup-old")).toMatchObject({ status: "pending" });
    expect(markers()).toHaveLength(0);
  });
});

describe("⑦ 下结论时这张单必须仍是下结论的人看到的那个样子", () => {
  it("申请人改过再点、同一张单换成了新内容 ⇒ 带着旧内容指纹的批准不成立、带着原申请人的撤回不成立,单一个字没动;带着现在的指纹 ⇒ 成立", async () => {
    const first = await request("alice");
    const seen = String(first.approval.payload.contentHash);
    await save({ script: "select 2" });
    await request("bob"); // 同一张单:内容换成第 2 版,申请人换成 bob
    expect(await decideApproval(first.approval.approvalId, "approved", "boss", "", { contentHash: seen })).toBeNull();
    expect(await decideApproval(first.approval.approvalId, "rejected", "boss", "看的是旧内容", { contentHash: seen })).toBeNull();
    expect(await decideApproval(first.approval.approvalId, "withdrawn", "alice", "", { requestedBy: "alice" })).toBeNull();
    const still = (await getApproval(first.approval.approvalId))!;
    expect(still).toMatchObject({ status: "pending", requestedBy: "bob" });
    expect(still.decidedBy).toBeUndefined();
    expect(still.payload.sourceVersion).toBe(2);
    const done = await decideApproval(first.approval.approvalId, "approved", "boss", "", { contentHash: String(still.payload.contentHash) });
    expect(done).toMatchObject({ status: "approved", decidedBy: "boss" });
  });

  it("单上没有记内容指纹(升级前留下的)却要求核对指纹 ⇒ 不成立;不带要求 ⇒ 只要仍在待审批就成立", async () => {
    H.db.put(TABLES.APPROVALS, legacyApproval("old-1", "job-dev", "2026-11-01T00:00:00.000Z"));
    expect(await decideApproval("old-1", "approved", "boss", "", { contentHash: "anything" })).toBeNull();
    expect(await getApproval("old-1")).toMatchObject({ status: "pending" });
    expect(await decideApproval("old-1", "rejected", "boss", "重复的")).toMatchObject({ status: "rejected", reason: "重复的" });
  });
});

describe("④ 目标环境是不是已经是这份内容", () => {
  it("发布之后没改 ⇒ 是;改过 ⇒ 不是;改回去 ⇒ 又是", async () => {
    const source = async () => (await loadResource("etl-job", "job-dev"))!;
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(false);
    await approve((await request()).approval.approvalId);
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(true);
    await save({ script: "select 2" });
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(false);
    await save({ script: "select 1" });
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(true);
  });

  it("升级前发布的那一份没有记指纹 ⇒ 不算(放行一次,发布后就记上了)", async () => {
    H.db.put(TABLES.ETL_JOBS, { ...devJob(), jobId: "job-prod-old", env: "prod", lineageId: "job-dev", status: "draft", promotedFrom: "dev", sourceId: "job-dev", sourceVersion: 1 });
    H.db.put(TABLES.ETL_JOBS, { ...devJob(), lineageId: "job-dev" });
    const plan = await planPromotion("etl-job", (await loadResource("etl-job", "job-dev"))!, "prod");
    expect(plan.target?.jobId).toBe("job-prod-old");
    expect(plan.upToDate).toBe(false);
  });

  it("目标环境那一份发布之后被直接改过 ⇒ 不算(源环境没改也能再发布回去,发布后内容回到源环境那一份);只是它的运行期状态变了 ⇒ 仍算", async () => {
    const source = async () => (await loadResource("etl-job", "job-dev"))!;
    const prod = (): Item => jobs().find((x) => x.env === "prod")!;
    const prodRow = async () => (await lineageStatus("etl-job", "job-dev")).envs.find((e) => e.env === "prod")!;
    await approve((await request()).approval.approvalId);
    expect(prod().targetContentHash).toBe(definitionFingerprint("etl-job", prod()));

    // 在 prod 跑过、发布过调度:都是它自己的运行期状态,不是改动
    H.db.put(TABLES.ETL_JOBS, { ...prod(), status: "active", lastRunId: "run-prod-1", glueJobName: "glue-prod", scheduleEnabled: true });
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(true);
    expect((await prodRow()).sameAsCurrent).toBe(true);

    // 有人在 prod 直接改了脚本
    H.db.put(TABLES.ETL_JOBS, { ...prod(), script: "select 1 -- 在 prod 直接改的" });
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(false);
    expect((await prodRow()).sameAsCurrent).toBe(false);

    const again = await request();
    expect(again.kind).toBe("created");
    const { result } = await approve(again.approval.approvalId);
    expect(result).toMatchObject({ created: false, targetId: prod().jobId });
    expect(prod()).toMatchObject({ script: "select 1", status: "active", lastRunId: "run-prod-1" });
    expect((await planPromotion("etl-job", await source(), "prod")).upToDate).toBe(true);
  });

  it("认法本身:上次发布的不是这份 ⇒ 不是;是这份、没记目标那一份的指纹(升级前发布的)⇒ 是;记了且没变 ⇒ 是;记了但目标那一份的内容变了 ⇒ 不是", () => {
    const h = definitionFingerprint("etl-job", devJob());
    const target = (extra: Item): Item => ({ ...devJob(), jobId: "job-prod", env: "prod", lineageId: "job-dev", status: "draft", ...extra });
    expect(targetIsThisContent("etl-job", null, h)).toBe(false);
    expect(targetIsThisContent("etl-job", target({}), h)).toBe(false);
    expect(targetIsThisContent("etl-job", target({ sourceContentHash: "another-content" }), h)).toBe(false);
    expect(targetIsThisContent("etl-job", target({ sourceContentHash: h }), h)).toBe(true);
    expect(targetIsThisContent("etl-job", target({ sourceContentHash: h, targetContentHash: h }), h)).toBe(true);
    expect(targetIsThisContent("etl-job", target({ sourceContentHash: h, targetContentHash: h, lastRunId: "r-1", status: "failed" }), h)).toBe(true);
    expect(targetIsThisContent("etl-job", target({ sourceContentHash: h, targetContentHash: h, script: "select 2" }), h)).toBe(false);
  });
});

describe("⑤ 运行期状态不随发布走", () => {
  const syncDev = (): Item => ({
    userId: "default-user", taskId: "sync-dev", projectId: "proj-x", env: "dev", name: "S", datasourceId: "ds-1", sourceTables: ["orders"],
    syncMode: "incremental", channel: "glue", cronExpression: "0 2 * * *", targets: ["tgt_home"],
    status: "succeeded", lastRunId: "r-9", glueJobName: "bgp-sync-dev", scheduleEnabled: true,
    incrementalValue: "2026-11-25 23:59:59", realtimeConfig: { replicationTaskArn: "dev-task" }, integrationArn: "dev-integration",
    overwriteConfirmedTables: ["ods.orders"], foreignGuardAdoptedAt: "2026-11-20T00:00:00.000Z", configSavedAt: "2026-11-26T00:00:00.000Z",
    runLockToken: "tok", runLockExpiresAt: 123, "runLock-tgt_usw2Token": "tok2",
  });

  it("发布到一个还没有这份对象的环境 ⇒ 新建的那份只有定义:没有源环境的水位、通道标识、守卫确认、运行锁、上次运行", async () => {
    H.db.put(TABLES.SYNC_TASKS, syncDev());
    const r = await executePromote("sync", "sync-dev", "staging", "alice");
    const stg = H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === r.targetId)!;
    expect(stg).toMatchObject({ env: "staging", status: "draft", name: "S", sourceTables: ["orders"], cronExpression: "0 2 * * *", lineageId: "sync-dev" });
    for (const k of ["incrementalValue", "realtimeConfig", "integrationArn", "overwriteConfirmedTables", "foreignGuardAdoptedAt", "configSavedAt",
      "runLockToken", "runLockExpiresAt", "runLock-tgt_usw2Token", "lastRunId", "glueJobName", "scheduleEnabled"]) {
      expect(stg[k], `${k} 被带到了目标环境`).toBeUndefined();
    }
  });

  it("再次发布到已有的那份 ⇒ 定义换成新的;它自己的水位、状态、通道标识、运行锁原样不动", async () => {
    H.db.put(TABLES.SYNC_TASKS, syncDev());
    const first = await executePromote("sync", "sync-dev", "staging", "alice");
    const key = { userId: "default-user", taskId: first.targetId };
    H.db.put(TABLES.SYNC_TASKS, { ...H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === first.targetId)!, ...key,
      status: "running", incrementalValue: "2026-11-26 08:00:00", realtimeConfig: { replicationTaskArn: "stg-task" }, glueJobName: "bgp-sync-stg", runLockToken: "stg-tok" });
    H.db.put(TABLES.SYNC_TASKS, { ...syncDev(), lineageId: "sync-dev", sourceTables: ["orders", "users"], incrementalValue: "2026-11-27 00:00:00" });
    const second = await executePromote("sync", "sync-dev", "staging", "alice");
    expect(second).toMatchObject({ created: false, targetId: first.targetId });
    const stg = H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === first.targetId)!;
    expect(stg.sourceTables).toEqual(["orders", "users"]);
    expect(stg).toMatchObject({ status: "running", incrementalValue: "2026-11-26 08:00:00", realtimeConfig: { replicationTaskArn: "stg-task" }, glueJobName: "bgp-sync-stg", runLockToken: "stg-tok" });
  });

  // 向导建出来的增量任务真落库的样子:定义里有 incrementalConfig(增量字段 / 起始值),顶层有 incrementalColumn 与水位
  const syncDevWithStart = (startValue = "2026-01-01 00:00:00"): Item => ({
    ...syncDev(), incrementalColumn: "updated_at", incrementalConfig: { strategy: "timestamp", field: "updated_at", startValue },
  });

  it("定义里填了起始值 ⇒ 新建的那一份从起始值读起:水位 = 起始值,不是源环境的水位;起始值本身随定义走", async () => {
    H.db.put(TABLES.SYNC_TASKS, syncDevWithStart());
    const r = await executePromote("sync", "sync-dev", "staging", "alice");
    const stg = H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === r.targetId)!;
    expect(stg.incrementalValue).toBe("2026-01-01 00:00:00");
    expect(stg).toMatchObject({ incrementalColumn: "updated_at", incrementalConfig: { field: "updated_at", startValue: "2026-01-01 00:00:00" } });
  });

  it("再次发布到已有的那份:它已有水位(哪怕是用户清空成的空串)⇒ 不动;它从没有过水位 ⇒ 补成定义里现在的起始值", async () => {
    H.db.put(TABLES.SYNC_TASKS, syncDevWithStart());
    const first = await executePromote("sync", "sync-dev", "staging", "alice");
    const stgRow = (): Item => H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === first.targetId)!;
    const redefine = (startValue: string) => H.db.put(TABLES.SYNC_TASKS, { ...syncDevWithStart(startValue), lineageId: "sync-dev" });

    // 目标环境那一份跑过了:水位是它自己的
    H.db.put(TABLES.SYNC_TASKS, { ...stgRow(), incrementalValue: "2026-11-26 08:00:00" });
    redefine("2026-02-02 00:00:00");
    await executePromote("sync", "sync-dev", "staging", "alice");
    expect(stgRow()).toMatchObject({ incrementalValue: "2026-11-26 08:00:00", incrementalConfig: { startValue: "2026-02-02 00:00:00" } });

    // 用户在目标环境把水位清空(= 要求重新全量回填):空串也是它自己的决定
    H.db.put(TABLES.SYNC_TASKS, { ...stgRow(), incrementalValue: "" });
    redefine("2026-03-03 00:00:00");
    await executePromote("sync", "sync-dev", "staging", "alice");
    expect(stgRow().incrementalValue).toBe("");

    // 属性在、值是空值(null):同一条线 —— 行上有这个属性就算它自己的,不补
    H.db.put(TABLES.SYNC_TASKS, { ...stgRow(), incrementalValue: null });
    redefine("2026-03-15 00:00:00");
    await executePromote("sync", "sync-dev", "staging", "alice");
    expect(stgRow().incrementalValue).toBeNull();

    // 从没有过水位(修复之前发布过去的那一份就是这样)⇒ 补成定义里现在的起始值
    const bare = { ...stgRow() };
    delete bare.incrementalValue;
    H.db.put(TABLES.SYNC_TASKS, bare);
    redefine("2026-04-04 00:00:00");
    await executePromote("sync", "sync-dev", "staging", "alice");
    expect(stgRow().incrementalValue).toBe("2026-04-04 00:00:00");
  });

  it("定义里没填起始值、或不是增量任务 ⇒ 目标环境那一份没有水位(从头读)", async () => {
    H.db.put(TABLES.SYNC_TASKS, { ...syncDev(), incrementalColumn: "updated_at", incrementalConfig: { strategy: "timestamp", field: "updated_at" } });
    const a = await executePromote("sync", "sync-dev", "staging", "alice");
    expect(H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === a.targetId)!.incrementalValue).toBeUndefined();
    H.db.put(TABLES.SYNC_TASKS, { ...syncDevWithStart(), taskId: "sync-full", syncMode: "full" });
    const b = await executePromote("sync", "sync-full", "staging", "alice");
    expect(H.db.all(TABLES.SYNC_TASKS).find((x: Item) => x.taskId === b.targetId)!.incrementalValue).toBeUndefined();
  });
});

describe("⑥ 各环境的发布状态", () => {
  it("在途的那张带版本号、内容是否与当前相同;申请人与能审批的人可以撤回,别人不行", async () => {
    const r = await request("alice");
    const row = async (viewer?: { username: string; canDecide: boolean }) => (await lineageStatus("etl-job", "job-dev", viewer)).envs.find((e) => e.env === "prod")!;
    expect((await row({ username: "alice", canDecide: false })).pendingApproval).toEqual({
      approvalId: r.approval.approvalId, requestedBy: "alice", requestedAt: r.approval.requestedAt, sourceVersion: 1, sameAsCurrent: true, canWithdraw: true,
    });
    expect((await row({ username: "carol", canDecide: false })).pendingApproval!.canWithdraw).toBe(false);
    expect((await row({ username: "boss", canDecide: true })).pendingApproval!.canWithdraw).toBe(true);
    expect((await row()).pendingApproval!.canWithdraw).toBe(false);
    await save({ script: "select 2" });
    expect((await row({ username: "alice", canDecide: false })).pendingApproval!.sameAsCurrent).toBe(false);
  });

  it("升级前留下的待审批单没记申请时的内容 ⇒ 「申请的内容与当前是否相同」是不知道(null,不是「不同」),没有版本号;申请人照样能撤回", async () => {
    H.db.put(TABLES.APPROVALS, legacyApproval("old-1", "job-dev", "2026-11-01T00:00:00.000Z"));
    const prod = (await lineageStatus("etl-job", "job-dev", { username: "alice", canDecide: false })).envs.find((e) => e.env === "prod")!;
    expect(prod.pendingApproval).toEqual({ approvalId: "old-1", requestedBy: "alice", requestedAt: "2026-11-01T00:00:00.000Z", sameAsCurrent: null, canWithdraw: true });
  });

  it("批准之后:没有在途的单;那一行是已发布、内容与当前相同;当前对象改过之后变成不同", async () => {
    await approve((await request()).approval.approvalId);
    const prod = async () => (await lineageStatus("etl-job", "job-dev")).envs.find((e) => e.env === "prod")!;
    expect(await prod()).toMatchObject({ pendingApproval: null, lastRejected: null, sameAsCurrent: true, sourceVersion: 1, promotedBy: "boss" });
    await save({ script: "select 2" });
    expect((await prod()).sameAsCurrent).toBe(false);
  });

  it("最近一次申请被驳回、之后没有发布成功 ⇒ 带出驳回人 / 时间 / 原因;再申请之后只显示在途的那张", async () => {
    const first = await request();
    const decided = (await decideApproval(first.approval.approvalId, "rejected", "boss", "先别发"))!;
    await settleDeployApproval(decided, "boss");
    const prod = async () => (await lineageStatus("etl-job", "job-dev")).envs.find((e) => e.env === "prod")!;
    expect((await prod()).lastRejected).toEqual({ by: "boss", at: decided.decidedAt, reason: "先别发" });
    expect((await prod()).pendingApproval).toBeNull();
    await request();
    expect((await prod()).pendingApproval).not.toBeNull();
    expect((await prod()).lastRejected).toBeNull();
  });

  it("被驳回之后又发布成功(不经那张单)⇒ 不再显示「已驳回」;发布之后改了再申请、又被驳回 ⇒ 显示的是这一次", async () => {
    const first = await request();
    const decided = (await decideApproval(first.approval.approvalId, "rejected", "boss", "先别发"))!;
    await settleDeployApproval(decided, "boss");
    const published = await executePromote("etl-job", "job-dev", "prod", "boss");
    // 两个时刻的先后钉死,不靠连着两次取本机时间谁大谁小:驳回在这次发布之前 1 秒
    const at = (ms: number) => new Date(Date.parse(published.promotedAt) + ms).toISOString();
    H.db.put(TABLES.APPROVALS, { ...(await getApproval(first.approval.approvalId))!, decidedAt: at(-1000) });
    const prod = async () => (await lineageStatus("etl-job", "job-dev")).envs.find((e) => e.env === "prod")!;
    expect(await prod()).toMatchObject({ id: published.targetId, promotedBy: "boss", promotedAt: published.promotedAt, pendingApproval: null, lastRejected: null });
    // 对照:驳回在这次发布之后 1 秒 ⇒ 如实带出
    await save({ script: "select 2" });
    const second = await request();
    expect(second.kind).toBe("created");
    const again = (await decideApproval(second.approval.approvalId, "rejected", "boss", "还是先别发"))!;
    await settleDeployApproval(again, "boss");
    H.db.put(TABLES.APPROVALS, { ...(await getApproval(second.approval.approvalId))!, decidedAt: at(1000) });
    expect((await prod()).lastRejected).toEqual({ by: "boss", at: at(1000), reason: "还是先别发" });
  });
});
