export const folderField = { type: "string", minLength: 1, maxLength: 255, description: "Exact mailbox path from list_folders." };
export const uidField = { type: "integer", minimum: 1, maximum: 4294967295 };
export const uidsField = (max = 100) => ({ type: "array", minItems: 1, maxItems: max, uniqueItems: true, items: uidField });
export const validityField = { type: "string", pattern: "^[1-9][0-9]{0,9}$", description: "Copy uidValidity from the same folder's listing or search result." };
export const readHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const writeHints = { ...readHints, readOnlyHint: false, idempotentHint: false };
export const destructiveHints = { ...readHints, readOnlyHint: false, destructiveHint: true };
export const objectSchema = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", additionalProperties: false, properties, required });
