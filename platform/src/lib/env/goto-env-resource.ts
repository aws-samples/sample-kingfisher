// 「切到目标环境并打开该类资源的页面」的唯一作者。
//   放在普通模块里:只需要这个跳转的页面(项目空间的审批页签)不必为它引入整个「发布到环境」按钮组件 ——
//   按钮组件自己会读各环境的状态,页面一旦引入它的文件,那次读取就算到这一页头上。
import { setActiveEnv } from "@/lib/projects/active";
import { resourcePath } from "@/lib/env/resource-path";
import type { ResourceType } from "@/lib/versions/version-service";

/** 切到目标环境并打开该类资源的页面(环境存在 localStorage,整页跳转后列表就是目标环境的)。 */
export function gotoEnvResource(toEnv: string, type: ResourceType, targetId: string) {
  setActiveEnv(toEnv);
  window.location.assign(resourcePath(type, targetId));
}
