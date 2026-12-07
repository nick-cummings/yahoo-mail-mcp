import {
  destructiveHints, folderField, objectSchema, readHints, uidField, uidsField, validityField, writeHints,
} from "./schema.ts";

const folderPath = folderField;
const idempotentWrite = { ...writeHints, idempotentHint: true };
const selected = { folder: folderField, uidValidity: validityField, uid: uidField, uids: uidsField(100) };
const selectionNote = "Supply uid for one message or uids for up to 100 selected messages from the same source folder.";
const confirmation = (description: string) => ({ type: "boolean", const: true, description });

function selectedSchema(extra: Record<string, unknown> = {}, required: string[] = []) {
  return objectSchema({ ...selected, ...extra }, ["uidValidity", ...required]);
}

export const organizeTools = [
  {
    name: "list_folders", title: "List Yahoo folders",
    description: "List Yahoo folder paths, special uses, hierarchy delimiters, available message and unread counts, and UID validity values.",
    annotations: readHints, inputSchema: objectSchema({}),
  }, {
    name: "create_folder", title: "Create a Yahoo folder",
    description: "Create a custom folder by path. For nested folders use the hierarchy delimiter from list_folders. An existing selectable custom folder can be reused.",
    annotations: idempotentWrite, inputSchema: objectSchema({ folder: folderPath }, ["folder"]),
  }, {
    name: "delete_folder", title: "Permanently delete a Yahoo folder",
    description: "Delete a custom folder without subfolders. Obtain approval for the exact folder. The server deletes its contents at execution time, including any mail arriving after the size check. An observed nonempty folder also requires deleteContents. System folders and their descendants are protected.",
    annotations: { ...destructiveHints, idempotentHint: false }, inputSchema: objectSchema({
      folder: folderPath, uidValidity: validityField,
      confirmDelete: confirmation("Approve permanent deletion of this folder, including messages that arrive during deletion."),
      deleteContents: { type: "boolean", default: false, description: "Set to true only with approval to permanently remove existing contents as well." },
    }, ["folder", "uidValidity", "confirmDelete"]),
  }, {
    name: "move_mail", title: "Move selected Yahoo messages",
    description: "Move approved messages into an existing selectable folder. " + selectionNote,
    annotations: destructiveHints, inputSchema: selectedSchema({ destination: folderPath }, ["destination"]),
  }, {
    name: "move_to_review", title: "File selected mail for review",
    description: "Move approved messages into Cleanup Review, creating the folder if needed. " + selectionNote,
    annotations: destructiveHints, inputSchema: selectedSchema(),
  }, {
    name: "move_to_spam", title: "Move selected Yahoo messages to Junk",
    description: "Move approved messages into Yahoo’s designated Junk folder, subject to provider retention. " + selectionNote,
    annotations: destructiveHints, inputSchema: selectedSchema(),
  }, {
    name: "move_to_trash", title: "Move selected Yahoo messages to Trash",
    description: "Move approved messages into Yahoo’s designated Trash folder, subject to provider retention. " + selectionNote,
    annotations: destructiveHints, inputSchema: selectedSchema(),
  }, {
    name: "delete_mail", title: "Permanently delete selected Yahoo messages",
    description: "Permanently remove approved UIDs from the specified folder, bypassing Trash. Confirm the exact selection and permanent deletion with the owner. An unconfirmed UID may already be removed or marked for deletion. " + selectionNote,
    annotations: destructiveHints, inputSchema: selectedSchema({
      confirmPermanent: confirmation("Approve permanent deletion of the specified message UIDs."),
    }, ["confirmPermanent"]),
  }, {
    name: "set_mail_flags", title: "Change read or star status",
    description: "Set read/unread or starred/unstarred status for selected Yahoo messages. Supply read, flagged, or both. " + selectionNote,
    annotations: idempotentWrite, inputSchema: selectedSchema({
      read: { type: "boolean", description: "True marks read. False marks unread." },
      flagged: { type: "boolean", description: "True stars the message. False removes the star." },
    }),
  },
];
