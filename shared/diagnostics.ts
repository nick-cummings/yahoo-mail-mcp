export const DIAGNOSTIC_META = "yahooMail/diagnostic";

const codes = [
  "rate_limited", "provider_unavailable", "connection_limit", "command_limit", "resource_in_use",
  "authentication_rejected", "connection_timeout", "connection_failed", "operation_failed",
  "invalid_input", "mailbox_changed", "mutation_unconfirmed", "processing_failed",
] as const;
const stages = ["validation", "connect", "operation", "processing", "unknown"] as const;
const recoveries = ["wait", "retry_read", "verify_folder", "verify_before_retry", "check_credentials", "correct_input"] as const;
// A closed vocabulary prevents IMAP replies, folder names and command arguments entering history.
const signals = [
  "ETHROTTLE", "THROTTLE_TEXT", "CONNECTION_LIMIT_TEXT", "UNAVAILABLE", "TRYLATER", "TEMPORARY_TEXT", "LIMIT", "INUSE",
  "AUTHENTICATIONFAILED", "LOGIN_REJECTED", "TIMEOUT", "DISCONNECTED", "NO", "BAD",
] as const;

export interface MailDiagnostic {
  code: typeof codes[number];
  stage: typeof stages[number];
  operationStarted: boolean | null;
  recovery: typeof recoveries[number];
  providerSignal: typeof signals[number] | null;
  cooldownRecommended: boolean;
}

function allowed<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && values.some(entry => entry === value);
}

export function readMailDiagnostic(value: unknown): MailDiagnostic | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { code, stage, operationStarted, recovery, providerSignal, cooldownRecommended } = value as Record<string, unknown>;
  if (!allowed(codes, code) || !allowed(stages, stage) || !allowed(recoveries, recovery) ||
      !(operationStarted === null || typeof operationStarted === "boolean") ||
      !(providerSignal === null || allowed(signals, providerSignal)) || typeof cooldownRecommended !== "boolean") return null;
  return { code, stage, operationStarted, recovery, providerSignal, cooldownRecommended };
}
