import { useState } from "react";
import { localizeMessage } from "../../i18n";
import { appErrorMessage, errorText } from "../../utils/errors";

// Keep the original failure while a dialog or draft is open. A language
// change can then update the message without repeating the operation.
export function useStoreIssue() {
  const [failure, setFailure] = useState<{ text: string; details: boolean }>();
  function setIssue(reason?: unknown, mode?: "details") {
    setFailure(reason === undefined ? undefined : { text: errorText(reason), details: mode === "details" });
  }
  const issue = !failure ? "" : failure.details ? localizeMessage(failure.text) : appErrorMessage(failure.text);
  return [issue, setIssue] as const;
}
