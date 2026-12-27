/**
 * 协作消息
 * 知道这次任务从谁来、应该交给谁、在哪个项目执行
 */

export interface CollaborationMessage {
  dispatchId: string; // 标识当前这一次投递
  taskId: string; // 标识整项协作
  fromBotId: string;
  toBotId: string;
  round: number; // 当前轮次
  maxRounds: number; // 最大轮次
  workspaceDir: string;
  prompt: string;
}

export function collaborationTurnKey(message: CollaborationMessage): string {
  return `${message.taskId}:${message.round}:${message.toBotId}`;
}

export class CollaborationInbox {
  private readonly messages = new Map<string, CollaborationMessage>();

  register(message: CollaborationMessage): void {
    this.messages.set(message.dispatchId, message);
  }

  consume(
    dispatchId: string,
    toBotId: string,
  ): CollaborationMessage | undefined {
    const message = this.messages.get(dispatchId);
    if (!message || message.toBotId !== toBotId) return undefined;
    this.messages.delete(dispatchId);
    return message;
  }
}
