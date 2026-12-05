/**
 * 报告渲染。纯字符串拼装，无 I/O，方便单测与后续换 UI。
 *
 * 输出的底线：不确定的事不说成确定的。
 * - certain/likely/window/unattributed 四档全部显式标注；
 * - 归因不到就写“shell 行为，无法逐文件归因”，并列出本轮命令原文供人自己看。
 */
import { CONFIDENCE_LABEL, CONFIDENCE_MARK, CONFIDENCE_ORDER, confidenceLabel, summarizeConfidence } from './attribution.js';
import { detectSymptoms } from './symptoms.js';
import { homeDir } from './config.js';

const KIND_LABEL = {
  created: '新建',
  deleted: '删除',
  modified: '修改',
  moved: '移动',
};

const RECYCLE_LABEL = {
  restorable: '回收站可恢复',
  'not-in-recycle': '不在回收站',
  unknown: '回收站无法判定',
};

function recycleMarkOf(status) {
  if (status === 'restorable') return ' ♻';
  if (status === 'not-in-recycle') return ' ✗';
  if (status === 'unknown') return ' ?';
  return '';
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 路径归一化，只用于比较：统一分隔符、去尾斜杠、大小写不敏感。 */
function normalizeForCompare(value) {
  return String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** path 是否落在 rootPath 之下（含等于）。 */
function isUnder(pathValue, rootPath) {
  const p = normalizeForCompare(pathValue);
  const r = normalizeForCompare(rootPath);
  if (!p || !r) return false;
  return p === r || p.startsWith(`${r}\\`);
}

/**
 * 本轮命令里提到、但不在任何观测根之下的绝对路径。
 *
 * 这是唯一能覆盖“根外发生了什么”的线索：不扫盘，只读命令行文本，
 * 所以它说的是“命令提到过”，不是“磁盘上真的变了”。
 */
/**
 * 空设备不是文件。旧记录里已经存了 `\dev\null` 这类噪声，读的时候一并丢掉。
 * 只比对最后一段名字：`\/dev\/null`、`\\dev\\null`、`NUL` 都算空设备。
 */
const DEVICE_NAMES = new Set(['null', 'stdout', 'stderr', 'tty', 'nul', 'con', 'prn', '$null']);

function isDeviceLike(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return false;
  if (DEVICE_NAMES.has(raw)) return true;
  const name = raw.split(/[\\/]+/).filter(Boolean).pop() || '';
  return DEVICE_NAMES.has(name);
}

/**
 * 权限、所有权与属性位类命令。
 *
 * 它们改的是安全描述符（ACL / IL）、所有者或文件属性位 —— 这些都不影响
 * `size` 与 `mtime`，所以快照 diff 一条也看不见。能做的是把「执行过」记下来，
 * 让「没有文件变更」不被误读成「什么都没动过」。
 */
export const PERMISSION_VERBS = new Set([
  'icacls', 'cacls', 'takeown', 'attrib', 'cipher', 'chmod', 'chown', 'chgrp',
  'setfacl', 'set-acl', 'setacl',
]);

// 经 `cmd /c`、`pwsh -c` 或脚本宿主包一层时，verb 记的是宿主名，
// 只能从命令原文里认出权限类命令。
const PERMISSION_RE = /\b(icacls|cacls|takeown|attrib|cipher|chmod|chown|chgrp|setfacl|Set-Acl)\b/i;

export function permissionCalls(record) {
  const calls = Array.isArray(record?.calls) ? record.calls : [];
  return calls.filter((call) => {
    const verb = String(call?.verb || '').toLowerCase();
    if (PERMISSION_VERBS.has(verb)) return true;
    return PERMISSION_RE.test(String(call?.excerpt || ''));
  });
}

export function outsideRootPaths(record, options = {}) {
  // 只列写调用：读调用（ls / cat / 日志查看）的命令文本里也满是路径，
  // 但那些路径没被改动，列出来是 40% 的噪声。加 includeRead 才把只读调用也算进来。
  const onlyMutating = options.includeRead !== true;
  const calls = Array.isArray(record?.calls) ? record.calls : [];
  const roots = Array.isArray(record?.roots) ? record.roots : [];
  const rootPaths = roots.map((root) => root?.path).filter((p) => typeof p === 'string' && p);
  const map = new Map();
  for (const call of calls) {
    if (onlyMutating && call.mutating !== true) continue;
    const paths = Array.isArray(call?.paths) ? call.paths : [];
    if (paths.length === 0) continue;
    const label = `${call.name || 'tool'}${call.verb ? ` · ${call.verb}` : ''}`;
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw) continue;
      if (isDeviceLike(raw)) continue;
      if (rootPaths.some((rootPath) => isUnder(raw, rootPath))) continue;
      const key = normalizeForCompare(raw);
      if (!key) continue;
      let item = map.get(key);
      if (!item) {
        item = { path: raw, count: 0, tools: [], at: call.at ?? null };
        map.set(key, item);
      }
      item.count += 1;
      if (!item.tools.includes(label)) item.tools.push(label);
    }
  }
  return [...map.values()];
}

function formatClock(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatDay(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClock(ms)}`;
}

/** 敏感文件名：目录保留，名字本身换成 ***。 */
const SENSITIVE_FILE_RE = /^(?:\.env(?:\.[\w.-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|kubeconfig|credentials?\.json|secrets?\.(?:ya?ml|json|txt|ini)|[^\\/]*\.(?:pem|key|p12|pfx|kdbx))$/i;
/** 敏感目录：这之后的一切都不显示。 */
const SENSITIVE_DIR_RE = /[\\/](?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker)(?:[\\/]|$)/i;
/** 文本版：把敏感目录之后到空白之前整段抹掉。 */
const SENSITIVE_DIR_TEXT_RE = /([\\/](?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker)[\\/])[^\s"']*/gi;
const SENSITIVE_FILE_TEXT_RE = /\b[^\s"'|]*\.(?:pem|key|p12|pfx|kdbx)\b/gi;

/**
 * 敏感路径打码，与 maskHome 独立、始终生效。
 *
 * 家目录打码是为了报告好看；这一层是为了别把「这台机器上有哪些密钥文件」写进报告、
 * 面板和 agent 工具返回里——路径本身就是信息。
 */
function maskSecret(text) {
  const raw = String(text ?? '');
  if (!raw) return raw;
  const dirHit = SENSITIVE_DIR_RE.exec(raw);
  if (dirHit && dirHit.index >= 0) {
    const cut = dirHit.index + dirHit[0].length;
    return `${raw.slice(0, cut)}***`;
  }
  const parts = raw.split(/([\\/])/);
  const name = parts.length > 0 ? parts[parts.length - 1] : '';
  if (name && SENSITIVE_FILE_RE.test(name)) {
    parts[parts.length - 1] = '***';
    return parts.join('');
  }
  return raw;
}

export function maskPath(p, enabled) {
  return maskSecret(maskHomePath(p, enabled));
}

/** 只做敏感名打码：给相对路径这类没有家目录前缀的场合用。 */
export function maskSensitive(text) {
  return maskSecret(text);
}

function maskHomePath(p, enabled) {
  if (!enabled) return p;
  const home = homeDir();
  if (!home) return p;
  const text = String(p ?? '');
  const lower = text.toLowerCase();
  const homeLower = home.toLowerCase();
  // 必须有分隔符边界：C:\Users\Al 不能把 C:\Users\Alice 打成 ~ice
  if (lower === homeLower) return '~';
  return lower.startsWith(`${homeLower}\\`) ? `~${text.slice(home.length)}` : text;
}

/** 命令原文里也可能带家目录路径与密钥文件名，一并打码。 */
function maskText(text, enabled) {
  const masked = maskHomeText(text, enabled)
    .replace(SENSITIVE_DIR_TEXT_RE, '$1***')
    .replace(SENSITIVE_FILE_TEXT_RE, '***');
  return maskSecret(masked);
}

function maskHomeText(text, enabled) {
  if (!enabled) return text;
  const home = homeDir();
  const raw = String(text ?? '');
  if (!home || !raw) return raw;
  const body = home.replace(/[.*+?^${}()|[\]\]]/g, '\\$&');
  return raw.replace(new RegExp(`${body}(?=$|[\\/\\s"'])`, 'gi'), '~');
}

function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function absOfChange(change) {
  if (change.abs) return change.abs;
  if (change.root && change.rel) return `${change.root}\\${change.rel}`;
  return change.rel || '';
}

/**
 * 会话短标：宿主默认把 session.id 编成 `session-N`，前缀 `session-` 无区分度，
 * 只保留编号成 `#N`；人为标记（unknown/anonymous/manual-scan）原样保留；
 * 其余任意 id（含 uuid）取前 8 位。
 */
function shortSession(id) {
  const s = String(id ?? '');
  if (!s) return '—';
  if (s === 'unknown' || s === 'anonymous' || s === 'manual-scan') return s;
  if (s.startsWith('session-')) {
    // 形如 session-01c4eb63-06ec-4084-... 只取第一段，别把整串 UUID 摊在标题里
    const rest = s.slice(8);
    const head = rest.split('-')[0] || rest;
    return `#${head.slice(0, 8)}`;
  }
  const compact = s.replace(/[^0-9a-zA-Z_-]/g, '');
  return compact.slice(0, 8) || s.slice(0, 8);
}

export function renderChatLine(record) {
  const counts = record?.counts || {};
  const total = counts.total || 0;
  if (total === 0) {
    const mutating = (Array.isArray(record?.calls) ? record.calls : []).filter((call) => call.mutating).length;
    if (mutating > 0) {
      return `本轮观测根内没有文件变更，但执行过 ${mutating} 条写操作——改动可能落在观测根之外。\n/aftermath report 看它碰过哪些路径。`;
    }
    return '本轮未观测到文件变更。';
  }
  const parts = [];
  for (const kind of ['deleted', 'created', 'modified', 'moved']) {
    const n = counts[kind] || 0;
    if (n > 0) parts.push(`${KIND_LABEL[kind]} ${n}`);
  }
  const weak = (counts.confidence?.window || 0) + (counts.confidence?.unattributed || 0);
  const tail = weak > 0 ? `，其中 ${weak} 处仅时间窗可对应` : '';
  return `本轮观测到 ${total} 处文件变更（${parts.join(' · ')}）${tail}。\n/aftermath report 看逐条明细与归因。`;
}

/**
 * 报告健康度：这份报告本身可信到什么程度。
 * 只说能算出来的事实（耗时、覆盖量、区间可用性、截断），不评价、不给分。
 */
function renderHealth(record, extra = {}) {
  const health = record?.health;
  if (!health || typeof health !== 'object') return [];
  const confidence = record?.counts?.confidence || {};
  const total = ['certain', 'likely', 'window', 'unattributed'].reduce((sum, key) => sum + (confidence[key] || 0), 0);
  const pct = (n) => (total > 0 ? `${Math.round((n / total) * 100)}%` : '—');
  const intervals = health.intervals || {};

  const lines = [];
  lines.push('## 报告健康度');
  lines.push('');
  if (Number.isFinite(health.scanMs)) {
    lines.push(`- 快照耗时：本轮结束这次扫描 ${health.scanMs} ms，覆盖 ${health.roots ?? 0} 个根 / ${health.scanned ?? 0} 个条目`);
  }
  if (total > 0) {
    const parts = ['certain', 'likely', 'window', 'unattributed']
      .map((key) => `${CONFIDENCE_MARK[key]}${CONFIDENCE_LABEL[key]} ${confidence[key] || 0}（${pct(confidence[key] || 0)}）`);
    lines.push(`- 归因分布：${parts.join(' · ')}`);
  }
  if ((confidence.window || 0) > 0) {
    const weakList = (record?.changes || []).filter((c) => c?.attribution?.confidence === 'window');
    const inInterval = weakList.filter((c) => String(c?.attribution?.how || '').startsWith('call-interval')).length;
    if (weakList.length > 0) {
      lines.push(`- 时间证据：${inInterval} 处 mtime 落在某次调用的起止区间内，${weakList.length - inInterval} 处只落在整轮宽窗`);
    }
  }
  if (Number.isFinite(intervals.timed)) {
    if (intervals.timed > 0) {
      const open = Math.max(0, intervals.timed - (intervals.closed ?? 0));
      const openNote = open > 0 ? `，其中 ${open} 次没等到结果、区间按回合结束时刻封口` : '';
      const overlapNote = intervals.overlaps > 0
        ? `；${intervals.overlaps} 对区间重叠，重叠时取最窄的那个`
        : '';
      if (Number(health.ambiguousResults) > 0) {
        lines.push(`- 配对歧义：${health.ambiguousResults} 次结果是并行回来、无法唯一确定归属，这些调用的结束时刻不可靠`);
      }
      lines.push(
        `- 调用区间：${intervals.calls ?? 0} 次调用、${intervals.mutating ?? 0} 次写操作，`
        + `${intervals.closed ?? 0}/${intervals.timed} 拿到起止时刻（容差 ${intervals.slackMs ?? 0} ms）${openNote}${overlapNote}`,
      );
    } else {
      lines.push('- 调用区间：本轮没有可用的调用时刻，时间证据只到回合宽窗这一级');
    }
  }
  if (Array.isArray(intervals.unknownTools) && intervals.unknownTools.length > 0) {
    const names = intervals.unknownTools.slice(0, 5).join(', ');
    const more = intervals.unknownTools.length > 5 ? '…' : '';
    lines.push(`- 未知工具：${intervals.unknownTools.length} 种工具名不在已知写/读名单里（${names}${more}），写操作靠命令内容判定`);
  }
  if (record?.callsTruncated) {
    lines.push('- 调用列表：本轮调用太多，只保留了写操作和最近 20 条只读调用');
  }
  if (health.truncated) {
    lines.push(`- 未列全：本次只列出前 ${health.listed ?? 0} 条，其余 ${Math.max(0, (health.changed ?? 0) + (record?.counts?.moved || 0) - (health.listed ?? 0))} 条未逐条展开`);
  }
  lines.push('');
  return lines;
}

export function renderTurnReport(record, options = {}) {
  const maskHome = options.maskHome !== false;
  const changes = Array.isArray(record?.changes) ? record.changes : [];
  const roots = Array.isArray(record?.roots) ? record.roots : [];
  const counts = record?.counts || {};
  const confidence = counts.confidence || summarizeConfidence(changes);

  const lines = [];
  lines.push(`# 第 ${record?.turn ?? '?'} 轮 · ${formatDay(record?.at)} · 会话 ${shortSession(record?.session)}`);
  lines.push('');

  if (record?.truncated || record?.changesTruncated) {
    const limit = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? `（上限 ${options.maxEntries} 条）` : '';
    lines.push(`> **本轮超出预算**${limit}：条目太多，扫描只覆盖了一部分，变更表按前 ${changes.length} 条列出。`);
    lines.push('> 这也是“漏掉某些变更”的常见原因；需要看全就把观测范围缩小，或在设置里调大上限。');
    lines.push('');
  }

  if (Number.isInteger(options.corrupt) && options.corrupt > 0) {
    lines.push(`> **记录没读全**：跳过 ${options.corrupt} 行损坏记录（详情在状态目录的 corrupt.log），本轮变更可能不是全部。`);
    lines.push('');
  }

  const incomplete = roots.filter((root) => root.complete === false || root.ok === false);
  if (incomplete.length > 0) {
    const names = incomplete.map((root) => root.id || '?').join('、');
    lines.push(`> **本轮观测不完整**（${names} 没扫全）：这些根下的变更没有列出来，也没有算成删除。`);
    lines.push('> 常见原因：条目数超上限、某个子目录读不到。可以在设置里加大上限或缩小观测范围。');
    lines.push('');
  }

  if (changes.length === 0) {
    lines.push(`观测范围内没有文件变更（${roots.map((r) => maskPath(r.path, maskHome)).join('、') || '无可用根'}）。`);
    const mutating = (Array.isArray(record?.calls) ? record.calls : []).filter((call) => call.mutating);
    if (mutating.length > 0) {
      lines.push('');
      lines.push(`不过这一轮执行过 ${mutating.length} 条写操作；观测根内没有变化，意味着改动可能落在根外。命令原文：`);
      lines.push('');
      for (const call of mutating.slice(0, 5)) {
        lines.push(`- \`${cell(call.name || 'tool')}\` ${cell(call.excerpt || '')}`);
      }
      if (mutating.length > 5) lines.push(`- ……另有 ${mutating.length - 5} 条未列出`);
    } else {
      lines.push('');
      lines.push('这一轮也没有执行过写操作（可能只是问了几句或读了文件）。');
    }
    const permQuiet = permissionCalls(record);
    if (permQuiet.length > 0) {
      const verbs = [...new Set(permQuiet.map((call) => call.verb).filter(Boolean))].join('、');
      lines.push('');
      lines.push(
        `其中 ${permQuiet.length} 条是权限、所有权或属性类命令${verbs ? `（${verbs}）` : ''}——它们不改文件大小与修改时间，` +
          '所以上面「没有文件变更」不代表没动过权限；改到了哪些文件，快照看不出来。',
      );
    }
    lines.push('');
  } else {
    const parts = [];
    for (const kind of ['deleted', 'created', 'modified', 'moved']) {
      const n = counts[kind] || 0;
      if (n > 0) parts.push(`${KIND_LABEL[kind]} ${n}`);
    }
    lines.push(`共 ${counts.total ?? changes.length} 处变更：${parts.join(' · ')}`);
    lines.push('');
    lines.push(
      `归因：${CONFIDENCE_ORDER.map((key) => `${CONFIDENCE_MARK[key]}${CONFIDENCE_LABEL[key]} ${confidence[key] || 0}`).join(' · ')}`,
    );
    lines.push('');

    const byRoot = new Map();
    for (const change of changes) {
      const key = change.rootId || change.root || '?';
      if (!byRoot.has(key)) byRoot.set(key, []);
      byRoot.get(key).push(change);
    }

    for (const [rootId, list] of byRoot) {
      const root = roots.find((r) => r.id === rootId) || { id: rootId, path: list[0]?.root };
      lines.push(`## ${rootId}（${maskPath(root.path || '', maskHome)}）`);
      lines.push('');
      lines.push('| 变更 | 条目 | 大小 | mtime | 归因 | 依据 |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const change of list) {
        const attr = change.attribution || { confidence: 'unattributed' };
        const { mark, label } = confidenceLabel(attr);
        // 删除没有"发生时间"，这个时间只是它生前的 mtime，必须标出来，否则会被当成删除时刻
        const when = change.kind === 'deleted'
          ? `删除前 ${formatClock(change.before?.mtime)}`
          : formatClock(change.after?.mtime);
        const size = change.kind === 'deleted' ? change.before?.size : change.after?.size;
        const basis = attr.tool
          ? `${attr.tool}${attr.verb ? ` · ${attr.verb}` : ''}${attr.how ? ` (${attr.how})` : ''}`
          : attr.how || '—';
        const recycleMark = change.kind === 'deleted' ? recycleMarkOf(change.recycle?.status) : '';
        lines.push(
          `| ${KIND_LABEL[change.kind] || change.kind}${recycleMark} | ${cell(maskSensitive(change.rel))} | ${formatSize(size)} | ${when} | ${mark}${label} | ${cell(basis)} |`,
        );
      }
      lines.push('');
    }

    // A1：被删条目的回收站可恢复性，只出现在带 recycle 标注时。
    const deletionsWithRecycle = changes.filter(
      (change) => change?.kind === 'deleted' && change?.recycle && change.recycle.status,
    );
    if (deletionsWithRecycle.length > 0) {
      lines.push('**回收站**：');
      lines.push('');
      for (const change of deletionsWithRecycle) {
        const status = change.recycle.status;
        lines.push(`- ${recycleMarkOf(status)} \`${cell(maskSensitive(change.rel))}\` —— ${RECYCLE_LABEL[status] || status}`);
      }
      lines.push('');
    }

    const moved = changes.filter((change) => change.kind === 'moved');
    if (moved.length > 0) {
      lines.push('## 移走候选（启发式：同名 + 同大小 + 时间接近）');
      lines.push('');
      for (const change of moved) {
        const delta = Number.isFinite(change.mtimeDeltaMs) ? `，mtime 差 ${change.mtimeDeltaMs} ms` : '';
        lines.push(`- ${cell(maskSensitive(change.movedFrom))} → ${cell(maskSensitive(change.rel))}${delta}`);
      }
      lines.push('');
    }

    const weak = changes.filter((change) => {
      const key = change.attribution?.confidence;
      return key === 'window' || key === 'unattributed' || !key;
    });
    if (weak.length > 0) {
      lines.push('## 归因不到的部分');
      lines.push('');
      lines.push(`${weak.length} 处变更只能落到时间窗或无法归因。这类变更通常来自 shell / pwsh 的间接行为，`);
      lines.push('**无法逐文件归因**——本插件不做这种断言。以下是本轮执行过的命令原文，供你自己比对：');
      lines.push('');
      for (const call of (record.calls || []).slice(0, 5)) {
        lines.push(`- \`${cell(call.name || 'tool')}\` ${cell(call.excerpt || '')}`);
      }
      if ((record.calls || []).length === 0) lines.push('- （本轮没有工具调用记录）');
      lines.push('');
    }
  }

  const outside = outsideRootPaths(record, { includeRead: options.includeRead === true });
  if (outside.length > 0) {
    lines.push('## 命令提到、但不在观测根内的路径');
    lines.push('');
    lines.push('这些路径出现在本轮命令里，但不在观测范围内；插件没看过它们的磁盘状态，下面只来自命令行文本。');
    if (options.includeRead === true) {
      lines.push('（本次含只读调用提到的路径；默认只列可能改动它们的写调用，加 `--include-read` 才列全部。）');
    } else {
      lines.push('（默认只列写调用；只读命令如 `ls` / `cat` 提到的路径不加 `--include-read` 不显示。）');
    }
    lines.push('');
    for (const item of outside.slice(0, 20)) {
      const times = item.count > 1 ? ` ×${item.count}` : '';
      lines.push(`- \`${cell(maskPath(item.path, maskHome))}\`${times} · ${cell(item.tools.slice(0, 3).join('、'))}`);
    }
    if (outside.length > 20) lines.push(`- ……另有 ${outside.length - 20} 条未列出`);
    lines.push('');
  }

  const permCalls = permissionCalls(record);
  if (permCalls.length > 0) {
    lines.push('## 权限、所有权与属性类命令');
    lines.push('');
    lines.push(
      '这类命令改的是访问控制列表、完整性级别、所有者或文件属性位；文件大小与修改时间不变，' +
        '快照看不出结果。下面只说明「执行过」，不判断改到了哪些文件：',
    );
    lines.push('');
    for (const call of permCalls.slice(0, 5)) {
      const paths = (Array.isArray(call?.paths) ? call.paths : [])
        .filter((item) => typeof item === 'string' && item)
        .slice(0, 2)
        .map((item) => maskPath(item, maskHome));
      const suffix = paths.length > 0 ? ` —— ${paths.map((item) => `\`${cell(item)}\``).join('、')}` : '';
      lines.push(`- \`${cell(call.name || 'tool')}\` · \`${cell(call.verb || '?')}\`${suffix}`);
    }
    if (permCalls.length > 5) lines.push(`- ……另有 ${permCalls.length - 5} 条未列出`);
    lines.push('');
  }

  for (const line of renderHealth(record, { corrupt: options.corrupt })) lines.push(line);

  const skipped = Array.isArray(record?.skipped) ? record.skipped : [];
  if (skipped.length > 0) {
    lines.push('## 跳过的根（读不到 ≠ 被删光）');
    lines.push('');
    for (const item of skipped) lines.push(`- ${item.id || '?'}：${item.reason || 'unreadable'}`);
    lines.push('');
  }

  const symptoms = options.symptoms === false
    ? []
    : detectSymptoms(changes, { roots });
  if (symptoms.length > 0) {
    lines.push('## 你看到的现象可能对应');
    lines.push('');
    for (const symptom of symptoms.slice(0, 3)) {
      lines.push(`### ${symptom.title}`);
      lines.push('');
      lines.push(`命中理由：${symptom.because}`);
      if (symptom.note) lines.push(`说明：${symptom.note}`);
      lines.push('');
      for (const check of symptom.checks || []) {
        lines.push(`- ${check.label}`);
        lines.push('');
        lines.push('```powershell');
        lines.push(check.command);
        lines.push('```');
        lines.push('');
      }
    }
  }

  lines.push('---');
  lines.push('只记录路径、大小、时间，不读文件内容；不自动还原、不代为执行任何命令。');
  return lines.join('\n');
}

export function renderHistory(records, options = {}) {
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0) return '还没有历史记录。跑一轮对话后再来看。';
  const lines = [];
  lines.push(`# 最近 ${list.length} 轮变更`);
  lines.push('');
  lines.push('| 时间 | 会话 | 轮 | 变更 | 主要归因 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const record of list) {
    const counts = record.counts || {};
    const parts = [];
    for (const kind of ['deleted', 'created', 'modified', 'moved']) {
      const n = counts[kind] || 0;
      if (n > 0) parts.push(`${KIND_LABEL[kind]}${n}`);
    }
    const confidence = counts.confidence || {};
    const top = CONFIDENCE_ORDER
      .filter((key) => (confidence[key] || 0) > 0)
      .map((key) => `${CONFIDENCE_MARK[key]}${confidence[key]}`)
      .join(' ');
    const mutating = (Array.isArray(record.calls) ? record.calls : []).filter((c) => c.mutating).length;
    const changeCell = parts.length > 0
      ? parts.join(' ')
      : mutating > 0 ? `0（写过 ${mutating} 条命令，根外？）` : '无';
    lines.push(
      `| ${formatDay(record.at)} | ${shortSession(record.session)} | ${record.turn ?? '?'} | ${changeCell} | ${top || '—'} |`,
    );
  }
  lines.push('');
  lines.push('要逐条明细：`/aftermath report --last 1`');
  return lines.join('\n');
}
