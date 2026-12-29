import type { Usage } from "../llm.ts";
import { cacheUsageParts } from "../prompt/cacheControl.ts";
import type { AgentOptions, UsageBucket } from "./types.ts";

/** Update the provider/model bucket and report the same per-request delta to the host. */
export function accountUsage(
  buckets: UsageBucket[], opt: Pick<AgentOptions, "sessionId" | "onUsage">,
  usage: Usage, provider: string, model: string,
): void {
  let bucket = buckets.find((b) => b.provider === provider && b.model === model);
  if (!bucket) {
    bucket = { provider, model, prompt: 0, completion: 0, reasoning: 0, cacheCreation: 0, cacheRead: 0 };
    buckets.push(bucket);
  }
  const cache = cacheUsageParts(usage);
  const delta = {
    prompt: usage.prompt_tokens ?? 0,
    completion: usage.completion_tokens ?? 0,
    reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
    cacheRead: cache.readSeen ? cache.read : 0,
    cacheWrite: cache.creationSeen ? cache.creation : 0,
  };
  bucket.prompt += delta.prompt;
  bucket.completion += delta.completion;
  bucket.reasoning += delta.reasoning;
  if (cache.creationSeen) bucket.cacheCreation = (bucket.cacheCreation ?? 0) + delta.cacheWrite;
  if (cache.readSeen) bucket.cacheRead = (bucket.cacheRead ?? 0) + delta.cacheRead;
  opt.onUsage?.(opt.sessionId ?? "unknown", provider, model, delta);
}
