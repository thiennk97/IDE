import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles.css";

// Disable native macOS/WebView autocorrect, spellcheck & inline predictive text on all IDE text inputs & textareas
const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "range",
  "button",
  "submit",
  "reset",
  "file",
  "color",
  "hidden",
  "image",
]);

function disableNativeAutocorrect(el: EventTarget | Node | null) {
  if (el instanceof HTMLTextAreaElement) {
    el.setAttribute("autocomplete", "off");
    el.setAttribute("autocorrect", "off");
    el.setAttribute("autocapitalize", "off");
    el.setAttribute("spellcheck", "false");
    el.spellcheck = false;
    return;
  }
  if (el instanceof HTMLInputElement) {
    const t = (el.type || "text").toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(t)) return;
    el.setAttribute("autocomplete", "off");
    el.setAttribute("autocorrect", "off");
    el.setAttribute("autocapitalize", "off");
    el.setAttribute("spellcheck", "false");
    el.spellcheck = false;
  }
}

function patchSubtreeInputs(node: Node) {
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
    disableNativeAutocorrect(node);
    return;
  }
  if (node instanceof Element) {
    const fields = node.querySelectorAll("input, textarea");
    for (let i = 0; i < fields.length; i++) {
      disableNativeAutocorrect(fields[i]);
    }
  }
}

const autocorrectObserver = new MutationObserver((mutations) => {
  for (let i = 0; i < mutations.length; i++) {
    const added = mutations[i].addedNodes;
    for (let j = 0; j < added.length; j++) {
      patchSubtreeInputs(added[j]);
    }
  }
});

autocorrectObserver.observe(document.documentElement, {
  childList: true,
  subtree: true,
});

document.addEventListener(
  "focusin",
  (e) => {
    disableNativeAutocorrect(e.target);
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
