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
  workspaceDir: string; // CLI 执行时的工作目录（绝对路径），可通过 /cd 按话题切换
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
  // creating → idle：新话题的第一条消息是斜杠命令（如 /cd），不执行任务，直接进入可追问状态
  creating: ["active", "idle", "closed"],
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
   * @param botId 处理该消息的 bot ID
   * @param workspaceDir 新建会话时使用的工作目录，已有会话忽略此参数
   * @returns 会话和是否新创建的标志
   * 一个话题创建时选定引擎，之后始终沿用。
   */
  async resolve(
    message: MessageAddress,
    cliId: CliId = 'claude',
    botId = "default",
    workspaceDir = process.cwd(),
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
      workspaceDir,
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
    if (!cliSessionId) throw new Error('CLI 会话 ID 不能为空');
    return this.updateCliSelection(sessionId, cliSessionId);
  }

  async clearCliSessionId(sessionId: string): Promise<Session> {
    return this.updateCliSelection(sessionId, undefined);
  }

  private async updateCliSelection(
    sessionId: string,
    cliSessionId: string | undefined,
  ): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);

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

  /**
   * 切换会话的工作目录
   * 目录变化时会丢弃旧的 CLI 会话 ID：CLI 会话与启动目录绑定，
   * 换目录后无法 resume，下一条任务会在新目录下新建 CLI 会话。
   * @param sessionId Agent OS 会话 ID
   * @param workspaceDir 新的工作目录（调用方需先校验存在）
   * @returns 更新后的会话；目录未变化时原样返回，不触发持久化
   */
  async setWorkspaceDir(
    sessionId: string,
    workspaceDir: string,
  ): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);
    if (!workspaceDir) throw new Error('工作目录不能为空');
    if (current.workspaceDir === workspaceDir) return current;

    // 解构剔除 cliSessionId，让下一轮任务重新建立 CLI 会话
    const { cliSessionId: _previousCliSessionId, ...rest } = current;
    const updated: Session = {
      ...rest,
      workspaceDir,
      updatedAt: this.now().toISOString(),
    };
    const key = sessionKey(updated.botId, updated.chatId, updated.threadId);
    this.sessions.set(key, updated);
    try {
      await this.persist();
    } catch (error) {
      // 持久化失败则回滚内存状态（仅当期间没有被其他更新覆盖）
      if (this.sessions.get(key) === updated) this.sessions.set(key, current);
      throw error;
    }
    return updated;
  }


}

