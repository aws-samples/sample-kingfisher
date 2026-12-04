"use client";

// 「发布到环境」按钮:把当前资源从当前环境发布(晋升)到目标环境。发布到 prod 会创建审批(pending),
// 由项目 owner 在「项目空间」页批准后生效;dev → staging 直接执行。
//
// 功能一直在,但入口叫「晋升」、与「发布到 MWAA 调度」并排,
//   用户按「发布」找不到;发布 / 批准之后页面**没有任何反馈**告诉人「prod 里已经有一份,去哪看」(用户连点 4 次晋升 + 批准)。
//   改法:① 文案「发布到环境」+ 菜单写明顺序与是否需审批;② 成功后给「切到 {toEnv} 环境查看」的动作(切环境 + 跳到该类资源页);
//   ③ 待审批时给「去项目空间审批」;④ 广播 `bgp:promoted` 让详情页的各环境发布状态即时刷新。
//
// 同一份内容只发布一次(2026-11-26 真实客户反馈:每点一次就多一张审批单):
//   菜单打开时读一次各环境的状态,每个目标环境的那一项如实写「审批中 / 已是这份内容 / 可以发布」;
//   点下去之后以服务端的回答为准:新建了申请、指向已有的那张、把已有的那张换成了最新内容、或目标环境已是这份内容。

import React, { useCallback, useState } from "react";
import { Dropdown, Button, message, Modal, notification } from "antd";
import { DeploymentUnitOutlined } from "@ant-design/icons";
import { useRouter } from "next/navigation";
import { getActiveEnv } from "@/lib/projects/active";
import { ENVS, isProtectedEnv } from "@/lib/projects/constants";
import { gotoEnvResource } from "@/lib/env/goto-env-resource";
import type { ResourceType } from "@/lib/versions/version-service";
import type { LineageEnvRow } from "@/components/common/EnvPromotionStatus";
import { useT } from "@/lib/i18n/useT";

export const PROMOTED_EVENT = "bgp:promoted";

const when = (iso?: string) => (iso || "").slice(0, 19).replace("T", " ");

/** 菜单里一个目标环境此刻的状态(页面只用它决定那一项怎么写;真正的判定在服务端)。 */
export type PromoteMenuState = "ready" | "pending-same" | "pending-changed" | "up-to-date";

export function promoteMenuState(row: LineageEnvRow | undefined): PromoteMenuState {
  // 只有「申请的就是现在这份内容」才写成没有新的改动;不同、或不知道(较早提交的申请没记内容)⇒ 再点一次会把那张申请换成现在的内容
  if (row?.pendingApproval) return row.pendingApproval.sameAsCurrent === true ? "pending-same" : "pending-changed";
  if (row?.id && row.sameAsCurrent === true) return "up-to-date";
  return "ready";
}

export default function PromoteButton({
  type,
  id,
  onPromoted,
}: {
  type: ResourceType;
  id: string;
  onPromoted?: () => void;
}) {
  const t = useT();
  const router = useRouter();
  const cur = getActiveEnv();
  const targets = (ENVS as readonly string[]).filter((e) => e !== cur);
  // 菜单打开时读一次;读不到就按「可以发布」显示,点下去由服务端回答
  const [rows, setRows] = useState<LineageEnvRow[] | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const r = await fetch(`/api/promote/lineage?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`);
      const d = await r.json();
      setRows(d?.success ? d.data?.envs || [] : null);
    } catch {
      setRows(null);
    }
  }, [type, id]);

  const promote = async (toEnv: string) => {
    const res = await fetch("/api/promote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, id, toEnv }),
    });
    const d = await res.json();
    if (!d?.success) {
      message.error(d?.error?.message || t("发布失败"));
      return;
    }
    const data = d.data || {};
    if (data.upToDate) {
      Modal.info({
        title: t("{toEnv} 已经是这份内容", { toEnv }),
        content: (
          <span data-testid="promote-outcome" data-outcome="up-to-date">
            {t("{toEnv} 环境里的这份资源上次发布的就是现在的内容(v{ver},{at},{who}),没有重复发布。改过并保存之后才有新内容可以发布。", {
              toEnv, ver: data.sourceVersion ?? "?", at: when(data.promotedAt), who: data.promotedBy || "",
            })}
          </span>
        ),
        okText: t("知道了"),
      });
      return;
    }
    if (data.pending) {
      const outcome: string = data.outcome || "created";
      const ver = data.sourceVersion ?? "?";
      const title =
        outcome === "existing" ? t("已有一张待审批的发布申请") : outcome === "updated" ? t("已更新待审批的发布申请") : t("已提交发布审批");
      const body =
        outcome === "existing"
          ? t("发布到 {toEnv} 的申请已经在等待批准({who} 于 {at} 申请,第 {ver} 版),内容与现在相同,没有重复提交。", { toEnv, who: data.requestedBy || "", at: when(data.requestedAt), ver })
          : outcome === "updated"
          ? t("发布到 {toEnv} 的那张待审批申请已换成现在的内容(第 {ver} 版),仍是同一张申请,没有多建。", { toEnv, ver })
          : t("发布到 {toEnv} 属受保护环境,需项目 owner 在「项目空间」页批准;批准后资源才会出现在 {toEnv} 环境,批准人会得到「切到 {toEnv} 查看」的入口。", { toEnv });
      Modal.confirm({
        title,
        content: <span data-testid="promote-outcome" data-outcome={outcome}>{body}</span>,
        okText: t("去项目空间审批"),
        cancelText: t("知道了"),
        // antd 的 ButtonProps 类型不含 data-*,运行时会原样透传到 <button>(无头判据靠它定位)
        okButtonProps: { "data-testid": "promote-goto-approvals" } as unknown as React.ComponentProps<typeof Button>,
        onOk: () => router.push("/projects"),
      });
      window.dispatchEvent(new CustomEvent(PROMOTED_EVENT, { detail: { type, id, toEnv, pending: true } }));
      return;
    }
    const targetId: string = data.targetId || id;
    const action = data.created ? t("新建") : t("更新");
    notification.success({
      key: "promote",
      message: t("已发布到 {toEnv}", { toEnv }),
      description: t("已{action}目标环境里的这份资源。你现在看的是 {cur} 环境,切到 {toEnv} 才能看到它。", { action, cur, toEnv }),
      duration: 15,
      btn: (
        <Button data-testid="promote-goto-env" size="small" type="primary"
          onClick={() => { notification.destroy("promote"); gotoEnvResource(toEnv, type, targetId); }}>
          {t("切到 {env} 环境查看", { env: toEnv })}
        </Button>
      ),
    });
    window.dispatchEvent(new CustomEvent(PROMOTED_EVENT, { detail: { type, id, toEnv, targetId, pending: false } }));
    onPromoted?.();
  };

  const labelOf = (e: string) => {
    const row = rows?.find((r) => r.env === e);
    const state = promoteMenuState(row);
    const approval = isProtectedEnv(e) ? `（${t("需审批")}）` : "";
    const text =
      state === "pending-same"
        ? t("{env} · 审批中({who},{at}),没有新的改动", { env: e, who: row?.pendingApproval?.requestedBy || "", at: when(row?.pendingApproval?.requestedAt) })
        : state === "pending-changed"
        ? t("发布到 {env}{approval}· 把待审批的申请换成现在的内容", { env: e, approval })
        : state === "up-to-date"
        ? t("{env} 已是这份内容(v{ver}),改过并保存后才能再发布", { env: e, ver: row?.sourceVersion ?? "?" })
        : `${t("发布到 {env}", { env: e })}${approval}`;
    return { state, node: <span data-testid={`promote-to-${e}`} data-state={state}>{text}</span> };
  };

  const items = [
    { key: "cur", disabled: true, label: <span data-testid="promote-current-env">{t("当前环境 {env} · 顺序 dev → staging → prod", { env: cur })}</span> },
    { type: "divider" as const },
    ...targets.map((e) => {
      const { state, node } = labelOf(e);
      return { key: e, label: node, disabled: state === "up-to-date" };
    }),
  ];

  return (
    <Dropdown
      menu={{ items, onClick: ({ key }) => { if (key !== "cur") promote(String(key)); } }}
      onOpenChange={(open) => { if (open) loadStatus(); }}
    >
      <Button data-testid="promote-btn" icon={<DeploymentUnitOutlined />}>{t("发布到环境")}</Button>
    </Dropdown>
  );
}
