# 删除默认移入垃圾桶，覆盖前先留底 PRD

> 2026-12-22 · 状态：**已实现，待审查合入**
> 基线：v0.5.12（`70879b1b8079944017f824dd018d6bc091822fd9`）
> 关联：GitHub issue #178
> 本版不改 `package.json` 版本，不合入 main，不打 tag。

## 1. 为什么做

neo 没有单独的删除工具，删文件走 shell。2026-12-22 晚，经 ssh 在远端清理时，`rm -rf ...bak-*` 把备份全部删掉。提示词劝告不够，需要执行层兜底。

## 2. 做了什么

1. neo 发起的 `shell` / `monitor` 命令前置 PATH 守卫。常见 `rm`、`find -delete` 改成移走，不直接 unlink。
2. 文件在哪台机器上，就移到那台机器：先尝试可用的系统垃圾桶（`gio trash`、`trash-put`、已有的 `~/.Trash` 或 XDG Trash），否则移到该机器的 `~/temp/neo-trash/`。目录名带 UTC 时间和原路径编码，并写 `.neo-origin`。
3. 真正 unlink 只在用户原文同时满足：提到 `~/temp`（或等价路径）、带清理/删除用语、并且点名了具体文件。路径会先规范化；`~/temp` 与 `~/temp/neo-trash` 自身永不真正删除；文件名按边界匹配，不做裸子串命中。模型自己判断该清理了不算。
4. `write_file` / `edit_file` 覆盖或改写已有文件前，把旧内容复制到 `~/temp/neo-trash/`。会覆盖已有目标的 `cp` 同样先留底。留底失败则停，不改原文件。
5. 移动失败时报告失败，原文件留在原地，不改回直接删除。
6. `ssh host …` 会把同一套守卫装到远端 HOME，再执行远端命令。远端删除落在远端垃圾桶或远端 `~/temp/neo-trash/`。ssh 选项按 argv 原样传递；远端脚本先写临时文件再原子替换。用户原文只通过环境变量传递，并截到 4096 字符；ssh 仅在原文含 `temp` 时带上这段文本。

用户自己输入的 `!cmd` 不套这层守卫。hooks、drive 检查命令也不套。

## 3. 验收

见 `tests/trash-guard-178.test.ts`。无真实远端时，用假 `ssh` 在另一份 HOME 里执行被改写后的远端命令，并检查日志里出现远端守卫标记。

## 4. 拦不住的路径

不宣称拦得住所有删除写法。当前明确拦不住：

- `/bin/rm`、`/usr/bin/rm`、`command rm` 若写成绝对路径（`command rm` 仍走 PATH，绝对路径不走）
- `unlink`、`rmdir`、Python/`os.remove`、`perl unlink`、编辑器删文件
- `git clean`、`git checkout --`、包管理器自己的清理
- shell 重定向覆盖（`>`、`tee`）
- `mv` 覆盖已有目标
- `scp` / `rsync` 覆盖
- `find -exec rm` 以外、自己拼出来的删除
- Windows `cmd` / PowerShell 的 `del` / `Remove-Item`（本轮不改写 Windows shell；`write_file` / `edit_file` 留底仍做）
- 远端登录 shell 若不能执行 POSIX 守卫脚本（例如部分 fish 环境）
- 用户 `!rm` 直通

## 5. 对普通 shell 的影响

- 管道本身不改写。`echo hi | cat` 仍按原样跑。
- `rm -rf dist`、构建产物清理如果走 neo 的 shell 工具，会变成移进垃圾桶或 `~/temp/neo-trash/`，磁盘空间不会立刻释放。需要真正腾出空间时，要由用户明文点名清理 `~/temp` 里的对应文件。
- `xargs rm` 会走到 PATH 里的守卫 `rm`，同样是移走而不是 unlink。
