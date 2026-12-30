import type { Message } from "../runtime-events";

export function snapshotMessage(message: Message): Message {
  return {
    ...message,
    ...(message.metadata ? { metadata: { ...message.metadata } } : {}),
  };
}

export function snapshotMessages(messages: readonly Message[]): Message[] {
  return messages.map(snapshotMessage);
}
