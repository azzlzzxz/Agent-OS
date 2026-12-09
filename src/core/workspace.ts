import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

/**
 * 把用户输入的目录解析成规范化的绝对路径（只做路径计算，不访问磁盘）
 * @param input 绝对路径或相对路径
 * @param baseDirectory 相对路径的基准目录，类似 shell 里 cd 的"当前目录"
 * @returns 绝对路径
 */
export function resolveWorkspacePath(
  input: string,
  baseDirectory = process.cwd(),
): string {
  const value = input.trim();
  if (!value) throw new Error("工作目录不能为空");
  return isAbsolute(value) ? resolve(value) : resolve(baseDirectory, value);
}

/**
 * 校验目录存在且确实是文件夹，否则抛出可直接回复给用户的错误
 * 不会自动创建目录，避免手误把任务跑到一个空目录里。
 * @param path 已解析的绝对路径
 */
export async function ensureWorkspaceDirectory(path: string): Promise<void> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`工作目录不存在: ${path}`);
  }
  if (!info.isDirectory()) throw new Error(`工作目录不是文件夹: ${path}`);
}
