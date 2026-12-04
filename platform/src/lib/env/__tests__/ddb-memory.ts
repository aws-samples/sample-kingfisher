// 发布 / 审批判据共用的内存版 DynamoDB 文档客户端(只实现这几条判据用到的表达式;遇到不认识的直接抛,不许静默当成功)。
//   · 条件写(attribute_not_exists / 等值)失败抛 ConditionalCheckFailedException,与真服务同名;
//   · 每次 send 先让出一次事件循环 ⇒ 并发的两个请求会真的交错,原子性靠条件写而不是靠运气。
type Item = Record<string, any>;

export interface MemoryDdb {
  store: Record<string, Map<string, Item>>;
  keys: Record<string, string[]>;
  send: (cmd: any) => Promise<any>;
  put: (table: string, item: Item) => void;
  all: (table: string) => Item[];
  reset: () => void;
  /** 打开后,没带 ConsistentRead 的 Get 读到的是那一行上一次写之前的样子(模拟副本落后一拍);强一致读不受影响 */
  lagging: boolean;
}

export function createMemoryDdb(): MemoryDdb {
  /** 每一行上一次写之前的样子(undefined = 那时还没有这一行)。只给最终一致读用。 */
  let staleStore: Record<string, Map<string, Item | undefined>> = {};
  const db: MemoryDdb = {
    store: {},
    keys: {},
    send: async () => ({}),
    put: (table, item) => {
      tbl(table).set(keyOf(table, item), { ...item });
    },
    all: (table) => Array.from(tbl(table).values()),
    reset: () => {
      db.store = {};
      staleStore = {};
      db.lagging = false;
    },
    lagging: false,
  };
  const tbl = (n: string) => (db.store[n] ||= new Map());
  const stale = (n: string) => (staleStore[n] ||= new Map());
  /** 写一行之前记下它此刻的样子。 */
  const remember = (table: string, key: string) => {
    const cur = tbl(table).get(key);
    stale(table).set(key, cur ? JSON.parse(JSON.stringify(cur)) : undefined);
  };
  const keyOf = (table: string, obj: Item) => {
    const ks = db.keys[table];
    if (!ks) throw new Error(`内存表没有登记键:${table}`);
    return ks.map((k) => String(obj[k])).join("|");
  };
  const nameOf = (ref: string, names: Item = {}) => names[ref] ?? ref;
  /** 取值:`:v` 是参数;否则是属性路径(`a` 或 `#p.#h` 这样逐级往下,中途没有就是 undefined)。 */
  const operand = (ref: string, names: Item, values: Item, item: Item | undefined) => {
    const r = ref.trim();
    if (r.startsWith(":")) return values[r];
    let cur: any = item;
    for (const seg of r.split(".")) cur = cur == null ? undefined : cur[nameOf(seg, names)];
    return cur;
  };
  const PATH = String.raw`[#\w]+(?:\.[#\w]+)*`;
  /** 一个不含 AND / OR 的条件。 */
  const atom = (c: string, names: Item, values: Item, item: Item | undefined): boolean => {
    const ne = /^attribute_not_exists\(\s*([#\w]+)\s*\)$/.exec(c);
    if (ne) return item === undefined || item[nameOf(ne[1], names)] === undefined;
    const cmp = new RegExp(`^(${PATH})\\s*(=|<>)\\s*(:[\\w]+)$`).exec(c);
    if (cmp) {
      // 与真服务同义:行不存在、或路径上没有这个属性 ⇒ 比较不成立(不论是 = 还是 <>)
      const left = operand(cmp[1], names, values, item);
      if (item === undefined || left === undefined) return false;
      const same = left === operand(cmp[3], names, values, item);
      return cmp[2] === "=" ? same : !same;
    }
    throw new Error(`内存表不认识的条件:${c}`);
  };
  /** AND 连接的若干项,每一项可以是 OR 连接的若干个条件(不支持括号;这几条判据用不到)。 */
  const holds = (expr: string | undefined, names: Item = {}, values: Item = {}, item: Item | undefined): boolean => {
    if (!expr) return true;
    return expr.split(/\s+AND\s+/i).every((clause) => clause.split(/\s+OR\s+/i).some((c) => atom(c.trim(), names, values, item)));
  };
  const conditionFailed = () => Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });

  db.send = async (cmd: any) => {
    await Promise.resolve();
    const n = cmd.constructor.name;
    const i = cmd.input;
    const names = i.ExpressionAttributeNames || {};
    const values = i.ExpressionAttributeValues || {};
    if (n === "GetCommand") {
      const key = keyOf(i.TableName, i.Key);
      // 最终一致读(没带 ConsistentRead)在 `lagging` 打开时读到的是这一行上一次写之前的样子 —— 真服务的副本可以落后一拍
      const lagged = db.lagging && !i.ConsistentRead && stale(i.TableName).has(key);
      const hit = lagged ? stale(i.TableName).get(key) : tbl(i.TableName).get(key);
      return { Item: hit ? { ...hit } : undefined };
    }
    if (n === "PutCommand") {
      const key = keyOf(i.TableName, i.Item);
      if (!holds(i.ConditionExpression, names, values, tbl(i.TableName).get(key))) throw conditionFailed();
      remember(i.TableName, key);
      tbl(i.TableName).set(key, JSON.parse(JSON.stringify(i.Item)));
      return {};
    }
    if (n === "DeleteCommand") {
      const key = keyOf(i.TableName, i.Key);
      if (!holds(i.ConditionExpression, names, values, tbl(i.TableName).get(key))) throw conditionFailed();
      remember(i.TableName, key);
      tbl(i.TableName).delete(key);
      return {};
    }
    if (n === "ScanCommand") {
      return { Items: db.all(i.TableName).filter((it) => holds(i.FilterExpression, names, values, it)).map((it) => ({ ...it })) };
    }
    if (n === "QueryCommand") {
      let items = db.all(i.TableName).filter((it) => holds(i.KeyConditionExpression, names, values, it));
      items.sort((a, b) => String(a.version).localeCompare(String(b.version)));
      if (i.ScanIndexForward === false) items.reverse();
      if (i.Limit) items = items.slice(0, i.Limit);
      return { Items: items.map((it) => ({ ...it })) };
    }
    if (n === "UpdateCommand") {
      const key = keyOf(i.TableName, i.Key);
      const existing = tbl(i.TableName).get(key);
      if (!holds(i.ConditionExpression, names, values, existing)) throw conditionFailed();
      remember(i.TableName, key);
      const item: Item = existing ?? { ...i.Key };
      const m = /^\s*(?:SET\s+([\s\S]*?))?\s*(?:REMOVE\s+([\s\S]*))?$/i.exec(i.UpdateExpression);
      if (!m) throw new Error(`内存表不认识的更新:${i.UpdateExpression}`);
      // 先把 if_not_exists(a, :v) 里的逗号藏起来,再按逗号切分各个赋值
      const sets = (m[1] || "").replace(/if_not_exists\(\s*([#\w]+)\s*,\s*(:[\w]+)\s*\)/gi, "if_not_exists($1;$2)");
      for (const part of sets.split(/,\s*/).filter(Boolean)) {
        const p = part.trim();
        const ine = /^([#\w]+)\s*=\s*if_not_exists\(([#\w]+);(:[\w]+)\)$/i.exec(p);
        if (ine) {
          // 与真服务同义:属性不存在才写(存在哪怕是空串也不动)
          const cur = item[nameOf(ine[2], names)];
          item[nameOf(ine[1], names)] = cur !== undefined ? cur : JSON.parse(JSON.stringify(values[ine[3]]));
          continue;
        }
        const s = /^([#\w]+)\s*=\s*(:[\w]+)$/.exec(p);
        if (!s) throw new Error(`内存表不认识的 SET:${part}`);
        item[nameOf(s[1], names)] = JSON.parse(JSON.stringify(values[s[2]]));
      }
      for (const part of (m[2] || "").split(/,\s*/).filter(Boolean)) delete item[nameOf(part.trim(), names)];
      tbl(i.TableName).set(key, item);
      return { Attributes: { ...item } };
    }
    if (n === "TransactWriteCommand") {
      // 全成或全不成:先把每一项的条件对着当前状态判一遍,都成立才落。取消原因逐项给(成立的那几项是 None),与真服务同形。
      const ops = (i.TransactItems as any[]).map((t) => {
        if (t.Put) return { kind: "put" as const, op: t.Put, key: keyOf(t.Put.TableName, t.Put.Item) };
        if (t.ConditionCheck) return { kind: "check" as const, op: t.ConditionCheck, key: keyOf(t.ConditionCheck.TableName, t.ConditionCheck.Key) };
        throw new Error(`内存表的事务只实现了 Put 与 ConditionCheck:${Object.keys(t).join(",")}`);
      });
      const reasons = ops.map(({ op, key }) =>
        holds(op.ConditionExpression, op.ExpressionAttributeNames || {}, op.ExpressionAttributeValues || {}, tbl(op.TableName).get(key))
          ? { Code: "None" }
          : { Code: "ConditionalCheckFailed" }
      );
      if (reasons.some((r) => r.Code !== "None")) {
        throw Object.assign(new Error("Transaction cancelled"), { name: "TransactionCanceledException", CancellationReasons: reasons });
      }
      for (const { kind, op, key } of ops) {
        if (kind !== "put") continue;
        remember(op.TableName, key);
        tbl(op.TableName).set(key, JSON.parse(JSON.stringify(op.Item)));
      }
      return {};
    }
    throw new Error(`内存表没实现:${n}`);
  };
  return db;
}
