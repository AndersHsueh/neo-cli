/**
 * 标记「当前异步调用链在工作流脚本里」。
 * 脚本能碰到 globalThis，所以启动工具再查一次，禁止脚本里再启动工作流。
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const workflowScript = new AsyncLocalStorage<true>();
