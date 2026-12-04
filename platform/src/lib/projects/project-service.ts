// 项目空间服务 (v1.4.0)
//
// DynamoDB-backed projects, memberships, approvals + role resolution. See
// docs/design/13-multitenancy-rbac/DESIGN.md for the model.

import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";
import { docClient, TABLES, PROJECT_MEMBERS_BY_USER_INDEX } from "@/lib/aws/dynamodb";
import { scanAll } from "@/lib/aws/read-all";
import { ulid } from "ulid";
import type { Identity } from "@/lib/auth/identity";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  DEFAULT_PROJECT_DESCRIPTION,
  LEGACY_DEFAULT_PROJECT_DESCRIPTIONS,
  PROJECTS_PK,
  APPROVALS_PK,
  ProjectRole,
} from "./constants";

export interface Project {
  projectId: string;
  name: string;
  description?: string;
  ownerSub?: string;
  ownerName?: string;
  system?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Member {
  projectId: string;
  username: string;
  sub?: string;
  email?: string;
  role: ProjectRole;
  addedAt: string;
  addedBy?: string;
}

/**
 * 审批单的状态。待审批之外的四种都是终态:
 *   · `approved` / `rejected`:审批人批准 / 驳回;
 *   · `withdrawn`:处理之前被撤回(申请人本人,或能审批这张单的人);
 *   · `superseded`:同一件事的另一张申请已处理,这张重复的随之关闭(只出现在升级前留下的重复单上)。
 */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "withdrawn" | "superseded";
export type ApprovalDecision = Exclude<ApprovalStatus, "pending">;

export interface Approval {
  approvalId: string;
  projectId: string;
  type: string; // "membership" (others reserved for later pillars)
  /**
   * 这条审批**作用在哪些执行区**。
   *
   * 三类审批的区语义**本来就不同**,所以这个字段是可选的,不是「忘了填」:
   *   · `deploy`(晋升作业到受保护环境):被晋升的那个作业**有 `targets[]`** ⇒ 建审批时就能派生;
   *   · `membership`(入组):控制面动作,与区无关 ⇒ **不填**;
   *   · `data-access`(数据访问):对象是 `fqn`,而治理 fqn 至今没有区维⇒ 暂不填。
   *
   * 🔴 读侧规则:**没填的一律不藏**(与治理约定「未声明 = 全平台通用」同一条道理)。
   * 审批收件箱是「我必须处理的事」——按一个它自己都不知道的维度把待办藏起来,
   * 是护栏 1「永远不让用户丢东西」的正面反例。
   */
  targetIds?: string[];
  status: ApprovalStatus;
  payload: Record<string, unknown>;
  requestedBy: string;
  requestedBySub?: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
}

// ---- Projects --------------------------------------------------------------

export async function getProject(projectId: string): Promise<Project | null> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLES.PROJECTS, Key: { pk: PROJECTS_PK, projectId } })
  );
  return (Item as Project) || null;
}

export async function listAllProjects(): Promise<Project[]> {
  const { Items = [] } = await docClient.send(
    new QueryCommand({
      TableName: TABLES.PROJECTS,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": PROJECTS_PK },
    })
  );
  return Items as Project[];
}

// Lazily create the default workspace so legacy resources (no projectId) have a home and
// the project switcher always has at least one entry. Idempotent.
export async function ensureDefaultProject(): Promise<Project> {
  const existing = await getProject(DEFAULT_PROJECT_ID);
  if (existing) {
    // 存量环境的默认空间还写着与行为相悖的旧描述 ⇒ 原地改成现行常量(条件写:只在仍是那句旧文案时改,管理员改过的不动)
    if (existing.description && LEGACY_DEFAULT_PROJECT_DESCRIPTIONS.includes(existing.description)) {
      const now = new Date().toISOString();
      await docClient.send(
        new UpdateCommand({
          TableName: TABLES.PROJECTS,
          Key: { pk: PROJECTS_PK, projectId: DEFAULT_PROJECT_ID },
          UpdateExpression: "SET description = :d, updatedAt = :now",
          ConditionExpression: "description = :old",
          ExpressionAttributeValues: { ":d": DEFAULT_PROJECT_DESCRIPTION, ":now": now, ":old": existing.description },
        })
      ).catch(() => {});
      return { ...existing, description: DEFAULT_PROJECT_DESCRIPTION, updatedAt: now };
    }
    return existing;
  }
  const now = new Date().toISOString();
  const project: Project & { pk: string } = {
    pk: PROJECTS_PK,
    projectId: DEFAULT_PROJECT_ID,
    name: DEFAULT_PROJECT_NAME,
    description: DEFAULT_PROJECT_DESCRIPTION,
    system: true,
    createdAt: now,
    updatedAt: now,
  };
  await docClient.send(
    new PutCommand({
      TableName: TABLES.PROJECTS,
      Item: project,
      ConditionExpression: "attribute_not_exists(projectId)",
    })
  ).catch(() => {});
  return project;
}

export async function createProject(
  input: { name: string; description?: string },
  identity: Identity
): Promise<Project> {
  const now = new Date().toISOString();
  const projectId = `proj-${ulid()}`;
  const project: Project & { pk: string } = {
    pk: PROJECTS_PK,
    projectId,
    name: input.name,
    description: input.description || "",
    ownerSub: identity.sub,
    ownerName: identity.username,
    system: false,
    createdAt: now,
    updatedAt: now,
  };
  await docClient.send(new PutCommand({ TableName: TABLES.PROJECTS, Item: project }));
  // Creator becomes owner.
  await putMember(
    projectId,
    { username: identity.username, sub: identity.sub, email: identity.email, role: "owner" },
    identity.username
  );
  return project;
}

export async function updateProject(
  projectId: string,
  fields: { name?: string; description?: string }
): Promise<Project | null> {
  const sets: string[] = ["updatedAt = :now"];
  const values: Record<string, unknown> = { ":now": new Date().toISOString() };
  const names: Record<string, string> = {};
  if (fields.name !== undefined) {
    sets.push("#n = :n");
    names["#n"] = "name";
    values[":n"] = fields.name;
  }
  if (fields.description !== undefined) {
    sets.push("description = :d");
    values[":d"] = fields.description;
  }
  const { Attributes } = await docClient.send(
    new UpdateCommand({
      TableName: TABLES.PROJECTS,
      Key: { pk: PROJECTS_PK, projectId },
      UpdateExpression: "SET " + sets.join(", "),
      ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
      ExpressionAttributeValues: values,
      ReturnValues: "ALL_NEW",
    })
  );
  return (Attributes as Project) || null;
}

export async function deleteProject(projectId: string): Promise<void> {
  // Remove the project row and all of its membership rows.
  await docClient.send(
    new DeleteCommand({ TableName: TABLES.PROJECTS, Key: { pk: PROJECTS_PK, projectId } })
  );
  const members = await listMembers(projectId);
  await Promise.all(
    members.map((m) =>
      docClient.send(
        new DeleteCommand({
          TableName: TABLES.PROJECT_MEMBERS,
          Key: { projectId, username: m.username },
        })
      )
    )
  );
}

// ---- Members ---------------------------------------------------------------

export async function listMembers(projectId: string): Promise<Member[]> {
  const { Items = [] } = await docClient.send(
    new QueryCommand({
      TableName: TABLES.PROJECT_MEMBERS,
      KeyConditionExpression: "projectId = :pid",
      ExpressionAttributeValues: { ":pid": projectId },
    })
  );
  return Items as Member[];
}

export async function getMember(projectId: string, username: string): Promise<Member | null> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLES.PROJECT_MEMBERS, Key: { projectId, username } })
  );
  return (Item as Member) || null;
}

export async function putMember(
  projectId: string,
  m: { username: string; sub?: string; email?: string; role: ProjectRole },
  addedBy: string
): Promise<Member> {
  const member: Member = {
    projectId,
    username: m.username,
    ...(m.sub ? { sub: m.sub } : {}),
    ...(m.email ? { email: m.email } : {}),
    role: m.role,
    addedAt: new Date().toISOString(),
    addedBy,
  };
  await docClient.send(new PutCommand({ TableName: TABLES.PROJECT_MEMBERS, Item: member }));
  return member;
}

export async function removeMember(projectId: string, username: string): Promise<void> {
  await docClient.send(
    new DeleteCommand({ TableName: TABLES.PROJECT_MEMBERS, Key: { projectId, username } })
  );
}

export async function listProjectsForUser(username: string): Promise<Member[]> {
  const { Items = [] } = await docClient.send(
    new QueryCommand({
      TableName: TABLES.PROJECT_MEMBERS,
      IndexName: PROJECT_MEMBERS_BY_USER_INDEX,
      KeyConditionExpression: "username = :u",
      ExpressionAttributeValues: { ":u": username },
    })
  );
  return Items as Member[];
}

// Resolve the caller's effective role in a project. Strict membership model:
//   1. platform admin (bgp-admin)  → owner (super-user, for platform operations)
//   2. explicit membership row     → that role
//   3. otherwise                   → null (no access — including the default workspace)
//
// NOTE: there is intentionally NO implicit role for the default workspace. Every user
// (other than a platform admin) must be an explicit member to see/act on a project's
// resources. The default workspace simply holds legacy resources; access to it is granted
// by adding members, exactly like any other project.
export async function resolveRole(
  identity: Identity,
  projectId: string
): Promise<ProjectRole | null> {
  if (identity.isPlatformAdmin) return "owner";
  const member = await getMember(projectId, identity.username);
  if (member) return member.role;
  return null;
}

// Projects visible to the caller (for the switcher and /projects page).
// Platform admins see all projects; everyone else sees ONLY the projects they are a member
// of (no implicit default-workspace access).
export async function listVisibleProjects(
  identity: Identity
): Promise<Array<Project & { role: ProjectRole }>> {
  await ensureDefaultProject();
  if (identity.isPlatformAdmin) {
    const all = await listAllProjects();
    return all.map((p) => ({ ...p, role: "owner" as ProjectRole }));
  }
  const memberships = await listProjectsForUser(identity.username);
  const out: Array<Project & { role: ProjectRole }> = [];
  for (const m of memberships) {
    const p = await getProject(m.projectId);
    if (p) out.push({ ...p, role: m.role });
  }
  return out;
}

// All projects, annotated for the caller, so a non-member can DISCOVER projects and request
// access (the approval flow). Returns { ...project, myRole, pending } where myRole is null
// when the caller is neither a member nor a platform admin, and pending is true when the
// caller already has an open membership request for that project.
export async function listDiscoverableProjects(
  identity: Identity
): Promise<Array<Project & { myRole: ProjectRole | null; pending: boolean }>> {
  await ensureDefaultProject();
  const all = await listAllProjects();
  const myPending = await listApprovals({ requestedBy: identity.username, status: "pending" });
  const pendingSet = new Set(myPending.map((a) => a.projectId));
  const out: Array<Project & { myRole: ProjectRole | null; pending: boolean }> = [];
  for (const p of all) {
    const role = await resolveRole(identity, p.projectId);
    out.push({ ...p, myRole: role, pending: pendingSet.has(p.projectId) });
  }
  return out;
}

// ---- Approvals -------------------------------------------------------------

export interface ApprovalInput {
  projectId: string;
  type: string;
  payload: Record<string, unknown>;
  requestedBy: string;
  requestedBySub?: string;
  /** 作用区(只有能派生的类型才传;见 `Approval.targetIds`) */
  targetIds?: string[];
}

/**
 * 一张新审批单的落库形态(唯一作者)。`createApproval` 直接写它;
 * 要把「写审批单」与别的行放进同一个事务的调用方(发布到环境的在途标记)拿这一份自己写,行的形态不许各写各的。
 */
export function approvalRow(input: ApprovalInput): Approval & { pk: string } {
  return {
    pk: APPROVALS_PK,
    approvalId: ulid(),
    projectId: input.projectId,
    type: input.type,
    status: "pending",
    payload: input.payload,
    requestedBy: input.requestedBy,
    ...(input.requestedBySub ? { requestedBySub: input.requestedBySub } : {}),
    // 🔴 空数组不写字段:写空数组会落到读侧「声明了但一个区都不匹配」⇒ 这条待办在所有视角里消失
    ...(input.targetIds && input.targetIds.length > 0 ? { targetIds: input.targetIds } : {}),
    requestedAt: new Date().toISOString(),
  };
}

export async function createApproval(input: ApprovalInput): Promise<Approval> {
  const approval = approvalRow(input);
  await docClient.send(new PutCommand({ TableName: TABLES.APPROVALS, Item: approval }));
  return approval;
}

function isConditionFailed(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === "ConditionalCheckFailedException";
}

/**
 * 把一张**仍在待审批**的单换成新的申请内容(内容、作用区、申请人、申请时间);标识不变,审批人看到的还是同一张。
 * 这张单在这一瞬间已被处理(不再是待审批)⇒ 回 null,调用方重新看。
 */
export async function refreshPendingApproval(
  approvalId: string,
  input: Pick<ApprovalInput, "payload" | "requestedBy" | "requestedBySub" | "targetIds">
): Promise<Approval | null> {
  const names: Record<string, string> = { "#s": "status", "#p": "payload", "#rb": "requestedBy", "#ra": "requestedAt" };
  const values: Record<string, unknown> = {
    ":p": input.payload,
    ":rb": input.requestedBy,
    ":ra": new Date().toISOString(),
    ":pending": "pending",
  };
  const sets = ["#p = :p", "#rb = :rb", "#ra = :ra"];
  const removes: string[] = [];
  names["#rs"] = "requestedBySub";
  if (input.requestedBySub) {
    sets.push("#rs = :rs");
    values[":rs"] = input.requestedBySub;
  } else {
    removes.push("#rs");
  }
  // 与新建同一条规则:空的作用区不写字段(写空数组 ⇒ 这条待办在所有视角里消失)
  names["#t"] = "targetIds";
  if (input.targetIds && input.targetIds.length > 0) {
    sets.push("#t = :t");
    values[":t"] = input.targetIds;
  } else {
    removes.push("#t");
  }
  try {
    const { Attributes } = await docClient.send(
      new UpdateCommand({
        TableName: TABLES.APPROVALS,
        Key: { pk: APPROVALS_PK, approvalId },
        UpdateExpression: `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`,
        ConditionExpression: "#s = :pending",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      })
    );
    return (Attributes as Approval) || null;
  } catch (e) {
    if (isConditionFailed(e)) return null;
    throw e;
  }
}

// 强一致读:读到的是此刻落库的那一份。审批是权限边界上的动作 —— 「这张单现在是什么状态、记的是哪一版」不许读到一份还没追上的旧副本
//   (刚建出来的单读成不存在、刚被更新的单读成旧内容,都会让后面的判断建立在错的事实上)。
export async function getApproval(approvalId: string): Promise<Approval | null> {
  const { Item } = await docClient.send(
    new GetCommand({ TableName: TABLES.APPROVALS, Key: { pk: APPROVALS_PK, approvalId }, ConsistentRead: true })
  );
  return (Item as Approval) || null;
}

/** 下结论时,这张单必须仍是下结论的人看到的那个样子(不给 = 只要求仍在待审批)。 */
export interface DecideExpectation {
  /** payload 里记的内容指纹必须仍是这个值(「发布到环境」的单在待审批期间可以被申请人换成新内容) */
  contentHash?: string;
  /** 申请人必须仍是这个人(申请人撤回自己的单:期间被别人更新过,申请人就换了) */
  requestedBy?: string;
}

// List approvals (low volume → Scan). Optionally filter by project / status / requester.
export async function listApprovals(filter: {
  projectId?: string;
  status?: string;
  requestedBy?: string;
}): Promise<Approval[]> {
  const parts: string[] = ["pk = :pk"];
  const values: Record<string, unknown> = { ":pk": APPROVALS_PK };
  if (filter.projectId) {
    parts.push("projectId = :pid");
    values[":pid"] = filter.projectId;
  }
  if (filter.status) {
    parts.push("#s = :st");
    values[":st"] = filter.status;
  }
  if (filter.requestedBy) {
    parts.push("requestedBy = :rb");
    values[":rb"] = filter.requestedBy;
  }
  // 读到完为止:审批单只增不减,只读第一页时新提交的待审批单迟早会从清单里消失
  const Items = await scanAll<Approval>({
    TableName: TABLES.APPROVALS,
    FilterExpression: parts.join(" AND "),
    ...(filter.status ? { ExpressionAttributeNames: { "#s": "status" } } : {}),
    ExpressionAttributeValues: values,
  });
  return Items.sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
}

/**
 * 给一张待审批的单下结论(批准 / 驳回 / 撤回 / 因重复而关闭)。只有仍在待审批的单才成立(条件写):
 * 已经有结论 ⇒ 回 null、原结论不动 —— 两个人同时处理同一张单时,后到的那个拿到「状态已变更」,而不是一个看不懂的存储层错误。
 * `expect`:这张单还得是下结论的人看到的那个样子(内容指纹 / 申请人),不是 ⇒ 同样回 null、零写
 *   —— 审批人批准的必须是他看到的那一版;他的页面停在旧的一版时点「批准」,不许把他没看过的新内容发布出去。
 */
export async function decideApproval(
  approvalId: string,
  decision: ApprovalDecision,
  decidedBy: string,
  reason?: string,
  expect?: DecideExpectation
): Promise<Approval | null> {
  const conditions = ["#s = :pending"];
  const names: Record<string, string> = { "#s": "status" };
  const values: Record<string, unknown> = {
    ":s": decision,
    ":db": decidedBy,
    ":da": new Date().toISOString(),
    ":r": reason || "",
    ":pending": "pending",
  };
  if (expect?.contentHash !== undefined) {
    conditions.push("#p.#h = :expectHash");
    names["#p"] = "payload";
    names["#h"] = "contentHash";
    values[":expectHash"] = expect.contentHash;
  }
  if (expect?.requestedBy !== undefined) {
    conditions.push("#rb = :expectRequester");
    names["#rb"] = "requestedBy";
    values[":expectRequester"] = expect.requestedBy;
  }
  try {
    const { Attributes } = await docClient.send(
      new UpdateCommand({
        TableName: TABLES.APPROVALS,
        Key: { pk: APPROVALS_PK, approvalId },
        UpdateExpression: "SET #s = :s, decidedBy = :db, decidedAt = :da, reason = :r",
        ConditionExpression: conditions.join(" AND "),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      })
    );
    return (Attributes as Approval) || null;
  } catch (e) {
    if (isConditionFailed(e)) return null;
    throw e;
  }
}
