// 增量任务「定义里的增量字段 / 起始值 → 同步脚本读的顶层字段」的规整:规则本身 + 三个写入口都真的调用了它。
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { applyIncrementalDefaults, initialWatermarkOf } from "../incremental-defaults";

const cfg = (startValue?: unknown) => ({ strategy: "timestamp", field: "updated_at", ...(startValue === undefined ? {} : { startValue }) });

describe("applyIncrementalDefaults:顶层没有值时从定义里取,已有的不覆盖", () => {
  it("增量任务、顶层两个都没有 ⇒ 增量字段与水位都从定义里补上", () => {
    const def = applyIncrementalDefaults({ syncMode: "incremental", incrementalConfig: cfg("2026-01-01 00:00:00") });
    expect(def).toMatchObject({ incrementalColumn: "updated_at", incrementalValue: "2026-01-01 00:00:00" });
  });

  it("顶层已有值 ⇒ 不动(水位是运行推进出来的,或用户在编辑里明确填的)", () => {
    const def = applyIncrementalDefaults({
      syncMode: "incremental", incrementalConfig: cfg("2026-01-01 00:00:00"), incrementalColumn: "id", incrementalValue: "2026-11-26 08:00:00",
    });
    expect(def).toMatchObject({ incrementalColumn: "id", incrementalValue: "2026-11-26 08:00:00" });
  });

  it("水位是空串(用户清空 = 要求重新全量回填)⇒ 算有值,不补;是 null ⇒ 算没有,补上;起始值是 0 也照补", () => {
    expect(applyIncrementalDefaults({ syncMode: "incremental", incrementalConfig: cfg("2026-01-01"), incrementalValue: "" }).incrementalValue).toBe("");
    expect(applyIncrementalDefaults({ syncMode: "incremental", incrementalConfig: cfg("2026-01-01"), incrementalValue: null }).incrementalValue).toBe("2026-01-01");
    expect(applyIncrementalDefaults({ syncMode: "incremental", incrementalConfig: cfg(0) }).incrementalValue).toBe(0);
  });

  it("定义里没填起始值 ⇒ 只补增量字段,水位不补", () => {
    const def = applyIncrementalDefaults({ syncMode: "incremental", incrementalConfig: cfg() }) as Record<string, unknown>;
    expect(def.incrementalColumn).toBe("updated_at");
    expect("incrementalValue" in def).toBe(false);
  });

  it("不是增量任务、或没有 incrementalConfig ⇒ 一个字段都不加", () => {
    expect(applyIncrementalDefaults({ syncMode: "full", incrementalConfig: cfg("2026-01-01") })).toEqual({ syncMode: "full", incrementalConfig: cfg("2026-01-01") });
    expect(applyIncrementalDefaults({ syncMode: "incremental" })).toEqual({ syncMode: "incremental" });
    expect(applyIncrementalDefaults({ syncMode: "incremental", incrementalConfig: "x" })).toEqual({ syncMode: "incremental", incrementalConfig: "x" });
  });

  it("保存时请求体没带同步模式 ⇒ 按传进来的「改完之后」的模式判", () => {
    expect(applyIncrementalDefaults({ incrementalConfig: cfg("2026-01-01") }, "incremental")).toMatchObject({ incrementalValue: "2026-01-01" });
    expect(applyIncrementalDefaults({ incrementalConfig: cfg("2026-01-01") }, "full")).toEqual({ incrementalConfig: cfg("2026-01-01") });
    expect(applyIncrementalDefaults({ incrementalConfig: cfg("2026-01-01") })).toEqual({ incrementalConfig: cfg("2026-01-01") });
  });

  it("就地改并返回同一个对象(路由直接对请求体调用)", () => {
    const body = { syncMode: "incremental", incrementalConfig: cfg("2026-01-01") };
    expect(applyIncrementalDefaults(body)).toBe(body);
  });
});

describe("initialWatermarkOf:一份还没有水位的增量任务从哪里读起", () => {
  it("定义里的起始值;入参自己带着的水位不算数、入参也不被改", () => {
    const def = { syncMode: "incremental", incrementalConfig: cfg("2026-01-01 00:00:00"), incrementalValue: "2026-11-25 23:59:59" };
    expect(initialWatermarkOf(def)).toBe("2026-01-01 00:00:00");
    expect(def.incrementalValue).toBe("2026-11-25 23:59:59");
  });

  it("没填起始值、不是增量任务 ⇒ undefined(从头读)", () => {
    expect(initialWatermarkOf({ syncMode: "incremental", incrementalConfig: cfg() })).toBeUndefined();
    expect(initialWatermarkOf({ syncMode: "full", incrementalConfig: cfg("2026-01-01") })).toBeUndefined();
    expect(initialWatermarkOf({ syncMode: "incremental" })).toBeUndefined();
  });
});

describe("三个写入口都调用这一份,别处不再自己把起始值写进水位", () => {
  const SRC = join(process.cwd(), "src");
  const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
  // 去掉 import 行再找调用:只有 import 没有调用 = 没接上
  const callsOutsideImports = (rel: string, fn: string) =>
    read(rel).split("\n").filter((line) => !/^\s*import\b/.test(line) && line.includes(`${fn}(`)).length;

  it("新建路由、保存路由各调用一次 applyIncrementalDefaults;保存路由传的是「改完之后」的模式", () => {
    expect(callsOutsideImports("app/api/sync/route.ts", "applyIncrementalDefaults")).toBe(1);
    expect(callsOutsideImports("app/api/sync/[id]/route.ts", "applyIncrementalDefaults")).toBe(1);
    expect(read("app/api/sync/[id]/route.ts")).toContain("applyIncrementalDefaults(body, effectiveSyncMode)");
  });

  it("「发布到环境」写目标环境那一份之前调用 initialWatermarkOf", () => {
    expect(callsOutsideImports("lib/env/promote-service.ts", "initialWatermarkOf")).toBe(1);
  });

  it("把起始值赋给水位的语句只出现在唯一作者里", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== "__tests__" && name !== "node_modules") walk(p);
        } else if (/\.(ts|tsx)$/.test(name) && /incrementalValue\s*=[^=\n]*startValue/.test(readFileSync(p, "utf8"))) {
          hits.push(p.slice(SRC.length + 1));
        }
      }
    };
    walk(SRC);
    expect(hits).toEqual(["lib/sync/incremental-defaults.ts"]);
  });
});
