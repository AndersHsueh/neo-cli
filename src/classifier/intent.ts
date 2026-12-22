import { neighbors } from "./neighbors.ts";
import { TIER_ORDER } from "./types.ts";
import type { ModelTier } from "../config.ts";

/** 判定用户想做的动作。代码、引文与否定分句中的动作不参与投票。 */
export function instruction(raw: string): string {
  const bounded = raw.length > 8192 ? raw.slice(0, 4096) + "\n" + raw.slice(-4096) : raw;
  return bounded.normalize("NFKC").toLowerCase()
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/`[^`\n]*`|"[^"\n]*"|(?<![a-z])'[^'\n]*'(?![a-z])|“[^”\n]*”|「[^」\n]*」/g, " object ")
    .replace(/(?:不要|不需要|不用|无需|不做|别去|别做|暂不|先别|不改|不必|不考虑|\b(?:don['’]t|do not|forget|ignore|no need to)\b)[^,;.。!?\n]{0,100}?(?=只|而是|但是|\b(?:just|instead|only|but)\b|[,;.。!?\n]|$)/g, " ")
    .replace(/(?:https?:\/\/|\b[\w.-]{1,150}\/)[a-z0-9_/.@-]+|\b[\w-]+\.[a-z]{1,8}\b/g, " file ")
    .replace(/\s+/g, " ").trim();
}

export interface Prediction {
  tier: ModelTier;
  reason: string;
  uncertain: boolean;
}

// 动作、对象与约束分开取证。例如“打印并发日志”与“定位并发丢数据”共享主题，任务不同。
export function predict(text: string): Prediction {
  // 日志、界面或工具“显示”了某种现象，是上下文里的陈述，不等于用户让我们输出它。
  const actionText = text.replace(/(?:日志|记录|界面|页面|工具|控制台|终端|报告|屏幕|结果|系统|程序|服务)[^,。;!?]{0,8}?(?:显示|输出|打印)/g, " ");
  const read = /列出|列给|列下|列一下|找出|找所有|查询|查一下|搜[索一下]|打印|输出|显示|统计|多少|有几个|几个(?:文件|测试|目录)|读取|读一下|打开|查看|原样|贴出|前 *\d+ *行|后 *\d+ *行|\b(?:list|show|display|find|locate|grep|search|count|print|read|cat|ls|tail|head|rg|where)\b/.test(actionText);
  const run = /(?:跑|执行|运行|启动|编译|构建)(?:一次|一下|一遍|下|全部|所有|全量|单元|项目|这个|这条|命令|测试|用例|脚本|服务|\s)|\b(?:run|execute|build|start)\s+(?:the |all )?(?:test|suite|lint|server|command|script|object|npm|bun|git|cargo|pytest)|^(?:git|bun|npm|cargo|pytest)\s/.test(text);
  const mechanical = /复制|重命名|改名|替换|拼写|错别字|格式化|\b(?:copy|rename|replace|typo|format|sort)\b/.test(text);
  const explain = /讲下|讲解|区别|解释|说明|含义|什么意思|是什么|原理|怎么用|总结|概括|翻译|\b(?:explain|summarize|translate|what (?:is|does)|how does)\b/.test(text);
  const change = /实现|新增|添加|加[个一上入]|写[个一下出]|编写|补[齐充上个一]|修复|修正|改成|修改|改为|增加|完善|封装|提取|支持|扩展|\b(?:implement|add|create|write|fix|patch|update|extend|extract|handle|convert|build|support)\b/.test(text);
  const concrete = /函数|方法|参数|接口|单测|测试|脚本|按钮|组件|页面|文档|命令|字段|配置|文件|类型|校验|表单|报错|工具|失败|日志|\b(?:file|object|check|function|method|class|tests?|api|endpoint|option|flag|script|button|component|docs?|readme|parser|helper|validation)\b/.test(text);
  const diagnosis = /执行顺序|触发条件|修法|成因|排查|调查|根因|定位|诊断|为什么|追踪|分析|还原|复现|找出.{0,35}(?:错误|偏离|异常|问题|原因)|\b(?:trace|why|diagnose|investigate|debug|root cause|analyze|troubleshoot|reconstruct)\b/.test(text);
  const risk = /事务|重复[执写记提]|吞吐|限流|阻塞|并发|死锁|竞态|不一致|偶发|丢失|丢数据|泄漏|重复扣|雪崩|抖动|生产环境|上线后|线上|超时|瓶颈|中断|回滚|延迟|故障|幂等|跨[库服区时]|漏单|异常|损坏|丢单|高负载|分布式|一致性|多租户|容灾|高可用|\b(?:concurren\w*|races?|deadlocks?|intermittent\w*|sporadic|randomly|stalls?|flaky|leaks?|corruption|latency|outage|production|distributed|consistency|replicas?|replication|rollback|downtime|idempoten\w*|failover|data loss)\b/.test(text);
  const design = /怎么选|设计|架构|重构|迁移|选型|规划|\b(?:architect\w*|redesign|design|refactor|migrat\w*)\b/.test(text);
  const reasoning = /权衡|取舍|证明|推导|利弊|优缺点|多方案|根因|\b(?:trade[ -]?offs?|prove|derive|root cause|pros and cons)\b/.test(text);
  const multi = /跨模块|全链路|端到端|整个系统|从零|兼容性|向后兼容|互相依赖|同时满足|多个版本|新旧|多[条个]路径|\b(?:end[- ]to[- ]end|backwards? compatible|system[- ]wide|across services)\b/.test(text);
  // 不带祈使动词的需求常以“现状 + 期望”或多个互相牵制的条件表述。
  const behavior = /应(?:该|当)|希望|期望|改成|按下|如果.{1,30}就|时.{0,15}(?:就|要|显示|返回)|\b(?:should|instead of|please make|use (?:our|the) existing|when .{1,30}then)\b/.test(text);
  const literal = /字节数|有多大|多少行|第.{1,5}行|原文|原样|哈希值|敲一下|\b(?:exact (?:value|text|contents?)|first line|verbatim|line count|changed? to object)\b/.test(text);
  const contrast = /但|然而|却|又不能|反而|尽管|偶尔|不稳定|\b(?:but|yet|whereas|despite|only (?:under|on|when))\b/.test(text);
  const constraint = /必须|不能|只能|同时|至少|至多|不得|不允许|绝不|仍需|仍要|不丢|保证|\b(?:must|never|guarantee|cannot|at most|at least|without losing)\b/g;
  const constraints = text.match(constraint)?.length ?? 0;
  const investigate = /假设|证据|复现|实验|还原|验证假设|哪一层|如何区分|\b(?:isolate|distinguish|measurements?|reproduce|culprit|hypotheses|narrow down)\b/.test(text);
  const conflict = (contrast && (investigate || constraints >= 2)) ||
    (constraints > 0 && /方案|策略|调度|恢复|权衡|故障|\b(?:strategy|recovery|schedule|algorithm|protocol)\b/.test(text));
  // 英文中的 search、sort、format 也可能只是功能名。只有请求动作才可授予快档。
  const imperative = /^(?:(?:please|just|can you|could you|would you) +)*(?:list|show|display|find|locate|grep|search|count|print|read|cat|ls|tail|head|rg|copy|rename|replace|format|sort)\b/;
  const lookup = run || literal || ((read || mechanical) &&
    (/\p{Script=Han}/u.test(text) || imperative.test(text) || /\b(?:just|then) (?:print|list|show|run|read)\b/.test(text)));
  const solve = /兼顾|如何|保证|防止|解决|避免|怎么|怎样|\b(?:how|prevent|ensure|guarantee|isolate|resolve|figure out)\b/.test(text);
  const hard = conflict || (investigate && diagnosis) || reasoning || /设计(?:实验|方案|系统|架构)|排查|\binvestigate\b/.test(text) || (risk && (diagnosis || change || solve || (design && !lookup))) ||
    (design && (!lookup || change || solve) && !explain) || (multi && (change || solve));
  // 一个请求可以包含多个动作。修复、归因等动作优先于取证时的“读、跑、列”。
  const edit = behavior || change && (!mechanical || /修复|实现|\b(?:add|create|implement)\b/.test(text)) &&
    (!run || /修复|新增|编写|实现|\b(?:fix|implement|add|write)\b/.test(text));
  if (hard) {
    const basis = conflict ? "需区分故障证据或协调多个约束" : reasoning ? "需要证明、权衡或根因分析" :
      risk ? "风险场景下的诊断或变更" : "系统级设计或变更";
    return { tier: "deep_reasoning", uncertain: false, reason: basis };
  }
  const votes = neighbors(text);
  const evidence: Record<ModelTier, number> = {
    fast: literal && !edit && !diagnosis ? 1.6 : lookup && !explain && !edit && !diagnosis ? 1.25 : 0,
    balanced: behavior || (explain && !literal) || (edit && concrete) ? 1.1 : edit || diagnosis ? 0.55 : 0,
    deep_reasoning: risk && !lookup && !explain ? 0.55 : 0,
    default: 0.36,
  };
  const ranked = TIER_ORDER.map(tier => ({ tier, score: evidence[tier] + votes(tier) }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0]!;
  const margin = best.score - ranked[1]!.score;
  // 分差是决策依据，不是经过校准的概率。强证据优先于相似文本的弱冲突。
  // 有风险信号但没有明确读取指令时，不能仅因和读取样例相似就降到 fast。
  if (best.tier === "fast" && risk && !lookup) {
    return { tier: "default", uncertain: true, reason: "风险描述缺少明确的机械操作" };
  }
  const uncertain = best.score < 0.8 || margin < 0.32;
  const tier = best.score < 0.54 || margin < 0.1 ? "default" : best.tier;
  const reason = tier === "default" ? "任务边界不清" :
    tier === "deep_reasoning" ? "系统设计、故障或复杂推理" :
    tier === "fast" ? "机械操作" : "局部开发或解释";
  return { tier, uncertain, reason: `${reason}（近邻与动作评分差 ${margin.toFixed(2)}）` };
}
