#!/usr/bin/env bun
/**
 * 独立安装脚本（不依赖 neo 主程序、不改 bootstrap.ts）：
 * 把 GitHub workflow 模板复制进目标仓库的 .github/workflows/，并打印待配 secrets。
 *
 *   bun run scripts/github-install.ts [目标仓库目录] [--force]
 *
 * 默认目标是当前目录。已存在的 workflow 文件默认跳过（--force 覆盖）。
 * 不写 ~/.neo/settings.json，不联网，不改目标仓库的任何源码。
 */
import { existsSync, mkdirSync, copyFileSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const templateDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "templates", "github");
const argv = process.argv.slice(2);
const force = argv.includes("--force");
const targetArg = argv.find((a) => a !== "--force");
const targetRepo = resolve(targetArg ?? process.cwd());
const destDir = join(targetRepo, ".github", "workflows");

if (!existsSync(templateDir)) {
  console.error(`✖ 找不到模板目录 ${templateDir}`);
  process.exit(1);
}
if (!existsSync(targetRepo)) {
  console.error(`✖ 目标目录不存在：${targetRepo}`);
  process.exit(1);
}

mkdirSync(destDir, { recursive: true });
const templates = readdirSync(templateDir).filter((f) => f.endsWith(".yml"));
let copied = 0;
let skipped = 0;
for (const name of templates) {
  const dest = join(destDir, name);
  if (existsSync(dest) && !force) {
    console.log(`· 跳过（已存在）  .github/workflows/${name}`);
    skipped++;
    continue;
  }
  copyFileSync(join(templateDir, name), dest);
  console.log(`✔ 写入  .github/workflows/${name}`);
  copied++;
}

console.log("");
console.log(`完成：复制 ${copied} 个模板，跳过 ${skipped} 个。`);
console.log("下一步：在目标仓库 Settings → Secrets and variables → Actions 里配置：");
console.log("  必填  NEO_API_KEY       OpenAI 兼容网关 API key");
console.log("  必填  NEO_BASE_URL      网关 base URL（如 https://gateway.example.com/v1）");
console.log("  必填  NEO_MODEL         模型 id");
console.log("  可选  NEO_PROVIDER      缺省 github");
console.log("  可选  NEO_TIER          缺省 default");
console.log("  可选  NEO_CLASSIFIER_MODEL");
console.log("  可选  NEO_GITHUB_TOKEN  跨 fork / 需要写权限时的 PAT");
console.log("");
console.log("配置好后，在 issue / PR 评论 @neo + 你的指令即可触发；");
console.log("不想装全部模板的话，只保留需要的那个 .yml 即可。");
