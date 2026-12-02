import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { preloadMathJax } from "./lib/mathjax";

// 公式引擎 chunk 在后台预热，不阻塞首屏；卡片里有公式时等一会儿就能直接出 SVG
preloadMathJax();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
