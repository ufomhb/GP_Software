'use strict';
/**
 * 线上切换 / 容错接管的「纯决策核心」（v2.20.0）
 * =========================================================
 * 为什么单独一个文件：
 *   - 手动切换引擎（src/lib/switchover.js，CJS）要判断「两侧角色是否合法 / 有没有冲突」；
 *   - 两端代理（scripts/role-agent.mjs，ESM）要判断「该不该接管 / 该不该退让 / 该不该连隧道」；
 *   - 这两处必须是同一套规则，而且必须能在单元测试里用普通对象喂进去跑。
 * 所以这里只做纯函数：不读文件、不发请求、不起进程、不写日志。
 *
 * 关键概念：
 *   role.json      每侧一份，谁 active 谁才允许连隧道、才允许写数据；
 *   /api/health    额外暴露 instance / role / switchAt / priority，是容错仲裁的
 *                  唯一外部依据（任何一侧都能从公网读出「现在是谁在服务、它什么时候
 *                  变成 active 的」，不需要读对方文件，也不需要三方共识）。
 *
 * 仲裁规则（写死在这里，测试也按这里断言）：
 *   R1 自愈：active 侧本地 /api/health 不通 → 重启本侧应用（调用方做次数限制）。
 *   R2 接管：standby 侧 + 公网连续 N 次失败 + 冷却期外 + 本地就绪 + 有可用快照
 *            → 装快照、起应用、写 role=active、起隧道、90 秒内验证公网是自己在服务。
 *   R3 退让：active 侧 + 公网报的是对方 → 对方 switchAt 比我晚 60 秒以上（它确实接管了）
 *            就无条件退让；时间接近（双活僵局）则按优先级退让，保证不会双方同时退。
 *   未知角色（role=unknown）永远不自动动手，只告警 —— 避免「两侧都不知道自己是谁」
 *   时双双接管，把双隧道写进系统。
 */

const ROLE_VALUES = ['active', 'standby', 'unknown'];
const MODES = ['off', 'advise', 'auto'];
const ACTIONS = ['idle', 'observe', 'alert', 'heal', 'promote', 'demote', 'sync-role'];

/** 双活僵局的时间窗：两侧 switchAt 相差 60 秒以内视为「同时接管」 */
const TIE_WINDOW_MS = 60000;

/** 默认优先级：数值小 = 优先高（只用于打破双活僵局，不用于抢回） */
const DEFAULT_PRIORITY = { imac: 10, nas: 20 };

const DEFAULT_CONFIG = {
  schema: 1,
  failover: {
    enabled: false, // 总闸：默认关，先装守卫、先观察
    mode: 'advise', // off | advise（只记录不改动）| auto（真接管）
    intervalSec: 60,
    failureThreshold: 3,
    cooldownSec: 900,
    preempt: false, // 原活跃侧恢复后不自动抢回
    // v2.33.0：默认改为「宁可不接管」。以前允许用 2 小时前的旧快照接管，
    // 备机自身断网时会把线上库覆盖成旧数据，窗口期的写入直接丢。
    requireFreshData: true,
    publicUrl: 'https://gp.ufomhb.xyz/api/health',
    maxDataAgeSec: 1800,
    // v2.33.0：对端的局域网健康地址（如 http://192.168.31.175:8090/api/health）。
    // 配了它，接管前会先确认「对端真的挂了」，而不是「本侧连不上公网」。
    peerLocalUrl: '',
    verifyTimeoutSec: 90,
  },
  sync: { snapshotEverySec: 600, keep: 24 },
};

const DEFAULT_PUBLIC_URL = DEFAULT_CONFIG.failover.publicUrl;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toBool(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function toTs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** 只认 'imac' / 'nas'，其它一律空串（空串 = 不知道，不参与自动仲裁） */
function normalizeInstance(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return v === 'imac' || v === 'nas' ? v : '';
}

function normalizeMode(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return MODES.includes(v) ? v : DEFAULT_CONFIG.failover.mode;
}

function defaultPriority(instance) {
  return DEFAULT_PRIORITY[instance] || 100;
}

/** 公网地址只放行 http(s)，其余回退默认值（不是安全边界，只是别把错误配置写进去） */
function normalizePublicUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return DEFAULT_PUBLIC_URL;
  if (!/^https?:\/\/[^\s]+$/i.test(raw)) return DEFAULT_PUBLIC_URL;
  return raw.slice(0, 300);
}

/**
 * 角色文件规范化。输入可以是：
 *   - JSON 对象（role.json 内容）
 *   - 字符串（'active' / 'standby'）
 *   - 空值 / 坏值
 * 输出永远是一个结构完整的对象，role 一定是 active|standby|unknown 之一。
 */
function normalizeRole(raw) {
  let src = raw;
  if (typeof src === 'string') src = { role: src };
  if (!src || typeof src !== 'object' || Array.isArray(src)) src = {};

  const problems = [];
  const instance = normalizeInstance(src.instance);
  if (!instance) problems.push('no-instance');

  const roleRaw = String(src.role == null ? '' : src.role).trim().toLowerCase();
  const role = ROLE_VALUES.includes(roleRaw) ? roleRaw : 'unknown';
  if (role === 'unknown') problems.push('role-unknown');

  const priorityRaw = Number(src.priority);
  const priority = Number.isFinite(priorityRaw) && priorityRaw >= 0
    ? Math.round(priorityRaw)
    : defaultPriority(instance);

  const switchAt = toTs(src.switchAt);
  const roleChangedAt = toTs(src.roleChangedAt) || switchAt;
  if (role !== 'unknown' && !roleChangedAt) problems.push('no-roleChangedAt');

  const by = ['manual', 'failover', 'bootstrap'].includes(String(src.by || ''))
    ? String(src.by)
    : '';

  return {
    schema: 1,
    instance,
    role,
    priority,
    switchAt,
    roleChangedAt,
    by,
    reason: String(src.reason || '').slice(0, 200),
    switchId: String(src.switchId || '').slice(0, 60),
    valid: problems.length === 0,
    problems,
  };
}

/** 读 role.json 文本：坏 JSON 当成 unknown，不抛异常 */
function readRoleText(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return normalizeRole({});
  try {
    return normalizeRole(JSON.parse(raw));
  } catch {
    const out = normalizeRole({});
    out.problems = ['bad-json'];
    return out;
  }
}

/** 配置规范化：缺字段补默认值，数值夹在合理区间，模式只认三个值 */
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const f = src.failover && typeof src.failover === 'object' ? src.failover : {};
  const s = src.sync && typeof src.sync === 'object' ? src.sync : {};
  return {
    schema: 1,
    failover: {
      enabled: toBool(f.enabled, DEFAULT_CONFIG.failover.enabled),
      mode: normalizeMode(f.mode),
      intervalSec: clampInt(f.intervalSec, 30, 600, DEFAULT_CONFIG.failover.intervalSec),
      failureThreshold: clampInt(f.failureThreshold, 1, 10, DEFAULT_CONFIG.failover.failureThreshold),
      cooldownSec: clampInt(f.cooldownSec, 60, 86400, DEFAULT_CONFIG.failover.cooldownSec),
      preempt: toBool(f.preempt, DEFAULT_CONFIG.failover.preempt),
      requireFreshData: toBool(f.requireFreshData, DEFAULT_CONFIG.failover.requireFreshData),
      publicUrl: normalizePublicUrl(f.publicUrl),
      // v2.33.0：对端局域网健康地址（空 = 不探测，行为与旧版一致）
      peerLocalUrl: String(f.peerLocalUrl == null ? '' : f.peerLocalUrl).trim().slice(0, 200),
      maxDataAgeSec: clampInt(f.maxDataAgeSec, 300, 604800, DEFAULT_CONFIG.failover.maxDataAgeSec),
      verifyTimeoutSec: clampInt(f.verifyTimeoutSec, 30, 600, DEFAULT_CONFIG.failover.verifyTimeoutSec),
    },
    sync: {
      snapshotEverySec: clampInt(s.snapshotEverySec, 60, 3600, DEFAULT_CONFIG.sync.snapshotEverySec),
      keep: clampInt(s.keep, 3, 96, DEFAULT_CONFIG.sync.keep),
    },
  };
}

/**
 * 公网 /api/health 规范化。
 * 老版本（<2.20.0）没有 instance/switchAt，此时 instance 为空串，
 * 所有依赖 instance 的规则都会自然跳过（只做展示，不做自动仲裁）。
 */
function normalizeHealth(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    ok: src.ok === true,
    version: String(src.version || '').slice(0, 40),
    instance: normalizeInstance(src.instance),
    role: ROLE_VALUES.includes(String(src.role || '').toLowerCase()) ? String(src.role).toLowerCase() : 'unknown',
    switchAt: toTs(src.switchAt),
    priority: Number.isFinite(Number(src.priority)) && Number(src.priority) >= 0
      ? Math.round(Number(src.priority))
      : 0,
    store: String(src.store || '').slice(0, 20),
    time: String(src.time || '').slice(0, 40),
  };
}

/**
 * 优先级取值：显式配置优先，没配（0/缺失）就按 instance 的默认值算。
 * 为什么要这一步：/api/health 里的 priority 是后加的，老版本/未配置时是 0；
 * 如果直接拿 0 去比，会变成「对方优先」——正好和默认值相反。
 */
function priorityOf(entry) {
  const inst = normalizeInstance(entry && entry.instance);
  const raw = Number(entry && entry.priority);
  if (Number.isFinite(raw) && raw > 0) return Math.min(9999, Math.round(raw));
  return defaultPriority(inst) || 100;
}

/**
 * 优先级比较：返回 <0 表示 a 优先（a 赢），>0 表示 b 优先，0 表示同级。
 * 数值小 = 优先高；同级时用 instance 名字字典序兜底（'imac' < 'nas'，iMac 赢），
 * 保证任何情况下都有确定赢家，不会出现「双方都觉得自己该留」的僵局。
 */
function comparePriority(a, b) {
  const pa = priorityOf(a);
  const pb = priorityOf(b);
  if (pa !== pb) return pa - pb;
  const ia = normalizeInstance(a && a.instance) || 'zzz';
  const ib = normalizeInstance(b && b.instance) || 'zzz';
  if (ia === ib) return 0;
  return ia < ib ? -1 : 1;
}

/**
 * 隧道守卫：这一刻允不允许连隧道。
 *   - 角色必须 active；
 *   - 公网已经被别人服务（instance 不是自己）→ 不连；
 *   - 公网不可用 / 公网报的就是自己 / 老版本没有 instance → 连（本侧是 active，理应亮着）。
 * 这条规则同时被 NAS 的 gp-tunnel.service 与 iMac 的 com.gp.tunnel.plist 调用，
 * 所以「电脑重启后自动登录又抢隧道」在这里被挡住。
 */
function decideTunnel({ role, publicHealth } = {}) {
  const me = normalizeRole(role);
  if (me.role !== 'active') {
    return { allow: false, reason: `role-${me.role}`, detail: '本侧不是 active，隧道保持关闭' };
  }
  const pub = normalizeHealth(publicHealth);
  if (pub.ok && pub.instance && pub.instance !== me.instance) {
    return { allow: false, reason: 'peer-serving', detail: `公网由 ${pub.instance} 在服务，本侧不抢连` };
  }
  return {
    allow: true,
    reason: pub.ok ? 'public-self-or-legacy' : 'public-down',
    detail: '本侧是 active，允许连隧道',
  };
}

/** 看护任务守卫：只有 active 侧才允许拉起/重启应用（standby 侧保持冷备，避免双写分叉） */
function decideWatchdog({ role } = {}) {
  const me = normalizeRole(role);
  if (me.role === 'active') return { allow: true, reason: 'role-active' };
  return { allow: false, reason: `role-${me.role}`, detail: '本侧是备机，看护任务不启动应用' };
}

/**
 * 容错主决策（每 intervalSec 调一次）。
 *
 * 入参：
 *   now            当前时间（毫秒）
 *   role           normalizeRole 结果
 *   publicHealth   normalizeHealth 结果（公网探测）
 *   localHealthy   本地 /api/health 是否通过：true / false / null（不知道）
 *   failures       调用方累计的「公网连续失败次数」
 *   config         normalizeConfig 结果
 *   snapshot       本侧最新可用库快照 { name, ageSec, bytes }（没有就 null）
 *   localReady     本侧是否具备拉起条件（node / docker 可用）
 *   lastActionAt   上一次角色变更（接管/退让）的时间，用于冷却
 *
 * 返回：{ action, reason, detail, wouldBe? }
 *   action = idle（什么都不做）/ observe（advise 模式下本该动作）/ alert（要人介入）
 *          / heal（重启本侧应用）/ promote（接管）/ demote（退让）/ sync-role（修正角色文件）
 */
function decideFailover(input = {}) {
  const now = toTs(input.now) || Date.now();
  const me = normalizeRole(input.role);
  const pub = normalizeHealth(input.publicHealth);
  const cfg = normalizeConfig(input.config);
  const f = cfg.failover;
  const failures = clampInt(input.failures, 0, 999, 0);
  const localHealthy = input.localHealthy === null || input.localHealthy === undefined
    ? null
    : Boolean(input.localHealthy);
  const localReady = input.localReady === undefined ? true : Boolean(input.localReady);
  const lastActionAt = toTs(input.lastActionAt);
  const snapshot = input.snapshot && typeof input.snapshot === 'object' ? input.snapshot : null;

  if (!f.enabled) return { action: 'idle', reason: 'disabled' };
  if (f.mode === 'off') return { action: 'idle', reason: 'mode-off' };

  const guarded = input.writer?.required===true;
  if (guarded && (!input.writer.valid || (me.role==='active' && !input.writer.owns))) {
    return {action:'alert',reason:'invalid-writer',detail:'写入许可缺失、可能损坏或与当前主机不符，已拒绝启动'};
  }
  const inCooldown = lastActionAt > 0 && now - lastActionAt < f.cooldownSec * 1000;

  /** advise 模式：算出「本该做什么」，但不执行，只留给日志/界面看 */
  const finish = (decision) => {
    if (f.mode === 'advise' && ['heal', 'promote', 'demote', 'sync-role'].includes(decision.action)) {
      return {
        action: 'observe',
        reason: `${decision.action}:${decision.reason}`,
        wouldBe: decision.action,
        detail: decision.detail || '',
      };
    }
    return decision;
  };

  if (me.role === 'active') {
    if (!pub.ok) {
      if (localHealthy === false) {
        return finish({ action: 'heal', reason: 'local-unhealthy', detail: '本地 /api/health 不通，先重启本侧应用' });
      }
      if (failures >= f.failureThreshold) {
        return {
          action: 'alert',
          reason: 'public-down-while-active',
          detail: `本侧是 active 但公网连续失败 ${failures} 次：检查隧道/网络，必要时手工切到另一侧`,
        };
      }
      return { action: 'idle', reason: 'probing' };
    }

    if (pub.instance && pub.instance !== me.instance) {
      if (inCooldown) return { action: 'idle', reason: 'cooldown', detail: '刚变过角色，先观察' };
      const peerWonByTime = pub.switchAt > 0 && me.switchAt > 0 && pub.switchAt > me.switchAt + TIE_WINDOW_MS;
      if (peerWonByTime) {
        return finish({
          action: 'demote',
          reason: 'peer-took-over',
          detail: `${pub.instance} 已于 ${new Date(pub.switchAt).toISOString()} 接管，本侧退让并关隧道`,
        });
      }
      const tie = !(pub.switchAt > 0 && me.switchAt > 0)
        || Math.abs(pub.switchAt - me.switchAt) <= TIE_WINDOW_MS;
      if (tie) {
        const cmp = comparePriority(me, pub);
        if (cmp > 0) {
          return finish({
            action: 'demote',
            reason: 'priority-tiebreak',
            detail: `双活僵局：${me.instance} 优先级低于 ${pub.instance || '对方'}，本侧退让`,
          });
        }
        return { action: 'idle', reason: 'peer-should-yield', detail: '双活僵局但我方优先，等对方退让' };
      }
      return { action: 'idle', reason: 'peer-serving', detail: '我方接管更早，等对方退让' };
    }

    if (localHealthy === false) {
      return finish({ action: 'heal', reason: 'local-unhealthy', detail: '本地 /api/health 不通，先重启本侧应用' });
    }
    return { action: 'idle', reason: 'serving' };
  }

  if (me.role === 'standby' || me.role === 'unknown') {
    if (pub.ok) {
      if (pub.instance && pub.instance === me.instance) {
        if (guarded) return {action:'alert',reason:'role-mismatch',detail:'公网指向备机，请核查交接凭证及隧道'};
        // 公网明明是自己在服务，角色文件却是 standby/unknown：文件被写坏了，按事实修正
        return finish({ action: 'sync-role', reason: 'public-reports-me', detail: '公网由本侧服务，修正角色为 active' });
      }
      return { action: 'idle', reason: 'peer-serving' };
    }
    if (failures < f.failureThreshold) return { action: 'idle', reason: 'probing' };
    if (inCooldown) return { action: 'idle', reason: 'cooldown', detail: '刚变过角色，先观察' };
    if (me.role === 'unknown') {
      return { action: 'alert', reason: 'role-unknown', detail: '本侧角色未知（role.json 缺失或损坏），不自动接管' };
    }
    if (!localReady) {
      return { action: 'alert', reason: 'local-not-ready', detail: '本侧环境不满足拉起条件（node / docker）' };
    }
    // v2.33.0：对端在局域网里还活着 → 这不是「对端挂了」，多半是本侧到公网/隧道的链路问题。
    // 这时接管等于用本机旧快照覆盖线上库（丢掉窗口期写入），只告警不动手。
    if (input.peerLocalHealthy === true) {
      return {
        action: 'alert',
        reason: 'peer-alive-lan',
        detail: '公网不可达但对端局域网 /api/health 正常：判定为本侧网络/隧道异常，不自动接管',
      };
    }
    if (!snapshot || !snapshot.name) {
      return { action: 'alert', reason: 'no-snapshot', detail: '本侧没有可用数据库快照，无法接管' };
    }
    const ageSec = Number.isFinite(snapshot.ageSec) && snapshot.ageSec >= 0 ? snapshot.ageSec : null;
    if (ageSec == null) {
      return {action:'alert',reason:'snapshot-time-unknown',detail:'快照时间未知，暂停自动接管'};
    }
    if (f.requireFreshData && ageSec > f.maxDataAgeSec) {
      return {
        action: 'alert',
        reason: 'stale-data-refused',
        detail: `最新快照已 ${Math.round(ageSec / 60)} 分钟，超过 ${Math.round(f.maxDataAgeSec / 60)} 分钟上限，按配置不接管`,
      };
    }
    if (guarded && input.writer?.witness?.mode==='enforce' && input.writer.witness.auto===true) {
      const verify=input.witness;
      if (verify?.mode==='enforce' && verify.reachable===true && verify.match===true && verify.eligible===true
        && verify.fenced===true && verify.epoch===input.writer.epoch && verify.holder===input.writer.holder
        && !input.writer.owns && input.writer.holder!==me.instance && input.peerLocalHealthy===false
        && f.peerLocalUrl && f.requireFreshData && verify.snapshotAt===snapshot.mtime
        && typeof verify.digest==='string' && /^[a-f0-9]{64}$/.test(verify.digest)
        && Number.isSafeInteger(verify.at) && Math.abs(now-verify.at)<60000) {
        return finish({action:'promote',reason:'witness-fenced',detail:'原主已由独立控制器隔离，继续核验本地快照及代次'});
      }
      return {action:'alert',reason:'witness-required',detail:'缺少仲裁确认、外部隔离凭证或匹配的最新快照，保持备机'};
    }
    if (guarded) return {action:'alert',reason:'handoff-required',
      detail:'无法确认原主机是否停写，需完成写入许可交接，禁止仅凭断连提升备机'};
    return finish({
      action: 'promote',
      reason: 'public-down',
      detail: {
        snapshot: snapshot.name,
        ageSec,
        bytes: Number(snapshot.bytes) || 0,
      },
    });
  }

  return { action: 'idle', reason: 'nothing-to-do' };
}

/**
 * 从候选快照里挑最新的一个。
 * candidates: [{ name, mtime, size, kind }]，返回 { best, list }（list 已按新→旧排序）。
 * 大小 <= 0 的当无效（拷贝中断会留下 0 字节文件）；mtime 相同按文件名倒序（名字里带时间戳）。
 */
// 两端的命名分别使用 UTC 的紧凑格式和带 T/Z 的格式。跨设备复制可能刷新 mtime。
function snapshotTime(name, mtime) {
  const m = /^gp-(\d{4})(\d\d)(\d\d)T?(\d\d)(\d\d)(\d\d)Z?\.sqlite$/.exec(String(name));
  if (!m) return toTs(mtime);
  const iso = m[1]+'-'+m[2]+'-'+m[3]+'T'+m[4]+':'+m[5]+':'+m[6]+'Z';
  const at = Date.parse(iso);
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0,19)!==iso.slice(0,19)) return 0;
  if (at > toTs(mtime)+60000) return 0;
  return Math.min(at, toTs(mtime));
}

function pickSnapshot({ candidates, now, incoming = '' } = {}) {
  const at = toTs(now) || Date.now();
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c && c.name && Number(c.size) > 0 && (!incoming || c.kind===incoming)
      && snapshotTime(c.name,c.mtime)>0 && toTs(c.mtime)<=at+60000)
    .map((c) => ({
      name: String(c.name),
      mtime: snapshotTime(c.name,c.mtime),
      size: Number(c.size) || 0,
      kind: String(c.kind || ''),
      ageSec: Math.max(0, Math.ceil((at - snapshotTime(c.name,c.mtime)) / 1000)),
    }))
    .sort((a, b) => (b.mtime - a.mtime) || String(b.name).localeCompare(String(a.name)));
  return { best: list[0] || null, list };
}

/**
 * 冲突检测：给后台「当前线上」卡片用的告警清单。
 * sides 结构见 switchover.status()：{ imac:{reachable, role, version, app, tunnel, db, guards, backupTimer}, nas:{…} }
 */
function detectConflicts({ sides, publicHealth, localVersion, config, now } = {}) {
  const out = [];
  const s = sides && typeof sides === 'object' ? sides : {};
  const imac = s.imac || {};
  const nas = s.nas || {};
  const pub = normalizeHealth(publicHealth);
  const cfg = normalizeConfig(config);
  const at = toTs(now) || Date.now();

  const tunnelOn = (side) => {
    const st = String((side && side.tunnel && side.tunnel.state) || '').toLowerCase();
    return /active|running|up/.test(st);
  };
  const reachable = (side) => Boolean(side && side.reachable);
  const roleOf = (side) => normalizeRole({ instance: side && side.instance, role: side && side.role }).role;

  const bothTunnels = reachable(imac) && reachable(nas) && tunnelOn(imac) && tunnelOn(nas);
  const noTunnel = reachable(imac) && reachable(nas) && !tunnelOn(imac) && !tunnelOn(nas);

  if (bothTunnels) {
    out.push({ code: 'BOTH_TUNNELS', level: 'error', text: '两侧都在连隧道：公网会在两个源站之间随机跳，必须立刻收敛到一侧' });
  }
  if (noTunnel) {
    out.push({ code: 'NO_TUNNEL', level: 'error', text: '两侧都没有连隧道：公网当前不可用，请点「迁回 iMac」或「迁回 NAS」' });
  }
  const bothActive = reachable(imac) && reachable(nas) && roleOf(imac) === 'active' && roleOf(nas) === 'active';
  if (bothActive && !bothTunnels) {
    out.push({ code: 'ROLE_CONFLICT', level: 'error', text: '两侧角色都是 active（角色文件不一致），请安装/修复守卫或手工收敛' });
  }

  for (const [name, side] of Object.entries({ imac, nas })) {
    if (!reachable(side)) continue;
    const role = roleOf(side);
    if (role === 'unknown') {
      out.push({ code: 'NO_ROLE', level: 'warn', text: `${name} 角色文件缺失或损坏（role=unknown），自动容错不会动作` });
    }
    if (role === 'standby') {
      const age = side.snapshot?.ageSec;
      if (!Number.isFinite(age) || age<0 || age>cfg.failover.maxDataAgeSec) {
        const detail = Number.isFinite(age) && age>=0 ? '最近一份已有 '+Math.round(age/60)+' 分钟' : '未找到时间有效的快照';
        out.push({code:'STANDBY_SNAPSHOT_STALE',level:'error',text:name+' 备机同步异常，'+detail+'。请核对对端快照拉取和完整性，暂勿接管。'});
      }
    }
    const ver = String((side && side.version) || '');
    if (localVersion && ver && ver !== localVersion) {
      out.push({ code: 'VERSION_MISMATCH', level: 'warn', text: `${name} 线上版本 ${ver}，本机 ${localVersion}` });
    }
    const guards = (side && side.guards) || {};
    if (!guards.tunnel) {
      out.push({ code: 'GUARDS_MISSING', level: 'warn', text: `${name} 还没有安装隧道守卫，重启后可能抢连隧道` });
    }
    if (cfg.failover.enabled && !guards.agent) {
      out.push({ code: 'AGENT_MISSING', level: 'warn', text: `${name} 没有安装容错代理，容错开启也不会生效` });
    }
    if (name === 'nas' && side && side.backupTimer && side.backupTimer.state !== 'active') {
      out.push({ code: 'BACKUP_TIMER_DOWN', level: 'warn', text: 'NAS 每日备份定时器没在跑（gp-data-backup.timer）' });
    }
  }

  // 数据分叉：备机的库比在用的一侧更新（说明中间在备机上写过东西，切换时会覆盖）
  const activeSide = roleOf(imac) === 'active' ? imac : (roleOf(nas) === 'active' ? nas : null);
  const standbySide = activeSide === imac ? nas : (activeSide === nas ? imac : null);
  const dbAt = (side) => toTs(side && side.db && side.db.at);
  if (activeSide && standbySide && dbAt(activeSide) > 0 && dbAt(standbySide) > dbAt(activeSide) + 5 * 60000) {
    out.push({
      code: 'DB_DIVERGED',
      level: 'warn',
      text: `备机的库比在用的那一侧新 ${Math.round((dbAt(standbySide) - dbAt(activeSide)) / 60000)} 分钟：切换时会用源侧库覆盖，备机上的改动会丢`,
    });
  }

  if (pub.ok && pub.instance) {
    const activeRoleSide = roleOf(imac) === 'active' ? imac : (roleOf(nas) === 'active' ? nas : null);
    if (activeRoleSide && pub.instance !== activeRoleSide.instance) {
      out.push({
        code: 'PUBLIC_MISMATCH',
        level: 'error',
        text: `公网由 ${pub.instance} 在服务，但角色文件说 active 的是 ${nameOf(activeRoleSide)}`,
      });
    }
  }

  return out.map((c) => ({ ...c, at }));
}

function nameOf(side) {
  return (side && side.instance) || '';
}

module.exports = {
  ROLE_VALUES,
  MODES,
  ACTIONS,
  TIE_WINDOW_MS,
  DEFAULT_PRIORITY,
  DEFAULT_CONFIG,
  DEFAULT_PUBLIC_URL,
  clampInt,
  normalizeInstance,
  normalizeMode,
  normalizePublicUrl,
  defaultPriority,
  normalizeRole,
  readRoleText,
  normalizeConfig,
  normalizeHealth,
  priorityOf,
  comparePriority,
  decideTunnel,
  decideWatchdog,
  decideFailover,
  pickSnapshot,
  snapshotTime,
  detectConflicts,
};
