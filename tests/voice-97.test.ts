/** issue #97：语音输入（/voice）纯逻辑测试。 */
import { describe, expect, test } from "bun:test";

import { resolveVoiceConfig, DEFAULT_VOICE } from "../src/voice/config.ts";
import {
  checkVoiceAvailability,
  defaultRecordCommand,
  renderRecordCommand,
} from "../src/voice/availability.ts";
import { VoiceController, type VoiceDeps } from "../src/voice/controller.ts";
import { transcribeAudio } from "../src/voice/transcribe.ts";
import { startRecording } from "../src/voice/recorder.ts";

/* ---------------- config ---------------- */

describe("resolveVoiceConfig", () => {
  test("缺省 = 关闭 + 默认值，不抛错", () => {
    expect(resolveVoiceConfig(undefined).config).toEqual(DEFAULT_VOICE);
    expect(resolveVoiceConfig("oops").warnings.length).toBe(1);
    expect(resolveVoiceConfig("oops").config.enabled).toBe(false);
  });

  test("command 后端正确解析", () => {
    const r = resolveVoiceConfig({
      enabled: true,
      auto_submit: true,
      backend: { kind: "command", command: "whisper {file}" },
      language: "zh",
      max_duration_ms: 5000,
    });
    expect(r.config.enabled).toBe(true);
    expect(r.config.autoSubmit).toBe(true);
    expect(r.config.backend).toEqual({ kind: "command", command: "whisper {file}" });
    expect(r.config.language).toBe("zh");
    expect(r.config.maxDurationMs).toBe(5000);
    expect(r.warnings).toEqual([]);
  });

  test("http 后端正确解析，缺字段告警", () => {
    const ok = resolveVoiceConfig({
      backend: { kind: "http", base_url: "https://x/v1", model: "whisper-1", api_key: "k" },
    });
    expect(ok.config.backend).toEqual({
      kind: "http",
      baseUrl: "https://x/v1",
      model: "whisper-1",
      apiKey: "k",
    });
    const bad = resolveVoiceConfig({ backend: { kind: "http", base_url: "x" } });
    expect(bad.config.backend).toBeUndefined();
    expect(bad.warnings.length).toBe(1);
  });

  test("数值越界夹紧 + 非法形状回落", () => {
    const r = resolveVoiceConfig({ max_duration_ms: 1 });
    expect(r.config.maxDurationMs).toBe(5000);
    const weird = resolveVoiceConfig({ backend: 42, record_command: "" });
    expect(weird.warnings.length).toBeGreaterThan(0);
  });
});

/* ---------------- availability ---------------- */

const TTY = {
  isTTY: true,
  stdoutIsTTY: true,
  printMode: false,
  acpMode: false,
  platform: "darwin" as NodeJS.Platform,
  which: () => "/usr/bin/ffmpeg",
};
const backend = { kind: "command" as const, command: "whisper {file}" };

describe("checkVoiceAvailability", () => {
  test("-p / acp / 非 TTY 明确拒绝，且原因可操作", () => {
    expect(checkVoiceAvailability({ ...TTY, printMode: true, cfg: DEFAULT_VOICE }).ok).toBe(false);
    expect(checkVoiceAvailability({ ...TTY, acpMode: true, cfg: DEFAULT_VOICE }).ok).toBe(false);
    expect(checkVoiceAvailability({ ...TTY, isTTY: false, cfg: DEFAULT_VOICE }).ok).toBe(false);
  });

  test("未配置后端给明确说明", () => {
    const r = checkVoiceAvailability({ ...TTY, cfg: DEFAULT_VOICE });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("未配置转写后端");
  });

  test("后端 + 录音手段齐备则 ok，返回模板", () => {
    const r = checkVoiceAvailability({ ...TTY, cfg: { ...DEFAULT_VOICE, backend } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.recordCommand).toContain("ffmpeg");
  });

  test("无录音命令时明确提示", () => {
    const r = checkVoiceAvailability({ ...TTY, which: () => null, cfg: { ...DEFAULT_VOICE, backend } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("录音命令");
  });
});

describe("命令模板渲染", () => {
  test("替换 {file} / {seconds}", () => {
    expect(renderRecordCommand("rec -t {seconds} {file}", "/tmp/a.wav", 120)).toBe("rec -t 120 /tmp/a.wav");
  });
  test("平台默认命令", () => {
    expect(defaultRecordCommand("win32", () => "/x")).toBeNull();
    expect(defaultRecordCommand("linux", (n) => (n === "arecord" ? "/usr/bin/arecord" : null))).toContain("arecord");
  });
});

/* ---------------- transcribe ---------------- */

describe("transcribeAudio", () => {
  test("command 后端：stdout 为转写文本", async () => {
    const r = await transcribeAudio("/tmp/a.wav", backend, "zh", {
      spawn: () => ({
        exitCode: null,
        exited: Promise.resolve(0),
        kill: () => {},
        stdout: new Response("hello world").body as unknown as ReadableStream<Uint8Array>,
        stderr: new Response("").body as unknown as ReadableStream<Uint8Array>,
      }),
    });
    expect(r).toEqual({ ok: true, text: "hello world" });
  });

  test("http 后端：读取 json.text", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ text: "  你好  " }), { status: 200 })) as unknown as typeof fetch;
    const r = await transcribeAudio(
      "/tmp/a.wav",
      { kind: "http", baseUrl: "https://x/v1", model: "m" },
      undefined,
      { fetch: fakeFetch, readFile: async () => new Uint8Array([1, 2, 3]) },
    );
    expect(r).toEqual({ ok: true, text: "你好" });
  });

  test("失败给明确错误，不静默", async () => {
    const r = await transcribeAudio("/tmp/a.wav", backend, undefined, {
      spawn: () => ({
        exitCode: null,
        exited: Promise.resolve(2),
        kill: () => {},
        stdout: new Response("").body as unknown as ReadableStream<Uint8Array>,
        stderr: new Response("boom").body as unknown as ReadableStream<Uint8Array>,
      }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("boom");
  });
});

/* ---------------- controller ---------------- */

function makeDeps(overrides: Partial<VoiceDeps> = {}): VoiceDeps & { notices: string[]; inserts: string[] } {
  const notices: string[] = [];
  const inserts: string[] = [];
  return {
    cfg: { ...DEFAULT_VOICE, enabled: false, backend, recordCommand: "rec {file}" },
    availability: TTY,
    notify: (t) => notices.push(t),
    insertText: (t) => inserts.push(t),
    redraw: () => {},
    ...overrides,
    notices,
    inserts,
  } as VoiceDeps & { notices: string[]; inserts: string[] };
}

describe("VoiceController 状态机", () => {
  test("默认关闭；on 进入 armed；off 回到 disabled", () => {
    const d = makeDeps();
    const v = new VoiceController(d);
    expect(v.state).toBe("disabled");
    expect(v.enable()).toBe(true);
    expect(v.state).toBe("armed");
    v.disable();
    expect(v.state).toBe("disabled");
  });

  test("on 在不可用环境下失败并给原因", () => {
    const d = makeDeps({ availability: { ...TTY, printMode: true } });
    const v = new VoiceController(d);
    expect(v.enable()).toBe(false);
    expect(v.lastError).toContain("-p");
    expect(d.notices.join(" ")).toContain("不可用");
  });

  test("非阻塞：toggle 立即返回；后台转写插入文本", async () => {
    const d = makeDeps({
      start: () => {
        let resolve!: (n: number) => void;
        const exited = new Promise<number>((r) => (resolve = r));
        return {
          filePath: "/tmp/a.wav",
          cancelled: false,
          timedOut: false,
          stop: () => resolve(0),
          cancel: () => resolve(137),
          wait: async () => {
            const code = await exited;
            return code === 137
              ? ({ ok: false, error: "", cancelled: true } as const)
              : ({ ok: true, filePath: "/tmp/a.wav" } as const);
          },
        };
      },
      transcribe: async () => ({ ok: true, text: "转写结果" }),
    });
    const v = new VoiceController(d);
    v.enable();
    v.toggle(); // armed → recording，立即返回
    expect(v.state).toBe("recording");
    v.toggle(); // recording → stop → transcribing
    // 等待后台 consume 完成
    await new Promise((r) => setTimeout(r, 20));
    expect(v.state).toBe("armed");
    expect(d.inserts).toEqual(["转写结果"]);
  });

  test("cancel 取消录音，不插入任何文字", async () => {
    const d = makeDeps({
      start: () => {
        let resolve!: (n: number) => void;
        const exited = new Promise<number>((r) => (resolve = r));
        return {
          filePath: "/tmp/a.wav",
          cancelled: false,
          timedOut: false,
          stop: () => resolve(0),
          cancel: () => {
            resolve(137);
            return;
          },
          wait: async () => {
            const code = await exited;
            return code === 137
              ? ({ ok: false, error: "", cancelled: true } as const)
              : ({ ok: true, filePath: "/tmp/a.wav" } as const);
          },
        };
      },
      transcribe: async () => ({ ok: true, text: "不该插入" }),
    });
    const v = new VoiceController(d);
    v.enable();
    v.beginRecording();
    v.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(v.state).toBe("armed");
    expect(d.inserts).toEqual([]);
  });

  test("autoSubmit 时转写后调用 submit", async () => {
    let submitted = 0;
    const d = makeDeps({
      cfg: { ...DEFAULT_VOICE, enabled: false, backend, recordCommand: "rec {file}", autoSubmit: true },
      start: () => {
        let resolve!: (n: number) => void;
        const exited = new Promise<number>((r) => (resolve = r));
        return {
          filePath: "/tmp/a.wav",
          cancelled: false,
          timedOut: false,
          stop: () => resolve(0),
          cancel: () => resolve(137),
          wait: async () => {
            const code = await exited;
            return code === 137
              ? ({ ok: false, error: "", cancelled: true } as const)
              : ({ ok: true, filePath: "/tmp/a.wav" } as const);
          },
        };
      },
      transcribe: async () => ({ ok: true, text: "x" }),
      submit: () => { submitted += 1; },
    });
    const v = new VoiceController(d);
    v.enable();
    v.beginRecording();
    v.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(submitted).toBe(1);
  });
});

/* ---------------- F8 key mapping / Esc semantics ---------------- */

import { mapKey } from "../src/tui/keys.ts";

describe("F8 语音键映射（issue #97）", () => {
  test("name=f8 与 CSI 序列 \\x1b[19~ 归一为 voice-toggle", () => {
    expect(mapKey({ name: "f8" })).toEqual({ type: "voice-toggle" });
    expect(mapKey({ sequence: "\x1b[19~" })).toEqual({ type: "voice-toggle" });
  });
  test("\\x1bOQ 是 F2，绝不识别为 F8（Boris 评审项 3）", () => {
    expect(mapKey({ sequence: "\x1bOQ" })).not.toEqual({ type: "voice-toggle" });
  });
  test("其它功能键不受影响", () => {
    expect(mapKey({ name: "f5" })).toBeNull();
    expect(mapKey({ sequence: "\r" })).toEqual({ type: "submit" });
  });
});


/* ---------------- Boris 评审回归 ---------------- */

describe("Boris 评审回归", () => {
  test("评审项1：wait() 不提前清超时，max_duration 真正触发 stop", async () => {
    let stopped = false;
    const handle = startRecording({
      template: "fake-rec -t {seconds} {file}",
      maxDurationMs: 15, // 极短，确保定时器先于手动退出触发
      filePath: "/tmp/voice-timeout-test.wav",
      spawn: () => {
        // 进程永不自然退出；只有 stop（超时触发）会 resolve。
        let resolve!: (n: number) => void;
        const exited = new Promise<number>((r) => (resolve = r));
        return {
          exitCode: null,
          exited,
          kill: () => { stopped = true; resolve(0); },
          stdout: new Response("").body as unknown as ReadableStream<Uint8Array>,
          stderr: new Response("").body as unknown as ReadableStream<Uint8Array>,
        };
      },
    });
    await handle.wait();
    expect(stopped).toBe(true);       // 超时确实调用了 stop
    expect(handle.timedOut).toBe(true);
  });

  test("评审项2：转写中 cancel 后不再 insertText 也不 submit", async () => {
    let resolveTranscribe!: (r: { ok: true; text: string }) => void;
    const inserts: string[] = [];
    let submitted = 0;
    const d: VoiceDeps = {
      cfg: { ...DEFAULT_VOICE, enabled: false, backend, recordCommand: "rec {file}" },
      availability: TTY,
      notify: () => {},
      insertText: (t) => inserts.push(t),
      submit: () => { submitted += 1; },
      start: () => {
        let resolve!: (n: number) => void;
        const exited = new Promise<number>((r) => (resolve = r));
        return {
          filePath: "/tmp/a.wav",
          cancelled: false,
          timedOut: false,
          stop: () => resolve(0),
          cancel: () => resolve(137),
          wait: async () => {
            await exited;
            return { ok: true, filePath: "/tmp/a.wav" } as const;
          },
        };
      },
      transcribe: () => new Promise((r) => (resolveTranscribe = r)),
    };
    const v = new VoiceController(d);
    v.enable();
    v.beginRecording();
    v.stop();
    await new Promise((r) => setTimeout(r, 5)); // 让转写进入 await
    expect(v.state).toBe("transcribing");
    v.cancel();                                  // 转写中取消
    resolveTranscribe({ ok: true, text: "迟到结果" }); // 转写此时才返回
    await new Promise((r) => setTimeout(r, 20));
    expect(inserts).toEqual([]);
    expect(submitted).toBe(0);
    expect(v.state).toBe("armed");
  });
});
