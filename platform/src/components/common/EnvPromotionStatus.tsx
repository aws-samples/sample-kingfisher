"use client";

// 资源在三个环境里的发布状态(当前 / 已发布 vN / 审批中 / 已驳回 / 未发布),挂在详情页按钮栏旁。
//   数据来自 GET /api/promote/lineage?type=&id=(lib/env/promote-service.ts lineageStatus 唯一作者);
//   听 PromoteButton 广播的 `bgp:promoted` 即时刷新,不用页面传回调。
//   「审批中」可以点开:看是谁何时申请的第几版;申请人本人或能审批的人可以在这里撤回。

import React, { useCallback, useEffect, useState } from "react";
import { Button, Popover, Space, Tag, Tooltip, message } from "antd";
import { ENV_COLOR, ENVS } from "@/lib/projects/constants";
import type { ResourceType } from "@/lib/versions/version-service";
import { PROMOTED_EVENT } from "@/components/common/PromoteButton";
import { writeJson } from "@/lib/http/write-json";
import { useT } from "@/lib/i18n/useT";

export interface LineageEnvRow {
  env: string;
  id: string | null;
  current: boolean;
  status?: string;
  name?: string;
  promotedFrom?: string;
  promotedAt?: string;
  promotedBy?: string;
  sourceVersion?: number;
  updatedAt?: string;
  /** 这个环境那一份上次发布的内容与当前对象此刻的内容是否相同;null = 不知道(没发布过,或发布时还没有记录内容) */
  sameAsCurrent?: boolean | null;
  pendingApproval?: {
    approvalId: string;
    requestedBy: string;
    requestedAt: string;
    sourceVersion?: number;
    /** null = 不知道:较早提交的申请没有记下申请时的内容 */
    sameAsCurrent?: boolean | null;
    canWithdraw?: boolean;
  } | null;
  lastRejected?: { by: string; at: string; reason: string } | null;
}

const when = (iso?: string) => (iso || "").slice(0, 19).replace("T", " ");

export default function EnvPromotionStatus({ type, id }: { type: ResourceType; id: string }) {
  const t = useT();
  const [rows, setRows] = useState<LineageEnvRow[] | null>(null);
  const [err, setErr] = useState<string>("");
  const [withdrawing, setWithdrawing] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/promote/lineage?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`);
      const d = await r.json();
      if (!d?.success) { setErr(d?.error?.message || t("读不到发布状态")); return; }
      setRows(d.data?.envs || []);
      setErr("");
    } catch (e) {
      setErr(String((e as Error)?.message || e));
    }
  }, [type, id, t]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const h = () => { load(); };
    window.addEventListener(PROMOTED_EVENT, h);
    return () => window.removeEventListener(PROMOTED_EVENT, h);
  }, [load]);

  const withdraw = async (env: string, approvalId: string) => {
    setWithdrawing(true);
    try {
      await writeJson(`/api/approvals/${encodeURIComponent(approvalId)}`, "POST", { decision: "withdraw" });
      message.success(t("已撤回发布到 {env} 的申请", { env }));
      window.dispatchEvent(new CustomEvent(PROMOTED_EVENT, { detail: { type, id, toEnv: env, withdrawn: true } }));
    } catch (e) {
      message.error(String((e as Error)?.message || e));
      load();
    } finally {
      setWithdrawing(false);
    }
  };

  if (err) return <Tag data-testid="env-status-error" color="default">{t("发布状态:{e}", { e: err })}</Tag>;
  const byEnv = new Map((rows || []).map((r) => [r.env, r]));
  return (
    <Space size={4} data-testid="env-status" wrap>
      <span style={{ color: "#90a4c0", fontSize: 12 }}>{t("各环境")}</span>
      {(ENVS as readonly string[]).map((env) => {
        const r = byEnv.get(env);
        const color = ENV_COLOR[env as keyof typeof ENV_COLOR] || "default";
        if (!rows) return <Tag key={env} data-testid={`env-status-${env}`} data-state="loading">{env} …</Tag>;
        if (r?.current) {
          return <Tag key={env} data-testid={`env-status-${env}`} data-state="current" color={color}>{env} · {t("当前")}</Tag>;
        }
        if (r?.pendingApproval) {
          const p = r.pendingApproval;
          const detail = (
            <div data-testid={`env-status-pending-detail-${env}`} style={{ maxWidth: 320, fontSize: 12 }}>
              <div>
                {p.sourceVersion != null
                  ? t("发布到 {env} 的申请待批准:第 {ver} 版,{who} 于 {at} 申请。", { env, ver: p.sourceVersion, who: p.requestedBy, at: when(p.requestedAt) })
                  : t("发布到 {env} 的申请待批准:{who} 于 {at} 申请。", { env, who: p.requestedBy, at: when(p.requestedAt) })}
              </div>
              {p.sameAsCurrent === false && (
                <div style={{ marginTop: 4 }}>{t("申请之后这个对象又改过;批准时发布的是申请时的那一版。要发布现在的内容,再点一次「发布到环境」,这张申请会换成最新内容。")}</div>
              )}
              {p.sameAsCurrent == null && (
                <div data-testid={`env-status-pending-legacy-${env}`} style={{ marginTop: 4 }}>
                  {t("这张申请是较早提交的,没有记下申请时的内容;批准时发布的是批准那一刻的最新内容。再点一次「发布到环境」,它会换成记下版本的申请。")}
                </div>
              )}
              <div style={{ marginTop: 8 }}>
                {p.canWithdraw ? (
                  <Button data-testid={`env-status-withdraw-${env}`} size="small" danger loading={withdrawing} onClick={() => withdraw(env, p.approvalId)}>
                    {t("撤回申请")}
                  </Button>
                ) : (
                  <span style={{ color: "#90a4c0" }}>{t("申请人本人或审批人可以撤回。")}</span>
                )}
              </div>
            </div>
          );
          return (
            <Popover key={env} content={detail} trigger="click">
              <Tag data-testid={`env-status-${env}`} data-state="pending" color="processing" style={{ cursor: "pointer" }}>{env} · {t("审批中")}</Tag>
            </Popover>
          );
        }
        if (r?.id) {
          const at = when(r.promotedAt || r.updatedAt);
          const base = t("已发布到 {env}:来自 {from} 的 v{ver},{at},{who}", { env, from: r.promotedFrom || "?", ver: r.sourceVersion ?? "?", at, who: r.promotedBy || "" });
          const diff = r.sameAsCurrent === true ? t("当前内容与它相同。") : r.sameAsCurrent === false ? t("当前对象有还没发布过去的改动。") : "";
          const rejected = r.lastRejected
            ? t("之后的一次发布申请被 {by} 驳回({at}){reason}。", { by: r.lastRejected.by, at: when(r.lastRejected.at), reason: r.lastRejected.reason ? `:${r.lastRejected.reason}` : "" })
            : "";
          return (
            <Tooltip key={env} title={[base, diff, rejected].filter(Boolean).join(" ")}>
              <Tag data-testid={`env-status-${env}`} data-state="published" data-same={r.sameAsCurrent === true ? "1" : r.sameAsCurrent === false ? "0" : ""} color={color}>
                {env} ✓{r.sourceVersion != null ? ` v${r.sourceVersion}` : ""}{r.lastRejected ? ` · ${t("新申请已驳回")}` : ""}
              </Tag>
            </Tooltip>
          );
        }
        if (r?.lastRejected) {
          return (
            <Tooltip key={env} title={t("发布到 {env} 的申请被 {by} 驳回({at}){reason}。可以再次申请。", { env, by: r.lastRejected.by, at: when(r.lastRejected.at), reason: r.lastRejected.reason ? `:${r.lastRejected.reason}` : "" })}>
              <Tag data-testid={`env-status-${env}`} data-state="rejected" color="error">{env} · {t("已驳回")}</Tag>
            </Tooltip>
          );
        }
        return <Tag key={env} data-testid={`env-status-${env}`} data-state="none">{env} —</Tag>;
      })}
    </Space>
  );
}
