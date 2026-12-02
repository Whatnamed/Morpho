import { randomUUID } from 'node:crypto';
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

export function call(name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id: randomUUID(), name, arguments: args };
}

export function scripted(next: (context: TranscriptContext) => AssistantMessage['content'] | Promise<AssistantMessage['content']>): StreamFn {
  return async (model, context) => {
    const content = await next(context);
    const stopReason = content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop';
    const message: AssistantMessage = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content, stopReason,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: { ...message, content: [] } });
    stream.push({ type: 'done', reason: stopReason, message });
    return stream;
  };
}
