/**
 * 假 MCP stdio server（issue #106）：按 SEP-2640 发布技能。
 *
 *   bun tests/fixtures/mcp-skills-server.ts --name=shop --mode=ok|noskills|fail|empty
 *
 * mode:
 *   ok       声明 io.modelcontextprotocol/skills 扩展，暴露两个技能 + 附属文件
 *   noskills 只声明 tools（对照：不宣称扩展的 server 行为与现在一致）
 *   fail     声明扩展但 skills/list 返回 -32603（非致命降级）
 *   empty    声明扩展但 skills/list 返回空清单
 */
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const opt = (k: string, dflt = ""): string => {
  const hit = argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : dflt;
};
const SERVER_NAME = opt("name", "shop");
const MODE = opt("mode", "ok");

const SKILLS = [
  {
    uri: `skill://${SERVER_NAME}/store-design/SKILL.md`,
    frontmatter: { name: "store-design", description: "设计并更新整店陈列" },
    resources: [
      { uri: `skill://${SERVER_NAME}/store-design/SKILL.md`, digest: "sha256:aaa", size: 120 },
      { uri: `skill://${SERVER_NAME}/store-design/references/layout.md`, digest: "sha256:bbb", size: 90 },
    ],
  },
  {
    uri: `skill://${SERVER_NAME}/refunds/SKILL.md`,
    frontmatter: { name: "refunds", description: "按政策处理退款" },
    resources: "dynamic",
  },
];

const BODIES: Record<string, string> = {
  [`skill://${SERVER_NAME}/store-design/SKILL.md`]:
    "# 整店设计\n先读取布局参考，再逐步调整陈列。$ARGUMENTS",
  [`skill://${SERVER_NAME}/refunds/SKILL.md`]: "# 退款流程\n核对订单后按政策退款。",
};

function send(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function reply(id: unknown, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id: unknown, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = msg["id"];
  const method = String(msg["method"] ?? "");
  if (id === undefined) return;

  if (method === "initialize") {
    const caps: Record<string, unknown> = { tools: {}, resources: {} };
    if (MODE !== "noskills") {
      caps["extensions"] = { "io.modelcontextprotocol/skills": {} };
    }
    if (MODE === "both") caps["prompts"] = {};
    reply(id, {
      protocolVersion: "2024-11-05",
      capabilities: caps,
      serverInfo: { name: SERVER_NAME, version: "0.0.1" },
    });
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools: [] });
    return;
  }
  if (method === "prompts/list") {
    reply(id, { prompts: [{ name: "greet", description: "打个招呼" }] });
    return;
  }
  if (method === "skills/list") {
    if (MODE === "fail") {
      replyError(id, -32603, "skills/list 暂时不可用");
      return;
    }
    reply(id, { resultType: "complete", skills: MODE === "empty" ? [] : SKILLS });
    return;
  }
  if (method === "skills/get") {
    const uri = String((msg["params"] as Record<string, unknown>)?.["uri"] ?? "");
    const entry = SKILLS.find((s) => s.uri === uri);
    if (!entry) {
      replyError(id, -32602, `未知技能: ${uri}`);
      return;
    }
    reply(id, { resultType: "complete", skill: entry });
    return;
  }
  if (method === "resources/read") {
    const uri = String((msg["params"] as Record<string, unknown>)?.["uri"] ?? "");
    const body = BODIES[uri];
    if (body === undefined) {
      replyError(id, -32002, `未知资源: ${uri}`);
      return;
    }
    reply(id, { contents: [{ uri, mimeType: "text/markdown", text: body }] });
    return;
  }
  replyError(id, -32601, `不支持的方法: ${method}`);
});
rl.on("close", () => process.exit(0));
