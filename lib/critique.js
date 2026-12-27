/**
 * Critical reading report for ECE Research Reader (round 3, task 3).
 *
 * The point is not to find faults. Every critique must carry the six evidence
 * elements, and the problem type must distinguish an author error (A) from a
 * design limitation (B), an under-argument (C), a theoretical debate (D) or
 * missing material (E). The report also records what is worth keeping and what
 * a graduate researcher can borrow for their own study.
 */

import { rigorCheck } from './rigor.js'

export const DIMENSIONS = [
  '理论适切性',
  '概念与测量一致性',
  '研究设计适切性',
  '数据与统计解释',
  '论证与结论一致性',
  '学前教育专业价值',
]

export const PROBLEM_TYPES = {
  A: { label: 'A 原文明确存在的错误或不一致', short: 'A 原文错误/不一致' },
  B: { label: 'B 研究设计本身的局限', short: 'B 设计局限' },
  C: { label: 'C 作者没有充分论证的问题', short: 'C 论证不足' },
  D: { label: 'D 值得进一步讨论的理论问题', short: 'D 理论讨论' },
  E: { label: 'E 当前材料不足，无法判断', short: 'E 材料不足' },
}

export const SEVERITIES = ['高', '中', '低']

const SEVERITY_LABELS = {
  高: '高（可能影响主要结论或引用判断）',
  中: '中（影响某一维度的解释或部分结论）',
  低: '低（表达、局部或非核心问题）',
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

const IMPLICATION_LABELS = {
  mostValuable: '最值得借鉴的地方',
  designs: '值得参考的研究设计',
  notTransferable: '不适合直接照搬的地方',
  newQuestions: '可提出的新问题',
  avoidGaps: '如何避免重复原文献的不足',
}

export function buildCritiqueReport(input = {}) {
  const title = clean(input.title) || '批判性阅读报告'
  const design = String(input.design || 'unknown').toLowerCase()
  const designLabel = DESIGN_LABELS[design] || design
  const items = normalizeItems(input.items)
  if (!items.length) {
    throw new Error('items 不能为空：请至少登记一条批判性分析（含维度、A–E 类型、原文依据与问题）。')
  }
  const strengths = normalizeStrengths(input.strengths)
  const implications = normalizeImplications(input.implications)
  const draft = clean(input.draft)
  const rigor = draft ? rigorCheck({ draft, design, pageCount: input.pageCount }) : null
  const issues = collectIssues(items, strengths, implications, rigor)
  const counts = summarize(items, strengths, implications)
  const markdown = renderReport({ title, designLabel, items, strengths, implications, issues, counts, rigor })

  return {
    title,
    design,
    designLabel,
    items,
    strengths,
    implications,
    issues,
    counts,
    rigor: rigor ? { counts: rigor.counts, riskCounts: rigor.riskCounts, score: rigor.score } : null,
    markdown,
  }
}

/* ------------------------------------------------------------ normalize */

function normalizeItems(list) {
  if (!Array.isArray(list)) throw new Error('items 必须是数组。')
  return list.map((raw, index) => {
    const source = typeof raw === 'string' ? { problem: raw } : raw || {}
    const dimension = normalizeDimension(source.dimension)
    const type = normalizeType(source.type)
    return {
      index: index + 1,
      dimension: dimension.label,
      dimensionKey: dimension.key,
      type,
      typeLabel: PROBLEM_TYPES[type]?.label || PROBLEM_TYPES.C.label,
      quote: clean(source.quote || source.evidence || source.content),
      location: clean(source.location || source.page || source.section),
      problem: clean(source.problem || source.issue),
      why: clean(source.why || source.reason),
      impact: clean(source.impact || source.effect),
      alternative: clean(source.alternative || source.otherExplanation),
      severity: normalizeSeverity(source.severity || source.impactLevel),
      suggestion: clean(source.suggestion || source.advice),
      note: clean(source.note),
    }
  })
}

function normalizeDimension(value) {
  const text = clean(value)
  if (!text) return { key: '未分类', label: '未分类' }
  const direct = DIMENSIONS.find(dimension => text === dimension)
  if (direct) return { key: direct, label: direct }
  if (/理论/.test(text)) return { key: '理论适切性', label: '理论适切性' }
  if (/概念|测量|操作化/.test(text)) return { key: '概念与测量一致性', label: '概念与测量一致性' }
  if (/设计|样本|抽样|方法/.test(text)) return { key: '研究设计适切性', label: '研究设计适切性' }
  if (/统计|数据|分析/.test(text)) return { key: '数据与统计解释', label: '数据与统计解释' }
  if (/论证|结论|因果|推断/.test(text)) return { key: '论证与结论一致性', label: '论证与结论一致性' }
  if (/专业价值|实践|教育|教师|家庭|启示/.test(text)) return { key: '学前教育专业价值', label: '学前教育专业价值' }
  return { key: '未分类', label: text }
}

function normalizeType(value) {
  const text = clean(value)
  if (/^a|错误|不一致/i.test(text)) return 'A'
  if (/^b|局限|限制/i.test(text)) return 'B'
  if (/^c|论证不足|未充分|证据不足/i.test(text)) return 'C'
  if (/^d|理论|分歧|讨论/i.test(text)) return 'D'
  if (/^e|材料不足|无法判断|信息不足/i.test(text)) return 'E'
  return 'C'
}

function normalizeSeverity(value) {
  const text = clean(value)
  if (/高/.test(text)) return '高'
  if (/中/.test(text)) return '中'
  if (/低/.test(text)) return '低'
  return ''
}

function normalizeStrengths(list) {
  if (!Array.isArray(list)) return []
  return list
    .map(raw => {
      const source = typeof raw === 'string' ? { claim: raw } : raw || {}
      return {
        claim: clean(source.claim || source.content),
        location: clean(source.location || source.page || source.section),
        why: clean(source.why || source.reason),
      }
    })
    .filter(item => item.claim)
}

function normalizeImplications(value) {
  const source = value && typeof value === 'object' ? value : {}
  const result = {}
  for (const key of Object.keys(IMPLICATION_LABELS)) {
    result[key] = arrayOrString(source[key])
  }
  return result
}

function arrayOrString(value) {
  if (Array.isArray(value)) return value.map(clean).filter(Boolean)
  const text = clean(value)
  return text ? [text] : []
}

/* -------------------------------------------------------------- issues */

function collectIssues(items, strengths, implications, rigor) {
  const issues = []
  const add = (level, rule, target, suggestion) => issues.push({ level, rule, target, suggestion })

  for (const item of items) {
    const label = `#${item.index} ${item.dimension}｜${item.problem || '（未填写问题）'}`
    if (item.dimensionKey === '未分类') {
      add('中', '分析维度未归类', label, '按六个维度之一填写：理论适切性/概念与测量一致性/研究设计适切性/数据与统计解释/论证与结论一致性/学前教育专业价值。')
    }
    if (!item.quote || !item.location) {
      add(item.type === 'A' ? '高' : '中', '原文依据不完整', label, '补上被评价的原文内容与页码/章节；A 类错误必须有直接原文证据。')
    }
    if (!item.why) add('中', '未说明为什么是问题', label, '写清判断标准（理论/方法/统计/逻辑），不能只给结论。')
    if (!item.impact) add('中', '未说明对研究结论的影响', label, '说明该问题影响哪个结论、影响多大；无法判断时写“无法判断”。')
    if (!item.alternative) add('中', '未给出其他合理解释', label, '写出至少一种替代解释，避免把单一路径当成唯一答案。')
    if (!item.severity) add('中', '未标影响程度', label, '标 高/中/低，并说明依据。')
    if (item.type === 'A' && (!item.quote || !item.location)) {
      add('高', 'A 类错误缺少直接证据', label, 'A 类只能用于原文明确写错/前后不一致；证据不足时改为 C 或 E，不能把“看起来不对”当错误。')
    }
    if (item.type === 'B' && /(错误|失误|做错|违反|作者造成)/.test(`${item.problem} ${item.why}`)) {
      add('中', '把研究设计局限写成作者错误', label, 'B 类是设计固有局限，不是作者犯错；请改为“该设计无法支持……”。')
    }
    if (item.type === 'D' && /(作者.{0,6}(错误|不懂|误解)|错误地理解|不懂理论)/.test(`${item.problem} ${item.why}`)) {
      add('中', '把理论分歧当作作者犯错', label, 'D 类是学术观点分歧，应写成“可进一步讨论/另一种理论解释是……”。')
    }
    if (item.type === 'E' && (item.severity === '高' || /(证明|说明|表明|可以确定)/.test(item.impact))) {
      add('中', '材料不足却给出确定判断', label, 'E 类应写“当前材料无法判断”，不要把缺失信息推成结论。')
    }
    if (item.type === 'E' && !/无法判断|待核查|材料不足/.test(`${item.impact} ${item.problem}`)) {
      add('低', 'E 类未写明“无法判断”', label, '在影响/结论中明确写“无法判断”，避免被读成确定批评。')
    }
  }

  if (!strengths.length) {
    add('中', '未登记任何值得肯定之处', '报告', '批判性阅读不是只挑错。请至少登记一处有原文依据的优点，或在报告中明确说明为何没有。')
  }
  for (const key of Object.keys(IMPLICATION_LABELS)) {
    if (!implications[key].length) {
      add('低', `研究者启示缺少“${IMPLICATION_LABELS[key]}”`, '研究者启示', '补上这一问，或写“暂无/不适用”并说明理由。')
    }
  }

  if (rigor) {
    for (const item of rigor.issues) {
      const level = item.severity === '严重' ? '高' : item.severity === '中等' ? '中' : '低'
      add(level, `规则自检：${item.rule}`, item.location, item.suggestion)
    }
  }
  return issues
}

function summarize(items, strengths, implications) {
  const byType = { A: 0, B: 0, C: 0, D: 0, E: 0 }
  const bySeverity = { 高: 0, 中: 0, 低: 0, 未标: 0 }
  const byDimension = {}
  for (const dimension of DIMENSIONS) byDimension[dimension] = 0
  for (const item of items) {
    byType[item.type]++
    bySeverity[item.severity || '未标']++
    byDimension[item.dimension] = (byDimension[item.dimension] || 0) + 1
  }
  const implicationsFilled = Object.keys(IMPLICATION_LABELS).filter(key => implications[key].length).length
  const aInsufficient = items.filter(item => item.type === 'A' && (!item.quote || !item.location)).length
  return { total: items.length, byType, bySeverity, byDimension, strengths: strengths.length, implicationsFilled, aInsufficient }
}

/* -------------------------------------------------------------- render */

function renderReport({ title, designLabel, items, strengths, implications, issues, counts, rigor }) {
  const lines = []
  lines.push(`# ${title}`)
  lines.push('')
  lines.push(
    `> 本报告以“证据优先、客观批判”为原则：每条批评必须给出原文、位置、问题、理由、结论影响与其他解释；` +
      `**B/C/D/E 不等于作者犯错**，A 类才主张原文明确错误或不一致。原文没有问题的维度应明确肯定，不为了批判而挑错。`,
  )
  lines.push('')
  lines.push(`**研究设计**：${designLabel}｜**批判条目**：${counts.total}｜**值得肯定**：${counts.strengths} 处`)
  lines.push('')

  lines.push('## 一、六维批判分析表')
  lines.push('')
  lines.push('| 分析维度 | 原文依据 | 发现的问题 | 影响程度 | 改进或借鉴建议 |')
  lines.push('| --- | --- | --- | --- | --- |')
  const ordered = [...items].sort((a, b) => {
    const dimension = DIMENSIONS.indexOf(a.dimension) - DIMENSIONS.indexOf(b.dimension)
    if (dimension !== 0) return dimension
    return SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
  })
  for (const item of ordered) {
    const evidence = [trimTail(item.quote), item.location && `位置：${item.location}`].filter(Boolean).join('；')
    const problem = [trimTail(item.problem), item.why && `理由：${trimTail(item.why)}`].filter(Boolean).join('；')
    const impact = [
      item.severity ? SEVERITY_LABELS[item.severity] : '影响程度未标',
      item.impact && `影响：${trimTail(item.impact)}`,
    ]
      .filter(Boolean)
      .join('；')
    const suggestion = [
      trimTail(item.suggestion),
      item.alternative && `其他解释：${trimTail(item.alternative)}`,
    ]
      .filter(Boolean)
      .join('；')
    const badge = item.type === 'A' && (!item.quote || !item.location) ? 'A 证据不足' : item.type
    lines.push(`| ${cell(item.dimension)} | ${cell(evidence)} | ${cell(`【${badge}】${problem}`)} | ${cell(impact)} | ${cell(suggestion)} |`)
  }
  lines.push('')
  const missingDimensions = DIMENSIONS.filter(dimension => !counts.byDimension[dimension])
  if (missingDimensions.length) {
    lines.push(`未登记问题的维度：${missingDimensions.join('、')}。未发现问题不等于该维度不存在问题；若确认无问题，应在正文中明确肯定。`)
    lines.push('')
  }

  lines.push('## 二、问题性质分布')
  lines.push('')
  lines.push(
    `A 原文错误/不一致 ${counts.byType.A}${counts.aInsufficient ? `（其中证据不足 ${counts.aInsufficient}）` : ''}｜` +
      `B 设计局限 ${counts.byType.B}｜C 论证不足 ${counts.byType.C}｜` +
      `D 理论讨论 ${counts.byType.D}｜E 材料不足 ${counts.byType.E}；` +
      `影响程度：高 ${counts.bySeverity['高']}｜中 ${counts.bySeverity['中']}｜低 ${counts.bySeverity['低']}｜未标 ${counts.bySeverity['未标']}`,
  )
  lines.push('')
  for (const type of ['A', 'B', 'C', 'D', 'E']) {
    const group = items.filter(item => item.type === type)
    if (!group.length) continue
    lines.push(`### ${PROBLEM_TYPES[type].label}`)
    for (const item of group) {
      const insufficient = type === 'A' && (!item.quote || !item.location) ? '；A 类证据不足，建议改为 C/E 或补直接原文证据' : ''
      lines.push(`- #${item.index} ${item.dimension}：${item.problem}${item.location ? `（${item.location}）` : ''}${insufficient}`)
    }
    lines.push('')
  }

  lines.push('## 三、值得肯定之处')
  lines.push('')
  if (strengths.length) {
    lines.push('| 原文依据 | 值得肯定之处 |')
    lines.push('| --- | --- |')
    for (const strength of strengths) {
      lines.push(`| ${cell([strength.claim, strength.location].filter(Boolean).join('；'))} | ${cell(strength.why || '原文未说明')} |`)
    }
  } else {
    lines.push('未登记值得肯定之处。批判性阅读应同时识别论文的贡献；请补充至少一处有原文依据的优点。')
  }
  lines.push('')

  lines.push('## 四、研究者启示')
  lines.push('')
  let number = 1
  for (const key of Object.keys(IMPLICATION_LABELS)) {
    const values = implications[key]
    lines.push(`### ${number}. ${IMPLICATION_LABELS[key]}`)
    if (values.length) for (const value of values) lines.push(`- ${value}`)
    else lines.push('- 未填写；若确无相关内容，请写“暂无/不适用”并说明理由。')
    lines.push('')
    number++
  }

  lines.push('## 五、证据边界与自检')
  lines.push('')
  if (issues.length) {
    for (const issue of issues) {
      lines.push(`- [${issue.level}] ${issue.rule}：${issue.target}${issue.suggestion ? `；建议：${issue.suggestion}` : ''}`)
    }
  } else {
    lines.push('- 未发现六要素、问题类型或影响程度层面的明显缺口；仍不能替代人工阅读原文。')
  }
  if (rigor) {
    lines.push(
      `- 规则自检：严重 ${rigor.counts['严重']}｜中等 ${rigor.counts['中等']}｜轻微 ${rigor.counts['轻微']}；规则问题只定位需复核的位置，不代表论文质量。`,
    )
  }
  lines.push('- 学术客观性声明：本报告区分“作者错误（A）”“设计局限（B）”“论证不足（C）”“理论讨论（D）”“材料不足（E）”；后四类不是作者犯错。')
  return lines.join('\n')
}

/* ------------------------------------------------------------- helpers */

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function trimTail(value) {
  return String(value ?? '').replace(/[。；;]\s*$/, '')
}

function cell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '；')
}
