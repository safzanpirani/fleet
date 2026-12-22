// Both POSIX helpers correlate Cua's newline-delimited MCP replies here.
// A malformed reply for this ID is not a receipt; don't wait for or replay it.
export const CU_PY_READ_RPC = String.raw`
def read_rpc_reply(source, request_id, method):
    while True:
        line = source.readline()
        if not line: return None, None
        try: reply = json.loads(line)
        except ValueError: continue
        if not isinstance(reply, dict) or type(reply.get("id")) is not int or reply["id"] != request_id: continue
        if reply.get("jsonrpc") != "2.0" or ("result" in reply) == ("error" in reply): return None, None
        if "error" in reply:
            err = reply["error"]
            if not isinstance(err, dict) or type(err.get("code")) is not int or not isinstance(err.get("message"), str): return None, None
        else:
            result = reply["result"]
            if not isinstance(result, dict): return None, None
            if method == "tools/call":
                if "content" not in result and "structuredContent" not in result: return None, None
                if "content" in result:
                    content = result["content"]
                    if not isinstance(content, list) or any(not isinstance(part, dict) or not isinstance(part.get("type"), str) or (part["type"] == "text" and not isinstance(part.get("text"), str)) for part in content): return None, None
                if "structuredContent" in result and not isinstance(result["structuredContent"], dict): return None, None
                if "isError" in result and type(result["isError"]) is not bool: return None, None
        return reply, line.decode().strip()
`;

// These fields carry structured execution receipts in Cua's JSON-RPC and CLI forms.
export const CU_REPLY_BRANCHES = ["result", "error", "data", "structuredContent"] as const;

export function cuExecutionUnknown(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  if (node.execution_state === "unknown" || CU_REPLY_BRANCHES.some((field) => cuExecutionUnknown(node[field]))) return true;
  if (!Array.isArray(node.content)) return false;
  for (const part of node.content as unknown[]) {
    if (!part || typeof part !== "object" || !("type" in part) || part.type !== "text" || !("text" in part) || typeof part.text !== "string") continue;
    try { if (cuExecutionUnknown(JSON.parse(part.text))) return true; } catch { /* legacy plaintext */ }
  }
  return false;
}
