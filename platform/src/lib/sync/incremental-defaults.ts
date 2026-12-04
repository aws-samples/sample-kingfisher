// 增量同步任务「定义里的增量字段 / 起始值」与「同步脚本实际读的顶层字段」之间的规整,唯一作者(零服务端 import)。
//
// 向导把增量字段与起始值放在 `incrementalConfig.{field,startValue}`(用户写的定义);同步脚本读的是顶层的
// `incrementalColumn` 与 `incrementalValue`。后者是水位:每次成功的增量运行往前推,用户也可以在编辑里明确改它。
// 规则:顶层没有值时从定义里取;已有的顶层值一律不覆盖。
//
// 缺陷原形(2026-11-27 读代码):这段规整原来在新建与保存两个路由里各写一遍;「发布到环境」不经路由、直接写目标环境那一行 ⇒
//   目标环境新建的那一份带着定义里的起始值、却没有水位:编辑页上显示着起始值,第一次运行却从头全量读。
// 现在三个写入口共用这一份:新建路由、保存路由、「发布到环境」写目标环境那一份。

/** 同步脚本读的两个顶层字段(规整之后可能多出来的)。 */
export type WithIncrementalTopLevel<T> = T & { incrementalColumn?: unknown; incrementalValue?: unknown };

/** 有没有值:undefined 与 null 都算没有;空串算有(用户在编辑里清空水位 = 明确要求重新全量回填)。 */
function absent(v: unknown): boolean {
  return v === undefined || v === null;
}

/**
 * 就地把定义里的增量字段 / 起始值补到顶层(只补顶层没有的),返回同一个对象。
 * @param def  这次要写的内容(新建 = 整条任务;保存 = 请求体;发布 = 目标环境那一份要写的内容)
 * @param mode 同步模式;缺省取 `def.syncMode`(保存路由传「改完之后」的模式:请求体没带模式时取库里现有的)
 */
export function applyIncrementalDefaults<T extends Record<string, unknown>>(def: T, mode: unknown = def.syncMode): WithIncrementalTopLevel<T> {
  const out = def as WithIncrementalTopLevel<T>;
  const cfg = def.incrementalConfig as { field?: unknown; startValue?: unknown } | null | undefined;
  if (mode !== "incremental" || !cfg || typeof cfg !== "object") return out;
  const d = def as Record<string, unknown>;
  if (absent(d.incrementalColumn) && cfg.field) d.incrementalColumn = cfg.field;
  if (absent(d.incrementalValue) && !absent(cfg.startValue)) d.incrementalValue = cfg.startValue;
  return out;
}

/**
 * 一份还没有水位的增量任务,第一次运行该从哪里读起:定义里的起始值;没填起始值(或不是增量任务)⇒ undefined(从头读)。
 * 「发布到环境」用它给目标环境那一份补起点:新建的那一份、以及已有但从没有过水位的那一份。
 */
export function initialWatermarkOf(definition: Record<string, unknown>): unknown {
  const probe = applyIncrementalDefaults({ ...definition, incrementalValue: undefined });
  return absent(probe.incrementalValue) ? undefined : probe.incrementalValue;
}
