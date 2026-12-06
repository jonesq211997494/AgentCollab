import { Component, type ErrorInfo, type ReactNode } from "react";
import { IconWarn } from "./Icons";

interface Props {
  children: ReactNode;
  /** 这个值变了（例如切换页面）就清掉错误，重新渲染 */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
}

/** 页面渲染出错时显示原因和"重新加载"，侧边栏照常可用，不至于整个窗口变成空白 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="card fade-in flex flex-col items-start gap-3 p-6">
        <div className="flex items-center gap-2 text-[15px] font-semibold">
          <IconWarn size={18} style={{ color: "var(--serious)" }} />
          这个页面出错了
        </div>
        <p className="m-0 text-[13px] text-fg2">后台采集不受影响。可以切换到其他页面，或者重新加载界面。</p>
        <code className="max-w-full overflow-x-auto rounded-lg border border-line bg-bg px-3 py-2 font-mono text-xs text-fg3">
          {error.message}
        </code>
        <button type="button" className="tp-btn" onClick={() => location.reload()}>
          重新加载界面
        </button>
      </div>
    );
  }
}
