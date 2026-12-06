import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/noto-sans-sc";
import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import { host, onHostTheme, onPageVisibility, pageHidden, sendTheme } from "./lib/api";
import { resolveTheme, useUi } from "./stores/ui";

// 嵌在 AgentCollab 里时主题跟着主界面走：在哪边改都整个程序一起换
if (host) {
  if (host.theme) useUi.setState({ theme: host.theme });
  let fromHost = false;
  onHostTheme((theme) => {
    fromHost = true;
    useUi.setState({ theme });
    fromHost = false;
  });
  useUi.subscribe((s, prev) => {
    if (s.theme !== prev.theme && !fromHost) sendTheme(s.theme);
  });
}

// 先定主题再渲染，避免浅色用户启动时闪一下深色
document.documentElement.dataset.theme = resolveTheme(useUi.getState().theme);

// 「用量」一栏没在显示时（切到了「协同」，或者窗口收在托盘里）暂停定时刷新；显示出来后由 App 补上错过的更新
const syncFocus = () => focusManager.setFocused(pageHidden() ? false : undefined);
onPageVisibility(syncFocus);
syncFocus();

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1, staleTime: 1000 } },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
