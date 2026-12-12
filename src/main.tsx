import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installNativeClipboardBridge } from "./utils/clipboard";
import { applyWorkbenchTheme } from "./theme/appearance";

// Cancel the WebView menu even when a component stops event propagation.
window.addEventListener("contextmenu", (event) => event.preventDefault(), { capture: true });

applyWorkbenchTheme();
installNativeClipboardBridge();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
