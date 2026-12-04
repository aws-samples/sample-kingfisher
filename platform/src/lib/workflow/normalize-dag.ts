// 编排画布「定义」的规整口径的唯一作者(零服务端 import:编排页与服务端共用)。
//
// 画布对象上除了定义(节点 id / 类型 / 位置 / 数据,边的两端与出口)还带着渲染库的瞬时字段(选中、拖动中、量出来的尺寸)
// 和亚像素的位置抖动。两处要回答同一个问题「定义变了没有」:
//   · 编排页:有没有未保存的改动;
//   · 发布到环境:要发布的内容与目标环境上次发布的是不是同一份(`lib/env/portable-definition.ts` 的内容指纹)。
// 两处各写一份迟早各自漂移 ⇒ 都从这里取。

export interface NormalizedDag {
  n: Array<{ id: unknown; type: unknown; x: number; y: number; data: unknown }>;
  e: Array<{ s: unknown; t: unknown; h: unknown }>;
}

/** 只留定义:节点 id / 类型 / 取整后的位置 / 数据;边的起点、终点与出口(多出口分支的归属)。 */
export function normalizedDag(nodes: any[], edges: any[]): NormalizedDag {
  return {
    n: (nodes || []).map((x) => ({ id: x.id, type: x.type, x: Math.round(x.position?.x || 0), y: Math.round(x.position?.y || 0), data: x.data || {} })),
    // 没有出口的边 h 为 undefined ⇒ 序列化时不出现,与只有两端的旧画布逐字节相同
    e: (edges || []).map((x) => ({ s: x.source, t: x.target, h: x.sourceHandle ?? undefined })),
  };
}

/** 规整后的定义的稳定文本(编排页拿它比「上次保存的」与「现在的」)。 */
export function normalizeDag(nodes: any[], edges: any[]): string {
  return JSON.stringify(normalizedDag(nodes, edges));
}
