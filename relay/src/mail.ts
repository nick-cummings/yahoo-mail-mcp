import type { ImapFlow } from "imapflow";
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
  try {
    await client.connect();
    return await operation(client);
  } catch (error) {
    if (error instanceof MailError) throw error;
    throw new MailError("Yahoo could not complete this mailbox request. Check the connection and credentials.");
  } finally {
    client.close();
  }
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
