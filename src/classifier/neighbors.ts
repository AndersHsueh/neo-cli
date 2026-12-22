import type { ModelTier } from "../config.ts";

// 手工标注的参考任务。评测集单独维护，运行时不读用户历史或测试文件。
const examples: Record<ModelTier, string[]> = {
  fast: [
    "列出工作区所有文件", "执行测试命令", "帮我跑一下 lint", "查看当前版本和分支",
    "打印最后几行日志", "搜索所有引用位置", "读一下 README", "统计代码行数",
    "输出 git diff", "把标题改成新的名字", "修正拼写错误", "格式化这个文件",
    "确认文件是否存在", "显示帮助信息", "打开配置看看", "查一下端口号",
    "list directories", "show git status", "run the tests", "print the last lines",
    "count occurrences", "find all references", "rename this file", "fix a typo",
    "format the source", "read the config", "replace a string", "check the version",
  ],
  balanced: [
    "给这个函数补单元测试", "新增一个命令行选项", "实现分页接口", "修复空值报错",
    "解释这段代码的作用", "写一个解析日期的函数", "给输入加校验", "完善使用文档",
    "给按钮增加加载状态", "更新依赖版本", "提取公共方法", "帮我翻译这段文档",
    "写一个简单脚本", "优化错误提示", "总结这次提交", "这个参数是什么意思",
    "write a helper function", "add unit tests for the parser", "fix a null pointer exception",
    "implement input validation", "explain how this function works", "update documentation",
    "create a command line flag", "add a button", "extract a method", "summarize the changes",
    "translate this paragraph", "handle empty inputs", "review this patch", "implement pagination",
  ],
  default: [
    "帮我弄一下", "有个需求", "这个怎么办", "你有什么想法", "感觉不太对",
    "帮我做一下这个项目", "需要优化", "再看看吧", "我还没想好", "先熟悉一下项目",
    "你好", "有问题", "给点建议", "准备好了吗", "稍后再说", "先别动",
    "help me", "something is wrong", "improve it", "what do you think", "can you help",
    "take a look", "hello", "maybe later", "get familiar with this project", "not sure yet",
  ],
  deep_reasoning: [
    "设计多租户权限架构", "分析偶发死锁的根因", "权衡吞吐和一致性的取舍",
    "定位内存泄漏", "如何实现跨服务事务和补偿", "规划不停机迁移与回滚",
    "推导算法复杂度并证明正确性", "压力上来后延迟飙升是什么原因",
    "找出并发写入丢失更新的竞态", "比较几种架构方案", "重构整个模块并保持向后兼容",
    "排查线上重复扣款", "设计故障恢复机制", "评估分布式缓存一致性",
    "审计权限绕过风险", "为什么只在高负载下偶发失败",
    "design a distributed architecture", "diagnose an intermittent deadlock",
    "investigate a production memory leak", "analyze the root cause of data loss",
    "compare tradeoffs between consistency and latency", "plan a zero downtime migration",
    "prove correctness under concurrent writes", "debug a race condition",
    "redesign the storage layer", "trace a latency regression under load",
    "guarantee idempotency across services", "evaluate failure modes and recovery",
  ],
};

type Vector = Map<string, number>;

// 汉字 unigram + bigram，英文词与词对。对重复 token 取次线性 TF，避免粘贴日志淹没任务。
function terms(text: string): Vector {
  const counts: Vector = new Map();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  let prev = "";
  for (const [word] of text.matchAll(/\p{Script=Han}|[a-z]+/gu)) {
    if (/^(the|this|a|an|to|for|of|and|please|我|的|帮|个|了|一)$/.test(word)) continue;
    add(word);
    if (prev) add(prev + ":" + word);
    prev = word;
  }
  return counts;
}

function buildIndex() {
  const docs = Object.entries(examples).flatMap(([tier, rows]) =>
    rows.map(text => ({ tier: tier as ModelTier, vector: terms(text) })));
  const df = new Map<string, number>();
  for (const { vector } of docs) {
    for (const key of vector.keys()) df.set(key, (df.get(key) ?? 0) + 1);
  }

  function normalize(v: Vector) {
    let norm = 0;
    for (const [key, count] of v) {
      const weight = (1 + Math.log(count)) * Math.log((docs.length + 1) / (1 + (df.get(key) ?? 0)));
      v.set(key, weight);
      norm += weight * weight;
    }
    const length = Math.sqrt(norm);
    if (length) for (const [key, w] of v) v.set(key, w / length);
    return v;
  }

  // 倒排表只访问和查询相交的样本。每类保留最相近的三个，避免样本多的类别天然占优。
  const postings = new Map<string, [number, number][]>();
  docs.forEach(({ vector }, id) => {
    for (const [key, weight] of normalize(vector)) {
      const list = postings.get(key) ?? [];
      list.push([id, weight]);
      postings.set(key, list);
    }
  });
  return (text: string) => {
    const similarity = new Float64Array(docs.length);
    for (const [key, q] of normalize(terms(text))) {
      for (const [id, w] of postings.get(key) ?? []) similarity[id]! += q * w;
    }
    const groups: Record<ModelTier, number[]> = { fast: [], balanced: [], default: [], deep_reasoning: [] };
    similarity.forEach((s, i) => { if (s > 0) groups[docs[i]!.tier].push(s); });
    return (tier: ModelTier) => {
      const [a = 0, b = 0, c = 0] = groups[tier].sort((x, y) => y - x);
      return a + 0.4 * b + 0.2 * c;
    };
  };
}

let index: ReturnType<typeof buildIndex> | undefined;
export function neighbors(text: string) {
  return (index ??= buildIndex())(text);
}
