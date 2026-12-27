/**
 * Statistical cross-check for ECE Research Reader (round 3, task 2).
 *
 * The caller registers body values and table references; this module compares
 * them and reports differences. It never decides which side is correct and it
 * never fills a missing number from statistical common sense.
 */

export const STAT_LABELS = {
  N: '样本量 N',
  M: '均值 M',
  SD: '标准差 SD',
  alpha: "Cronbach's α",
  r: '相关系数 r',
  B: '非标准化回归系数 B',
  beta: '标准化回归系数 β',
  F: 'F 值',
  t: 't 值',
  p: 'p 值',
  CI: '置信区间 CI',
  eta: '偏 η²',
  mediation: '中介效应',
  moderation: '调节效应',
  fit: '拟合指标',
  other: '其他统计量',
}

const ITEM_FAMILY = {
  r: 'correlation',
  B: 'unstandardized',
  beta: 'standardized',
}

const DESIGN_LABELS = {
  experimental: '实验研究',
  'quasi-experimental': '准实验研究',
  correlational: '相关/横断研究',
  longitudinal: '纵向研究',
  qualitative: '质性研究',
  mixed: '混合方法研究',
  review: '综述/元分析',
  unknown: '未说明的设计',
}

export function checkStatistics(input = {}) {
  const pairs = Array.isArray(input.pairs) ? input.pairs : []
  if (!pairs.length) {
    throw new Error('pairs 不能为空：请逐项登记“统计项目、正文位置、正文数值、表格位置/单元格”。')
  }
  const tables = Array.isArray(input.tables) ? input.tables : []
  const rows = pairs.map((pair, index) => evaluatePair(pair, tables, index))
  const issues = rows.map(row => row.issue).filter(Boolean)
  const markdown = renderStatReport({ rows, issues, tables, design: input.design })
  return {
    rows,
    issues,
    stats: summarize(rows),
    tables: tables.map(table => ({ id: table.id, label: table.label, page: table.page, status: table.status, confidence: table.confidence })),
    markdown,
  }
}

/* ------------------------------------------------------------ evaluate */

function evaluatePair(pair, tables, index) {
  const item = normalizeItem(pair.item)
  const body = parseStat(pair.bodyValue)
  const lookup = resolveTableValue(pair, tables)
  const table = lookup.table
  const tableStat = lookup.stat
  const rawHeader = clean(pair.tableHeader || lookup.header || '')
  const tableHeader = normalizeItem(rawHeader)
  const bodyLocation = clean(pair.bodyLocation) || '正文位置待核查'
  const tableLocation =
    clean(pair.tableLocation) ||
    lookup.location ||
    (table ? `${table.label}（${table.location || '位置待核查'}）` : '表格位置待核查')

  let conclusion = ''
  let issue = null

  if (item.key === 'other' && !clean(pair.item)) {
    issue = makeIssue('低', '统计项目不明确', '无法规范化该统计项目，已按“其他统计量”处理。', bodyLocation, tableLocation)
    conclusion = '无法核对（项目不明确）'
  } else if (body.missing && tableStat.missing) {
    conclusion = '无法核对：正文与表格均无可用数值'
  } else if (body.missing) {
    conclusion = '无法核对：正文未给出该统计量'
  } else if (tableStat.missing) {
    conclusion = /无法可靠提取/.test(tableStat.reason || '') ? '无法核对：表格无法可靠提取' : `无法核对：${tableStat.reason || '缺少表格数值'}`
  } else if (tableHeader.key && tableHeader.key !== item.key && ITEM_FAMILY[item.key] && ITEM_FAMILY[tableHeader.key]) {
    issue = makeIssue(
      '高',
      '指标类型不一致（待人工核实）',
      `正文按“${STAT_LABELS[item.key]}”登记，但表头对应“${STAT_LABELS[tableHeader.key]}”；相关系数、标准化系数与非标准化系数不能混用。`,
      bodyLocation,
      tableLocation,
    )
    conclusion = '指标类型不一致（待人工核实）'
  } else if (item.key === 'CI') {
    const check = compareCi(body, tableStat)
    conclusion = check.conclusion
    if (check.issue) issue = makeIssue('高', '置信区间与数值不一致（待人工核实）', check.issue, bodyLocation, tableLocation)
  } else if (item.key === 'fit') {
    const check = compareFit(tableStat, rawHeader)
    conclusion = check.conclusion
    if (check.issue) issue = makeIssue('高', '拟合指标超出可能范围（待人工核实）', check.issue, bodyLocation, tableLocation)
  } else {
    const check = compareValues(body, tableStat, item.key)
    conclusion = check.conclusion
    if (check.issue) issue = makeIssue('高', '正文与表格数值不一致（待人工核实）', check.issue, bodyLocation, tableLocation)
  }

  const significance = evaluateSignificance(pair, body, tableStat, tableHeader)
  if (significance.issue && !issue) {
    issue = makeIssue('高', '显著性描述与数值不一致（待人工核实）', significance.issue, bodyLocation, tableLocation)
    conclusion = '显著性不一致（待人工核实）'
  } else if (significance.issue) {
    issue.detail = `${issue.detail.replace(/[。；;]\s*$/, '')}；${significance.issue}`
  }

  const dfCheck = evaluateDf(pair, item, body, tableStat)
  if (dfCheck.issue) {
    if (!issue) conclusion = /^一致/.test(conclusion) ? `数值一致；样本量与自由度矛盾（待人工核实）` : '样本量与自由度矛盾（待人工核实）'
    if (issue) issue.detail = `${issue.detail.replace(/[。；;]\s*$/, '')}；${dfCheck.issue}`
    else issue = makeIssue('高', '样本量与自由度存在明显矛盾（待人工核实）', dfCheck.issue, bodyLocation, tableLocation)
  }

  return {
    index: index + 1,
    item: item.label,
    itemKey: item.key,
    variable: clean(pair.variable),
    bodyLocation,
    bodyValue: clean(pair.bodyValue) || '原文未报告',
    tableValue: tableStat.missing ? tableStat.reason || '无法可靠提取' : tableStat.text,
    tableLocation,
    tableHeader: tableHeader.key ? STAT_LABELS[tableHeader.key] : '',
    conclusion,
    issue,
    note: clean(pair.note),
  }
}

/* ------------------------------------------------------------ compare */

function compareValues(body, tableStat, key) {
  if (key === 'N') {
    if (body.value === tableStat.value) return { conclusion: '一致' }
    return { conclusion: '不一致（待人工核实）', issue: `正文 N=${body.text}，表格 N=${tableStat.text}；未判断哪一方正确。` }
  }
  const decimals = Math.min(countDecimals(body.text), countDecimals(tableStat.text))
  const tolerance = decimals > 0 ? 0.5 * 10 ** -decimals : 0
  if (Math.abs(body.value - tableStat.value) <= tolerance + 1e-9) return { conclusion: '一致' }
  if (body.op || tableStat.op) {
    const consistent = body.op && tableStat.op && body.op === tableStat.op && Math.abs(body.value - tableStat.value) < 1e-9
    if (consistent) return { conclusion: `一致（边界值 ${body.op}${body.text.replace(/^[<>=]+\s*/, '')}）` }
  }
  return {
    conclusion: '不一致（待人工核实）',
    issue: `正文 ${body.text}，表格 ${tableStat.text}；数值差 ${formatDiff(body.value, tableStat.value)}；未判断哪一方正确。`,
  }
}

function compareCi(body, tableStat) {
  const bodyRange = parseCi(body.text)
  const tableRange = parseCi(tableStat.text)
  if (!bodyRange || !tableRange) return { conclusion: '无法核对：置信区间格式无法解析' }
  const low = Math.min(bodyRange[0], tableRange[0])
  const high = Math.max(bodyRange[1], tableRange[1])
  const bodyInside = bodyRange[0] >= tableRange[0] - 0.0005 && bodyRange[1] <= tableRange[1] + 0.0005
  if (bodyInside) return { conclusion: '一致（正文 CI 在表格 CI 范围内）' }
  return {
    conclusion: '不一致（待人工核实）',
    issue: `正文 CI [${bodyRange.join(', ')}]，表格 CI [${tableRange.join(', ')}]（合并范围 ${low}–${high}）；未判断哪一方正确。`,
  }
}

function compareFit(tableStat, rawHeader) {
  const header = clean(rawHeader)
  const value = tableStat.value
  if (/cfi|tli|nfi|ifi/i.test(header) && (value < 0 || value > 1)) {
    return { conclusion: '超出可能范围（待人工核实）', issue: `CFI/TLI 类指标通常应在 0–1 之间，当前为 ${tableStat.text}。` }
  }
  if (/rmsea|srmr/i.test(header) && (value < 0 || value > 1)) {
    return { conclusion: '超出可能范围（待人工核实）', issue: `RMSEA/SRMR 通常应在 0–1 之间，当前为 ${tableStat.text}。` }
  }
  return { conclusion: '已记录（阈值判断需结合设计）' }
}

function evaluateSignificance(pair, body, tableStat) {
  const said = normalizeSignificance(pair.significance)
  if (!said) return { issue: '' }
  let p = null
  if (body.op && body.value !== undefined) p = { value: body.value, op: body.op }
  if (tableStat.op && tableStat.value !== undefined) p = { value: tableStat.value, op: tableStat.op }
  if (!p && /^p$/i.test(String(pair.item || '').trim())) p = tableStat
  if (!p) {
    const stars = (String(tableStat.text || '') + String(body.text || '')).match(/[*∗]/g)
    if (stars?.length) {
      const significant = said === '显著'
      return { issue: significant ? '' : '表格标有显著性符号，但正文写“不显著”。' }
    }
    return { issue: '' }
  }
  const significantByP = p.op === '<' ? p.value > 0.05 ? false : true : p.value < 0.05
  if (said === '显著' && !significantByP) return { issue: `正文称“显著”，但 p ${p.op || '='} ${p.value} 未达 .05。` }
  if (said === '不显著' && significantByP) return { issue: `正文称“不显著”，但 p ${p.op || '='} ${p.value} 小于 .05。` }
  return { issue: '' }
}

function evaluateDf(pair, item, body, tableStat) {
  if (!(item.key === 'F' || item.key === 't')) return { issue: '' }
  const df = parseDf(pair.df || '')
  if (!df) return { issue: '' }
  const n = parseStat(pair.n).value
  if (!Number.isFinite(n) || n <= 0) return { issue: '' }
  if (item.key === 'F' && df.length >= 2 && df[1] > n) {
    return { issue: `F 自由度 (${df.join(', ')}) 的分母自由度大于样本量 N=${n}；请核对样本量与自由度。` }
  }
  if (item.key === 't' && df[0] > n - 1) {
    return { issue: `t 自由度 ${df[0]} 大于 N−1=${n - 1}；请核对样本量与自由度。` }
  }
  return { issue: '' }
}

/* ------------------------------------------------------------ lookup */

function resolveTableValue(pair, tables) {
  const table = pickTable(pair, tables)
  if (!table) return { table: null, stat: { missing: true, reason: '未找到对应表格，需先调用 ece_read_paper(mode=tables)' }, header: '', location: '' }
  if (table.status === 'unreadable') {
    return { table, stat: { missing: true, reason: '无法可靠提取：连续文本丢失行列或解析不完整' }, header: '', location: table.location }
  }
  if (Number.isFinite(Number(pair.row)) && Number.isFinite(Number(pair.col))) {
    const rowIndex = Number(pair.row) - 1
    const colIndex = Number(pair.col) - 1
    const row = table.rows?.[rowIndex]
    if (!row || colIndex < 0 || colIndex >= row.cells.length) {
      return { table, stat: { missing: true, reason: `无法可靠提取：表格中不存在第 ${pair.row} 行第 ${pair.col} 列` }, header: '', location: table.location }
    }
    const value = row.cells[colIndex]
    return {
      table,
      stat: parseStat(value),
      header: table.columns?.[Number(pair.col)] || '',
      location: `${table.label} 第 ${pair.row} 行（数据行）第 ${pair.col} 列（数据列）`,
    }
  }
  if (clean(pair.tableValue)) {
    return { table, stat: parseStat(pair.tableValue), header: clean(pair.tableHeader), location: table.location }
  }
  return { table, stat: { missing: true, reason: '无法可靠提取：未指定表格单元格（row/col）或表格数值' }, header: '', location: table.location }
}

function pickTable(pair, tables) {
  if (!tables.length) return null
  const wanted = clean(pair.tableId).replace(/\s+/g, '')
  if (!wanted) return tables[0]
  return (
    tables.find(table => String(table.id).replace(/\s+/g, '') === wanted) ||
    tables.find(table => String(table.label).replace(/\s+/g, '') === wanted) ||
    tables[0]
  )
}

/* ------------------------------------------------------------ parsing */

function normalizeItem(value) {
  const raw = clean(value)
  const compact = raw.toLowerCase().replace(/[\s'’"]/g, '')
  if (!raw) return { key: 'other', label: STAT_LABELS.other }
  if (compact === 'n' || /样本量|样本数/.test(raw)) return { key: 'N', label: STAT_LABELS.N }
  if (compact === 'm' || compact === 'mean' || /均值|平均数/.test(raw)) return { key: 'M', label: STAT_LABELS.M }
  if (compact === 'sd' || /标准差/.test(raw)) return { key: 'SD', label: STAT_LABELS.SD }
  if (/^(alpha|α|cronbach)/.test(compact) || /克隆巴赫/.test(raw)) return { key: 'alpha', label: STAT_LABELS.alpha }
  if (compact === 'r' || compact === 'pearson' || /相关系数|相关/.test(raw)) return { key: 'r', label: STAT_LABELS.r }
  if (/^(beta|β)/.test(compact) || /标准化回归|标准化系数/.test(raw)) return { key: 'beta', label: STAT_LABELS.beta }
  if (compact === 'b' || /非标准化回归|非标准化系数/.test(raw)) return { key: 'B', label: STAT_LABELS.B }
  if (compact === 'f' || /^f值|f检验/.test(compact)) return { key: 'F', label: STAT_LABELS.F }
  if (compact === 't' || /^t值|t检验/.test(compact)) return { key: 't', label: STAT_LABELS.t }
  if (compact === 'p' || /^p值|显著性/.test(raw)) return { key: 'p', label: STAT_LABELS.p }
  if (/^(ci|95%ci)/.test(compact) || /置信区间/.test(raw)) return { key: 'CI', label: STAT_LABELS.CI }
  if (/ηp2|η²|偏eta|partialeta/.test(compact)) return { key: 'eta', label: STAT_LABELS.eta }
  if (/中介|indirect|间接效应/.test(raw)) return { key: 'mediation', label: STAT_LABELS.mediation }
  if (/调节|交互/.test(raw)) return { key: 'moderation', label: STAT_LABELS.moderation }
  if (/cfi|rmsea|srmr|χ²\/df|拟合/.test(compact)) return { key: 'fit', label: STAT_LABELS.fit }
  return { key: 'other', label: raw }
}

function parseStat(value) {
  const text = clean(value)
  if (!text || /^(无法|待核查|—|–|-|未报告|原文未说明|无法可靠提取)$/.test(text)) {
    return { missing: true, text, reason: '无可用数值' }
  }
  const normalized = text
    .replace(/[−–—]/g, '-')
    .replace(/，/g, '.')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
  const opMatch = normalized.match(/[<>]=?/)
  const numberMatch = normalized.match(/[-+]?\.?\d+(?:\.\d+)?/)
  if (!numberMatch) return { missing: true, text, reason: '数值格式无法解析' }
  return {
    missing: false,
    text,
    value: Number(numberMatch[0]),
    op: opMatch ? opMatch[0] : '',
    decimals: countDecimals(numberMatch[0]),
  }
}

function parseCi(text) {
  const numbers = String(text || '').match(/[-+]?\.?\d+(?:\.\d+)?/g)
  if (!numbers || numbers.length < 2) return null
  return [Number(numbers[0]), Number(numbers[1])]
}

function parseDf(text) {
  const numbers = String(text || '').match(/\d+(?:\.\d+)?/g)
  if (!numbers || !numbers.length) return null
  return numbers.map(Number)
}

function normalizeSignificance(value) {
  const text = clean(value)
  if (!text) return ''
  if (/不显著|无显著|未达显著|ns/i.test(text)) return '不显著'
  if (/显著/.test(text)) return '显著'
  return ''
}

function countDecimals(text) {
  const match = String(text || '').match(/[-+]?\.?(\d+)(?:\.(\d+))?/)
  if (!match) return 0
  return match[2] ? match[2].length : 0
}

function formatDiff(a, b) {
  const diff = Math.abs(a - b)
  if (diff === 0) return '0'
  return diff < 0.0001 ? diff.toExponential(2) : String(Math.round(diff * 10000) / 10000)
}

function makeIssue(level, rule, detail, bodyLocation, tableLocation) {
  return { level, rule, detail, bodyLocation, tableLocation }
}

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function summarize(rows) {
  const counts = { consistent: 0, inconsistent: 0, uncheckable: 0, typeMismatch: 0, dfIssue: 0 }
  for (const row of rows) {
    if (/不一致|矛盾|类型不一致/.test(row.conclusion)) counts.inconsistent++
    else if (/^一致/.test(row.conclusion)) counts.consistent++
    else if (/无法核对/.test(row.conclusion)) counts.uncheckable++
    if (/类型不一致/.test(row.conclusion)) counts.typeMismatch++
    if (/自由度/.test(row.conclusion)) counts.dfIssue++
  }
  return { total: rows.length, ...counts }
}

/* -------------------------------------------------------------- render */

function renderStatReport({ rows, issues, tables, design }) {
  const lines = []
  lines.push('## 统计数据正文—表格交叉核查')
  lines.push('')
  lines.push(
    `> 核查原则：只比较已登记的正文数值与表格单元格，**不判断哪一方正确**；任一侧缺失或表格不可读时写“无法核对/无法可靠提取”，不按统计常识补数。`,
  )
  lines.push('')
  if (design) lines.push(`**研究设计**：${DESIGN_LABELS[design] || design}`)
  if (tables.length) {
    lines.push(
      `**已识别表格**：${tables
        .map(table => `${table.label}（${tableStatusLabel(table.status)}，第 ${table.page ?? '无页码'} 页）`)
        .join('；')}`,
    )
  } else {
    lines.push('**已识别表格**：未提供；表格数值只能来自手动登记。')
  }
  lines.push('')
  lines.push('| 统计项目 | 原文位置 | 原文数值 | 对应表格数值 | 核查结论 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const row of rows) {
    const item = row.variable ? `${row.item}（${row.variable}）` : row.item
    lines.push(`| ${cell(item)} | ${cell(row.bodyLocation)} | ${cell(row.bodyValue)} | ${cell(row.tableValue)} | ${cell(row.conclusion)} |`)
  }
  lines.push('')

  const uncheckable = rows.filter(row => /无法核对/.test(row.conclusion)).length
  if (issues.length) {
    lines.push('### 发现的问题（待人工核实）')
    lines.push('')
    for (const issue of issues) {
      lines.push(`- **[${issue.level}] ${issue.rule}**：${issue.detail}`)
      lines.push(`  - 正文位置：${issue.bodyLocation}`)
      lines.push(`  - 表格位置：${issue.tableLocation}`)
    }
    lines.push('')
  } else if (uncheckable) {
    lines.push(
      `未发现可比对的数值/类型/显著性冲突；但 ${uncheckable} 项因表格不可读或缺少一侧数值而“无法核对”，不能当作“一致”。`,
    )
    lines.push('')
  } else {
    lines.push('未发现已登记项目中的数值、类型或显著性冲突；这不等于表格本身正确，仍需抽查。')
    lines.push('')
  }

  const suspicious = tables.filter(table => table.status !== 'parsed' || table.warnings?.length)
  if (suspicious.length) {
    lines.push('### 视觉核查提醒')
    lines.push('')
    for (const table of suspicious) {
      lines.push(`- ${table.label}（${table.location || `第 ${table.page} 页`}）：${tableStatusLabel(table.status)}。请打开原 PDF 对应页截图逐格核对。`)
    }
    lines.push('')
  }
  lines.push(
    '> 技术边界：本插件不渲染或读取 PDF 页面图像；表格重建只依赖文字层坐标/文档结构。多栏、合并单元格、跨页、字体编码或 OCR 问题都可能导致错位，必须以原 PDF 截图为准。',
  )
  return lines.join('\n')
}

function tableStatusLabel(status) {
  if (status === 'parsed') return '已重建'
  if (status === 'partial') return '部分可读'
  return '无法可靠提取'
}

function cell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
}
