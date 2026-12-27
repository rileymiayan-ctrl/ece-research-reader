/**
 * Academic-evidence quality control for ECE Research Reader (round 3).
 *
 * This module does not read the paper. It audits what the analysis registered:
 *   - A/B/C evidence items (original fact / analysis / to-verify)
 *   - the five traceability fields (page, section, table-or-figure, term, explanation)
 *   - the six credibility checks
 *   - risk levels and their stated basis
 *
 * Everything is deterministic so the same registration always produces the same
 * report. It cannot prove the paper says something; it only shows what the
 * analysis claims and where the gaps are.
 */

import { rigorCheck } from './rigor.js'

export const TYPE_LABELS = {
  A: 'A 原文事实',
  B: 'B 基于原文的分析',
  C: 'C 待核查信息',
}

export const RISK_LEVELS = ['高', '中', '低']

export const CREDIBILITY_CHECKS = [
  { key: 'dataConsistency', label: '研究结果与原始数据一致', hint: '核对正文数字与表/图/附录是否一致；读不到表格时登记为 C 类。' },
  { key: 'designSupport', label: '结论未超出研究设计', hint: '横断/相关设计不能支持因果或发展性结论。' },
  { key: 'theoryEvidence', label: '理论解释有证据', hint: '理论只能解释“为什么可能”，不能替代数据证据。' },
  { key: 'causality', label: '相关未被误读为因果', hint: '检查“导致/促进/影响”等措辞是否有设计依据。' },
  { key: 'effectSize', label: '显著性与实际效应未混淆', hint: '显著不等于重要；需报告效应量与置信区间。' },
  { key: 'hypothesisVsResult', label: '假设未被写成实证结果', hint: '写“数据支持/未支持 H1”，不把 H1 写成既成事实。' },
]

export const QUALITATIVE_CHECKS = [
  { key: 'sourceTraceability', label: '资料来源与收集过程可追溯', hint: '抽样/个案选择、资料类型、收集时间与程序、资料总量、引语编号。', failLevel: '中' },
  { key: 'codingCredibility', label: '编码过程与编码可信度有依据', hint: '编码过程说明；概念/主题/类别形成可追溯；可信度策略与方法适切；结论可回溯资料。', failLevel: '中' },
  { key: 'conclusionScope', label: '结论未超出个案或资料范围', hint: '是否把个案写成普遍规律；是否说明情境与资料边界。', failLevel: '高' },
  { key: 'interpretationSeparation', label: '资料、研究者解释与理论阐释清楚区分', hint: '三者关系是否清楚、可追溯；不要求机械分段。', failLevel: '中' },
  { key: 'theoryNotEvidence', label: '理论观点未被当成研究证据', hint: '理论是否作为解释框架/对话背景使用；是否被当作经验证据。', failLevel: '高' },
  { key: 'ethicsAndPositionality', label: '伦理说明、研究者立场与反思有交代', hint: '伦理审查/知情同意；研究者立场/角色；反身性。', failLevel: '中' },
]

const SUBCHECK_KEYS = ['ethicsConsent', 'positionality', 'reflexivity']
const SUBCHECK_LABELS = {
  ethicsConsent: '伦理审查、知情同意/监护人同意',
  positionality: '研究者角色、与参与者关系、立场说明',
  reflexivity: '研究者反思/反身性',
}
const BASIS_TYPES = ['reported', 'absent', 'explicitProblem']
const PAGE_OR_EVIDENCE_RE = /(第\s*\d+\s*页|p\.\s*\d+|#\s*\d+|证据\s*\d+|E-\d+)/i
const QUALITATIVE_STATUS_LABELS = { pass: '通过', warn: '待核查', fail: '不通过', unreported: '未报告', unchecked: '未检查' }
const STATUS_ALIASES = {
  pass: 'pass', ok: 'pass', '通过': 'pass', '已核查': 'pass', '一致': 'pass',
  warn: 'warn', pending: 'warn', '待核查': 'warn', '存疑': 'warn', '部分': 'warn',
  fail: 'fail', failed: 'fail', '不通过': 'fail', '否': 'fail', '越界': 'fail',
  unreported: 'unreported', unchecked: 'unchecked',
}

const STATUS_LABELS = { pass: '通过', warn: '待核查', fail: '不通过', unchecked: '未检查' }

const DESIGN_LABELS = {
  experimental: '实验研究',
  'quasi-experimental': '准实验研究',
  correlational: '相关/横断研究',
  longitudinal: '纵向研究',
  qualitative: '质性研究',
  quantitative: '量化研究',
  mixed: '混合方法研究',
  review: '综述/元分析',
  unknown: '未说明的设计',
}

export function buildQualityReport(input = {}) {
  const title = cleanText(input.title) || '学术证据质量控制报告'
  const design = String(input.design || 'unknown').toLowerCase()
  const designLabel = DESIGN_LABELS[design] || design
  const evidence = normalizeEvidence(input.evidence)
  if (!evidence.length) {
    throw new Error('evidence 不能为空：请先把重要结论登记为 A/B/C 三类条目（至少一条），再生成《学术证据质量控制报告》。')
  }

  const qualitative = isQualitativeDesign(design)
  const draft = cleanText(input.draft)
  const rigor = draft ? rigorCheck({ draft, design, pageCount: input.pageCount }) : null
  const checks = normalizeChecks(input.checks, checksForDesign(design), qualitative)
  const reportingGaps = qualitative ? collectReportingGaps(checks) : []
  const stats = summarize(evidence, checks, rigor)
  const issues = collectIssues(evidence, checks, rigor, qualitative)
  const risks = collectEvidenceRisks(evidence)
  const priority = collectPriority(risks, issues)
  const markdown = renderReport({ title, designLabel, evidence, checks, stats, issues, risks, priority, rigor, qualitative, reportingGaps })

  return {
    title,
    design,
    designLabel,
    stats,
    checks,
    reportingGaps,
    issues,
    risks,
    priority,
    rigor: rigor
      ? { counts: rigor.counts, riskCounts: rigor.riskCounts, score: rigor.score, typeStats: rigor.stats }
      : null,
    markdown,
  }
}

/* ------------------------------------------------------------ normalize */

function isQualitativeDesign(design) {
  return String(design || '').toLowerCase() === 'qualitative'
}

function checksForDesign(design) {
  return isQualitativeDesign(design) ? QUALITATIVE_CHECKS : CREDIBILITY_CHECKS
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.getPrototypeOf(value) === Object.prototype
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function normalizeStatusStrict(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  const status = STATUS_ALIASES[raw]
  if (!status) throw new Error(`非法检查状态：${value}（只允许 pass/warn/fail/unreported/unchecked）`)
  return status
}

function normalizeEvidence(list) {
  if (!Array.isArray(list)) {
    throw new Error('evidence 必须是数组：每项至少包含 claim（结论/要点）与 type（A/B/C）。')
  }
  return list.map((raw, index) => {
    const source = typeof raw === 'string' ? { claim: raw } : raw || {}
    const rawType = cleanText(source.type || source.kind || source.category)
    const type = normalizeType(rawType)
    const risk = normalizeRisk(source.risk || source.level)
    return {
      index: index + 1,
      claim: cleanText(source.claim || source.text || source.finding || source['结论']),
      type,
      typeAssumed: !rawType,
      page: cleanText(source.page || source.pages),
      section: cleanText(source.section || source.chapter),
      locator: cleanText(source.locator || source.table || source.figure || source['表图']),
      term: cleanText(source.term || source.keyTerm || source['术语']),
      explanation: cleanText(source.explanation || source.basis || source['解释']),
      risk,
      riskBasis: cleanText(source.riskBasis || source.risk_basis || source['依据']),
    }
  })
}

function normalizeType(value) {
  const raw = String(value || '').trim()
  if (/^(a|A)|原文|事实/.test(raw)) return 'A'
  if (/^(b|B)|分析|解释|推断/.test(raw)) return 'B'
  if (/^(c|C)|待核查|待核|存疑/.test(raw)) return 'C'
  return 'C'
}

function normalizeRisk(value) {
  const raw = String(value || '').trim()
  if (/高/.test(raw)) return '高'
  if (/中/.test(raw)) return '中'
  if (/低/.test(raw)) return '低'
  return ''
}

function normalizeChecks(input, checkList = CREDIBILITY_CHECKS, qualitative = false) {
  const source = input && typeof input === 'object' ? input : {}
  return checkList.map(({ key, label, hint, failLevel }) => {
    const raw = source[key]
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const rawStatus = hasOwn(obj, 'status') ? obj.status : (typeof raw === 'string' ? raw : undefined)
    let status = rawStatus === undefined
      ? 'unchecked'
      : (qualitative ? normalizeStatusStrict(rawStatus) : normalizeStatus(rawStatus))
    const note = cleanText(obj.note)
    const basis = cleanText(obj.basis)
    let basisType = cleanText(obj.basisType)
    if (basisType && !BASIS_TYPES.includes(basisType)) {
      throw new Error(`「${label}」的 basisType 非法：${basisType}（只允许 reported/absent/explicitProblem）`)
    }

    let subchecks = null
    if (qualitative && key === 'ethicsAndPositionality' && hasOwn(obj, 'subchecks')) {
      subchecks = normalizeSubchecks(obj.subchecks)
      const aggregate = aggregateSubchecks(subchecks)
      if (hasOwn(obj, 'status') && normalizeStatusStrict(obj.status) !== aggregate) {
        throw new Error('ethicsAndPositionality 的顶层 status 与三个子维度聚合结果不一致；请只提供子维度或提供与聚合一致的状态。')
      }
      status = aggregate
    }

    if (!qualitative) {
      if (status === 'unreported') {
        throw new Error('unreported 仅用于质性研究路径；量化设计请使用 unchecked。')
      }
      return { key, label, hint, status, note, basis }
    }

    if (status === 'unreported' && !basisType) basisType = 'absent'
    const check = { key, label, hint, failLevel, status, note, basis, basisType, subchecks }
    if (!subchecks) validateQualitativeEntry(check)
    if (subchecks) {
      for (const subKey of SUBCHECK_KEYS) {
        validateQualitativeEntry({ ...subchecks[subKey], key: `${key}.${subKey}` })
      }
    }
    return check
  })
}

function normalizeSubchecks(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('ethicsAndPositionality.subchecks 必须为普通对象（原型为 Object.prototype）；null、数组、字符串、Date、Map、Set、自定义原型均拒绝。')
  }
  for (const key of Object.keys(raw)) {
    if (!SUBCHECK_KEYS.includes(key)) {
      throw new Error(`不允许的子维度键：${key}（只允许 ethicsConsent / positionality / reflexivity）`)
    }
  }
  const result = {}
  for (const key of SUBCHECK_KEYS) {
    if (!hasOwn(raw, key)) {
      throw new Error(`缺少子维度：${key}（ethicsConsent / positionality / reflexivity 三项必须齐全）`)
    }
    const sub = raw[key]
    if (!isPlainObject(sub)) {
      throw new Error(`子维度 ${key} 必须为普通对象（原型为 Object.prototype）。`)
    }
    if (!hasOwn(sub, 'status')) {
      throw new Error(`子维度 ${key} 缺少 status。`)
    }
    const status = normalizeStatusStrict(sub.status)
    const note = cleanText(sub.note)
    const basis = cleanText(sub.basis)
    let basisType = cleanText(sub.basisType)
    if (basisType && !BASIS_TYPES.includes(basisType)) {
      throw new Error(`子维度 ${key} 的 basisType 非法：${basisType}`)
    }
    if (status === 'unreported' && !basisType) basisType = 'absent'
    result[key] = { key, label: SUBCHECK_LABELS[key], status, note, basis, basisType }
  }
  return result
}

function aggregateSubchecks(subchecks) {
  const statuses = SUBCHECK_KEYS.map(key => subchecks[key].status)
  if (statuses.includes('fail')) return 'fail'
  if (statuses.includes('warn')) return 'warn'
  if (statuses.includes('unchecked')) return 'unchecked'
  if (statuses.every(status => status === 'pass')) return 'pass'
  return 'unreported'
}

function validateQualitativeEntry(entry) {
  const { key, label, status, note, basis, basisType } = entry
  const name = key || label
  if (status === 'unreported') {
    if (basisType !== 'absent') {
      throw new Error(`「${name}」标为 unreported 时 basisType 必须为 absent（默认值），不能是 ${basisType || '空'}。`)
    }
    return
  }
  if (status === 'pass') {
    if (basisType === 'absent') throw new Error(`「${name}」标为 pass 时不能使用 basisType=absent。`)
    if (basisType === 'explicitProblem') throw new Error(`「${name}」标为 pass 时不能使用 basisType=explicitProblem。`)
    return
  }
  if (status === 'warn') {
    if (basisType === 'absent') throw new Error(`「${name}」标为 warn 时不能使用 basisType=absent。`)
    return
  }
  if (status === 'unchecked') return
  if (status !== 'fail') throw new Error(`「${name}」状态非法：${status}`)

  if (!cleanText(note) || !cleanText(basis)) {
    throw new Error(`「${name}」判为 fail 时必须提供 note 与 basis。`)
  }
  if (basisType !== 'explicitProblem') {
    throw new Error(`「${name}」判为 fail 时 basisType 必须为 explicitProblem；absent/reported/缺失均拒绝，不自动改判。`)
  }
  if (!PAGE_OR_EVIDENCE_RE.test(basis)) {
    throw new Error(`「${name}」判为 fail 时，basis 必须注明页码或证据编号。`)
  }
}

function collectReportingGaps(checks) {
  const gaps = []
  for (const check of checks) {
    if (check.key === 'ethicsAndPositionality' && check.subchecks) {
      for (const subKey of SUBCHECK_KEYS) {
        const sub = check.subchecks[subKey]
        if (sub.status === 'unreported') {
          gaps.push({
            check: check.key,
            subcheck: subKey,
            label: `${check.label} · ${SUBCHECK_LABELS[subKey]}`,
            note: sub.note,
            basis: sub.basis,
          })
        }
      }
      continue
    }
    if (check.status === 'unreported') {
      gaps.push({ check: check.key, subcheck: null, label: check.label, note: check.note, basis: check.basis })
    }
  }
  return gaps
}

function normalizeStatus(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (['pass', 'ok', '通过', '已核查', '一致'].includes(raw)) return 'pass'
  if (['warn', 'pending', '待核查', '存疑', '部分'].includes(raw)) return 'warn'
  if (['fail', 'failed', '不通过', '否', '越界'].includes(raw)) return 'fail'
  if (['unreported', '未报告'].includes(raw)) return 'unreported'
  return 'unchecked'
}

/* --------------------------------------------------------------- stats */

function summarize(evidence, checks, rigor) {
  const byType = { A: 0, B: 0, C: 0 }
  let pageAnchored = 0
  let pagePending = 0
  let sectionAnchored = 0
  let locatorAnchored = 0
  let termAnchored = 0
  let explained = 0
  let aWithPage = 0
  let aWithSection = 0
  let aWithLocator = 0
  const riskCounts = { 高: 0, 中: 0, 低: 0 }

  for (const item of evidence) {
    byType[item.type]++
    const pageIsPending = /待核查/.test(item.page)
    if (item.page && !pageIsPending) pageAnchored++
    if (pageIsPending) pagePending++
    if (item.section) sectionAnchored++
    if (item.locator) locatorAnchored++
    if (item.term) termAnchored++
    if (item.explanation) explained++
    if (item.type === 'A') {
      if (item.page && !pageIsPending) aWithPage++
      if (item.section) aWithSection++
      if (item.locator) aWithLocator++
    }
    const effectiveRisk = item.risk || (item.type === 'C' ? '中' : '')
    if (effectiveRisk) riskCounts[effectiveRisk]++
  }

  const checkCounts = { pass: 0, warn: 0, fail: 0, unreported: 0, unchecked: 0 }
  for (const check of checks) checkCounts[check.status]++

  const total = evidence.length
  const ratio = value => (total ? Math.round((value / total) * 100) : 0)

  return {
    total,
    byType,
    pageAnchored,
    pagePending,
    sectionAnchored,
    locatorAnchored,
    termAnchored,
    explained,
    pageCoverage: ratio(pageAnchored),
    sectionCoverage: ratio(sectionAnchored),
    locatorCoverage: ratio(locatorAnchored),
    termCoverage: ratio(termAnchored),
    explainedCoverage: ratio(explained),
    aWithPage,
    aWithSection,
    aWithLocator,
    riskCounts,
    checkCounts,
    rigorCounts: rigor ? rigor.counts : null,
  }
}

/* -------------------------------------------------------------- issues */

function collectIssues(evidence, checks, rigor, qualitative = false) {
  const issues = []
  const add = (level, rule, target, suggestion) => {
    issues.push({ level, rule, target: target || '报告', suggestion })
  }

  for (const item of evidence) {
    const label = item.claim ? `#${item.index} ${item.claim}` : `#${item.index}（缺少结论文本）`
    if (!item.claim) {
      add('高', '证据条目缺少结论文本', label, '补写该条结论/要点；没有 claim 的条目无法追溯。')
    }
    if (item.typeAssumed) {
      add('中', '未标注 A/B/C 类型', label, '按 A 原文事实 / B 基于原文的分析 / C 待核查 重新标注；当前按 C 处理。')
    }
    if (item.type === 'A') {
      if (!item.page && !item.section) {
        add('中', 'A 类事实缺少页码或章节', label, '回到 ece_read_paper 定位页码/章节；无法确认写“页码待核查”，不要生成页码。')
      }
      if (/待核查/.test(item.page)) {
        add('低', 'A 类事实的页码待核查', label, '先用 ece_read_paper(mode=search/page) 定位；确认前不要把该页码当作已核实。')
      }
    }
    if (item.type === 'B' && !item.explanation) {
      add('中', 'B 类分析未写分析依据', label, '写明依据的是哪条原文（页码/表图）、哪个理论前提或哪一步推理；不得让分析看起来像作者原话。')
    }
    if (item.type === 'C' && !item.risk) {
      add('中', 'C 类待核查项未标风险等级', label, '标 高/中/低 风险并说明依据；高风险会影响结论或引用准确性。')
    }
    if (item.risk && !item.riskBasis) {
      add('中', '风险等级缺少发现依据', label, '写明“发现了什么”（如表格合计不一致、前后表述冲突、缺少 p 值），不能只给等级。')
    }
  }

  for (const check of checks) {
    const target = qualitative ? '六项质性检查' : '六项检查'
    if (check.status === 'fail') {
      const level = qualitative ? (check.failLevel || '高') : '高'
      add(level, `可信度检查未通过：${check.label}`, target, check.note || check.hint)
    } else if (check.status === 'warn') {
      add('中', `可信度检查待核查：${check.label}`, target, check.note || check.hint)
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

function collectEvidenceRisks(evidence) {
  return evidence
    .map(item => {
      const level = item.risk || (item.type === 'C' ? '中' : '')
      if (!level) return null
      return {
        level,
        source: `${item.type} 类证据 #${item.index}`,
        claim: item.claim || '（缺少结论文本）',
        basis: item.riskBasis || item.explanation || '未写风险依据',
        action: item.type === 'C' ? '回原文核对数字/表述并补记依据' : '核对页码、表图与数字后再决定是否引用',
      }
    })
    .filter(Boolean)
    .sort(byRisk)
}

function collectPriority(risks, issues) {
  const list = [
    ...risks,
    ...issues.map(issue => ({
      level: issue.level,
      source: '规则/检查',
      claim: issue.rule,
      basis: [issue.target, issue.suggestion].filter(Boolean).join('｜'),
      action: '人工复核',
    })),
  ]
  return list.sort(byRisk)
}

function byRisk(a, b) {
  return RISK_LEVELS.indexOf(a.level) - RISK_LEVELS.indexOf(b.level)
}

/* -------------------------------------------------------------- render */

function renderQualitativeReport(context) {
  const { title, designLabel, evidence, checks, stats, issues, priority, reportingGaps } = context
  const lines = []
  const getCheck = key => checks.find(check => check.key === key)
  lines.push(`## ${title}`, '')
  lines.push(
    '> 本报告由 ece_quality_report 依据**已登记的证据条目与检查状态**规则化生成。' +
      '它只能核对已登记内容，不能证明原文不存在其他信息，也不替代人工阅读原文与证据核查。',
    '',
  )
  lines.push(
    `**研究设计**：${designLabel}｜**登记证据**：${stats.total} 条` +
      `（A ${stats.byType.A}／B ${stats.byType.B}／C ${stats.byType.C}）｜` +
      `**页码锚点**：${stats.pageAnchored} 条（${stats.pageCoverage}%）｜` +
      `**表/图锚点**：${stats.locatorAnchored} 条｜**原文术语**：${stats.termAnchored} 条`,
    '',
  )
  lines.push(
    `**风险分级**（证据条目）：高风险 ${stats.riskCounts['高']}｜中风险 ${stats.riskCounts['中']}｜低风险 ${stats.riskCounts['低']}；` +
      `**六项质性检查**：通过 ${stats.checkCounts.pass}｜待核查 ${stats.checkCounts.warn}｜不通过 ${stats.checkCounts.fail}｜` +
      `未报告 ${stats.checkCounts.unreported}｜未检查 ${stats.checkCounts.unchecked}；` +
      `**问题清单**：高 ${countLevel(issues, '高')}｜中 ${countLevel(issues, '中')}｜低 ${countLevel(issues, '低')}`,
    '',
  )
  lines.push(`**报告信息缺口**：${reportingGaps.length} 项（未报告/无法判断；不计入质量风险）`, '')

  /* 1 */
  lines.push('### 1. 原文信息提取是否完整', '')
  lines.push(`- 已登记 A 类原文事实 **${stats.byType.A}** 条：其中页码 ${stats.aWithPage} 条、章节 ${stats.aWithSection} 条、表/图 ${stats.aWithLocator} 条。`)
  lines.push(`- 页码待核查 ${stats.pagePending} 条；C 类待核查 ${stats.byType.C} 条；有解释/依据的条目 ${stats.explained} 条（${stats.explainedCoverage}%）。`)
  if (stats.byType.A === 0) {
    lines.push('- 判定：**尚未登记 A 类原文事实**，无法判断提取完整性；请先补充原文事实条目。')
  } else if (stats.pageCoverage >= 80) {
    lines.push('- 判定：已登记条目的页码锚点覆盖较完整；仍需人工抽查未登记的章节、表格与脚注。')
  } else {
    lines.push('- 判定：**已登记条目的锚点不足**，引用前需补齐页码/章节；完整性不能由本报告证明。')
  }
  if (stats.byType.C > 0) {
    lines.push('- 已登记待核查项：')
    for (const item of evidence.filter(entry => entry.type === 'C')) {
      lines.push(`  - [C${item.risk ? `·${item.risk}风险` : ''}] ${truncate(item.claim, 90)}${item.page ? `（${item.page}）` : ''}`)
    }
  }
  lines.push('')

  /* 2 */
  lines.push('### 2. 重要结论是否有原文依据', '')
  lines.push('| # | 类型 | 结论/要点 | 页码 | 章节 | 表/图 | 原文术语 | 解释/分析依据 | 风险 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const item of evidence) {
    lines.push(
      `| ${item.index} | ${item.type} | ${cell(item.claim)} | ${cell(item.page || '—')} | ${cell(item.section || '—')} | ` +
        `${cell(item.locator || '—')} | ${cell(item.term || '—')} | ${cell(item.explanation || '—')} | ${cell(item.risk || '—')} |`,
    )
  }
  lines.push('')

  /* 3 */
  lines.push('### 3. 资料与编码过程是否可追溯', '')
  lines.push('| 检查项 | 状态 | 说明 | 依据 |')
  lines.push('| --- | --- | --- | --- |')
  for (const check of checks) {
    lines.push(`| ${cell(check.label)} | ${QUALITATIVE_STATUS_LABELS[check.status]} | ${cell(check.note || '—')} | ${cell(check.basis || '—')} |`)
  }
  lines.push('')

  /* 4 */
  lines.push('### 4. 结论范围与解释边界', '')
  const scope = getCheck('conclusionScope')
  const separation = getCheck('interpretationSeparation')
  lines.push(`- 结论是否超出个案或资料范围：**${QUALITATIVE_STATUS_LABELS[scope.status]}**${scope.note ? `（${scope.note}）` : ''}`)
  lines.push(`- 资料、研究者解释与理论阐释是否清楚区分：**${QUALITATIVE_STATUS_LABELS[separation.status]}**${separation.note ? `（${separation.note}）` : ''}`)
  lines.push('')

  /* 5 */
  lines.push('### 5. 理论使用与伦理立场', '')
  const theory = getCheck('theoryNotEvidence')
  const ethics = getCheck('ethicsAndPositionality')
  lines.push(`- 理论观点是否被当成研究证据：**${QUALITATIVE_STATUS_LABELS[theory.status]}**${theory.note ? `（${theory.note}）` : ''}`)
  lines.push(`- 伦理说明、研究者立场与反思：**${QUALITATIVE_STATUS_LABELS[ethics.status]}**${ethics.note ? `（${ethics.note}）` : ''}`)
  if (ethics.subchecks) {
    lines.push(
      `- 子维度：${SUBCHECK_KEYS.map(key => `${SUBCHECK_LABELS[key]}=${QUALITATIVE_STATUS_LABELS[ethics.subchecks[key].status]}`).join('｜')}`,
    )
  }
  lines.push('')

  /* 6 */
  lines.push('### 6. 当前文献分析的主要不确定性', '')
  const unchecked = checks.filter(check => check.status === 'unchecked')
  const uncertain = []
  if (stats.pagePending) uncertain.push(`${stats.pagePending} 条证据的页码待核查`)
  if (stats.byType.C) uncertain.push(`${stats.byType.C} 条 C 类待核查信息`)
  if (unchecked.length) uncertain.push(`${unchecked.length} 项质性检查未检查（${unchecked.map(item => item.label).join('、')}）`)
  if (!uncertain.length) uncertain.push('未登记明显不确定性；仍受原文解析质量与人工核对范围限制')
  for (const item of uncertain) lines.push(`- ${item}`)
  lines.push('')
  lines.push('#### 报告信息缺口（不计入质量风险）', '')
  if (!reportingGaps.length) {
    lines.push('- 本次未记录报告信息缺口。')
  } else {
    for (const gap of reportingGaps) {
      lines.push(`- [未报告] ${gap.label}${gap.note ? `：${gap.note}` : ''}${gap.basis ? `（依据：${gap.basis}）` : ''}`)
    }
  }
  lines.push('')

  /* 7 */
  lines.push('### 7. 建议人工优先核查的内容', '')
  if (!priority.length) {
    lines.push('1. 未发现需要优先核查的已登记条目；建议随机抽查 2 条 A 类事实的页码与数字，并复核 C 类为 0 是否属实。')
  } else {
    priority.slice(0, 15).forEach((item, index) => {
      lines.push(`${index + 1}. **[${item.level}]** ${item.source}｜${truncate(item.claim, 80)}｜依据：${truncate(item.basis, 100)}｜核查：${item.action}`)
    })
  }
  lines.push('')
  lines.push('> 报告边界：规则化质控只能定位需人工复核的位置；质性检查的“通过”表示**本次登记未发现问题**，不等于论文结论正确。')
  return lines.join('\n')
}

function renderReport(context) {
  if (context.qualitative) return renderQualitativeReport(context)
  const { title, designLabel, evidence, checks, stats, issues, priority } = context
  const lines = []
  lines.push(`## ${title}`, '')
  lines.push(
    '> 本报告由 ece_quality_report 依据**已登记的证据条目与检查状态**规则化生成。' +
      '它只能核对已登记内容，不能证明原文不存在其他信息，也不替代人工阅读原文与统计复核。',
    '',
  )
  lines.push(
    `**研究设计**：${designLabel}｜**登记证据**：${stats.total} 条` +
      `（A ${stats.byType.A}／B ${stats.byType.B}／C ${stats.byType.C}）｜` +
      `**页码锚点**：${stats.pageAnchored} 条（${stats.pageCoverage}%）｜` +
      `**表/图锚点**：${stats.locatorAnchored} 条｜**原文术语**：${stats.termAnchored} 条`,
    '',
  )
  lines.push(
    `**风险分级**（证据条目）：高风险 ${stats.riskCounts['高']}｜中风险 ${stats.riskCounts['中']}｜低风险 ${stats.riskCounts['低']}；` +
      `**六项检查**：通过 ${stats.checkCounts.pass}｜待核查 ${stats.checkCounts.warn}｜不通过 ${stats.checkCounts.fail}｜未检查 ${stats.checkCounts.unchecked}；` +
      `**问题清单**：高 ${countLevel(issues, '高')}｜中 ${countLevel(issues, '中')}｜低 ${countLevel(issues, '低')}`,
    '',
  )

  /* 1 ---------------------------------------------------------------- */
  lines.push('### 1. 原文信息提取是否完整', '')
  lines.push(
    `- 已登记 A 类原文事实 **${stats.byType.A}** 条：其中页码 ${stats.aWithPage} 条、章节 ${stats.aWithSection} 条、表/图 ${stats.aWithLocator} 条。`,
  )
  lines.push(`- 页码待核查 ${stats.pagePending} 条；C 类待核查 ${stats.byType.C} 条；有解释/依据的条目 ${stats.explained} 条（${stats.explainedCoverage}%）。`)
  if (stats.byType.A === 0) {
    lines.push('- 判定：**尚未登记 A 类原文事实**，无法判断提取完整性；请先补充原文事实条目。')
  } else if (stats.pageCoverage >= 80) {
    lines.push('- 判定：已登记条目的页码锚点覆盖较完整；仍需人工抽查未登记的章节、表格与脚注。')
  } else {
    lines.push('- 判定：**已登记条目的锚点不足**，引用前需补齐页码/章节；完整性不能由本报告证明。')
  }
  if (stats.byType.C > 0) {
    lines.push('- 已登记待核查项：')
    for (const item of evidence.filter(entry => entry.type === 'C')) {
      lines.push(`  - [C${item.risk ? `·${item.risk}风险` : ''}] ${truncate(item.claim, 90)}${item.page ? `（${item.page}）` : ''}`)
    }
  }
  lines.push('')

  /* 2 ---------------------------------------------------------------- */
  lines.push('### 2. 重要结论是否有原文依据', '')
  lines.push('| # | 类型 | 结论/要点 | 页码 | 章节 | 表/图 | 原文术语 | 解释/分析依据 | 风险 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const item of evidence) {
    lines.push(
      `| ${item.index} | ${item.type} | ${cell(item.claim)} | ${cell(item.page || '—')} | ${cell(item.section || '—')} | ` +
        `${cell(item.locator || '—')} | ${cell(item.term || '—')} | ${cell(item.explanation || '—')} | ${cell(item.risk || '—')} |`,
    )
  }
  const aMissing = evidence.filter(item => item.type === 'A' && !item.page && !item.section).length
  const bMissing = evidence.filter(item => item.type === 'B' && !item.explanation).length
  lines.push('')
  lines.push(
    aMissing || bMissing
      ? `- 缺口：${aMissing} 条 A 类事实缺少页码/章节；${bMissing} 条 B 类分析缺少分析依据。`
      : '- 已登记条目均带有页码/章节或分析依据；未登记内容仍可能缺少依据。',
  )
  lines.push('')

  /* 3 ---------------------------------------------------------------- */
  lines.push('### 3. 数据与表格是否存在待核查事项', '')
  const cItems = evidence.filter(item => item.type === 'C')
  if (!cItems.length) {
    lines.push('- 未登记 C 类待核查项。仍需逐一核对正文数字与表/图是否一致，尤其是相关、回归与组间比较结果。')
  } else {
    for (const item of cItems) {
      const where = [item.page, item.section, item.locator].filter(Boolean).join('／') || '位置待核查'
      lines.push(`- [C${item.risk ? `·${item.risk}风险` : ''}] ${item.claim}（${where}）`)
      if (item.explanation) lines.push(`  - 待核查原因：${item.explanation}`)
      if (item.riskBasis) lines.push(`  - 风险依据：${item.riskBasis}`)
    }
  }
  lines.push('')

  /* 4 ---------------------------------------------------------------- */
  lines.push('### 4. 是否存在因果推断过度', '')
  const causality = checks.find(check => check.key === 'causality')
  lines.push(`- 六项检查「相关未被误读为因果」：**${STATUS_LABELS[causality.status]}**${causality.note ? `（${causality.note}）` : ''}`)
  const causalIssues = issues.filter(item => /因果表述超出设计|因果主张缺少设计支撑证据/.test(item.rule))
  if (causalIssues.length) {
    for (const item of causalIssues) lines.push(`- [${item.level}] ${item.rule}：${item.target}；建议：${item.suggestion}`)
  } else if (causality.status !== 'pass') {
    lines.push('- 规则自检未命中因果动词，但六项检查标记为“待核查/不通过”；以检查状态为准，需回原文核对结论措辞与设计依据。')
  } else {
    lines.push('- 规则自检未发现因果措辞越界；这只说明文本层面未触发规则，不等于研究设计支持因果。')
  }
  lines.push('')

  /* 5 ---------------------------------------------------------------- */
  lines.push('### 5. 是否存在理论与实证结果混淆', '')
  const theory = checks.find(check => check.key === 'theoryEvidence')
  const hypothesis = checks.find(check => check.key === 'hypothesisVsResult')
  lines.push(`- 六项检查「理论解释有证据」：**${STATUS_LABELS[theory.status]}**${theory.note ? `（${theory.note}）` : ''}`)
  lines.push(`- 六项检查「假设未被写成实证结果」：**${STATUS_LABELS[hypothesis.status]}**${hypothesis.note ? `（${hypothesis.note}）` : ''}`)
  const theoryIssues = issues.filter(item => /理论命题|理论推断|假设.*实证|假设与结果/.test(item.rule))
  if (theoryIssues.length) {
    for (const item of theoryIssues) lines.push(`- [${item.level}] ${item.rule}：${item.target}；建议：${item.suggestion}`)
  } else if (theory.status !== 'pass' || hypothesis.status !== 'pass') {
    lines.push('- 规则自检未命中“理论当证据/假设当事实”的表述，但相关检查未标记为“通过”；以检查状态为准，需人工复核。')
  } else {
    lines.push('- 规则自检未发现“理论命题被当作经验证据”或“假设被写成既成事实”的表述。')
  }
  lines.push('')

  /* 6 ---------------------------------------------------------------- */
  lines.push('### 6. 当前文献分析的主要不确定性', '')
  const unchecked = checks.filter(check => check.status === 'unchecked')
  const uncertain = []
  if (stats.pagePending) uncertain.push(`${stats.pagePending} 条证据的页码待核查`)
  if (stats.byType.C) uncertain.push(`${stats.byType.C} 条 C 类待核查信息`)
  if (unchecked.length) uncertain.push(`${unchecked.length} 项可信度检查未检查（${unchecked.map(item => item.label).join('、')}）`)
  const midRules = issues.filter(item => item.level === '中' && /规则自检/.test(item.rule))
  if (midRules.length) uncertain.push(`${midRules.length} 条规则自检中风险问题`)
  if (!uncertain.length) uncertain.push('未登记明显不确定性；仍受原文解析质量与人工核对范围限制')
  for (const item of uncertain) lines.push(`- ${item}`)
  lines.push(
    `- 说明：本报告只能反映“已登记条目”的确定性；${stats.pageCoverage < 100 ? '页码/表图未覆盖的部分应先回原文核对，再决定可否引用。' : '已登记条目锚点齐全，但未登记内容仍可能影响结论。'}`,
  )
  lines.push('')

  /* 7 ---------------------------------------------------------------- */
  lines.push('### 7. 建议人工优先核查的内容', '')
  if (!priority.length) {
    lines.push('1. 未发现需要优先核查的已登记条目；建议随机抽查 2 条 A 类事实的页码与数字，并复核 C 类为 0 是否属实。')
  } else {
    priority.slice(0, 15).forEach((item, index) => {
      lines.push(`${index + 1}. **[${item.level}]** ${item.source}｜${truncate(item.claim, 80)}｜依据：${truncate(item.basis, 100)}｜核查：${item.action}`)
    })
    if (priority.length > 15) lines.push(`- 另有 ${priority.length - 15} 条低优先级事项未列出，可在 issues 字段查看。`)
  }
  lines.push('')
  lines.push(
    `> 报告边界：规则化质控只能定位需人工复核的位置；六项检查的“通过”表示**本次登记未发现问题**，不等于论文结论正确。`,
  )

  return lines.join('\n')
}

/* ------------------------------------------------------------- helpers */

function cleanText(value) {
  if (value === null || value === undefined) return ''
  return String(value).replace(/\s+/g, ' ').trim()
}

function truncate(value, max) {
  const text = String(value || '')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function cell(value) {
  return truncate(cleanText(value), 120).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function countLevel(issues, level) {
  return issues.filter(item => item.level === level).length
}
