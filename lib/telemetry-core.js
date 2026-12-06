'use strict';

const TOKEN_TYPES = Object.freeze({
  UNSPECIFIED: 0,
  SYSTEM_PROMPT: 1,
  TOOLS: 2,
  RULES: 3,
  MCP_TOOLS: 4,
  SKILLS: 5,
  SUBAGENTS: 6,
  CHAT_MESSAGES: 7,
  WORKFLOWS: 8,
  PLUGINS: 9,
  FLOWS: 10,
});

const CUSTOM_TYPE_LABELS = Object.freeze({
  [TOKEN_TYPES.RULES]: '规则',
  [TOKEN_TYPES.SKILLS]: '技能',
  [TOKEN_TYPES.SUBAGENTS]: '子代理',
  [TOKEN_TYPES.WORKFLOWS]: '工作流',
  [TOKEN_TYPES.PLUGINS]: '插件',
  [TOKEN_TYPES.FLOWS]: 'Flows',
});

const CUSTOM_NAME_RE = /rule|skill|subagent|workflow|plugin|flow/;
const TOOLS_NAME_RE = /tool|mcp/;
const CHAT_NAME_RE = /chat|message/;

const IGNORED_WEIGHT_KEYS = new Set([
  'id',
  'uuid',
  'stepIndex',
  'cascadeId',
  'trajectoryId',
  'conversationId',
  'createdAt',
  'updatedAt',
  'startedAt',
  'completedAt',
  'finishedGeneratingAt',
  'viewableAt',
  'modelApiContentId',
  'sourceTrajectoryStepInfo',
  'status',
  'case',
  'thinking',
  'rawThinking',
  'thinkingDuration',
  'thoughtSignature',
  'signature',
  'requestId',
  'mimeType',
]);

const ICONS = {
  speed: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/><path d="M6.5 17.5a6.5 6.5 0 0 1 11 0" opacity="0.35"/></svg>',
  cache: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5.5" rx="7.5" ry="2.8"/><path d="M4.5 5.5v6.5c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8V5.5"/><path d="M4.5 12v6.5c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8V12"/></svg>',
  chevron: '<svg class="agy-pop-chevron" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>',
};

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toMs(ts) {
  if (!ts) return null;
  const sec = Number(ts.seconds ?? 0);
  const nanos = Number(ts.nanos ?? 0);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return sec * 1000 + Math.round(nanos / 1e6);
}

function toDurMs(dur) {
  if (!dur) return 0;
  const sec = Number(dur.seconds ?? 0);
  const nanos = Number(dur.nanos ?? 0);
  if (!Number.isFinite(sec)) return 0;
  return Math.max(0, sec * 1000 + Math.round(nanos / 1e6));
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '--';
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1).replace(/\.0$/, '')}秒`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}小时${remMins}分`;
  }
  return secs > 0 ? `${mins}分${secs}秒` : `${mins}分`;
}

function fmtCompactTokens(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    const fixed = val >= 10 || Math.abs(val - Math.round(val)) < 0.05 ? Math.round(val).toString() : val.toFixed(1);
    return `${fixed.replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    const val = n / 1_000;
    const fixed = val >= 100 ? Math.round(val).toString() : val.toFixed(1);
    return `${fixed.replace(/\.0$/, '')}K`;
  }
  return Math.round(n).toLocaleString();
}

function fmtCapacityTokens(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n) || n <= 0) return '1M';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${(m >= 10 || Math.abs(m - Math.round(m)) < 0.08 ? Math.round(m) : m.toFixed(1)).toString().replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    return `${Math.round(n / 1_000)}K`;
  }
  return String(Math.round(n));
}

function medianOf(sortedNums) {
  if (!sortedNums.length) return 0;
  const mid = Math.floor(sortedNums.length / 2);
  return sortedNums.length % 2 === 1
    ? sortedNums[mid]
    : (sortedNums[mid - 1] + sortedNums[mid]) / 2;
}

// Estimate fixed per-request overhead T_0 (server queue + proxy RTT + prefill)
// using Theil-Sen median slope on T(n) = T_0 + n / v over recent steps.
function estimateSessionOverheadMs(rawPlanner) {
  const recent = rawPlanner.slice(-80);
  const slopes = [];
  for (let i = 0; i < recent.length; i++) {
    for (let j = i + 1; j < recent.length; j++) {
      const dx = recent[j].outTok - recent[i].outTok;
      const dy = recent[j].stepGenMs - recent[i].stepGenMs;
      if (Math.abs(dx) >= 300) {
        const slope = dy / dx;
        if (slope >= 0.8 && slope <= 40) {
          slopes.push(slope);
        }
      }
    }
  }
  if (slopes.length < 3) return 0;
  slopes.sort((a, b) => a - b);
  const medSlope = medianOf(slopes);
  const t0s = recent
    .map((r) => r.stepGenMs - medSlope * r.outTok)
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  const rawT0 = medianOf(t0s);
  return Math.max(0, Math.min(12_000, rawT0));
}

function classifyTokenGroup(g) {
  const t = g?.type;
  if (t === TOKEN_TYPES.SYSTEM_PROMPT) return 'sys';
  if (
    t === TOKEN_TYPES.RULES ||
    t === TOKEN_TYPES.SKILLS ||
    t === TOKEN_TYPES.SUBAGENTS ||
    t === TOKEN_TYPES.WORKFLOWS ||
    t === TOKEN_TYPES.PLUGINS ||
    t === TOKEN_TYPES.FLOWS
  ) {
    return 'custom';
  }
  if (t === TOKEN_TYPES.TOOLS || t === TOKEN_TYPES.MCP_TOOLS) return 'tools';
  if (t === TOKEN_TYPES.CHAT_MESSAGES) return 'chat';

  const name = String(g?.name || '').toLowerCase();
  if (name.includes('system')) return 'sys';
  if (CUSTOM_NAME_RE.test(name)) return 'custom';
  if (TOOLS_NAME_RE.test(name)) return 'tools';
  if (CHAT_NAME_RE.test(name)) return 'chat';
  return 'other';
}

function getTokenGroupTotal(g) {
  const direct = Number(g?.numTokens ?? 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const children = Array.isArray(g?.children) ? g.children : [];
  let sum = 0;
  for (const child of children) {
    sum += getTokenGroupTotal(child);
  }
  return sum;
}

function customLabelForGroup(g) {
  const t = g?.type;
  if (CUSTOM_TYPE_LABELS[t]) return CUSTOM_TYPE_LABELS[t];
  const rawName = String(g?.name || '').trim();
  const lower = rawName.toLowerCase();
  if (lower.includes('rule')) return '规则';
  if (lower.includes('skill')) return '技能';
  if (lower.includes('subagent')) return '子代理';
  if (lower.includes('workflow')) return '工作流';
  if (lower.includes('plugin')) return '插件';
  if (lower.includes('flow')) return 'Flows';
  return rawName || '定制';
}

function collectCustomBreakdown(g, bucketMap, depth = 0) {
  if (depth > 6) return;
  const children = Array.isArray(g?.children) ? g.children : [];
  if (children.length > 0) {
    let allocated = 0;
    for (const child of children) {
      const childTok = getTokenGroupTotal(child);
      if (childTok > 0) {
        allocated += childTok;
        collectCustomBreakdown(child, bucketMap, depth + 1);
      }
    }
    const parentTok = getTokenGroupTotal(g);
    const remainder = parentTok - allocated;
    if (remainder > 0) {
      const label = customLabelForGroup(g);
      bucketMap.set(label, (bucketMap.get(label) || 0) + remainder);
    }
    return;
  }
  const tok = getTokenGroupTotal(g);
  if (tok > 0) {
    const label = customLabelForGroup(g);
    bucketMap.set(label, (bucketMap.get(label) || 0) + tok);
  }
}

function collectChatChildren(g, parentNameLower, childMap, depth = 0) {
  if (depth > 6) return;
  const children = Array.isArray(g?.children) ? g.children : [];
  for (const child of children) {
    const tok = getTokenGroupTotal(child);
    if (!(tok > 0)) continue;
    const rawName = String(child?.name || '').trim();
    const nested = Array.isArray(child?.children) ? child.children : [];
    if (nested.length > 0 && (!rawName || rawName.toLowerCase() === parentNameLower)) {
      collectChatChildren(child, parentNameLower, childMap, depth + 1);
      continue;
    }
    if (rawName && rawName.toLowerCase() !== parentNameLower) {
      const key = rawName.toLowerCase();
      const prev = childMap.get(key);
      if (prev) {
        prev.tokens += tok;
      } else {
        childMap.set(key, { name: rawName, tokens: tok });
      }
    } else if (nested.length > 0) {
      collectChatChildren(child, parentNameLower, childMap, depth + 1);
    }
  }
}

function summarizeTokenGroups(tokenGroups) {
  let sysTokens = 0;
  let customTokens = 0;
  let toolsTokens = 0;
  let chatTokens = 0;
  let otherTokens = 0;

  const customMap = new Map();
  const chatChildMap = new Map();

  const processGroup = (g, depth = 0) => {
    if (!g || depth > 8) return;
    const cat = classifyTokenGroup(g);
    const tok = getTokenGroupTotal(g);
    if (!(tok > 0)) return;

    if (cat === 'other' && Array.isArray(g.children) && g.children.length > 0) {
      const hasTypedChild = g.children.some((c) => {
        const cTok = getTokenGroupTotal(c);
        return cTok > 0 && classifyTokenGroup(c) !== 'other';
      });
      if (hasTypedChild) {
        let childSum = 0;
        for (const child of g.children) {
          const cTok = getTokenGroupTotal(child);
          if (cTok > 0) {
            childSum += cTok;
            processGroup(child, depth + 1);
          }
        }
        if (tok > childSum) {
          otherTokens += (tok - childSum);
        }
        return;
      }
    }

    if (cat === 'sys') sysTokens += tok;
    else if (cat === 'custom') {
      customTokens += tok;
      collectCustomBreakdown(g, customMap);
    } else if (cat === 'tools') toolsTokens += tok;
    else if (cat === 'chat') {
      chatTokens += tok;
      if (Array.isArray(g.children) && g.children.length > 0) {
        collectChatChildren(g, String(g.name || '').trim().toLowerCase(), chatChildMap);
      }
    } else {
      otherTokens += tok;
    }
  };

  for (const g of (Array.isArray(tokenGroups) ? tokenGroups : [])) {
    processGroup(g, 0);
  }

  const customBreakdown = Array.from(customMap.entries()).map(([label, tokens]) => ({ label, tokens }));
  const chatChildren = Array.from(chatChildMap.values());

  return {
    sysTokens,
    customTokens,
    toolsTokens,
    chatTokens,
    otherTokens,
    customBreakdown,
    chatChildren,
  };
}

function measureTextWeight(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  if (str.startsWith('data:') && str.length > 256) {
    return 600;
  }
  let weight = 0;
  const len = Math.min(str.length, 200_000);
  for (let i = 0; i < len; i++) {
    weight += str.charCodeAt(i) <= 0x7f ? 1 : 2.5;
  }
  if (str.length > len) {
    weight *= str.length / len;
  }
  return weight;
}

function measureValueWeight(val, depth = 0, seen = null) {
  if (val === null || val === undefined || depth > 8) return 0;
  if (typeof val === 'string') return measureTextWeight(val);
  if (typeof val !== 'object') return 0;
  if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) return 600;

  const visited = seen || new Set();
  if (visited.has(val)) return 0;
  visited.add(val);

  let total = 0;
  if (Array.isArray(val)) {
    const cap = Math.min(val.length, 200);
    for (let i = 0; i < cap; i++) {
      total += measureValueWeight(val[i], depth + 1, visited);
    }
    return total;
  }

  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (IGNORED_WEIGHT_KEYS.has(k)) continue;
    total += measureValueWeight(val[k], depth + 1, visited);
  }
  return total;
}

function apportionTokens(totalTokens, weights) {
  const target = Math.max(0, Math.round(Number(totalTokens) || 0));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (target <= 0 || !(totalWeight > 0)) {
    return weights.map(() => 0);
  }

  const items = weights.map((w, idx) => {
    const exact = w > 0 ? (target * w) / totalWeight : 0;
    const floor = Math.floor(exact);
    return { idx, w, floor, frac: exact - floor };
  });

  let allocated = items.reduce((acc, it) => acc + it.floor, 0);
  let remainder = target - allocated;
  if (remainder > 0) {
    const active = items
      .filter((it) => it.w > 0)
      .sort((a, b) => (b.frac - a.frac) || (b.w - a.w) || (a.idx - b.idx));
    for (let i = 0; i < remainder && active.length > 0; i++) {
      active[i % active.length].floor += 1;
    }
  }

  const out = new Array(weights.length).fill(0);
  for (const it of items) out[it.idx] = it.floor;
  return out;
}

function computeStepChatWeights(s) {
  const stepCase = s?.step?.case;
  const val = s?.step?.value;
  if (!stepCase) return { userW: 0, modelW: 0, toolW: 0 };

  if (stepCase === 'userInput') {
    return { userW: measureValueWeight(val), modelW: 0, toolW: 0 };
  }
  if (stepCase === 'plannerResponse') {
    let modelW = 0;
    if (val && typeof val === 'object') {
      modelW += measureValueWeight(val.response);
      modelW += measureValueWeight(val.modifiedResponse);
      modelW += measureValueWeight(val.text);
      modelW += measureValueWeight(val.toolCalls);
    } else {
      modelW += measureValueWeight(val);
    }
    return { userW: 0, modelW, toolW: 0 };
  }
  return { userW: 0, modelW: 0, toolW: measureValueWeight(val) };
}

function apportionChatBreakdown(chatTokens, userWeight, modelWeight, toolWeight) {
  const targetTokens = Math.max(0, Math.round(Number(chatTokens) || 0));
  const totalWeight = userWeight + modelWeight + toolWeight;
  if (targetTokens <= 0 || !(totalWeight > 0)) {
    return {
      hasEstimate: false,
      userTokens: 0,
      modelTokens: 0,
      toolTokens: 0,
      weights: { user: 0, model: 0, tool: 0 },
    };
  }

  const [userTokens, modelTokens, toolTokens] = apportionTokens(targetTokens, [
    userWeight,
    modelWeight,
    toolWeight,
  ]);

  return {
    hasEstimate: true,
    userTokens,
    modelTokens,
    toolTokens,
    weights: {
      user: userWeight,
      model: modelWeight,
      tool: toolWeight,
    },
  };
}

function estimateChatBreakdown(steps, chatTokens) {
  const targetTokens = Math.max(0, Math.round(Number(chatTokens) || 0));
  if (!Array.isArray(steps) || steps.length === 0 || targetTokens <= 0) {
    return apportionChatBreakdown(0, 0, 0, 0);
  }

  let userWeight = 0;
  let modelWeight = 0;
  let toolWeight = 0;

  for (const s of steps) {
    const w = computeStepChatWeights(s);
    userWeight += w.userW;
    modelWeight += w.modelW;
    toolWeight += w.toolW;
  }

  return apportionChatBreakdown(targetTokens, userWeight, modelWeight, toolWeight);
}

function cleanModelStr(val) {
  if (typeof val !== 'string') return '';
  return val.trim();
}

function validPosInt(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function modelChoiceToKey(choice) {
  if (!choice || typeof choice !== 'object') return '';
  const val = validPosInt(choice.value);
  if (!val) return '';
  if (choice.case === 'model') return `model:${val}`;
  if (choice.case === 'alias') return `alias:${val}`;
  return '';
}

function modelSlug(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function isPlaceholderModelName(str) {
  return /^(placeholder-m\d+|model-\d+|alias-\d+)$/i.test(String(str || '').trim());
}

function isModelIdStyle(str) {
  const s = String(str || '').trim();
  return s.length > 0 && !/\s/.test(s) && /^[a-z0-9][a-z0-9._:/-]+$/i.test(s);
}

function fallbackNameForEnumKey(enumKey) {
  if (!enumKey) return '';
  if (enumKey.startsWith('model:')) {
    const n = Number(enumKey.slice(6));
    if (n >= 1001 && n < 2000) return `placeholder-m${n - 1000}`;
    if (n > 0) return `model-${n}`;
  }
  if (enumKey.startsWith('alias:')) {
    const n = Number(enumKey.slice(6));
    if (n > 0) return `alias-${n}`;
  }
  return '';
}

function collectSessionModels(state, cascadeId, options = {}) {
  const ts = state?.trajectorySlice || {};
  const steps = Array.isArray(ts.stepsInSlice) ? ts.stepsInSlice : [];
  const genMetas = Array.isArray(ts.generatorMetadatasInSlice) ? ts.generatorMetadatasInSlice : [];
  const clientModelConfigs = Array.isArray(options.clientModelConfigs) ? options.clientModelConfigs : [];
  const learnedModelNames = options.learnedModelNames instanceof Map ? options.learnedModelNames : new Map();
  const sessionModelHistory = options.sessionModelHistory instanceof Map ? options.sessionModelHistory : null;

  const enumToConfig = new Map();
  const slugToEnumKey = new Map();
  for (const cfg of clientModelConfigs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const enumKey = modelChoiceToKey(cfg.modelOrAlias?.choice);
    const modelId = cleanModelStr(cfg.modelId);
    const label = cleanModelStr(cfg.label);
    if (!enumKey && !modelId && !label) continue;
    const rec = { enumKey, modelId, label };
    if (enumKey && !enumToConfig.has(enumKey)) {
      enumToConfig.set(enumKey, rec);
    }
    if (enumKey) {
      if (modelId) {
        const s = modelSlug(modelId);
        if (s && !slugToEnumKey.has(s)) slugToEnumKey.set(s, enumKey);
      }
      if (label) {
        const s = modelSlug(label);
        if (s && !slugToEnumKey.has(s)) slugToEnumKey.set(s, enumKey);
      }
    }
  }

  // Build executionId -> pricing.modelName map from costSummary.turnCosts if present
  const execIdToModelName = new Map();
  const costSummary = state?.costSummary;
  const turnCosts = costSummary?.turnCosts;
  if (turnCosts && typeof turnCosts === 'object') {
    for (const [execId, tc] of Object.entries(turnCosts)) {
      const mn = cleanModelStr(tc?.turn?.pricing?.modelName || tc?.cumulativeTotal?.pricing?.modelName);
      if (mn && execId) execIdToModelName.set(execId, mn);
    }
  }

  // Phase 1: Learn enumKey -> canonical modelName from generatorMetadatasInSlice & costSummary
  const learnEnumName = (enumKey, name) => {
    if (!enumKey || !name || isPlaceholderModelName(name)) return;
    const prev = learnedModelNames.get(enumKey);
    if (!prev || (isModelIdStyle(name) && !isModelIdStyle(prev))) {
      learnedModelNames.set(enumKey, name);
    }
  };

  for (const gm of genMetas) {
    const gmName = cleanModelStr(
      gm?.plannerConfig?.modelName ||
      gm?.metadata?.value?.responseModel ||
      gm?.metadata?.value?.modelDisplayName
    );
    const chatModelEnum = gm?.metadata?.case === 'chatModel' ? validPosInt(gm.metadata?.value?.model) : 0;
    const planModelEnum = validPosInt(gm?.plannerConfig?.planModel);
    const reqKey = modelChoiceToKey(gm?.plannerConfig?.requestedModel?.choice);
    if (gmName) {
      if (chatModelEnum) learnEnumName(`model:${chatModelEnum}`, gmName);
      if (planModelEnum) learnEnumName(`model:${planModelEnum}`, gmName);
      if (reqKey && !chatModelEnum && !planModelEnum) learnEnumName(reqKey, gmName);
    }
  }

  for (const s of steps) {
    const m = s?.metadata;
    if (!m) continue;
    const stepEnum = validPosInt(m.generatorModel) || validPosInt(m.modelUsage?.model);
    if (!stepEnum) continue;
    const directName = cleanModelStr(
      m.modelInfo?.modelId ||
      m.modelInfo?.modelName ||
      m.modelInfo?.displayName ||
      m.modelInfo?.label ||
      m.plannerConfig?.modelName ||
      m.modelName ||
      (m.executionId ? execIdToModelName.get(m.executionId) : '')
    );
    if (directName) learnEnumName(`model:${stepEnum}`, directName);
  }

  // Correlate the latest generatorMetadata's modelName with the last plannerResponse step
  // when generatorMetadata itself did not carry a separate model enum (since Antigravity
  // slices generatorMetadatasInSlice to startIndex: -1).
  if (genMetas.length > 0 && steps.length > 0) {
    const lastGm = genMetas[genMetas.length - 1];
    const lastGmName = cleanModelStr(
      lastGm?.plannerConfig?.modelName ||
      lastGm?.metadata?.value?.responseModel ||
      lastGm?.metadata?.value?.modelDisplayName
    );
    const hasExplicitGmEnum = Boolean(
      (lastGm?.metadata?.case === 'chatModel' && validPosInt(lastGm.metadata?.value?.model)) ||
      validPosInt(lastGm?.plannerConfig?.planModel)
    );
    if (lastGmName && !hasExplicitGmEnum) {
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i]?.step?.case !== 'plannerResponse') continue;
        const m = steps[i]?.metadata;
        const stepEnum = validPosInt(m?.generatorModel) || validPosInt(m?.modelUsage?.model);
        if (stepEnum) {
          const enumKey = `model:${stepEnum}`;
          const cfg = enumToConfig.get(enumKey);
          const gmSlug = modelSlug(lastGmName);
          const cfgSlug = cfg ? modelSlug(cfg.modelId || cfg.label) : '';
          if (!cfg || !cfgSlug || cfgSlug === gmSlug || !cfg.modelId) {
            learnEnumName(enumKey, lastGmName);
          }
        }
        break;
      }
    }
  }

  // Phase 2: Resolve & deduplicate entries in chronological order
  const entries = [];
  let activeEntry = null;

  const resolveSignal = ({ rawName = '', modelEnum = 0, requestedChoice = null, existingEnumKey = '' }) => {
    const cleanedRaw = cleanModelStr(rawName);
    let enumKey = '';
    if (validPosInt(modelEnum)) {
      enumKey = `model:${validPosInt(modelEnum)}`;
    } else if (existingEnumKey) {
      enumKey = existingEnumKey;
    } else if (cleanedRaw) {
      enumKey = slugToEnumKey.get(modelSlug(cleanedRaw)) || '';
    }
    const reqKey = modelChoiceToKey(requestedChoice);
    if (!enumKey && reqKey) {
      enumKey = reqKey;
    }

    const cfg = enumKey ? enumToConfig.get(enumKey) : null;
    const learned = enumKey ? learnedModelNames.get(enumKey) : '';
    const reqCfg = reqKey ? enumToConfig.get(reqKey) : null;
    const reqLearned = reqKey ? learnedModelNames.get(reqKey) : '';

    let name = '';
    if (cleanedRaw && !isPlaceholderModelName(cleanedRaw)) {
      name = cleanedRaw;
    } else if (cfg?.modelId) {
      name = cfg.modelId;
    } else if (learned && !isPlaceholderModelName(learned)) {
      name = learned;
    } else if (cfg?.label) {
      name = cfg.label;
    } else if (!enumKey && reqCfg?.modelId) {
      name = reqCfg.modelId;
    } else if (!enumKey && reqLearned && !isPlaceholderModelName(reqLearned)) {
      name = reqLearned;
    } else if (!enumKey && reqCfg?.label) {
      name = reqCfg.label;
    } else if (enumKey && !cfg && !learned && reqCfg) {
      // Unknown internal execution model enum: prefer known user-selected requestedModel label/id
      name = reqCfg.modelId || reqCfg.label;
      enumKey = reqKey;
    } else if (cleanedRaw) {
      name = cleanedRaw;
    } else if (enumKey) {
      name = fallbackNameForEnumKey(enumKey);
    }

    if (!name) return null;
    const slug = !isPlaceholderModelName(name) ? modelSlug(name) : '';
    if (!enumKey && slug && slugToEnumKey.has(slug)) {
      enumKey = slugToEnumKey.get(slug);
    }
    return { enumKey, slug, name };
  };

  const recordSignal = (signal, { setActive = true } = {}) => {
    const resolved = resolveSignal(signal);
    if (!resolved) return;

    let match = null;
    for (const item of entries) {
      if (
        (resolved.enumKey && item.enumKey && item.enumKey === resolved.enumKey) ||
        (resolved.slug && item.slug && item.slug === resolved.slug) ||
        item.name === resolved.name
      ) {
        match = item;
        break;
      }
    }

    if (match) {
      if (!match.enumKey && resolved.enumKey) match.enumKey = resolved.enumKey;
      if (!match.slug && resolved.slug) match.slug = resolved.slug;
      const upgradeFromPlaceholder = isPlaceholderModelName(match.name) && !isPlaceholderModelName(resolved.name);
      const upgradeLabelToId =
        !isPlaceholderModelName(resolved.name) &&
        isModelIdStyle(resolved.name) &&
        !isModelIdStyle(match.name);
      if (upgradeFromPlaceholder || upgradeLabelToId) {
        match.name = resolved.name;
        if (resolved.slug) match.slug = resolved.slug;
      }
      if (setActive) activeEntry = match;
    } else {
      entries.push(resolved);
      if (setActive) activeEntry = resolved;
    }
  };

  // Source 1: Cached history for this conversation (survives stepsInSlice scrolling past 50 steps)
  if (sessionModelHistory && cascadeId) {
    const prev = sessionModelHistory.get(cascadeId);
    if (Array.isArray(prev)) {
      for (const item of prev) {
        if (!item) continue;
        recordSignal(
          {
            rawName: typeof item === 'string' ? item : item.name,
            existingEnumKey: typeof item === 'object' ? (item.enumKey || '') : '',
          },
          { setActive: false }
        );
      }
    }
  }
  if (Array.isArray(options.transcriptModels)) {
    for (const mn of options.transcriptModels) {
      const cleaned = cleanModelStr(mn);
      if (cleaned) recordSignal({ rawName: cleaned }, { setActive: false });
    }
  }

  // Source 2: Conversation-wide costSummary (if populated by host)
  if (turnCosts && typeof turnCosts === 'object') {
    for (const tc of Object.values(turnCosts)) {
      const mn = cleanModelStr(tc?.turn?.pricing?.modelName || tc?.cumulativeTotal?.pricing?.modelName);
      if (mn) recordSignal({ rawName: mn }, { setActive: true });
    }
  }
  const summaryPricingModel = cleanModelStr(
    costSummary?.total?.turn?.pricing?.modelName || costSummary?.pricing?.modelName
  );
  if (summaryPricingModel) {
    recordSignal({ rawName: summaryPricingModel }, { setActive: true });
  }

  // Source 3: All steps in stepsInSlice (50+ steps, carries generatorModel / modelUsage.model)
  for (const s of steps) {
    const m = s?.metadata;
    if (!m) continue;
    const isPlanner = s?.step?.case === 'plannerResponse';
    const stepEnum = validPosInt(m.generatorModel) || validPosInt(m.modelUsage?.model);
    const directName = cleanModelStr(
      m.modelInfo?.modelId ||
      m.modelInfo?.modelName ||
      m.modelInfo?.displayName ||
      m.modelInfo?.label ||
      m.plannerConfig?.modelName ||
      m.modelName ||
      (m.executionId ? execIdToModelName.get(m.executionId) : '')
    );
    const reqChoice = isPlanner ? m.requestedModel?.choice : null;
    if (stepEnum || directName || reqChoice) {
      recordSignal({ rawName: directName, modelEnum: stepEnum, requestedChoice: reqChoice }, { setActive: true });
    }
  }

  // Source 4: generatorMetadatasInSlice (authoritative latest model)
  for (const gm of genMetas) {
    const gmName = cleanModelStr(
      gm?.plannerConfig?.modelName ||
      gm?.metadata?.value?.responseModel ||
      gm?.metadata?.value?.modelDisplayName
    );
    const gmEnum =
      (gm?.metadata?.case === 'chatModel' ? validPosInt(gm.metadata?.value?.model) : 0) ||
      validPosInt(gm?.plannerConfig?.planModel);
    const gmReq = gm?.plannerConfig?.requestedModel?.choice;
    if (gmName || gmEnum || gmReq) {
      recordSignal({ rawName: gmName, modelEnum: gmEnum, requestedChoice: gmReq }, { setActive: true });
    }
  }

  if (sessionModelHistory && cascadeId && entries.length > 0) {
    sessionModelHistory.set(
      cascadeId,
      entries.map((e) => ({ enumKey: e.enumKey, name: e.name }))
    );
  }

  const modelNames = entries.map((e) => e.name);
  const modelName = activeEntry ? activeEntry.name : (modelNames.length > 0 ? modelNames[modelNames.length - 1] : '');
  return { modelName, modelNames };
}

function toNumTok(val) {
  if (typeof val === 'bigint') return val > 0n ? Number(val) : 0;
  const n = Number(val ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readCostSectionTokens(section) {
  if (!section || typeof section !== 'object') return null;
  const uncachedInput = toNumTok(section.input?.tokens);
  const cacheRead = toNumTok(section.cacheRead?.tokens);
  const thinkingOut = toNumTok(section.thinking?.tokens);
  const responseOut = toNumTok(section.response?.tokens);
  const rawOutput = toNumTok(section.output?.tokens);
  const output = rawOutput > 0 ? rawOutput : (thinkingOut + responseOut);
  const total = uncachedInput + cacheRead + output;
  if (!(total > 0)) return null;
  return { uncachedInput, cacheRead, output, thinkingOut, responseOut, total };
}

function resolveCostSummaryTokens(costSummary) {
  if (!costSummary || typeof costSummary !== 'object') return null;
  const direct = readCostSectionTokens(costSummary.total?.cumulativeTotal);
  if (direct) return direct;

  const turnCosts = costSummary.turnCosts;
  if (turnCosts && typeof turnCosts === 'object') {
    let bestCum = null;
    let sumTurns = { uncachedInput: 0, cacheRead: 0, output: 0, thinkingOut: 0, responseOut: 0, total: 0 };
    for (const tc of Object.values(turnCosts)) {
      const cum = readCostSectionTokens(tc?.cumulativeTotal);
      if (cum && (!bestCum || cum.total > bestCum.total)) {
        bestCum = cum;
      }
      const turn = readCostSectionTokens(tc?.turn);
      if (turn) {
        sumTurns.uncachedInput += turn.uncachedInput;
        sumTurns.cacheRead += turn.cacheRead;
        sumTurns.output += turn.output;
        sumTurns.thinkingOut += turn.thinkingOut;
        sumTurns.responseOut += turn.responseOut;
        sumTurns.total += turn.total;
      }
    }
    if (bestCum && bestCum.total >= sumTurns.total) return bestCum;
    if (sumTurns.total > 0) return sumTurns;
  }

  return readCostSectionTokens(costSummary.total?.turn);
}

function resolveStepMaxContextTokens(step) {
  const mt = Number(step?.metadata?.modelInfo?.maxTokens ?? 0);
  return Number.isFinite(mt) && mt > 0 ? Math.trunc(mt) : 0;
}

function resolveFallbackMaxContextTokens({ stepMaxTokens = 0, histMaxTokens = 0, genMetas = [], modelName = '' } = {}) {
  if (stepMaxTokens > 0) return stepMaxTokens;
  if (histMaxTokens > 0) return histMaxTokens;
  if (Array.isArray(genMetas)) {
    for (let i = genMetas.length - 1; i >= 0; i--) {
      const t = Number(genMetas[i]?.plannerConfig?.truncationThresholdTokens ?? 0);
      if (Number.isFinite(t) && t > 0) return Math.trunc(t);
    }
  }
  const mn = String(modelName || '').toLowerCase();
  if (!mn) return 0;
  if (mn.includes('claude')) return mn.includes('1m') ? 1_000_000 : 200_000;
  if (mn.includes('gemini')) return 1_048_576;
  if (/(^|[^a-z])(gpt-4|gpt-5|o1|o3|o4)([^a-z0-9]|$)/.test(mn)) return 200_000;
  return 0;
}

function estimateInstructionTokensFromRecords(recordsByIdx, startIdx = 0) {
  if (!recordsByIdx || typeof recordsByIdx.get !== 'function') return 0;
  let preWeight = 0;
  for (let idx = startIdx; idx <= startIdx + 12; idx++) {
    const rec = recordsByIdx.get(idx);
    if (!rec) {
      if (idx === startIdx) return 0;
      continue;
    }
    if (rec.stepCase === 'plannerResponse' && rec.inTok > 0) {
      const firstPromptIn = rec.cacheReadTok === 0
        ? rec.inTok
        : (idx <= startIdx + 2 ? rec.inTok + rec.cacheReadTok : 0);
      if (!(firstPromptIn > 0)) return 0;
      const estPre = Math.min(Math.round(firstPromptIn * 0.5), Math.round(preWeight / 3.8));
      return Math.max(0, firstPromptIn - estPre);
    }
    preWeight += (rec.userW || 0) + (rec.modelW || 0) + (rec.toolW || 0);
  }
  return 0;
}

function extractStepRecord(s, absIdx, now = Date.now(), isLiveSlice = false) {
  const stepCase = s?.step?.case || '';
  const m = s?.metadata || {};
  const weights = computeStepChatWeights(s);

  let inTok = 0;
  let cacheReadTok = 0;
  let cacheWriteTok = 0;
  let outTok = 0;
  let ctxTotalTok = 0;
  let modelMaxTok = 0;
  let modelMs = 0;
  let toolMs = 0;
  let ttftMs = 0;
  let stepGenMs = 0;

  if (stepCase === 'plannerResponse') {
    const u = m.modelUsage || {};
    inTok = toNumTok(u.inputTokens);
    cacheReadTok = toNumTok(u.cacheReadTokens);
    cacheWriteTok = toNumTok(u.cacheWriteTokens);
    outTok = toNumTok(u.outputTokens);
    const total = inTok + cacheReadTok + cacheWriteTok + outTok;
    if (total > 0) ctxTotalTok = total;
    modelMaxTok = resolveStepMaxContextTokens(s);

    const cMs = toMs(m.createdAt);
    const vMs = toMs(m.viewableAt);
    const fMs = toMs(m.finishedGeneratingAt);
    const thinkMs = toDurMs(s.step?.value?.thinkingDuration);

    if (cMs && vMs && vMs >= cMs) {
      ttftMs = vMs - cMs;
    }
    if (cMs && fMs && fMs > cMs) {
      stepGenMs = fMs - cMs;
    } else if (thinkMs > 0) {
      stepGenMs = thinkMs;
    } else if (isLiveSlice && cMs && s.status !== 3) {
      stepGenMs = Math.max(0, now - cMs);
    }
    modelMs = stepGenMs;
  } else if (stepCase && stepCase !== 'userInput') {
    const sMs = toMs(m.startedAt);
    const eMs = toMs(m.completedAt);
    if (sMs && eMs && eMs >= sMs) {
      toolMs = eMs - sMs;
    }
  }

  return {
    absIdx,
    stepCase,
    userW: weights.userW,
    modelW: weights.modelW,
    toolW: weights.toolW,
    inTok,
    cacheReadTok,
    cacheWriteTok,
    outTok,
    ctxTotalTok,
    modelMaxTok,
    modelMs,
    toolMs,
    ttftMs,
    stepGenMs,
  };
}

function getOrCreateStepHistoryEntry(sessionStepHistory, cascadeId) {
  if (!(sessionStepHistory instanceof Map) || !cascadeId) return null;
  let entry = sessionStepHistory.get(cascadeId);
  if (!entry) {
    entry = {
      maxContextTokens: 0,
      instructionTokens: 0,
      steps: new Map(),
    };
    if (sessionStepHistory.size >= 80) {
      sessionStepHistory.delete(sessionStepHistory.keys().next().value);
    }
    sessionStepHistory.set(cascadeId, entry);
  }
  return entry;
}

function ingestTrajectoryStepsHistory(trackers, cascadeId, steps, sliceStart = 0, genMetas = null, earlyBefore = null) {
  const sessionUsageHistory = trackers?.sessionUsageHistory instanceof Map ? trackers.sessionUsageHistory : null;
  const sessionStepHistory = trackers?.sessionStepHistory instanceof Map ? trackers.sessionStepHistory : null;
  const summary = ingestTrajectoryStepsUsage(sessionUsageHistory, cascadeId, steps, sliceStart, genMetas, earlyBefore);
  const entry = getOrCreateStepHistoryEntry(sessionStepHistory, cascadeId);
  if (!entry || !Array.isArray(steps)) return summary;

  for (let idx = 0; idx < steps.length; idx++) {
    const absIdx = sliceStart + idx;
    const rec = extractStepRecord(steps[idx], absIdx, 0, false);
    if (!entry.steps.has(absIdx) && entry.steps.size >= 5000) {
      entry.steps.delete(entry.steps.keys().next().value);
    }
    entry.steps.set(absIdx, rec);
    if (rec.modelMaxTok > 0) {
      entry.maxContextTokens = rec.modelMaxTok;
    }
  }

  if (entry.maxContextTokens <= 0 && Array.isArray(genMetas)) {
    for (let i = genMetas.length - 1; i >= 0; i--) {
      const t = Number(genMetas[i]?.plannerConfig?.truncationThresholdTokens ?? 0);
      if (Number.isFinite(t) && t > 0) {
        entry.maxContextTokens = Math.trunc(t);
        break;
      }
    }
  }

  if (entry.instructionTokens <= 0 && entry.steps.has(0)) {
    const inst = estimateInstructionTokensFromRecords(entry.steps, 0);
    if (inst > 0) entry.instructionTokens = inst;
  }
  return summary;
}

function recordUsageEntry(stepUsageMap, usageKey, usage, absIdx = null) {
  if (!stepUsageMap || !usageKey || !usage || typeof usage !== 'object') return false;
  const inTok = toNumTok(usage.inputTokens);
  const cacheReadTok = toNumTok(usage.cacheReadTokens);
  const outTok = toNumTok(usage.outputTokens);
  const thinkTok = toNumTok(usage.thinkingOutputTokens);
  const respTok = toNumTok(usage.responseOutputTokens);
  if (!(inTok > 0 || cacheReadTok > 0 || outTok > 0)) return false;
  if (!stepUsageMap.has(usageKey) && stepUsageMap.size >= 5000) {
    stepUsageMap.delete(stepUsageMap.keys().next().value);
  }
  const cleanAbsIdx = typeof absIdx === 'number' && Number.isFinite(absIdx) && absIdx >= 0 ? Math.trunc(absIdx) : null;
  stepUsageMap.set(usageKey, { inTok, cacheReadTok, outTok, thinkTok, respTok, absIdx: cleanAbsIdx });
  return true;
}

function recordStepUsage(stepUsageMap, s, absIdx) {
  if (!stepUsageMap || s?.step?.case !== 'plannerResponse') return false;
  const m = s.metadata || {};
  const srcIdx = m.sourceTrajectoryStepInfo?.stepIndex;
  const usageKey = m.modelApiContentId
    ? `id:${m.modelApiContentId}`
    : (srcIdx !== undefined && srcIdx !== null ? `step:${srcIdx}` : `idx:${absIdx}`);
  return recordUsageEntry(stepUsageMap, usageKey, m.modelUsage, absIdx);
}

function ingestTrajectoryStepsUsage(sessionUsageHistory, cascadeId, steps, sliceStart = 0, genMetas = null, earlyBefore = null) {
  const summary = { recordedSteps: 0, earlyPlannerCount: 0, earlyUsageCount: 0, totalPlannerCount: 0 };
  if (!(sessionUsageHistory instanceof Map) || !cascadeId || !Array.isArray(steps)) return summary;
  let stepUsageMap = sessionUsageHistory.get(cascadeId);
  if (!stepUsageMap) {
    stepUsageMap = new Map();
    if (sessionUsageHistory.size >= 80) {
      sessionUsageHistory.delete(sessionUsageHistory.keys().next().value);
    }
    sessionUsageHistory.set(cascadeId, stepUsageMap);
  }
  const coveredAbsIndices = new Set();
  const earlyLimit = typeof earlyBefore === 'number' && earlyBefore > 0 ? earlyBefore : steps.length;
  for (let idx = 0; idx < steps.length; idx++) {
    const absIdx = sliceStart + idx;
    const s = steps[idx];
    const isPlanner = s?.step?.case === 'plannerResponse';
    if (isPlanner) {
      summary.totalPlannerCount++;
      if (absIdx < earlyLimit) summary.earlyPlannerCount++;
    }
    if (recordStepUsage(stepUsageMap, s, absIdx)) {
      summary.recordedSteps++;
      coveredAbsIndices.add(absIdx);
      if (absIdx < earlyLimit) summary.earlyUsageCount++;
    }
  }
  const needEarlyGenFallback = summary.earlyPlannerCount > 0 && summary.earlyUsageCount === 0;
  if ((summary.recordedSteps === 0 || needEarlyGenFallback) && Array.isArray(genMetas) && genMetas.length > 0) {
    for (let gi = 0; gi < genMetas.length; gi++) {
      const gm = genMetas[gi];
      const u = gm?.chatModel?.usage;
      if (!u) continue;
      const stepIndices = Array.isArray(gm?.stepIndices) ? gm.stepIndices.map(Number).filter(Number.isFinite) : [];
      if (stepIndices.some((idx) => coveredAbsIndices.has(idx))) continue;
      if (needEarlyGenFallback && summary.recordedSteps > 0 && (stepIndices.length === 0 || stepIndices[0] >= earlyLimit)) {
        continue;
      }
      const firstIdx = stepIndices.length > 0 ? stepIndices[0] : null;
      const key = gm?.executionId
        ? `gm:${gm.executionId}`
        : (firstIdx !== null ? `step:${firstIdx}` : `gm-idx:${gi}`);
      if (recordUsageEntry(stepUsageMap, key, u, firstIdx)) {
        summary.recordedSteps++;
        if (firstIdx !== null && firstIdx < earlyLimit) summary.earlyUsageCount++;
      }
    }
  }
  return summary;
}

function computeMetricsCore(state, cascadeId, trackers = {}) {
  const liveStepTtft = trackers.liveStepTtft || new Map();
  const liveStepTrack = trackers.liveStepTrack || new Map();
  const seenWaitingSteps = trackers.seenWaitingSteps || new Set();
  const sessionUsageHistory = trackers.sessionUsageHistory instanceof Map ? trackers.sessionUsageHistory : null;
  const sessionTranscriptHistory = trackers.sessionTranscriptHistory instanceof Map ? trackers.sessionTranscriptHistory : null;
  const sessionStepHistory = trackers.sessionStepHistory instanceof Map ? trackers.sessionStepHistory : null;
  const now = typeof trackers.now === 'number' ? trackers.now : Date.now();

  const ts = state?.trajectorySlice || {};
  const steps = Array.isArray(ts.stepsInSlice) ? ts.stepsInSlice : [];

  const liveUserInputs = steps.filter((s) => s.step?.case === 'userInput').length;
  const stepCount = Number(ts.totalStepsLength || steps.length || 0);
  const rawSliceStart = Number(ts.stepsSlice?.startIndex);
  const sliceStart = Number.isFinite(rawSliceStart) && rawSliceStart >= 0
    ? rawSliceStart
    : Math.max(0, stepCount - steps.length);

  let stepUsageMap = null;
  if (sessionUsageHistory && cascadeId) {
    stepUsageMap = sessionUsageHistory.get(cascadeId);
    if (!stepUsageMap) {
      stepUsageMap = new Map();
      if (sessionUsageHistory.size >= 80) {
        sessionUsageHistory.delete(sessionUsageHistory.keys().next().value);
      }
      sessionUsageHistory.set(cascadeId, stepUsageMap);
    }
  }
  const stepHistEntry = getOrCreateStepHistoryEntry(sessionStepHistory, cascadeId);

  let totalModelMs = 0;
  let totalToolMs = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalThinkingOut = 0;
  let totalResponseOut = 0;

  let ttftSumMs = 0;
  let ttftCount = 0;
  const liveRawPlanner = [];
  const liveCoveredIndices = new Set();
  const liveCoveredStepIndices = new Set();

  let liveUserW = 0;
  let liveModelW = 0;
  let liveToolW = 0;
  let latestStepCtxUsed = 0;
  let latestStepMaxTokens = 0;
  const earlyInlineRecords = sliceStart === 0 ? new Map() : null;

  steps.forEach((s, idx) => {
    const absIdx = sliceStart + idx;
    liveCoveredStepIndices.add(absIdx);

    const stepCase = s.step?.case;
    const m = s.metadata || {};
    const weights = computeStepChatWeights(s);
    liveUserW += weights.userW;
    liveModelW += weights.modelW;
    liveToolW += weights.toolW;

    let stepCtxUsed = 0;
    let stepMaxTok = 0;
    let stepInTok = 0;
    let stepCacheReadTok = 0;
    let stepCacheWriteTok = 0;
    let stepOutTok = 0;
    let stepTtft = null;
    let stepGenMs = 0;
    let stepToolMs = 0;

    if (stepCase === 'plannerResponse') {
      const u = m.modelUsage || {};
      stepInTok = toNumTok(u.inputTokens);
      stepCacheReadTok = toNumTok(u.cacheReadTokens);
      stepCacheWriteTok = toNumTok(u.cacheWriteTokens);
      stepOutTok = toNumTok(u.outputTokens);
      const thinkTok = toNumTok(u.thinkingOutputTokens);
      const respTok = toNumTok(u.responseOutputTokens);

      totalUncachedInput += stepInTok;
      totalCacheRead += stepCacheReadTok;
      totalOutput += stepOutTok;
      totalThinkingOut += thinkTok;
      totalResponseOut += respTok;

      stepCtxUsed = stepInTok + stepCacheReadTok + stepCacheWriteTok + stepOutTok;
      if (stepCtxUsed > 0) {
        latestStepCtxUsed = stepCtxUsed;
      }
      stepMaxTok = resolveStepMaxContextTokens(s);
      if (stepMaxTok > 0) {
        latestStepMaxTokens = stepMaxTok;
      }

      if (stepInTok > 0 || stepCacheReadTok > 0 || stepOutTok > 0) {
        liveCoveredIndices.add(absIdx);
      }
      if (stepUsageMap) {
        recordStepUsage(stepUsageMap, s, absIdx);
      }

      const cMs = toMs(m.createdAt);
      const vMs = toMs(m.viewableAt);
      const fMs = toMs(m.finishedGeneratingAt);
      const thinkMs = toDurMs(s.step?.value?.thinkingDuration);

      // Live TTFT & decodeStartMs observation during active streaming
      const stepKey = `${cascadeId}:${m.modelApiContentId || m.sourceTrajectoryStepInfo?.stepIndex || idx}`;
      const hasFirstContent = Boolean(
        s.step?.value?.response ||
        s.step?.value?.thinking ||
        s.step?.value?.rawThinking ||
        (s.step?.value?.toolCalls && s.step.value.toolCalls.length > 0)
      );
      if (cMs && !fMs) {
        if (!hasFirstContent) {
          if (seenWaitingSteps.size > 500) {
            seenWaitingSteps.delete(seenWaitingSteps.values().next().value);
          }
          seenWaitingSteps.add(stepKey);
        } else {
          if (!liveStepTtft.has(stepKey)) {
            const observed = now - cMs;
            if (observed > 0 && observed < 120_000) {
              if (liveStepTtft.size > 500) {
                liveStepTtft.delete(liveStepTtft.keys().next().value);
              }
              liveStepTtft.set(stepKey, observed);
            }
          }
          // Only anchor decodeStartMs when we observed the pre-content transition
          // so mid-stream attachment does not clip earlier token generation time.
          if (seenWaitingSteps.has(stepKey) && !liveStepTrack.has(stepKey)) {
            if (liveStepTrack.size > 500) {
              liveStepTrack.delete(liveStepTrack.keys().next().value);
            }
            liveStepTrack.set(stepKey, { decodeStartMs: now });
          }
        }
      }

      if (liveStepTtft.has(stepKey)) {
        stepTtft = liveStepTtft.get(stepKey);
      } else if (cMs && vMs && vMs >= cMs) {
        stepTtft = vMs - cMs;
      }
      if (stepTtft !== null && stepTtft > 0) {
        ttftSumMs += stepTtft;
        ttftCount++;
      }

      if (cMs && fMs && fMs > cMs) {
        stepGenMs = fMs - cMs;
      } else if (thinkMs > 0) {
        stepGenMs = thinkMs;
      } else if (cMs && s.status !== 3) {
        stepGenMs = Math.max(0, now - cMs);
      }
      totalModelMs += stepGenMs;

      if (stepOutTok > 0 && stepGenMs > 0) {
        const track = liveStepTrack.get(stepKey);
        let directDecodeMs = null;
        if (track?.decodeStartMs && cMs) {
          const endMs = fMs || now;
          const dMs = endMs - track.decodeStartMs;
          if (
            dMs >= 1500 &&
            (track.decodeStartMs - cMs) < stepGenMs * 0.85 &&
            (stepOutTok / (dMs / 1000)) <= 800
          ) {
            directDecodeMs = dMs;
          }
        }
        liveRawPlanner.push({ outTok: stepOutTok, stepGenMs, directDecodeMs });
      }
    } else if (stepCase && stepCase !== 'userInput') {
      const sMs = toMs(m.startedAt);
      const eMs = toMs(m.completedAt);
      if (sMs && eMs && eMs >= sMs) {
        stepToolMs = eMs - sMs;
        totalToolMs += stepToolMs;
      }
    }

    const rec = {
      absIdx,
      stepCase: stepCase || '',
      userW: weights.userW,
      modelW: weights.modelW,
      toolW: weights.toolW,
      inTok: stepInTok,
      cacheReadTok: stepCacheReadTok,
      cacheWriteTok: stepCacheWriteTok,
      outTok: stepOutTok,
      ctxTotalTok: stepCtxUsed,
      modelMaxTok: stepMaxTok,
      modelMs: stepCase === 'plannerResponse' ? stepGenMs : 0,
      toolMs: stepToolMs,
      ttftMs: stepTtft || 0,
      stepGenMs: stepCase === 'plannerResponse' ? stepGenMs : 0,
    };

    if (earlyInlineRecords && absIdx <= 12) {
      earlyInlineRecords.set(absIdx, rec);
    }
    if (stepHistEntry) {
      if (!stepHistEntry.steps.has(absIdx) && stepHistEntry.steps.size >= 5000) {
        stepHistEntry.steps.delete(stepHistEntry.steps.keys().next().value);
      }
      stepHistEntry.steps.set(absIdx, rec);
      if (stepMaxTok > 0) {
        stepHistEntry.maxContextTokens = stepMaxTok;
      }
    }
  });

  if (stepHistEntry && stepHistEntry.instructionTokens <= 0 && stepHistEntry.steps.has(0)) {
    const inst = estimateInstructionTokensFromRecords(stepHistEntry.steps, 0);
    if (inst > 0) stepHistEntry.instructionTokens = inst;
  }
  const inlineInstructionTokens = earlyInlineRecords
    ? estimateInstructionTokensFromRecords(earlyInlineRecords, 0)
    : 0;

  let histUserInputs = 0;
  let histUserW = 0;
  let histModelW = 0;
  let histToolW = 0;
  let histLatestCtxUsed = 0;
  let histLatestCtxIdx = -1;
  let histLatestMaxTok = 0;
  let histLatestMaxIdx = -1;
  const histRawPlannerEntries = [];

  if (stepHistEntry && stepHistEntry.steps.size > 0) {
    for (const [absIdx, hs] of stepHistEntry.steps.entries()) {
      if (hs.ctxTotalTok > 0 && !liveCoveredStepIndices.has(absIdx) && absIdx > histLatestCtxIdx) {
        histLatestCtxIdx = absIdx;
        histLatestCtxUsed = hs.ctxTotalTok;
      }
      if (hs.modelMaxTok > 0 && !liveCoveredStepIndices.has(absIdx) && absIdx > histLatestMaxIdx) {
        histLatestMaxIdx = absIdx;
        histLatestMaxTok = hs.modelMaxTok;
      }
      if (liveCoveredStepIndices.has(absIdx)) continue;
      if (hs.stepCase === 'userInput') histUserInputs++;
      totalModelMs += hs.modelMs || 0;
      totalToolMs += hs.toolMs || 0;
      if (hs.ttftMs > 0) {
        ttftSumMs += hs.ttftMs;
        ttftCount++;
      }
      if (hs.outTok > 0 && hs.stepGenMs > 0) {
        histRawPlannerEntries.push({
          absIdx,
          outTok: hs.outTok,
          stepGenMs: hs.stepGenMs,
          directDecodeMs: null,
        });
      }
      histUserW += hs.userW || 0;
      histModelW += hs.modelW || 0;
      histToolW += hs.toolW || 0;
    }
  }

  histRawPlannerEntries.sort((a, b) => a.absIdx - b.absIdx);
  const rawPlanner = histRawPlannerEntries
    .map(({ outTok, stepGenMs, directDecodeMs }) => ({ outTok, stepGenMs, directDecodeMs }))
    .concat(liveRawPlanner);

  const totalUserInputs = liveUserInputs + histUserInputs;
  const turns = Array.isArray(state?.turns) && state.turns.length > 0
    ? Math.max(state.turns.length, totalUserInputs)
    : totalUserInputs;

  const avgTtftMs = ttftCount > 0 ? Math.round(ttftSumMs / ttftCount) : null;

  // Subtract either direct live decode start or session fixed overhead T_0
  // when residual decode duration remains >= 1500 ms (avoids sub-second spikes).
  const regressionPool = rawPlanner.filter((r) => (r.outTok / (r.stepGenMs / 1000)) <= 800);
  const estT0 = estimateSessionOverheadMs(regressionPool);
  const speedCandidates = rawPlanner.map((r) => {
    let effMs = r.stepGenMs;
    if (r.directDecodeMs !== null) {
      effMs = r.directDecodeMs;
    } else if (estT0 > 0 && (r.stepGenMs - estT0) >= 1500 && estT0 <= r.stepGenMs * 0.78) {
      effMs = r.stepGenMs - estT0;
    }
    const rawTps = effMs > 0 ? (r.outTok / (effMs / 1000)) : 0;
    const valid = effMs >= 1200 && rawTps > 0 && rawTps <= 800;
    return {
      outTok: r.outTok,
      effMs,
      tps: valid ? rawTps : 0,
      invalid: !valid,
    };
  });

  // Two-tier decode sampling + median stall rejection + rolling recent rate:
  // 1. Prefer sustained steps (>= 350 output tok and >= 1500 ms decode) for true decode rate.
  // 2. Fallback to medium steps (>= 180 output tok and >= 1000 ms) only before sustained steps exist.
  // 3. Reject severe stalls (< 60% of sample median) when >= 3 valid samples exist.
  const validCandidates = speedCandidates.filter((x) => !x.invalid);
  const primarySamples = validCandidates.filter((x) => x.outTok >= 350 && x.effMs >= 1500);
  let samplePool = primarySamples;
  let speedTier = 'sustained';
  if (samplePool.length === 0) {
    samplePool = validCandidates.filter((x) => x.outTok >= 180 && x.effMs >= 1000);
    speedTier = samplePool.length > 0 ? 'fallback' : 'none';
  }

  let filteredSamples = samplePool;
  if (samplePool.length >= 3) {
    const sortedTps = samplePool.map((x) => x.tps).sort((a, b) => a - b);
    const medianTps = medianOf(sortedTps);
    const nonStall = samplePool.filter((x) => x.tps >= medianTps * 0.60);
    if (nonStall.length > 0) {
      filteredSamples = nonStall;
    }
  }

  const recentWindow = filteredSamples.slice(-4);
  const sumRecentOut = recentWindow.reduce((acc, x) => acc + x.outTok, 0);
  const sumRecentMs = recentWindow.reduce((acc, x) => acc + x.effMs, 0);
  const latestTps = sumRecentMs > 0 ? Math.round(sumRecentOut / (sumRecentMs / 1000)) : null;

  const sumSampleOut = filteredSamples.reduce((acc, x) => acc + x.outTok, 0);
  const sumSampleMs = filteredSamples.reduce((acc, x) => acc + x.effMs, 0);
  const avgTps = sumSampleMs > 0 ? Math.round(sumSampleOut / (sumSampleMs / 1000)) : null;
  const speedSampleCount = filteredSamples.length;
  const speedTotalCandidates = speedCandidates.length;

  const tEntry = (sessionTranscriptHistory && cascadeId) ? sessionTranscriptHistory.get(cascadeId) : null;
  const hasTranscriptSteps = Boolean(tEntry?.steps instanceof Map && tEntry.steps.size > 0);
  if ((stepUsageMap && stepUsageMap.size > 0) || hasTranscriptSteps) {
    let accIn = 0;
    let accCacheRead = 0;
    let accOut = 0;
    let accThink = 0;
    let accResp = 0;
    const coveredIndices = new Set(liveCoveredIndices);

    if (stepUsageMap && stepUsageMap.size > 0) {
      for (const u of stepUsageMap.values()) {
        accIn += u.inTok;
        accCacheRead += u.cacheReadTok;
        accOut += u.outTok;
        accThink += u.thinkTok;
        accResp += u.respTok;
        if (typeof u.absIdx === 'number' && Number.isFinite(u.absIdx)) {
          coveredIndices.add(u.absIdx);
        }
      }
    } else {
      accIn = totalUncachedInput;
      accCacheRead = totalCacheRead;
      accOut = totalOutput;
      accThink = totalThinkingOut;
      accResp = totalResponseOut;
    }

    if (hasTranscriptSteps) {
      for (const [tIdx, tu] of tEntry.steps.entries()) {
        if (coveredIndices.has(tIdx)) continue;
        accIn += tu.inTok;
        accCacheRead += tu.cacheReadTok;
        accOut += tu.outTok;
      }
    }

    if (accIn + accCacheRead + accOut > totalUncachedInput + totalCacheRead + totalOutput) {
      totalUncachedInput = accIn;
      totalCacheRead = accCacheRead;
      totalOutput = accOut;
      totalThinkingOut = accThink;
      totalResponseOut = accResp;
    }
  }

  const sliceTotal = totalUncachedInput + totalCacheRead + totalOutput;
  const costSummaryTokens = resolveCostSummaryTokens(state?.costSummary);
  if (costSummaryTokens && (costSummaryTokens.total >= sliceTotal || stepCount > steps.length)) {
    totalUncachedInput = costSummaryTokens.uncachedInput;
    totalCacheRead = costSummaryTokens.cacheRead;
    totalOutput = costSummaryTokens.output;
    totalThinkingOut = costSummaryTokens.thinkingOut;
    totalResponseOut = costSummaryTokens.responseOut;
  }

  const totalTokens = totalUncachedInput + totalCacheRead + totalOutput;
  const cacheDenom = totalUncachedInput + totalCacheRead;
  const cacheHitPct = cacheDenom > 0 ? Math.round((totalCacheRead / cacheDenom) * 100) : null;

  const { modelName, modelNames } = collectSessionModels(state, cascadeId, {
    clientModelConfigs: trackers.clientModelConfigs,
    learnedModelNames: trackers.learnedModelNames,
    sessionModelHistory: trackers.sessionModelHistory,
    transcriptModels: tEntry?.models,
  });

  const cwu = state?.contextWindowUsage || null;
  const cwuUsed = Number(cwu?.estimatedTokensUsed ?? 0);
  const cwuMax = Number(cwu?.maxContextTokens ?? 0);
  const hasCwuGroups = Array.isArray(cwu?.tokenGroups) && cwu.tokenGroups.length > 0;

  const ctxUsed = cwuUsed > 0
    ? cwuUsed
    : (latestStepCtxUsed > 0 ? latestStepCtxUsed : histLatestCtxUsed);
  const ctxMax = cwuMax > 0
    ? cwuMax
    : resolveFallbackMaxContextTokens({
      stepMaxTokens: latestStepMaxTokens,
      histMaxTokens: stepHistEntry?.maxContextTokens || histLatestMaxTok,
      genMetas: ts.generatorMetadatasInSlice,
      modelName,
    });
  const ctxPct = ctxMax > 0 && ctxUsed > 0 ? Math.min(100, Math.round((ctxUsed / ctxMax) * 100)) : null;
  const ctxEstimated = !(cwuUsed > 0 && hasCwuGroups) && ctxUsed > 0;

  let sysTokens = 0;
  let customTokens = 0;
  let toolsTokens = 0;
  let chatTokens = 0;
  let otherTokens = 0;
  let instructionTokens = 0;
  let customBreakdown = [];
  let chatChildren = [];

  if (hasCwuGroups) {
    const grouped = summarizeTokenGroups(cwu.tokenGroups);
    sysTokens = grouped.sysTokens;
    customTokens = grouped.customTokens;
    toolsTokens = grouped.toolsTokens;
    chatTokens = grouped.chatTokens;
    otherTokens = grouped.otherTokens;
    customBreakdown = grouped.customBreakdown;
    chatChildren = grouped.chatChildren;
  } else if (ctxUsed > 0) {
    const learnedInst = inlineInstructionTokens > 0
      ? inlineInstructionTokens
      : (stepHistEntry?.instructionTokens || 0);
    instructionTokens = learnedInst > 0 ? Math.min(ctxUsed, learnedInst) : 0;
    chatTokens = Math.max(0, ctxUsed - instructionTokens);
  }

  const chatEstimate = apportionChatBreakdown(
    chatTokens,
    histUserW + liveUserW,
    histModelW + liveModelW,
    histToolW + liveToolW
  );

  return {
    turns,
    stepCount,
    latestTps,
    avgTps,
    speedSampleCount,
    speedTotalCandidates,
    speedTier,
    totalModelMs,
    totalToolMs,
    avgTtftMs,
    totalTokens,
    cacheHitPct,
    totalUncachedInput,
    totalCacheRead,
    totalOutput,
    totalThinkingOut,
    totalResponseOut,
    ctxUsed,
    ctxMax,
    ctxPct,
    ctxEstimated,
    instructionTokens,
    sysTokens,
    customTokens,
    toolsTokens,
    chatTokens,
    otherTokens,
    customBreakdown,
    chatChildren,
    chatEstimate,
    modelName,
    modelNames,
  };
}

function renderPopoverHtmlCore(kind, m, options = {}) {
  const expandedSet = new Set();
  if (options?.expandedKey) expandedSet.add(options.expandedKey);
  if (options?.expandedKeys) {
    for (const k of options.expandedKeys) {
      if (k) expandedSet.add(k);
    }
  }
  const pinnedSet = new Set();
  if (options?.pinnedKeys) {
    for (const k of options.pinnedKeys) {
      if (k) pinnedSet.add(k);
    }
  }
  const isOpenKey = (key) => expandedSet.has(key) || pinnedSet.has(key);
  const isPinnedKey = (key) => pinnedSet.has(key);
  if (kind === 'speed') {
    const tpsDisplay = m.latestTps !== null
      ? (m.avgTps !== null && m.avgTps !== m.latestTps ? `${m.latestTps} / ${m.avgTps} tok/s` : `${m.latestTps} tok/s`)
      : '--';
    const tpsLabel = (m.avgTps !== null && m.latestTps !== null && m.avgTps !== m.latestTps)
      ? '输出速度 (近期 / 全局)'
      : '输出速度 (TPS)';
    let sampleNote = '';
    if (m.speedTotalCandidates > 0) {
      const ignored = m.speedTotalCandidates - m.speedSampleCount;
      if (m.speedSampleCount > 0) {
        sampleNote = ignored > 0
          ? `${m.speedSampleCount} 步 (已过滤 ${ignored} 短步)`
          : `${m.speedSampleCount} 步`;
      } else {
        sampleNote = `0 / ${m.speedTotalCandidates} 步 (过短已忽略)`;
      }
    }
    return `
      <div class="agy-pop-head">
        <span class="agy-pop-title">${ICONS.speed}<span>会话统计</span></span>
        <span class="agy-pop-head-val">${m.turns} 轮 ${m.stepCount} 步</span>
      </div>
      <div class="agy-pop-divider"></div>
      <div class="agy-pop-rows">
        <div class="agy-pop-row">
          <span class="agy-pop-label">模型用时</span>
          <span class="agy-pop-val">${fmtDuration(m.totalModelMs)}</span>
        </div>
        <div class="agy-pop-row">
          <span class="agy-pop-label">工具调用用时</span>
          <span class="agy-pop-val">${fmtDuration(m.totalToolMs)}</span>
        </div>
        <div class="agy-pop-row">
          <span class="agy-pop-label">首 token 平均 (TTFT)</span>
          <span class="agy-pop-val">${fmtDuration(m.avgTtftMs)}</span>
        </div>
        <div class="agy-pop-row">
          <span class="agy-pop-label">${tpsLabel}</span>
          <span class="agy-pop-val">${tpsDisplay}</span>
        </div>
        ${sampleNote ? `
        <div class="agy-pop-row agy-pop-row-sub">
          <span class="agy-pop-label">有效采样</span>
          <span class="agy-pop-val">${sampleNote}</span>
        </div>` : ''}
      </div>
    `;
  }

  if (kind === 'cache') {
    const hasSplit = m.totalThinkingOut > 0 || m.totalResponseOut > 0;
    return `
      <div class="agy-pop-head">
        <span class="agy-pop-title">${ICONS.cache}<span>Token 用量</span></span>
        <span class="agy-pop-head-val">${m.totalTokens.toLocaleString()} tok</span>
      </div>
      <div class="agy-pop-divider"></div>
      <div class="agy-pop-rows">
        <div class="agy-pop-row">
          <span class="agy-pop-label">缓存命中</span>
          <span class="agy-pop-val">${m.cacheHitPct !== null ? `${m.cacheHitPct}%` : '--'}</span>
        </div>
        <div class="agy-pop-row">
          <span class="agy-pop-label">未缓存输入</span>
          <span class="agy-pop-val">${m.totalUncachedInput.toLocaleString()} tok</span>
        </div>
        <div class="agy-pop-row">
          <span class="agy-pop-label">缓存读取</span>
          <span class="agy-pop-val">${m.totalCacheRead.toLocaleString()} tok</span>
        </div>
        <div class="agy-pop-row">
          <span class="agy-pop-label">输出</span>
          <span class="agy-pop-val">${m.totalOutput.toLocaleString()} tok</span>
        </div>
        ${hasSplit ? `
        <div class="agy-pop-row agy-pop-row-sub">
          <span class="agy-pop-label">思考 / 回复</span>
          <span class="agy-pop-val">${m.totalThinkingOut.toLocaleString()} / ${m.totalResponseOut.toLocaleString()} tok</span>
        </div>` : ''}
      </div>
    `;
  }

  // context
  const maxCap = m.ctxMax > 0 ? m.ctxMax : 1_000_000;
  const pctText = m.ctxPct !== null ? `${m.ctxPct}%` : '--';
  const instTokens = Math.max(0, Number(m.instructionTokens || 0));
  const instPct = Math.max(0, (instTokens / maxCap) * 100);
  const sysPct = Math.max(0, (m.sysTokens / maxCap) * 100);
  const customPct = Math.max(0, ((m.customTokens || 0) / maxCap) * 100);
  const toolPct = Math.max(0, (m.toolsTokens / maxCap) * 100);
  const chatPct = Math.max(0, (m.chatTokens / maxCap) * 100);
  const otherPct = Math.max(0, ((m.otherTokens || 0) / maxCap) * 100);
  const capText = m.ctxMax > 0
    ? `~${fmtCompactTokens(m.ctxUsed)} / ${fmtCapacityTokens(m.ctxMax)}`
    : (m.ctxUsed > 0 ? `~${fmtCompactTokens(m.ctxUsed)} / --` : '--');
  const estBadgeHtml = m.ctxEstimated ? ' <span class="agy-pop-est-tag" title="云端会话未下发细分分组，按模型用量与历史记录推算">推算</span>' : '';

  const customSubRows = Array.isArray(m.customBreakdown) && m.customBreakdown.length > 1
    ? m.customBreakdown
      .filter((item) => item && item.tokens > 0)
      .map((item) => `
        <div class="agy-pop-row agy-pop-row-sub">
          <span class="agy-pop-label">${escapeHtml(item.label)}</span>
          <span class="agy-pop-val">~${fmtCompactTokens(item.tokens)}</span>
        </div>`)
      .join('')
    : '';

  let chatSubRows = '';
  if (m.chatTokens > 0) {
    if (m.chatEstimate?.hasEstimate) {
      const estRows = [
        ['用户输入 (估算)', m.chatEstimate.userTokens],
        ['模型回复 (估算)', m.chatEstimate.modelTokens],
        ['工具记录 (估算)', m.chatEstimate.toolTokens],
      ];
      chatSubRows = estRows
        .filter(([, tok]) => tok > 0)
        .map(([label, tok]) => `
          <div class="agy-pop-row agy-pop-row-sub">
            <span class="agy-pop-label">${label}</span>
            <span class="agy-pop-val">≈~${fmtCompactTokens(tok)}</span>
          </div>`)
        .join('');
    } else if (Array.isArray(m.chatChildren) && m.chatChildren.length > 0) {
      chatSubRows = m.chatChildren
        .filter((c) => c && c.tokens > 0)
        .map((c) => `
          <div class="agy-pop-row agy-pop-row-sub">
            <span class="agy-pop-label">${escapeHtml(c.name)}</span>
            <span class="agy-pop-val">~${fmtCompactTokens(c.tokens)}</span>
          </div>`)
        .join('');
    }
  }

  const models = [];
  const seenModelSet = new Set();
  const pushModel = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seenModelSet.has(trimmed)) return;
    seenModelSet.add(trimmed);
    models.push(trimmed);
  };
  if (Array.isArray(m.modelNames)) {
    for (const n of m.modelNames) pushModel(n);
  }
  pushModel(m.modelName);

  const activeModel = (typeof m.modelName === 'string' && m.modelName.trim())
    ? m.modelName.trim()
    : (models.length > 0 ? models[models.length - 1] : '');
  const historyModels = models.filter((name) => name !== activeModel);

  let modelSectionHtml = '';
  if (activeModel && historyModels.length === 0) {
    modelSectionHtml = `
      <div class="agy-pop-divider"></div>
      <div class="agy-pop-row agy-pop-row-sub">
        <span class="agy-pop-label">响应模型</span>
        <span class="agy-pop-model" title="${escapeHtml(activeModel)}">${escapeHtml(activeModel)}</span>
      </div>
    `;
  } else if (activeModel && historyModels.length > 0) {
    const isModelsOpen = isOpenKey('models');
    const isModelsPinned = isPinnedKey('models');
    const allModelsTitle = escapeHtml(models.join(', '));
    const historyItemsHtml = historyModels
      .map((name) => `<span class="agy-pop-model agy-pop-model-full" title="${escapeHtml(name)}">${escapeHtml(name)}</span>`)
      .join('');
    modelSectionHtml = `
      <div class="agy-pop-divider"></div>
      <div class="agy-pop-expandable" data-expand-key="models" data-open="${isModelsOpen ? 'true' : 'false'}" data-pinned="${isModelsPinned ? 'true' : 'false'}">
        <div class="agy-pop-row agy-pop-row-sub agy-pop-trigger" title="${allModelsTitle}">
          <span class="agy-pop-label">响应模型</span>
          <span class="agy-pop-model-summary">
            <span class="agy-pop-model">${escapeHtml(activeModel)}</span>
            <span class="agy-pop-badge">+${historyModels.length}</span>
            ${ICONS.chevron}
          </span>
        </div>
        <div class="agy-pop-drawer">
          <div class="agy-pop-drawer-inner">
            <div class="agy-pop-drawer-card agy-pop-drawer-models">
              <div class="agy-pop-row agy-pop-row-sub">
                <span class="agy-pop-label"><span class="agy-model-dot agy-model-dot-active"></span><span>正在使用</span></span>
                <span class="agy-pop-model agy-pop-model-full" title="${escapeHtml(activeModel)}">${escapeHtml(activeModel)}</span>
              </div>
              <div class="agy-pop-row agy-pop-row-sub agy-pop-row-models">
                <span class="agy-pop-label"><span class="agy-model-dot"></span><span>曾调用</span></span>
                <div class="agy-pop-model-list">${historyItemsHtml}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const customRowHtml = (m.customTokens || 0) > 0
    ? (customSubRows
      ? `
      <div class="agy-pop-expandable" data-expand-key="custom" data-open="${isOpenKey('custom') ? 'true' : 'false'}" data-pinned="${isPinnedKey('custom') ? 'true' : 'false'}">
        <div class="agy-pop-row agy-pop-trigger">
          <span class="agy-pop-label"><span class="agy-dot" style="background:#10b981;"></span><span>规则与定制</span>${ICONS.chevron}</span>
          <span class="agy-pop-val">~${fmtCompactTokens(m.customTokens)}</span>
        </div>
        <div class="agy-pop-drawer">
          <div class="agy-pop-drawer-inner">
            <div class="agy-pop-drawer-card agy-pop-drawer-custom">${customSubRows}</div>
          </div>
        </div>
      </div>`
      : `
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#10b981;"></span><span>规则与定制</span></span>
        <span class="agy-pop-val">~${fmtCompactTokens(m.customTokens)}</span>
      </div>`)
    : '';

  const chatRowHtml = chatSubRows
    ? `
      <div class="agy-pop-expandable" data-expand-key="chat" data-open="${isOpenKey('chat') ? 'true' : 'false'}" data-pinned="${isPinnedKey('chat') ? 'true' : 'false'}">
        <div class="agy-pop-row agy-pop-trigger">
          <span class="agy-pop-label"><span class="agy-dot" style="background:#3b82f6;"></span><span>对话消息</span>${ICONS.chevron}</span>
          <span class="agy-pop-val">~${fmtCompactTokens(m.chatTokens)}</span>
        </div>
        <div class="agy-pop-drawer">
          <div class="agy-pop-drawer-inner">
            <div class="agy-pop-drawer-card agy-pop-drawer-chat">${chatSubRows}</div>
          </div>
        </div>
      </div>`
    : `
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#3b82f6;"></span><span>对话消息</span></span>
        <span class="agy-pop-val">~${fmtCompactTokens(m.chatTokens)}</span>
      </div>`;

  const barSegsHtml = m.ctxEstimated
    ? `
      ${instTokens > 0 ? `<div class="agy-ctx-seg" style="width:${instPct.toFixed(2)}%;background:#94a3b8;"></div>` : ''}
      ${m.chatTokens > 0 ? `<div class="agy-ctx-seg" style="width:${chatPct.toFixed(2)}%;background:#3b82f6;"></div>` : ''}
    `
    : `
      ${m.sysTokens > 0 ? `<div class="agy-ctx-seg" style="width:${sysPct.toFixed(2)}%;background:#94a3b8;"></div>` : ''}
      ${(m.customTokens || 0) > 0 ? `<div class="agy-ctx-seg" style="width:${customPct.toFixed(2)}%;background:#10b981;"></div>` : ''}
      ${m.toolsTokens > 0 ? `<div class="agy-ctx-seg" style="width:${toolPct.toFixed(2)}%;background:#a78bfa;"></div>` : ''}
      ${m.chatTokens > 0 ? `<div class="agy-ctx-seg" style="width:${chatPct.toFixed(2)}%;background:#3b82f6;"></div>` : ''}
      ${(m.otherTokens || 0) > 0 ? `<div class="agy-ctx-seg" style="width:${otherPct.toFixed(2)}%;background:#f59e0b;"></div>` : ''}
    `;

  const rowsHtml = m.ctxEstimated
    ? `
      ${instTokens > 0 ? `
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#94a3b8;"></span><span>指令与工具 (估算)</span></span>
        <span class="agy-pop-val">~${fmtCompactTokens(instTokens)}</span>
      </div>` : `
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#94a3b8;"></span><span>指令与工具</span></span>
        <span class="agy-pop-val">推算中…</span>
      </div>`}
      ${chatRowHtml}
    `
    : `
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#94a3b8;"></span><span>系统提示词</span></span>
        <span class="agy-pop-val">~${fmtCompactTokens(m.sysTokens)}</span>
      </div>
      ${customRowHtml}
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#a78bfa;"></span><span>工具定义</span></span>
        <span class="agy-pop-val">~${fmtCompactTokens(m.toolsTokens)}</span>
      </div>
      ${chatRowHtml}
      ${(m.otherTokens || 0) > 0 ? `
      <div class="agy-pop-row">
        <span class="agy-pop-label"><span class="agy-dot" style="background:#f59e0b;"></span><span>其他上下文</span></span>
        <span class="agy-pop-val">~${fmtCompactTokens(m.otherTokens)}</span>
      </div>` : ''}
    `;

  return `
    <div class="agy-pop-head">
      <span class="agy-pop-title"><span class="agy-pop-title-muted">上下文已用</span> <span>${pctText}</span>${estBadgeHtml}</span>
      <span class="agy-pop-head-val agy-pop-head-val-muted">${capText}</span>
    </div>
    <div class="agy-ctx-bar">${barSegsHtml}</div>
    <div class="agy-pop-rows">${rowsHtml}</div>
    ${modelSectionHtml}
    <div class="agy-pop-hint">双击上下文百分比按钮可快速压缩 (/compact)</div>
  `;
}

function buildCompactItems(slashCommandItems) {
  let matchedInfo = null;
  if (Array.isArray(slashCommandItems)) {
    const found = slashCommandItems.find((item) => {
      const name = item?.info?.name || item?.name || item?.title;
      return name === 'compact' && (item?.info?.type === undefined || item?.info?.type === 1);
    }) || slashCommandItems.find((item) => (item?.info?.name || item?.name || item?.title) === 'compact');
    if (found?.info && typeof found.info === 'object') {
      matchedInfo = found.info;
    }
  }
  const info = matchedInfo || {
    name: 'compact',
    type: 1,
    icon: 'collapse_all',
  };
  return [
    {
      chunk: {
        case: 'item',
        value: {
          scopeItem: {
            case: 'slashCommand',
            value: {
              info,
              argumentValues: {},
            },
          },
        },
      },
    },
  ];
}

function canTriggerCompact(state, composerProps) {
  const cid = state?.conversationId;
  if (!cid || cid === '_new') {
    return { ok: false, code: 'no-conversation', reason: '请先开始对话后再压缩上下文' };
  }
  const status = Number(state?.status ?? 0);
  if (status === 2 || status === 3 || status === 4) {
    return { ok: false, code: 'busy', reason: '对话正在生成中，请等待本轮完成后再压缩' };
  }
  const ts = state?.trajectorySlice;
  const totalSteps = Number(ts?.totalStepsLength ?? (Array.isArray(ts?.stepsInSlice) ? ts.stepsInSlice.length : 0));
  if (!Number.isFinite(totalSteps) || totalSteps <= 0) {
    return { ok: false, code: 'empty', reason: '当前对话暂无可压缩的内容' };
  }
  if (composerProps?.sendDisabledReason) {
    return { ok: false, code: 'disabled', reason: String(composerProps.sendDisabledReason) };
  }
  return { ok: true };
}

module.exports = {
  TOKEN_TYPES,
  CUSTOM_TYPE_LABELS,
  ICONS,
  escapeHtml,
  toMs,
  toDurMs,
  fmtDuration,
  fmtCompactTokens,
  fmtCapacityTokens,
  medianOf,
  estimateSessionOverheadMs,
  classifyTokenGroup,
  getTokenGroupTotal,
  summarizeTokenGroups,
  measureTextWeight,
  measureValueWeight,
  apportionTokens,
  apportionChatBreakdown,
  computeStepChatWeights,
  estimateChatBreakdown,
  resolveStepMaxContextTokens,
  resolveFallbackMaxContextTokens,
  collectSessionModels,
  ingestTrajectoryStepsUsage,
  ingestTrajectoryStepsHistory,
  resolveCostSummaryTokens,
  computeMetricsCore,
  renderPopoverHtmlCore,
  buildCompactItems,
  canTriggerCompact,
};
