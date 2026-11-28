/**
 * issue #103 / 评审项 1：只认**子命令位置**的 automation-daemon。
 *
 * 不能用 argv.includes()：`neo -p automation-daemon` 会把提示词当成子命令，
 * 于是本该跑一轮的提示被挂成常驻进程。daemon 启动器的调用形态固定为
 * `neo automation-daemon`，即脚本名之后的第一个参数。
 */
export function isDaemonInvocation(argv: string[]): boolean {
  return argv[0] === "automation-daemon";
}
