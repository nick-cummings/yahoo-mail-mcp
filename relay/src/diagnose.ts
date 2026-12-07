import type { ImapFlowError } from "imapflow";
import type { MailDiagnostic } from "../../shared/diagnostics.ts";
import { MailboxChangedError, MailError } from "./common.ts";

export function mailFailure(error: unknown, stage: MailDiagnostic["stage"], readOnly: boolean): MailError {
  if (error instanceof MailError && error.diagnostic) return error;
  const started = stage === "unknown" ? null : stage === "operation" || stage === "processing";
  const retry: MailDiagnostic["recovery"] = !readOnly && started !== false ? "verify_before_retry" : "retry_read";

  function failure(code: MailDiagnostic["code"], message: string, recovery: MailDiagnostic["recovery"],
    providerSignal: MailDiagnostic["providerSignal"] = null, cooldownRecommended = false) {
    const diagnostic = { code, stage, operationStarted: started, recovery, providerSignal, cooldownRecommended };
    if (error instanceof MailError) {
      error.diagnostic = diagnostic;
      return error;
    }
    return new MailError(message, diagnostic);
  }

  if (stage === "validation") return failure("invalid_input", "Invalid mailbox tool arguments.", "correct_input");
  if (stage === "processing") return failure("processing_failed", "The downloaded PDF could not be processed.", "correct_input");
  if (error instanceof MailboxChangedError) return failure("mailbox_changed", error.message, "verify_folder");
  if (error instanceof MailError) return failure("operation_failed", error.message, readOnly ? "verify_folder" : retry);
  if (stage === "unknown") return failure("operation_failed", "Mailbox operation failed. " + recoveryText(retry), retry);

  const e: Partial<ImapFlowError> = error && typeof error === "object" ? error : {};
  const responseCode = typeof e.serverResponseCode === "string" ? e.serverResponseCode.toUpperCase() : "";
  // Match known provider text only internally. Never serialize a reply, an exception, or executedCommand.
  const replies = [e.responseText, e.reason, e.response].filter((v): v is string => typeof v === "string")
    .map(v => v.slice(0, 1024));
  const has = (pattern: RegExp) => replies.some(v => pattern.test(v));
  const waiting = retry === "verify_before_retry" ? retry : "wait";
  const duringLogin = stage === "connect";
  if (e.code === "ETHROTTLE" || has(/\brate[ -]?limit(?:ed|ing)?\b|\bthrottl(?:ed|ing)\b|too many requests/i)) {
    return failure("rate_limited", "Yahoo reported throttling. " + recoveryText(waiting), waiting,
      e.code === "ETHROTTLE" ? "ETHROTTLE" : "THROTTLE_TEXT", true);
  }
  if (has(/too many (?:simultaneous |concurrent |imap |open )*(?:connections|sessions)|maximum number of (?:simultaneous |concurrent )?(?:connections|sessions)(?: reached| exceeded)/i)) {
    return failure("connection_limit", "Yahoo reported a connection limit. " + recoveryText(waiting),
      waiting, "CONNECTION_LIMIT_TEXT", true);
  }
  if (responseCode === "LIMIT" || responseCode === "INUSE") {
    const inUse = responseCode === "INUSE";
    const code = inUse ? "resource_in_use" : duringLogin ? "connection_limit" : "command_limit";
    const message = inUse ? "Yahoo reported that a resource is in use." :
      duringLogin ? "Yahoo reported a limit while opening the session." : "Yahoo reported a limit on the requested command.";
    const recovery = duringLogin ? "wait" : readOnly ? "verify_folder" : retry;
    return failure(code, message + " " + recoveryText(recovery), recovery, responseCode, duringLogin);
  }
  if (responseCode === "UNAVAILABLE" || responseCode === "TRYLATER" ||
      has(/temporar(?:il)?y (?:unavailable|blocked|failure)|try again later|server (?:is )?busy|backend (?:is )?(?:unavailable|busy)/i)) {
    return failure("provider_unavailable", "Yahoo reported a temporary service problem. " + recoveryText(waiting),
      waiting, responseCode === "UNAVAILABLE" || responseCode === "TRYLATER" ? responseCode : "TEMPORARY_TEXT", true);
  }
  if (["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT", "ETIMEDOUT", "ETIMEOUT"].includes(e.code ?? "")) {
    return failure("connection_timeout", (duringLogin ? "Yahoo IMAP timed out before the session was ready." :
      "The Yahoo mailbox operation timed out.") + " " + recoveryText(duringLogin ? "wait" : retry),
      duringLogin ? "wait" : retry, "TIMEOUT");
  }
  if (duringLogin) {
    if (e.authenticationFailed === true || responseCode === "AUTHENTICATIONFAILED") {
      return failure("authentication_rejected", "Yahoo rejected the mailbox login. Verify the Yahoo address and app password.",
        "check_credentials", responseCode === "AUTHENTICATIONFAILED" ? responseCode : "LOGIN_REJECTED");
    }
    return failure("connection_failed", "Could not establish a secure IMAP session with Yahoo. Try again shortly.", "wait");
  }
  if (["NoConnection", "EConnectionClosed", "StateLogout", "ECONNRESET", "EPIPE", "ECONNABORTED"].includes(e.code ?? "")) {
    return failure("connection_failed", "The IMAP connection closed during the mailbox operation. " + recoveryText(retry), retry, "DISCONNECTED");
  }
  if (e.responseStatus === "NO" || e.responseStatus === "BAD") {
    const recovery = readOnly ? "verify_folder" : retry;
    return failure("operation_failed", "Yahoo rejected the requested mailbox command. " + recoveryText(recovery), recovery, e.responseStatus);
  }
  return failure("operation_failed", "Yahoo could not complete the mailbox operation. " + recoveryText(retry), retry);
}

function recoveryText(recovery: MailDiagnostic["recovery"]) {
  switch (recovery) {
    case "wait": return "Wait before trying again.";
    case "verify_before_retry": return "Check the affected folder before repeating a change.";
    case "verify_folder": return "Check the selected folder and its current state.";
    default: return "The read can be retried.";
  }
}

const writeIssues = new WeakMap<object, MailDiagnostic>();

export function unconfirmedWriteDiagnostic(cause?: unknown): MailDiagnostic {
  const diagnostic = cause == null ? undefined : mailFailure(cause, "operation", false).diagnostic;
  if (diagnostic) return { ...diagnostic, recovery: "verify_before_retry" };
  return { code: "mutation_unconfirmed", stage: "operation", operationStarted: true,
    recovery: "verify_before_retry", providerSignal: null, cooldownRecommended: false };
}

// Partial write receipts remain usable. Only a bounded diagnostic can accompany
// a receipt, and the ordinary tool's payload and JSON remain backward compatible.
export function writeReceipt<T extends object>(result: T, cause: unknown): T {
  if (cause != null) writeIssues.set(result, unconfirmedWriteDiagnostic(cause));
  return result;
}

export function receiptDiagnostic(value: object) {
  return writeIssues.get(value) ?? unconfirmedWriteDiagnostic();
}
