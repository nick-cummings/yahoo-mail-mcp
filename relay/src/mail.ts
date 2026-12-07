import type { ImapFlow } from "imapflow";
import { MailError, type MailClient } from "./common.ts";
import { prepareMessage } from "./messages.ts";
import { prepareOrganize } from "./organize.ts";
import { preparePdf, preparePdfDownload } from "./pdf.ts";
import { pdfTools } from "../../shared/pdf-tools.ts";
import { prepareQuery } from "./query.ts";
import { messageTools } from "../../shared/message-tools.ts";
import { organizeTools } from "../../shared/organize-tools.ts";
import { queryTools } from "../../shared/query-tools.ts";

import { TOOLS } from "../../shared/tools.ts";
import { mailFailure } from "./diagnose.ts";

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

// Execute at most once. After a successful login, give Yahoo a short window to
// acknowledge LOGOUT and release the session before force-closing the socket.
export async function withImapSession<T>(client: ImapFlow, operation: (client: ImapFlow) => Promise<T>, readOnly = false): Promise<T> {
  let connected = false;
  try {
    await client.connect();
    connected = true;
    return await operation(client);
  } catch (error) {
    throw mailFailure(error, connected ? "operation" : "connect", readOnly);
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

async function withConnection<T>(env: MailEnvironment, operation: (client: ImapFlow) => Promise<T>, readOnly = false): Promise<T> {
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
  return withImapSession(client, operation, readOnly);
}

export async function runMail(name: string, args: Record<string, unknown>, env: MailEnvironment,
  session: typeof withConnection = withConnection) {
  const readOnly = TOOLS.find(tool => tool.name === name)?.annotations.readOnlyHint === true;
  if (name === "read_pdf_attachment") {
    let download;
    try {
      download = preparePdfDownload(name, args);
    } catch (error) {
      throw mailFailure(error, "validation", true);
    }
    const finish = await session(env, download, true);
    try {
      return await finish();
    } catch (error) {
      throw mailFailure(error, "processing", true);
    }
  }
  let operation;
  try {
    operation = prepare(name, args);
  } catch (error) {
    throw mailFailure(error, "validation", readOnly);
  }
  return session(env, async client => operation(client, env), readOnly);
}

export async function checkConnection(env: MailEnvironment) {
  return withConnection(env, async client => {
    await client.mailboxOpen("INBOX", { readOnly: true });
    return { connected: true };
  }, true);
}
