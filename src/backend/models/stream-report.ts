import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ChatProtocol, UsageReport } from '../../shared/model-config';

type Fields = Record<string, unknown>;
function isObject(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function fields(value: unknown): Fields { return isObject(value) ? value : {}; }
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Observe SDK-decoded provider events before Pi fills missing counters and normalizes stop reasons.
export class StreamReport {
  usage: UsageReport | null = null;
  terminal?: string;
  code?: string;
  private invalid = false;
  private started = false;
  private reason?: string;
  private blocks = new Map<number, unknown>();
  private chatCalls = new Map<number, { id: string; name: string; hasArguments: boolean }>();
  private callIds = new Set<string>();

  constructor(private api: ChatProtocol) {}

  private counts(values: Partial<Record<Exclude<keyof UsageReport, 'source'>, unknown>>) {
    const counts = Object.fromEntries(Object.entries(values).map(([key, raw]) => [key, count(raw)]));
    if (!Object.values(counts).some(value => value !== undefined)) return;
    if (!this.usage) this.usage = { source: 'provider', ...counts };
    else for (const [key, value] of Object.entries(counts)) {
      if (value !== undefined) Object.assign(this.usage, { [key]: value });
    }
  }

  observe(raw: unknown) {
    const event = fields(raw);
    const type = event.type;
    switch (this.api) {
      case 'openai-responses': {
        if (this.terminal) this.invalid = true;
        if (typeof type !== 'string' || !['response.completed','response.incomplete','response.failed','response.cancelled','error'].includes(type)) return;
        const response = fields(event.response), usage = fields(response.usage);
        const code = event.code ?? fields(response.error).code;
        if (typeof code === 'string') this.code = code;
        this.terminal = type;
        if (type === 'response.completed' && response.status !== 'completed') this.invalid = true;
        const details = fields(usage.input_tokens_details);
        this.counts({
          input: usage.input_tokens, output: usage.output_tokens, total: usage.total_tokens,
          cacheRead: details.cached_tokens, cacheWrite: details.cache_write_tokens ?? details.cache_creation_input_tokens,
          reasoning: fields(usage.output_tokens_details).reasoning_tokens
        });
        break;
      }
      case 'openai-completions': {
        if (event.error || !Array.isArray(event.choices) || event.choices.length > 1) { this.invalid = true; return; }
        const choice = fields(event.choices[0]);
        if (event.choices.length && (this.terminal || (choice.index != null && choice.index !== 0))) this.invalid = true;
        // Pi can merge distinct calls on a repeated index or id and treats missing JSON as {}.
        const calls = fields(choice.delta).tool_calls;
        if (calls != null && !Array.isArray(calls)) this.invalid = true;
        if (Array.isArray(calls)) for (const call of calls) {
          const item = fields(call), index = count(item.index), fn = fields(item.function);
          if (index === undefined || item.custom || (fn.arguments != null && typeof fn.arguments !== 'string')) {
            this.invalid = true;
            return;
          }
          const previous = this.chatCalls.get(index);
          if (!previous) {
            if (typeof item.id !== 'string' || typeof fn.name !== 'string' || this.callIds.has(item.id)) {
              this.invalid = true;
              return;
            }
            this.callIds.add(item.id);
            this.chatCalls.set(index, { id: item.id, name: fn.name, hasArguments: !!fn.arguments?.trim() });
          } else {
            if ((item.id && item.id !== previous.id) || (fn.name && fn.name !== previous.name)) this.invalid = true;
            if (fn.arguments?.trim()) previous.hasArguments = true;
          }
        }
        if (typeof choice.finish_reason === 'string') this.terminal = choice.finish_reason;
        const usage = fields(event.usage ?? choice.usage);
        this.counts({
          input: usage.prompt_tokens, output: usage.completion_tokens, total: usage.total_tokens,
          cacheRead: fields(usage.prompt_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens,
          reasoning: fields(usage.completion_tokens_details).reasoning_tokens
        });
        break;
      }
      case 'anthropic-messages': {
        if (this.terminal || (!this.started && type !== 'message_start')) this.invalid = true;
        if (type === 'message_start' || type === 'message_delta') {
          const message = type === 'message_start' ? fields(event.message) : event;
          const usage = fields(message.usage);
          // Delta counters are cumulative. input_tokens excludes both cache classes.
          this.counts({ input: usage.input_tokens, output: usage.output_tokens,
            cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens,
            reasoning: fields(usage.output_tokens_details).thinking_tokens });
          if (type === 'message_start') {
            if (this.started) this.invalid = true;
            this.started = true;
            // Pi 1.6.1 dereferences message_start.usage even on a relay omitting all fields.
            message.usage ??= {};
          } else {
            const reason = fields(event.delta).stop_reason;
            if (typeof reason === 'string') this.reason = reason;
          }
        } else if (type === 'message_stop') {
          this.terminal = this.reason;
          if (!this.reason || this.blocks.size) this.invalid = true;
        } else {
          const index = count(event.index);
          if (index === undefined || this.reason) { this.invalid = true; return; }
          if (type === 'content_block_start') {
            const block = fields(event.content_block);
            if (this.blocks.has(index) || (block.type === 'tool_use' && (!isObject(block.input) || Object.keys(block.input).length))) this.invalid = true;
            this.blocks.set(index, block.type);
          } else if (!this.blocks.has(index)) this.invalid = true;
          else if (type === 'content_block_stop') this.blocks.delete(index);
          else if (fields(event.delta).type === 'input_json_delta' && this.blocks.get(index) !== 'tool_use') this.invalid = true;
        }
        break;
      }
      case 'google-generative-ai': {
        if (event.error || fields(event.promptFeedback).blockReason) this.invalid = true;
        const candidates = event.candidates;
        if (Array.isArray(candidates) && candidates.length) {
          const candidate = fields(candidates[0]);
          if (candidates.length > 1 || this.terminal || (candidate.index != null && candidate.index !== 0)) this.invalid = true;
          const parts = fields(candidate.content).parts;
          if (Array.isArray(parts)) for (const part of parts) {
            const call = fields(fields(part).functionCall);
            if (call.args !== undefined && !isObject(call.args)) this.invalid = true;
            if (typeof call.id === 'string') {
              if (this.callIds.has(call.id)) this.invalid = true;
              this.callIds.add(call.id);
            }
          }
          if (typeof candidate.finishReason === 'string') this.terminal = candidate.finishReason;
        }
        const usage = fields(event.usageMetadata);
        this.counts({ input: usage.promptTokenCount, output: usage.candidatesTokenCount, total: usage.totalTokenCount,
          cacheRead: usage.cachedContentTokenCount, reasoning: usage.thoughtsTokenCount });
        break;
      }
    }
  }

  complete(message: AssistantMessage) {
    const finish = message.stopReason;
    if (this.invalid || !this.terminal || !['stop', 'length', 'toolUse'].includes(finish)) return false;
    const calls = message.content.filter(p => p.type === 'toolCall');
    if (finish !== 'length' && ((finish === 'toolUse') !== !!calls.length ||
      new Set(calls.map(p => p.id)).size !== calls.length ||
      calls.some(p => typeof p.id !== 'string' || !p.id.trim() || typeof p.name !== 'string' || !p.name.trim() ||
        p.argumentsError || !isObject(p.arguments)))) return false;
    if (finish === 'stop' && !message.content.some(p => p.type === 'text' && p.text.trim())) return false;
    switch (this.api) {
      case 'openai-responses': return this.terminal === (finish === 'length' ? 'response.incomplete' : 'response.completed');
      case 'openai-completions':
        return this.terminal === (finish === 'toolUse' ? 'tool_calls' : finish) &&
          (finish !== 'toolUse' || [...this.chatCalls.values()].every(call => call.hasArguments));
      case 'anthropic-messages': return finish === 'stop' ? ['end_turn', 'stop_sequence'].includes(this.terminal)
        : this.terminal === (finish === 'length' ? 'max_tokens' : 'tool_use');
      case 'google-generative-ai': return this.terminal === (finish === 'length' ? 'MAX_TOKENS' : 'STOP');
    }
  }
}
