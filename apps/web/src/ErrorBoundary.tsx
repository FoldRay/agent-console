import { Component } from "react";
import type { ReactNode } from "react";
import { Button, Result } from "antd";
export default class ErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <Result
        status="warning"
        title="页面暂时无法加载"
        subTitle="请刷新以加载最新界面，已保存的运行与浏览器草稿会保留。"
        extra={
          <Button type="primary" onClick={() => window.location.reload()}>
            刷新页面
          </Button>
        }
      />
    ) : (
      this.props.children
    );
  }
}
