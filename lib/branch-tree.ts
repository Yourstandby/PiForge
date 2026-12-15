/** 短预览：分支导航只需一段文本，不把整条消息（含全文）塞进响应。 */
export function previewText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content.replace(/\s+/g, " ").trim().slice(0, 60);
  if (Array.isArray(content)) {
    const text = (content.find((b) => (b as { type?: string })?.type === "text") as
      | { text?: string }
      | undefined)?.text;
    return (text ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  }
  return "";
}

/**
 * 分支树瘦身：节点只保留 id/parentId/type/role + 预览 label，
 * 不再携带完整 entry（含全部消息正文）。这是单会话响应 ~18MB 的主因之一
 * （tree 与 context.messages 完全重复）。
 */
export function buildBranchTree(entries: Array<Record<string, unknown>>): unknown[] {
  const labels = new Map<string, string>();
  for (const e of entries) {
    if (e.type === "label") {
      const l = e as { targetId: string; label?: string };
      if (l.label) labels.set(l.targetId, l.label);
      else labels.delete(l.targetId);
    }
  }
  type Node = { entry: Record<string, unknown>; children: unknown[]; label: string };
  const nodes = new Map<string, Node>();
  for (const e of entries) {
    const message = e.message as { role?: string; content?: unknown } | undefined;
    const id = String(e.id);
    nodes.set(id, {
      entry: {
        id: e.id,
        parentId: e.parentId,
        type: e.type,
        timestamp: e.timestamp,
        ...(message ? { message: { role: message.role } } : {}),
      },
      children: [],
      label: labels.get(id) ?? (message ? previewText(message) : String(e.type)),
    });
  }
  const roots: unknown[] = [];
  for (const e of entries) {
    const node = nodes.get(String(e.id))!;
    const parent = e.parentId ? nodes.get(String(e.parentId)) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}
