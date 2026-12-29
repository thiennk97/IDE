import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles.css";

// Disable native macOS/WebView autocorrect, spellcheck & inline predictive text on IDE text/search inputs
document.addEventListener(
  "focusin",
  (e) => {
    const el = e.target;
    if (
      el instanceof HTMLInputElement &&
      (!el.type || el.type === "text" || el.type === "search")
    ) {
      el.setAttribute("autocomplete", "off");
      el.setAttribute("autocorrect", "off");
      el.setAttribute("autocapitalize", "off");
      el.setAttribute("spellcheck", "false");
    }
  },
  true
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary name="MatchBoxIDE">
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
