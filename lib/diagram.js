/**
 * Mermaid diagram builder for ECE Research Reader.
 *
 * Kinds:
 *   mindmap   knowledge structure of a paper
 *   flow      research procedure
 *   variables variable relations (causal hypothesis vs association)
 *   logic     the seven-stage argument chain; unsupported links are marked,
 *             never filled in
 */

const RELATIONS = new Set(['causal', 'associative', 'temporal', 'mediation', 'moderation'])

/** Canonical argument chain, in the order the user asked for. */
export const LOGIC_STAGES = ['研究背景', '已有研究不足', '理论依据', '研究问题/假设', '研究方法', '研究结果', '作者结论']

const STAGE_ALIASES = {
  研究背景: ['研究背景', '背景', '问题提出', '引言'],
  已有研究不足: ['已有研究不足', '研究不足', '文献缺口', '研究缺口', '缺口', '已有研究局限'],
  '研究问题/假设': ['研究问题/假设', '研究问题与假设', '研究问题', '研究假设', '问题与假设', '假设'],
  理论依据: ['理论依据', '理论基础', '理论框架', '理论'],
  研究方法: ['研究方法', '研究设计', '方法', '设计与方法'],
  研究结果: ['研究结果', '结果', '研究发现', '主要发现'],
  作者结论: ['作者结论', '结论', '讨论与结论', '结论与讨论', '讨论'],
}

const STATUS_ALIASES = {
  supported: 'supported',
  有依据: 'supported',
  原文有依据: 'supported',
  支持: 'supported',
  partial: 'partial',
  部分: 'partial',
  部分依据: 'partial',
  部分支持: 'partial',
  unstated: 'unstated',
  未说明: 'unstated',
  原文未说明: 'unstated',
  缺失: 'unstated',
  无依据: 'unstated',
}

export function buildDiagram(input) {
  const kind = String(input.kind || 'flow')
  const title = clean(String(input.title || '研究结构图'))
  if (kind === 'logic') return buildLogicDiagram(title, input)

  const nodes = Array.isArray(input.nodes) ? input.nodes : []
  if (!nodes.length) throw new Error('nodes 不能为空：请先整理节点清单（id 与 label）。')

  const warnings = []
  const notes = []
  const seen = new Map()

  const normalized = nodes.map((node, index) => {
    const id = normalizeId(node.id || node.label || `N${index + 1}`)
    let label = clean(String(node.label || node.title || id))
    if (!label) label = id
    if (label.length > 18) warnings.push(`节点 ${id} 的标签超过 18 字（${label.length} 字），图中可能换行错乱，建议拆成子节点。`)
    if (seen.has(id)) warnings.push(`节点 id 重复：${id}，后者会覆盖前者。`)
    seen.set(id, true)
    return {
      id,
      label,
      level: node.level === undefined ? 1 : Number(node.level) || 1,
      children: Array.isArray(node.children) ? node.children : [],
    }
  })
  if (normalized.length > 40) warnings.push('节点超过 40 个，Mermaid 图会难以阅读，建议按章节拆成多张子图。')

  const edges = (Array.isArray(input.edges) ? input.edges : []).map((edge, index) => {
    const from = normalizeId(edge.from || '')
    const to = normalizeId(edge.to || '')
    const relation = String(edge.relation || 'associative').toLowerCase()
    const label = clean(String(edge.label || ''))
    if (!from || !to) warnings.push(`第 ${index + 1} 条边缺少 from/to，已跳过。`)
    if (!RELATIONS.has(relation)) warnings.push(`第 ${index + 1} 条边的关系类型“${relation}”不在 causal/associative/temporal/mediation/moderation 之内，按相关性处理。`)
    if (relation === 'causal' && !label) warnings.push(`第 ${index + 1} 条因果边缺少标签：请写明理论预期或研究假设（如“假设 H1：师幼互动质量→语言发展”）。`)
    return { from, to, relation, label, index }
  }).filter(edge => edge.from && edge.to)

  let mermaid = ''
  if (kind === 'mindmap') {
    mermaid = buildMindmap(title, normalized)
  } else if (kind === 'variables') {
    mermaid = buildVariables(title, normalized, edges)
  } else if (kind === 'flow') {
    mermaid = buildFlow(title, normalized, edges)
  } else {
    throw new Error(`未知图形类型：${kind}，可用 mindmap / flow / variables / logic。`)
  }

  const causalCount = edges.filter(edge => edge.relation === 'causal').length
  const associativeCount = edges.filter(edge => edge.relation !== 'causal').length
  if (causalCount > 0) {
    notes.push('因果箭头（实线 + |标签|）应表述为理论预期或研究假设；只有实验、准实验或纵向设计才能支持因果结论，否则请在正文写作时降级为“相关/提示”。')
  }
  if (associativeCount > 0) {
    notes.push('相关箭头（虚线 -.->）只表示共变，不得在正文中改写为“导致”“造成”“决定”。')
  }
  if (kind === 'variables' && causalCount === 0 && associativeCount === 0) {
    warnings.push('变量关系图没有提供边：请补充变量之间的关系（自变量→因变量、中介、调节、控制）。')
  }
  return { kind, title, mermaid, nodeCount: normalized.length, edgeCount: edges.length, causalCount, associativeCount, warnings, notes }
}

/* ------------------------------------------------------- logic chain */

function buildLogicDiagram(title, input) {
  const raw = Array.isArray(input.chain)
    ? input.chain
    : Array.isArray(input.stages)
      ? input.stages
      : Array.isArray(input.nodes)
        ? input.nodes
        : []
  if (!raw.length) {
    throw new Error('kind=logic 需要 chain（或 stages）数组：按 7 个环节提供 stage / summary / source / status。')
  }

  const warnings = []
  const notes = []
  const provided = new Map()

  raw.forEach((item, index) => {
    const stage = canonicalStage(item.stage || item.name || item.label || item.title || '')
    if (!stage) {
      warnings.push(`第 ${index + 1} 项环节名“${clean(String(item.stage || item.label || '')) || '(空)'}”不在 7 个标准环节内，已跳过。`)
      return
    }
    if (provided.has(stage)) {
      warnings.push(`环节“${stage}”重复提供，后一项覆盖前一项。`)
    }
    const rawStatus = String(item.status || '').toLowerCase()
    const status = STATUS_ALIASES[rawStatus] || STATUS_ALIASES[String(item.status || '')] || 'partial'
    if (!STATUS_ALIASES[rawStatus] && !STATUS_ALIASES[String(item.status || '')]) {
      warnings.push(`环节“${stage}”的 status 无法识别，按“部分依据”处理；请使用 supported / partial / unstated。`)
    }
    provided.set(stage, {
      stage,
      summary: clean(String(item.summary || item.text || item.claim || '')),
      source: clean(String(item.source || item.page || item.section || '')),
      status,
    })
  })

  const chain = LOGIC_STAGES.map((stage, index) => {
    const found = provided.get(stage)
    if (found) return { ...found, index }
    return { stage, summary: '', source: '', status: 'unstated', index, missing: true }
  })

  const missing = chain.filter(item => item.missing).map(item => item.stage)
  for (const stage of missing) {
    warnings.push(`环节“${stage}”未提供，已按“原文未说明”处理；不要凭常识补全该环节。`)
  }
  if (!chain.some(item => item.status === 'supported')) {
    warnings.push('没有任何环节标记为 supported：请先回原文取证，再生成推理图。')
  }

  const coverage = {
    supported: chain.filter(item => item.status === 'supported').length,
    partial: chain.filter(item => item.status === 'partial').length,
    unstated: chain.filter(item => item.status === 'unstated').length,
    missing: missing.length,
  }

  const lines = ['flowchart TD', `  %% ${mermaidText(title)}`]
  const circles = ['①', '②', '③', '④', '⑤', '⑥', '⑦']
  for (const item of chain) {
    const badge =
      item.status === 'supported' ? '原文有依据' : item.status === 'partial' ? '部分依据' : '原文未说明'
    const summary = item.summary ? `<br/>${escapeQuotes(item.summary)}` : ''
    const source = item.source ? `<br/>依据：${escapeQuotes(item.source)}` : ''
    lines.push(`  S${item.index + 1}["${circles[item.index]} ${escapeQuotes(item.stage)}${summary}${source}<br/>［${badge}］"]`)
  }
  for (let index = 0; index < chain.length - 1; index++) {
    const target = chain[index + 1]
    if (target.status === 'unstated') {
      lines.push(`  S${index + 1} -.->|"依据不足｜不得补全"| S${index + 2}`)
    } else if (target.status === 'partial') {
      lines.push(`  S${index + 1} -.->|"部分依据｜建议核查"| S${index + 2}`)
    } else {
      const label = target.source ? `依据：${target.source}` : '逻辑推进'
      lines.push(`  S${index + 1} -->|"${escapeQuotes(label)}"| S${index + 2}`)
    }
  }

  const gaps = chain
    .filter(item => item.status !== 'supported')
    .map(item => ({
      stage: item.stage,
      status: item.status,
      summary: item.summary,
      action: item.status === 'unstated' ? '原文未说明：正文写“原文未说明”，不得补全' : '部分依据：回到原文核对页码后再下结论',
    }))

  notes.push('实线＝原文可支持的推进；虚线＝部分依据或依据不足。虚线环节在正文中必须标注“待核查/原文未说明”。')
  notes.push('“理论依据→研究问题/假设”与“方法→结果→结论”这两处最容易出现推论越界，建议逐条核对原文表述。')
  if (coverage.unstated > 0) {
    notes.push(`有 ${coverage.unstated} 个环节缺少原文依据（${chain.filter(item => item.status === 'unstated').map(item => item.stage).join('、')}），属于推理链缺口，不能替作者补齐。`)
  }

  return {
    kind: 'logic',
    title,
    mermaid: lines.join('\n'),
    chain,
    coverage,
    gaps,
    nodeCount: chain.length,
    edgeCount: chain.length - 1,
    causalCount: 0,
    associativeCount: 0,
    warnings,
    notes,
  }
}

function canonicalStage(name) {
  const needle = clean(String(name || '')).replace(/\s+/g, '')
  if (!needle) return undefined
  for (const [stage, aliases] of Object.entries(STAGE_ALIASES)) {
    if (aliases.some(alias => needle === alias.replace(/\s+/g, '') || needle.includes(alias.replace(/\s+/g, '')))) return stage
  }
  return undefined
}

/* ------------------------------------------------------------ builders */

function buildMindmap(title, nodes) {
  const roots = nodes.filter(node => node.level <= 1)
  const lines = ['mindmap', `  root((${mermaidText(title)}))`]
  const tree = roots.length ? roots : nodes
  for (const root of tree) {
    appendMindmapNode(lines, root, 0)
  }
  const extra = nodes.filter(node => node.level > 1 && !tree.includes(node))
  if (extra.length) {
    lines.push('    ' + '其他要点')
    for (const node of extra) lines.push(`      ${mermaidText(node.label)}`)
  }
  return lines.join('\n')
}

function appendMindmapNode(lines, node, depth) {
  const indent = '  '.repeat(2 + depth)
  lines.push(`${indent}${mermaidText(labelOf(node))}`)
  const children = node && Array.isArray(node.children) ? node.children : []
  for (const child of children) appendMindmapNode(lines, child, depth + 1)
}

function buildFlow(title, nodes, edges) {
  const lines = ['flowchart TD', `  %% ${mermaidText(title)}`]
  for (const node of nodes) {
    const open = node.level >= 3 ? '([' : '['
    const close = node.level >= 3 ? '])' : ']'
    lines.push(`  ${node.id}${open}"${escapeQuotes(node.label)}"${close}`)
  }
  for (const edge of edges) {
    const arrow = edge.relation === 'causal' ? '==>' : edge.relation === 'temporal' ? '-->' : '-.->'
    const label = edge.label ? `|"${escapeQuotes(edge.label)}"|` : ''
    lines.push(`  ${edge.from} ${arrow}${label} ${edge.to}`)
  }
  return lines.join('\n')
}

function buildVariables(title, nodes, edges) {
  const lines = ['graph LR', `  %% ${mermaidText(title)}`]
  for (const node of nodes) lines.push(`  ${node.id}["${escapeQuotes(node.label)}"]`)
  for (const edge of edges) {
    if (edge.relation === 'causal' || edge.relation === 'mediation' || edge.relation === 'moderation') {
      const label = edge.label || (edge.relation === 'mediation' ? '中介（待检验）' : edge.relation === 'moderation' ? '调节（待检验）' : '理论预期（待检验）')
      lines.push(`  ${edge.from} -->|"${escapeQuotes(label)}"| ${edge.to}`)
    } else {
      const label = edge.label || '相关（非因果）'
      lines.push(`  ${edge.from} -.->|"${escapeQuotes(label)}"| ${edge.to}`)
    }
  }
  return lines.join('\n')
}

function labelOf(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') return String(value.label || value.title || value.id || '')
  return String(value ?? '')
}

function clean(text) {
  return text.replace(/\s+/g, ' ').replace(/[\u0000-\u001f]/g, '').trim()
}

function normalizeId(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const ascii = raw.replace(/[^A-Za-z0-9_\u4e00-\u9fff]/g, '')
  if (/^[A-Za-z_]/.test(ascii)) return ascii.slice(0, 32)
  return `N${hash(raw)}`
}

function hash(text) {
  let value = 0
  for (let i = 0; i < text.length; i++) value = (value * 31 + text.charCodeAt(i)) >>> 0
  return value.toString(36).slice(0, 6)
}

const MERMAID_ESCAPE = {
  '(': '（',
  ')': '）',
  '[': '［',
  ']': '］',
  '{': '｛',
  '}': '｝',
  '<': '＜',
  '>': '＞',
  '|': '｜',
  '"': '“',
  '`': '‘',
  '#': '＃',
  '%': '％',
}

function mermaidText(text) {
  return clean(text).replace(/[()[\]{}<>|"`#%]/g, ch => MERMAID_ESCAPE[ch] || ch)
}

function escapeQuotes(text) {
  return clean(text)
    .replace(/"/g, '“')
    .replace(/\|/g, '｜')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/\n/g, ' ')
}
