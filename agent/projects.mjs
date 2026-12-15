// 项目权限只从本机配置读取。旧 Agent 遇到 review 条目时仍只能浏览。
import fs from 'node:fs';
import path from 'node:path';

export const projectName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function projectAccess(settings) {
  const { allowCoder = false, allowReview = false, workspace, commitBranch } = settings;
  if (typeof allowCoder !== 'boolean' || typeof allowReview !== 'boolean' || (allowCoder && allowReview)) {
    throw new Error('allowCoder 与 allowReview 只能用布尔值，不能同时开启。');
  }
  if ((workspace !== undefined && typeof workspace !== 'boolean') || (workspace && commitBranch !== undefined)) {
    throw new Error('workspace 必须为布尔值，目录模式不支持 commitBranch。');
  }
  return allowCoder ? 'write' : allowReview ? 'review' : 'read';
}

export function directoryMode(settings, root) {
  if (settings.workspace !== undefined) return settings.workspace;
  // Git 工作树的 .git 可以是文件。读取失败或 Git 元数据损坏时，不能降级跳过证据检查。
  return !settings.commitBranch && !fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
}
