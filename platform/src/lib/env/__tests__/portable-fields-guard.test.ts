// 「平台回写到五张资源表上的字段都归了类」的源码扫描判据(只减不增的棘轮之外,再加一条闭合:新字段不归类即红)。
//
// 缺陷原形(2026-11-26 读代码):「发布到环境」带到目标环境的 = 资源行去掉一张手写的排除清单;平台在运行期回写到行上的字段
//   (增量水位、实时通道标识、EMR 应用标识、运行锁……)不在清单里 ⇒ 被一起拷到目标环境。新增一个回写字段时没有任何东西提醒人来登记。
// 这里钉住:
//   ① 平台代码里对资源表的每一个字面回写字段,都在「环境身份 / 运行期状态 / 回写但属于定义 / 元字段」之一里;
//   ② 判据看不见字段名的更新表达式(整段由变量拼出来的)只出现在登记过的文件里 —— 新增一处要有人来看一眼;
//   ③ 登记为运行期状态的字段名在产品源码里真的出现过(写错一个字母 = 没排除 = 照样被拷走);
//   ④ 归类互不重叠,且每一类都真的不随发布走 / 随发布走(对着 isPortableField 判,不是对着清单自己判)。
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  ENV_IDENTITY_FIELDS,
  RUNTIME_FIELDS_BY_TYPE,
  RUNTIME_FIELDS_COMMON,
  WRITTEN_BACK_DEFINITION_FIELDS,
  isPortableField,
  isRunLockField,
} from "../portable-definition";
import { getResourceConfig, type ResourceType } from "@/lib/versions/version-service";

const PLATFORM = resolve(__dirname, "..", "..", "..", "..");
const TYPES: ResourceType[] = ["sync", "etl-job", "workflow", "engine-job", "redshift-task"];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}
const rel = (p: string) => relative(PLATFORM, p).split("\\").join("/");
const SERVER_FILES = [...walk(join(PLATFORM, "src", "lib")), ...walk(join(PLATFORM, "src", "app", "api"))];

/** 这个文件碰资源表:直接点名五张表之一、走同步任务的唯一写通道、或按对象类型取表名。 */
const TOUCHES_RESOURCE_TABLE = /TABLES\.(ETL_JOBS|SYNC_TASKS|WORKFLOWS|ENGINE_JOBS|REDSHIFT_TASKS)\b|updateSyncTaskIfExists|getResourceMeta\(/;

/** 碰了资源表、但文件里的字面更新表达式写的是别的表(逐个写明;新增要说得出理由)。 */
const WRITES_OTHER_TABLES: Record<string, string> = {
  "src/lib/baseline/sla-service.ts": "更新表达式写的是 SLA 规则表;读工作流 / 任务行只为取对象名",
  "src/lib/lake/routes.ts": "更新表达式写的是数据湖路由表;读同步任务行只为找谁在引用",
};

/** 更新表达式整段由变量拼出来、判据看不见全部字段名的文件(逐个写明字段从哪来)。 */
const DYNAMIC_UPDATE_SITES: Record<string, string> = {
  "src/app/api/etl-jobs/[id]/route.ts": "保存路由:字段来自请求体里允许编辑的那几项(用户写的定义)",
  "src/app/api/engines/[engine]/[id]/route.ts": "保存路由:同上",
  "src/app/api/redshift/tasks/[id]/route.ts": "保存路由:同上",
  "src/app/api/workflow/[id]/route.ts": "保存路由:同上",
  "src/app/api/sync/[id]/route.ts": "保存路由:同上(另有两个字面别名,本判据读得到)",
  "src/app/api/sync/[id]/start/route.ts": "实时集成启动编排:表达式由几段字面片段拼成,片段本判据都读得到",
  "src/lib/sync/reconcile.ts": "通道对账:表达式由字面片段拼成,片段本判据都读得到",
  "src/lib/versions/version-service.ts": "回滚到某一版:写回的是那一版快照里的定义",
  "src/lib/env/promote-service.ts": "发布到环境:写的是可发布内容(isPortableField 过滤过)与发布痕迹",
};

// 同步任务的唯一写通道 lib/sync/task-write.ts 自己没有更新表达式(由调用方传入),所以不在上面这张表里:
//   调用方都带着 updateSyncTaskIfExists 这个名字,各自被本判据扫到。

const LITERAL = /"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
const BARE_ASSIGNMENT = /^#?[A-Za-z_]\w*(?:\.#?\w+)*\s*=\s*(?::\w+|if_not_exists\(.*)$/;
/** 这个字面量是查询 / 条件 / 过滤 / 投影表达式的值(`KeyConditionExpression: "pk = :pk"` 一类):形状像赋值,但不是回写。 */
const READ_SIDE_EXPRESSION = /(?:KeyCondition|Condition|Filter|Projection)Expression:\s*$/;
/** 名字本身由插值拼出来的别名(`#f${i}`):字段名运行时才有,判据读不到 ⇒ 归「整段由变量拼出来」那一类,文件要登记。 */
const INTERPOLATED_ALIAS = /#\w*\$\{[^}]*\}\w*/g;
const INTERPOLATED_ALIAS_MARK = "#__interpolated__";

/** 一段更新表达式(或它的一个片段)里被写 / 被删的顶层字段(别名原样返回,由调用方解析;插值拼出来的别名回统一记号)。 */
function writtenFields(fragment: string): string[] {
  const text = fragment.replace(INTERPOLATED_ALIAS, INTERPOLATED_ALIAS_MARK).replace(/\$\{[^}]*\}/g, " ");
  const [setPart, ...removeParts] = text.split(/\bREMOVE\b/);
  const out: string[] = [];
  for (const m of setPart.matchAll(/(#?[A-Za-z_]\w*)(?:\.#?\w+)*\s*=\s*(?::\w+|if_not_exists\()/g)) out.push(m[1]);
  for (const part of removeParts) {
    for (const tok of part.split(",")) {
      const top = tok.trim().split(".")[0];
      if (/^#?[A-Za-z_]\w*$/.test(top)) out.push(top);
    }
  }
  return out;
}

interface Scan {
  file: string;
  /** 解析过别名的字段名 */
  fields: string[];
  /** 没解析出来的别名 */
  unresolved: string[];
  dynamic: boolean;
}

function scan(path: string): Scan {
  const src = readFileSync(path, "utf8");
  const aliases = new Map<string, Set<string>>();
  for (const m of src.matchAll(/"(#\w+)"\s*\]?\s*[:=]\s*"(\w+)"/g)) {
    if (!aliases.has(m[1])) aliases.set(m[1], new Set());
    aliases.get(m[1])!.add(m[2]);
  }
  // 整段由变量 / 模板插值拼出来的表达式
  const dynamic = /UpdateExpression:\s*(?:`[^`]*\$\{|"SET "\s*\+|[A-Za-z_][\w.]*\s*[+,\n}])/.test(src);
  const raw: string[] = [];
  for (const m of src.matchAll(LITERAL)) {
    const s = m[1] ?? m[2] ?? "";
    if (READ_SIDE_EXPRESSION.test(src.slice(Math.max(0, (m.index ?? 0) - 48), m.index ?? 0))) continue;
    const isUpdate = /^\s*SET\s/.test(s) || /(?:^|\s)REMOVE\s/.test(s) || (/^,\s*#?[A-Za-z_]/.test(s) && /=\s*:/.test(s));
    if (isUpdate || (dynamic && BARE_ASSIGNMENT.test(s.trim()))) raw.push(...writtenFields(s));
  }
  // 片段数组的追加:sets.push("x = :x", "y = :y")
  for (const m of src.matchAll(/\bsets\.push\(([^)]*)\)/g)) {
    for (const lit of m[1].matchAll(LITERAL)) raw.push(...writtenFields(lit[1] ?? lit[2] ?? ""));
  }
  const fields: string[] = [];
  const unresolved: string[] = [];
  let interpolatedAlias = false;
  for (const f of raw) {
    if (f === INTERPOLATED_ALIAS_MARK) interpolatedAlias = true;
    else if (!f.startsWith("#")) fields.push(f);
    else if (aliases.has(f)) fields.push(...Array.from(aliases.get(f)!));
    else unresolved.push(f);
  }
  return { file: rel(path), fields: Array.from(new Set(fields)), unresolved: Array.from(new Set(unresolved)), dynamic: dynamic || interpolatedAlias };
}

const SCANS = SERVER_FILES.filter((p) => TOUCHES_RESOURCE_TABLE.test(readFileSync(p, "utf8")))
  .map(scan)
  .filter((s) => !(s.file in WRITES_OTHER_TABLES));

/** 版本服务不算内容的元字段与键(它们从来不在可发布内容里)。 */
const isMetaField = (field: string) => !(field in getResourceConfig("etl-job", { [field]: 1 }));
const RUNTIME_ALL = [...RUNTIME_FIELDS_COMMON, ...TYPES.flatMap((t) => RUNTIME_FIELDS_BY_TYPE[t])];
const classified = (field: string) =>
  ENV_IDENTITY_FIELDS.includes(field) || RUNTIME_ALL.includes(field) || isRunLockField(field) || WRITTEN_BACK_DEFINITION_FIELDS.includes(field) || isMetaField(field);

describe("🔴 平台回写到资源行上的字段都归了类(没归类的会被「发布到环境」拷到目标环境)", () => {
  it("扫得到东西:碰资源表的文件不少于 20 个,读出来的字面回写字段里有水位、通道标识、应用标识、调度标识、上次运行", () => {
    expect(SCANS.length).toBeGreaterThanOrEqual(20);
    const seen = new Set(SCANS.flatMap((s) => s.fields));
    for (const f of ["incrementalValue", "realtimeConfig", "integrationArn", "zeroEtlError", "applicationId", "applicationIdByTarget", "airflowDagId", "glueJobName", "lastRunId", "status", "scheduleEnabled", "configSavedAt", "overwriteConfirmedTables"]) {
      expect(seen.has(f), `判据没有读到 ${f} 的回写(扫描范围或片段规则漏了)`).toBe(true);
    }
  });

  it("每一个字面回写字段都在四类之一里:环境身份 / 运行期状态 / 回写但属于定义 / 元字段", () => {
    const loose = SCANS.flatMap((s) => s.fields.filter((f) => !classified(f)).map((f) => `${s.file}: ${f}`));
    expect(loose, "这些字段被平台回写到资源行上却没有归类 —— 运行期状态登记到 portable-definition.ts 的运行期清单,用户写的定义登记到 WRITTEN_BACK_DEFINITION_FIELDS").toEqual([]);
  });

  it("更新表达式里的别名都解析得出字段名(解析不出 = 判据看不见这个字段)", () => {
    const blind = SCANS.flatMap((s) => s.unresolved.map((a) => `${s.file}: ${a}`));
    expect(blind).toEqual([]);
  });

  it("整段由变量拼出来的更新表达式只出现在登记过的文件里;登记的每一处都还在", () => {
    const found = SCANS.filter((s) => s.dynamic).map((s) => s.file).sort();
    expect(found).toEqual(Object.keys(DYNAMIC_UPDATE_SITES).sort());
  });

  it("「写的是别的表」的豁免文件都还在、都还碰着资源表(不留死豁免)", () => {
    for (const file of Object.keys(WRITES_OTHER_TABLES)) {
      const src = readFileSync(join(PLATFORM, file), "utf8");
      expect(TOUCHES_RESOURCE_TABLE.test(src), `${file} 已不碰资源表,豁免可以删了`).toBe(true);
    }
  });
});

describe("🔴 归类清单自己站得住", () => {
  it("登记为运行期状态 / 环境身份的字段名在产品源码里真的出现过(写错一个字母 = 没排除 = 照样被拷走)", () => {
    const self = join(PLATFORM, "src", "lib", "env", "portable-definition.ts");
    const corpus = [...SERVER_FILES, ...walk(join(PLATFORM, "src", "app")), ...walk(join(PLATFORM, "src", "components"))]
      .filter((p) => p !== self)
      .map((p) => readFileSync(p, "utf8"))
      .join("\n");
    const dead = [...ENV_IDENTITY_FIELDS, ...RUNTIME_ALL, ...WRITTEN_BACK_DEFINITION_FIELDS].filter((f) => !new RegExp(`\\b${f}\\b`).test(corpus));
    expect(dead).toEqual([]);
  });

  it("各类互不重叠;环境身份与运行期状态对每一类对象都不随发布走,回写但属于定义的随发布走", () => {
    const all = [...ENV_IDENTITY_FIELDS, ...RUNTIME_ALL, ...WRITTEN_BACK_DEFINITION_FIELDS];
    expect(new Set(all).size).toBe(all.length);
    for (const type of TYPES) {
      for (const f of [...ENV_IDENTITY_FIELDS, ...RUNTIME_FIELDS_COMMON, ...RUNTIME_FIELDS_BY_TYPE[type]]) expect(isPortableField(type, f), `${type}.${f}`).toBe(false);
      for (const f of WRITTEN_BACK_DEFINITION_FIELDS) expect(isPortableField(type, f), `${type}.${f}`).toBe(true);
      expect(isPortableField(type, "runLockToken")).toBe(false);
      expect(isPortableField(type, "runLock-tgt_usw2Token")).toBe(false);
    }
  });

  it("一类对象自己的运行期字段不误伤别的类型(EMR 的应用标识只对 EMR 作业算运行期状态)", () => {
    expect(isPortableField("engine-job", "applicationId")).toBe(false);
    expect(isPortableField("sync", "incrementalValue")).toBe(false);
    expect(isPortableField("etl-job", "script")).toBe(true);
    expect(isPortableField("workflow", "dagDefinition")).toBe(true);
    expect(isPortableField("sync", "sourceTables")).toBe(true);
  });
});
