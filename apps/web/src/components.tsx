import { App, Button, Select, Space, Tooltip } from "antd";
import {
  ArrowLeftOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import { useState } from "react";
import type { ReactNode } from "react";
import type { PageProps } from "./types";
import { errorText, states } from "./lib";
export function Status({ value }: { value: string }) {
  const tone =
    value === "succeeded"
      ? "success"
      : ["failed", "needs_attention"].includes(value)
        ? "error"
        : ["awaiting_approval", "waiting_user", "unknown"].includes(value)
          ? "warning"
          : ["running", "deciding", "dispatching", "archiving", "recovering"].includes(value)
            ? "processing"
            : "default";
  return (
    <span className={`status-tag status-${tone}`}>
      <span className="dot" aria-hidden="true" />
      <span>{states[value] ?? value}</span>
    </span>
  );
}
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  back, backLabel,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
  back?: () => void;
  backLabel?: string;
}) {
  return (
    <div className="page-heading">
      <div className="heading-copy">
        {back && (
          <Button
            type="text"
            className="page-back-btn"
            icon={<ArrowLeftOutlined />}
            onClick={back}
          >
            返回{backLabel}
          </Button>
        )}
        {eyebrow && <div className="eyebrow">
          <span className="eyebrow-line" aria-hidden="true" />
          <span>{eyebrow}</span>
        </div>}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions ? (
        <div className="heading-actions">
          <Space wrap>{actions}</Space>
        </div>
      ) : null}
    </div>
  );
}
export function ModeSelect({
  approvalMode,
  setApprovalMode,
}: Pick<PageProps, "approvalMode" | "setApprovalMode">) {
  return (
    <Tooltip title="自动模式仅批准当前任务输出清单内的文件写入（默认 result.md）；其他权限仍需人工处理。">
      <Space size={6} className="mode-select-pill">
        <SafetyCertificateOutlined />
        <Select
          aria-label="审批模式"
          value={approvalMode}
          onChange={setApprovalMode}
          style={{ width: 156 }}
          options={[
            { value: "auto_allowed_files", label: "自动模式" },
            { value: "manual", label: "手动审批" },
          ]}
        />
      </Space>
    </Tooltip>
  );
}
export function CodeBlock({ value }: { value: unknown }) {
  return (
    <pre className="code-block">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}
export function useAction() {
  const [busy, setBusy] = useState(false);
  const { message } = App.useApp();
  const perform = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      void message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return { busy, perform, message };
}
export function Revision({
  revision,
  dirty,
}: {
  revision: number;
  dirty?: boolean | undefined;
}) {
  return (
    <span className="revision-pill">
      <span className="revision-tag">{revision ? `v${revision}` : "新配置"}</span>
      <span className={dirty ? "revision-dirty" : "revision-saved"}>
        {dirty ? "有未保存修改" : "已保存"}
      </span>
    </span>
  );
}
