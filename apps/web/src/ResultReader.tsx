import { memo, useState } from "react";
import { Segmented, Typography } from "antd";
import { FileTextOutlined, CodeOutlined } from "@ant-design/icons";
import { MarkdownContent } from "./MarkdownContent";
import { CodeBlock } from "./components";

export const ResultReader = memo(function ResultReader({ text }: { text: string }) {
  const [mode, setMode] = useState("read");
  return (
    <div className="result-reader">
      <div className="reader-toolbar">
        <Segmented aria-label="产物显示方式" size="small" value={mode} onChange={setMode}
          options={[{value: "read", label: "阅读", icon: <FileTextOutlined />}, {value: "source", label: "原文", icon: <CodeOutlined />}]} />
        <Typography.Text copyable={{ text }}>复制全文</Typography.Text>
      </div>
      {mode === "read" ? <MarkdownContent text={text} /> : <CodeBlock value={text} />}
    </div>
  );
});
