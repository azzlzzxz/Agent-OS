import { randomUUID } from "node:crypto";
import type { SessionStore } from "./session-store.js";
import type { CliId } from "../cli/types.js";

export interface SessionManagerOptions {
  now?: () => Date;
  createId?: () => string;
  store?: SessionStore;
}


/**
 * 会话状态枚举
 * creating：刚从消息创建，还没开始执行；
 * active：任务正在运行；
 * idle：上一轮已经结束，可以接收追问；
 * closed：会话明确结束，同一话题不再接任务。
 */
export type SessionStatus = "creating" | "active" | "idle" | "closed";

export interface Session {
  id: string; //  Agent OS 自己的会话 ID
  botId: string; // bot ID
  threadId: string; // 负责找到飞书话题
  chatId: string; // 划定群聊范围
  cliId: CliId; // 记录以后交给哪个执行引擎，比如 Claude Code 或者 Codex。
  cliSessionId?: string; // 记录 CLI 会话 ID
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MessageAddress {
  messageId: string;
  chatId: string;
  threadId: string;
  rootId: string;
}

export interface ResolvedSession {
  session: Session;
  isNew: boolean;
}

export interface SessionManagerOptions {
  now?: () => Date;
  createId?: () => string;
}

const ALLOWED_TRANSITIONS: Record<SessionStatus, SessionStatus[]> = {
  creating: ["active", "closed"],
  active: ["idle", "closed"],
  idle: ["active", "closed"],
  closed: [],
};

function topicIdOf(message: MessageAddress): string {
  return message.threadId || message.rootId || message.messageId;
}

function sessionKey(botId: string, chatId: string, threadId: string): string {
  return `${botId}:${chatId}:${threadId}`;
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly store?: SessionStore;

  constructor(options: SessionManagerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.store = options.store;
  }

  get size(): number {
    return this.sessions.size;
  }

  get(sessionId: string): Session | undefined {
    return [...this.sessions.values()].find(
      (session) => session.id === sessionId,
    );
  }

  /**
   * 解析消息并获取会话
   * @param message 消息地址
   * @param cliId CLI ID
   * @returns 会话和是否新创建的标志
   * 一个话题创建时选定引擎，之后始终沿用。
   */
  async resolve(
    message: MessageAddress,
    cliId: CliId = 'claude',
      botId = "default",
  ): Promise<ResolvedSession> {
    const threadId = topicIdOf(message);
    const key = sessionKey(botId, message.chatId, threadId);
    const existing = this.sessions.get(key);
    if (existing) return { session: existing, isNew: false };

    const now = this.now().toISOString();
    const session: Session = {
      id: this.createId(),
      botId,
      threadId,
      chatId: message.chatId,
      cliId,
      status: "creating",
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(key, session);
    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === session) this.sessions.delete(key);
      throw error;
    }
    return { session, isNew: true };
  }
  
  /**
   * 转换会话状态
   * @param sessionId Agent OS 会话 ID
   * @param nextStatus 下一个状态
   * @returns 更新后的会话
   */
  async transition(sessionId: string, nextStatus: SessionStatus): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);
    if (!ALLOWED_TRANSITIONS[current.status].includes(nextStatus)) {
      throw new Error(`会话 ${current.status} 不能切换到 ${nextStatus}`);
    }

    const updated: Session = {
      ...current,
      status: nextStatus,
      updatedAt: this.now().toISOString(),
    };
    
    const key = sessionKey(updated.botId, updated.chatId, updated.threadId);
    this.sessions.set(key, updated);
    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === updated) this.sessions.set(key, current);
      throw error;
    }
    return updated;

  }

  /**
   * 从存储中加载会话管理器
   * @param options 会话管理器选项
   * @returns 会话管理器实例
   */
  static async open(options: SessionManagerOptions = {}): Promise<SessionManager> {
    const manager = new SessionManager(options);
    const restored = await options.store?.load() ?? [];
    for (const session of restored) {
      manager.sessions.set(
        sessionKey(session.botId, session.chatId, session.threadId),
        session,
      );
    }
    return manager;
  }

  /**
   * 持久化会话列表
   */
  private async persist(): Promise<void> {
    await this.store?.save([...this.sessions.values()]);
  }

  /**
   * 设置 CLI 会话 ID
   * @param sessionId Agent OS 会话 ID
   * @param cliSessionId CLI 会话 ID
   * @returns 更新后的会话
   */
  async setCliSessionId(
    sessionId: string,
    cliSessionId: string,
  ): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);
    if (!cliSessionId) throw new Error("CLI 会话 ID 不能为空");

    const updated: Session = {
      ...current,
      cliSessionId,
      updatedAt: this.now().toISOString(),
    };
    const key = sessionKey(updated.botId, updated.chatId, updated.threadId);
    this.sessions.set(key, updated);

    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === updated) this.sessions.set(key, current);
      throw error;
    }

    return updated;
  }

}

