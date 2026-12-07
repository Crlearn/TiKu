import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { applyTheme, readTheme } from "./lib/theme";

// 首屏就应用主题，别等 React 挂载完再切导致闪一下白
applyTheme(readTheme());
import "./index.css";
import { preloadMathJax } from "./lib/mathjax";

// 公式引擎 chunk 在后台预热，不阻塞首屏；卡片里有公式时等一会儿就能直接出 SVG
preloadMathJax();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
