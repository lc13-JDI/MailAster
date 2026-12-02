import type { ListResponse } from "imapflow";

type Folder = Pick<ListResponse, "path" | "specialUse" | "flags">;
const localizedNames: Record<string, string[]> = {
  "\\Drafts": ["Drafts", "草稿箱", "草稿"],
  "\\Sent": ["Sent", "Sent Messages", "Sent Items", "已发送", "已发邮件", "已发送邮件", "已發送"],
  "\\Trash": ["Trash", "垃圾箱", "已删除邮件", "已删除"],
};

export function listedFolder(folders: Folder[], role: string): { status: "found"; path: string } | { status: "ambiguous" | "unavailable" | "missing" } {
  const selectable = folders.filter(folder => !folder.flags?.has("\\Noselect"));
  const marked = selectable.filter(folder => folder.specialUse === role);
  const names = localizedNames[role] ?? [role.slice(1)];
  const matches = marked.length ? marked : selectable.filter(folder =>
    !folder.specialUse && names.some(name => name.toLowerCase() === folder.path.toLowerCase()));
  if (matches.length > 1) return { status: "ambiguous" };
  if (matches.length) return { status: "found", path: matches[0].path };
  if (folders.some(folder => folder.path.toLowerCase() === names[0].toLowerCase())) return { status: "unavailable" };
  return { status: "missing" };
}
