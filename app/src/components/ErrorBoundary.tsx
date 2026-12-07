/**
 * 前端渲染错误兜底。React 渲染期抛出的异常会让整页白屏，
 * 这里接住它、写进后端日志（诊断包能带出去），并给出可恢复的界面。
 *
 * 不在这里展示 error.message 的技术细节：用户看不懂，还可能含路径。
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { api } from "../api";

interface Props {
  children: ReactNode;
}

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 报告本身失败也不能让兜底页崩掉
    void api
      .reportFrontendError(error.message, info.componentStack ?? null)
      .catch(() => {});
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#faf8f5] px-8 text-center text-[#22252a]">
        <p className="text-[15px]">界面出了点问题</p>
        <p className="max-w-[420px] text-[12.5px] leading-relaxed text-[#8b8278]">
          错误已记录在本地日志里。可以先刷新重试；如果反复出现，
          在「数据与备份」里导出诊断包反馈，里面不含你的题目内容。
        </p>
        <button
          onClick={() => window.location.reload()}
          className="rounded-md border border-[#d8cfc2] px-3 py-1.5 text-[12px] transition hover:bg-black/[0.03]"
        >
          重新加载
        </button>
      </div>
    );
  }
}
