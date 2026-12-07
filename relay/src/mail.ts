import type { ImapFlow, ImapFlowError } from "imapflow";
import { MailError, type MailClient } from "./common.ts";
import { prepareMessage } from "./messages.ts";
import { prepareOrganize } from "./organize.ts";
import { preparePdf } from "./pdf.ts";
import { pdfTools } from "../../shared/pdf-tools.ts";
import { prepareQuery } from "./query.ts";
import { messageTools } from "../../shared/message-tools.ts";
import { organizeTools } from "../../shared/organize-tools.ts";
import { queryTools } from "../../shared/query-tools.ts";

export { MailError } from "./common.ts";

interface MailEnvironment {
  YAHOO_EMAIL: string;
  YAHOO_APP_PASSWORD: string;
}

function prepare(name: string, args: Record<string, unknown>) {
  if (pdfTools.some(tool => tool.name === name)) return preparePdf(name, args);
  if (queryTools.some(tool => tool.name === name)) return prepareQuery(name, args);
  if (messageTools.some(tool => tool.name === name)) return prepareMessage(name, args);
  if (organizeTools.some(tool => tool.name === name)) return prepareOrganize(name, args);
  throw new MailError("Unknown mail tool.");
}

export async function runWithMailClient(client: MailClient, name: string, args: Record<string, unknown>,
  env: MailEnvironment = { YAHOO_EMAIL: "", YAHOO_APP_PASSWORD: "" }) {
  return prepare(name, args)(client, env);
}

function sessionError(error: unknown, connected: boolean): MailError {
  if (error instanceof MailError) return error;
  const e: Partial<ImapFlowError> = error && typeof error === "object" ? error : {};
  // IMAP replies can include paths, addresses or the command's arguments. Match
  // known service failures internally and only emit fixed, credential-free text.
  const busy = [e.responseText, e.reason, typeof e.response === "string" ? e.response : undefined].some(value =>
    typeof value === "string" && /too many (?:simultaneous |concurrent )?(?:connections|sessions|requests)|temporarily (?:unavailable|blocked)|try again later|rate[ -]?limit|throttl|server (?:is )?busy/i.test(value.slice(0, 1024)));
  if (e.code === "ETHROTTLE" || ["UNAVAILABLE", "LIMIT", "INUSE", "TRYLATER"].includes(e.serverResponseCode ?? "") || busy) {
    return new MailError(connected
      ? "Yahoo is busy or rate-limited this mailbox operation. Check the affected folder before repeating a change."
      : "Yahoo is busy or temporarily limiting IMAP connections. Try again shortly.");
  }
  if (["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT", "ETIMEDOUT", "ETIMEOUT"].includes(e.code ?? "")) {
    return new MailError(connected
      ? "The Yahoo mailbox operation timed out. Check the affected folder before repeating a change."
      : "The connection to Yahoo IMAP timed out before the session was ready. Try again shortly.");
  }
  if (!connected) {
    if (e.authenticationFailed === true || e.serverResponseCode === "AUTHENTICATIONFAILED") {
      return new MailError("Yahoo rejected the mailbox login. Verify the Yahoo address and app password.");
    }
    return new MailError("Could not establish a secure IMAP session with Yahoo. Try again shortly.");
  }
  if (["NoConnection", "EConnectionClosed", "StateLogout", "ECONNRESET", "EPIPE", "ECONNABORTED"].includes(e.code ?? "")) {
    return new MailError("The IMAP connection closed during the mailbox operation. Check the affected folder before repeating a change.");
  }
  if (e.responseStatus === "NO" || e.responseStatus === "BAD") {
    return new MailError("Yahoo rejected the requested mailbox command. Check the selected folder and its current state.");
  }
  return new MailError("Yahoo could not complete the mailbox operation. Check the affected folder before repeating a change.");
}

// Execute at most once. After a successful login, give Yahoo a short window to
// acknowledge LOGOUT and release the session before force-closing the socket.
export async function withImapSession<T>(client: ImapFlow, operation: (client: ImapFlow) => Promise<T>): Promise<T> {
  let connected = false;
  try {
    await client.connect();
    connected = true;
    return await operation(client);
  } catch (error) {
    throw sessionError(error, connected);
  } finally {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (connected && client.usable) {
        await Promise.race([client.logout(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]);
      }
    } catch {
      // The command may already have completed before Yahoo closed the socket.
    } finally {
      clearTimeout(timer);
      client.close();
    }
  }
}

async function withConnection<T>(env: MailEnvironment, operation: (client: ImapFlow) => Promise<T>): Promise<T> {
  if (!env.YAHOO_EMAIL || !env.YAHOO_APP_PASSWORD) throw new MailError("Yahoo credentials have not been configured.");
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: "imap.mail.yahoo.com", port: 993, secure: true,
    auth: { user: env.YAHOO_EMAIL, pass: env.YAHOO_APP_PASSWORD },
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
    logger: false, disableAutoIdle: true, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  // ImapFlow also emits socket failures outside a pending command. Never log raw protocol data.
  client.on("error", () => {});
  return withImapSession(client, operation);
}

export async function runMail(name: string, args: Record<string, unknown>, env: MailEnvironment) {
  const operation = prepare(name, args);
  return withConnection(env, async client => operation(client, env));
}

export async function checkConnection(env: MailEnvironment) {
  return withConnection(env, async client => {
    await client.mailboxOpen("INBOX", { readOnly: true });
    return { connected: true };
  });
}
