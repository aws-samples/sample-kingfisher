/**
 * `scripts/01-preflight-account.sh` 写探测的离线替身必须**真的在门禁里跑**(「写了」≠「接上了」)。
 *
 * 🔴 为什么:体检只在换账号时手工跑一次,而它的写探测(建角色即删、建 user pool 即删、每个区建桶即删)
 *   曾把「探针桶名被占」读成「这个区被拒」—— 探针桶按秒起名,桶名在所有 AWS 账号之间全球唯一,
 *   几次体检同一秒起跑就互相撞名(2026-11-30 三个账号同时体检时真撞),能用的区被报成硬失败。
 *   这类偶发问题在真账号上没法稳定复现,只能靠替身钉住:名字带随机段、失败按「被拒 / 名字被占 / 瞬时错」分开、
 *   只有真被拒才报被拒。台账 infra/prod-only-layers.json 指向 infra/test/preflight/test_preflight_probe.sh ——
 *   指针对不等于替身在跑。这里 spawn 真 bash 跑替身:假 aws / 假 sleep / 假 curl 走 PATH,零凭证、不联网,真的执行脚本本体。
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const REPO = resolve(__dirname, "..", "..", "..", "..");

describe("01-preflight-account.sh 写探测离线替身(撞名 / 被拒 / 瞬时错 / 删不掉 / 建角色 / 建 user pool)", () => {
  it("🔴 替身全过,且真的跑了每一组判据", () => {
    const r = spawnSync("bash", ["infra/test/preflight/test_preflight_probe.sh"], { cwd: REPO, encoding: "utf8" });
    const all = `${r.stdout || ""}${r.stderr || ""}`;
    expect(r.status, all.slice(-2000)).toBe(0);
    expect(all).toContain("✅ preflight 写探测离线判据全过");
    for (const needle of [
      "① 6 个桶名互不相同(同一秒起跑也不撞)",
      "① 桶名都带 8 位随机段",
      "② 名字被占一次 ⇒ 换名再试 ⇒ 可写",
      "② 不报被拒",
      "③ 名字一直被占 ⇒ 没量出来(硬项)",
      "③ 试满 4 次",
      "④ AccessDenied ⇒ 被拒(硬项)",
      "④ 被拒不重试",
      "④ 输出里没有完整账号标识",
      "⑤ 第三个 region 被拒 ⇒ 软提示",
      "⑥ 限流一次后成功 ⇒ 可写",
      "⑥ 一直限流也不报被拒",
      "⑦ 第三个 region 连不上端点 ⇒ 没量出来(软提示),不是被拒",
      "⑧ 探针桶删不掉 ⇒ 软提示",
      "⑧ 点名的就是建出来的那个桶",
      "⑨ 角色名被占一次 ⇒ 可建角色",
      "⑨ 一直限流 ⇒ 没量出来(硬项)",
      "⑩ 限流一次后成功 ⇒ 五个管理动作照常量",
      "⑩ AccessDenied ⇒ 连 CreateUserPool 都不行(硬项)",
      "⑪ 脚本里没有按秒起名的探针对象",
      "⑪ 脚本里没有固定路径的报错文件",
      "⑫ 地址里的版本号都取到了",
      "⑫ 有一处够不到 ⇒ 硬项",
      "⑫ 够不到、而 Docker 另配了代理 ⇒ 软提示",
      "⑫ 只有命令行配了代理 ⇒ 软提示",
      "⑫ 两处都配了代理就不提示",
    ]) {
      expect(all, `替身少跑了这条:${needle}`).toContain(`✅ ${needle}`);
    }
    expect(all).not.toContain("❌");
  }, 120_000);
});
