import type { MessageStructureObject } from "imapflow";
import { safeText } from "./common.ts";

function fileName(part: MessageStructureObject) {
  return part.dispositionParameters?.filename || part.parameters?.name;
}

export function isAttachment(part: MessageStructureObject) {
  return part.disposition?.toLowerCase() === "attachment" || Boolean(fileName(part));
}

function* attachments(root: MessageStructureObject | undefined) {
  if (!root) return;
  const pending = [{ node: root, section: root.part || "" }];
  while (pending.length) {
    const { node, section } = pending.pop()!;
    const type = node.type.toLowerCase();
    if (isAttachment(node) || (!type.startsWith("multipart/") && !type.startsWith("text/"))) {
      yield { node, part: section || "1", name: safeText(fileName(node), 200), type };
      // The contents of an attached message are a separate message, not selectable attachments here.
      continue;
    }
    const children = node.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      pending.push({ node: child, section: child.part || (section ? section + "." : "") + (i + 1) });
    }
  }
}

export function attachmentInfo(root: MessageStructureObject | undefined) {
  const files = [];
  for (const file of attachments(root)) {
    if (files.length === 20) return { attachments: files, attachmentsTruncated: true };
    files.push({ part: file.part, name: file.name, type: safeText(file.type, 100), sizeBytes: file.node.size ?? null });
  }
  return { attachments: files, attachmentsTruncated: false };
}

export function pdfPart(root: MessageStructureObject | undefined, part: string) {
  for (const file of attachments(root)) {
    if (file.part !== part) continue;
    if (file.type === "application/pdf" ||
        (file.type === "application/octet-stream" && /\.pdf$/i.test(fileName(file.node) ?? ""))) return file;
    break;
  }
  return null;
}
