// Each public tool schema is used by both the ChatGPT Site and the IMAP relay.
import { messageTools } from "./message-tools.ts";
import { organizeTools } from "./organize-tools.ts";
import { pdfTools } from "./pdf-tools.ts";
import { queryTools } from "./query-tools.ts";

export const TOOLS = [...queryTools, ...messageTools, ...pdfTools, ...organizeTools];
