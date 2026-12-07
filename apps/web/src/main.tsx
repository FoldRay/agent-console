import { createRoot } from "react-dom/client";
import { App as AntApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import App from "./App";
import { installWorkbenchRouting } from "./workbench-route";
import ErrorBoundary from "./ErrorBoundary";
import { fleetTheme } from "./theme";
import "antd/dist/reset.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/workflow.css";
import "./styles/terminal.css";
import "./styles/pages.css";

const nonce =
  document.querySelector<HTMLMetaElement>('meta[name="fleet-style-nonce"]')
    ?.content ?? "";

installWorkbenchRouting();

createRoot(document.getElementById("root")!).render(
  <ConfigProvider
    locale={zhCN}
    button={{ autoInsertSpace: false }}
    csp={{ nonce }}
    theme={fleetTheme}
  >
    <AntApp>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </AntApp>
  </ConfigProvider>,
);
