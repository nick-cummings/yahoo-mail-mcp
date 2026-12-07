// Allow escaped JSON for a UTF-8 draft plus recipients and the private relay envelope.
export const MAX_RPC_BYTES = 128 * 1024;
export const MAX_ENVELOPE_BYTES = MAX_RPC_BYTES + 4096;
export const SERVER_INFO = { name: "yahoo-mail-assistant", title: "Yahoo Mail Assistant", version: "1.3.0" };
