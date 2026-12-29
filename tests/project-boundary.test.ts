import { test, expect, afterEach, beforeEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleWorkspaceCommands } from "../src/cli/commandWorkspace.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import {
  collectNestedInstructionFiles,
  loadSessionInstructionMemory,
} from "../src/cli/nestedAgents.ts";
import { projectById, checkProjectPath } from "../src/project.ts";
import { Mailbox } from "../src/mailbox/store.ts";
import { createIdentity } from "../src/mailbox/identity.ts";

let root: string;
const path = (name: string) => join(root, name);
const project = (id: string) => projectById(id, path("projects.json"));
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "neo-boundary-")));
  for (const dir of ["a/.git", "a/b", "a/.neo"])
    mkdirSync(path(dir), { recursive: true });
  writeFileSync(
    path("projects.json"),
    JSON.stringify({
      projects: [
        { id: "first", directories: [path("a")] },
        { id: "second", directories: [path("a/b")] },
      ],
    }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("project roots do not import each other's ancestor or nested instructions", () => {
  writeFileSync(path("a/AGENTS.md"), "first-only");
  writeFileSync(path("a/b/AGENTS.md"), "second-only");
  const instructions = loadSessionInstructionMemory(path("a/b"), {
    project: project("second"),
  });
  expect(instructions?.text).toContain("second-only");
  expect(instructions?.text).not.toContain("first-only");
  expect(
    collectNestedInstructionFiles({
      roots: [path("a")],
      touched: ["b/src.ts"],
      project: project("first"),
    }),
  ).toEqual([]);
  symlinkSync(path("a/b"), path("a/.neo/wiki"));
  expect(() => checkProjectPath(project("first"), path("a"))).toThrow(
    "自动记忆",
  );
});

test("native mailbox peers and send route remain scoped even with same-name agents", () => {
  const a = project("first"),
    b = project("second");
  const open = (root: string, sessionId: string, name: string) =>
    createIdentity({ root, sessionId, name, mode: "ask", cwd: root });
  open(a.mailbox, "sales", "Sales");
  open(a.mailbox, "peerA", "Desk");
  open(b.mailbox, "peerB", "Desk");
  const mailbox = new Mailbox({ root: a.mailbox, sessionId: "sales" });
  expect(() => mailbox.send("peerB", "blocked")).toThrow();
  expect(mailbox.send("Desk", "ok").to).toBe("peerA");
  expect(
    new Mailbox({ root: b.mailbox, sessionId: "peerB" }).inboxDepth(),
  ).toBe(0);
});

test("/resume rechecks project directory ownership before adoption and rekeys usage + memory", async () => {
  const p = project("first");
  const sessions = join(p.stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const old = process.env.NEO_SESSIONS_DIR;
  process.env.NEO_SESSIONS_DIR = sessions;
  try {
    const meta = { id: "local" };
    const opt = { sessionId: "local" };
    const ids: string[] = [];
    const ui = {
      width: 80,
      warn: () => {},
      info: () => {},
      blank: () => {},
      success: () => {},
      line: () => {},
    };
    const ctx = {
      meta,
      ui,
      cfg: { project: p, cwd: path("a"), mailbox: {} },
      agent: { opt, messages: [], runSessionStart: async () => {} },
      memory: { setSessionId: (id: string) => ids.push(id) },
    } as unknown as CommandContext;
    const file = join(sessions, "restored.json");
    const persist = (cwd: string) =>
      writeFileSync(
        file,
        JSON.stringify({
          meta: { id: "restored", path: file, cwd },
          messages: [{ role: "user", content: "hello" }],
        }),
      );
    persist(path("a/b"));
    await handleWorkspaceCommands("resume", "restored", [], ctx);
    expect(meta.id).toBe("local");
    expect(ids).toEqual([]);
    persist(path("a"));
    await handleWorkspaceCommands("resume", "restored", [], ctx);
    expect(meta.id).toBe("restored");
    expect(opt.sessionId).toBe("restored");
    expect(ids).toEqual(["restored"]);
  } finally {
    if (old === undefined) delete process.env.NEO_SESSIONS_DIR;
    else process.env.NEO_SESSIONS_DIR = old;
  }
});
