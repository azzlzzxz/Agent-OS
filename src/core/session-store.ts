import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { Session } from "./session-manager.js";

export interface SessionStore {
  load(): Promise<Session[]>;
  save(sessions: Session[]): Promise<void>;
}

const SessionSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  chatId: z.string().min(1),
  cliId: z.enum(['claude', 'codex']),
  cliSessionId: z.string().min(1).optional(),
  workspaceDir: z.string().min(1),
  status: z.enum(["creating", "active", "idle", "closed"]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});


function recoverInterruptedSession(session: Session): Session {
  if (session.status !== "creating" && session.status !== "active")
    return session;
  return { ...session, status: "idle" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 给旧版本写入的会话记录补齐缺失字段，再交给 schema 校验
 * - 缺 botId：多 bot 之前的数据，归属到 legacyBotId
 * - 缺 workspaceDir：按工作目录功能之前的数据，用所属 bot 的默认目录，找不到 bot 时退回当前进程目录
 * @returns candidate 待校验的记录；migrated 表示是否补过字段（需要回写文件）
 */
function migrateLegacySession(
  row: unknown,
  legacyBotId: string,
  defaultWorkspaces: Readonly<Record<string, string>>,
): { candidate: unknown; migrated: boolean } {
  if (!isRecord(row)) return { candidate: row, migrated: false };

  const needsBotId = !('botId' in row);
  const needsWorkspace = !('workspaceDir' in row);
  if (!needsBotId && !needsWorkspace) {
    return { candidate: row, migrated: false };
  }

  const candidate: Record<string, unknown> = { ...row };
  if (needsBotId) candidate.botId = legacyBotId;
  const botId =
    typeof candidate.botId === 'string' ? candidate.botId : legacyBotId;
  if (needsWorkspace) {
    candidate.workspaceDir = defaultWorkspaces[botId] ?? process.cwd();
  }
  return { candidate, migrated: true };
}


export class JsonSessionStore implements SessionStore {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly legacyBotId = "default",
    // botId → 默认工作目录，用于迁移缺少 workspaceDir 的旧记录
    private readonly defaultWorkspaces: Readonly<Record<string, string>> = {},
  ) {}

  async load(): Promise<Session[]> {
    let content: string;
    try {
      content = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    const rows: unknown = JSON.parse(content);
    if (!Array.isArray(rows)) {
      throw new Error(`会话文件格式错误: ${this.filePath}`);
    }

    const sessions: Session[] = [];
    let needsCleanup = false;
    for (const row of rows) {
      const { candidate, migrated } = migrateLegacySession(
        row,
        this.legacyBotId,
        this.defaultWorkspaces,
      );
      const result = SessionSchema.safeParse(candidate);
      if (!result.success) {
        needsCleanup = true;
        continue;
      }
      if (migrated) needsCleanup = true; // 迁移过的记录需要回写，下次启动就不用再迁移
      const recovered = recoverInterruptedSession(result.data);
      if (recovered.status !== result.data.status) needsCleanup = true;
      sessions.push(recovered);
    }
    if (needsCleanup) await this.save(sessions);
    return sessions;
  }

  save(sessions: Session[]): Promise<void> {
    const snapshot = JSON.stringify(sessions, null, 2);
    const write = async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tempPath = `${this.filePath}.tmp`;
      await writeFile(tempPath, `${snapshot}\n`, "utf8");
      await rename(tempPath, this.filePath);
    };

    this.writeQueue = this.writeQueue.then(write, write);
    return this.writeQueue;
  }
}
