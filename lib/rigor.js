/**
 * Deterministic rigor checks for ECE Research Reader drafts.
 * These are textual heuristics: they flag places to re-read, they do not judge
 * whether a study is valid.
 */

const CAUSAL = /(导致|造成|引起|引发|决定了|决定着|决定因素|使得|证明|证实|必然|显著提高|显著改善|显著降低|提升|提高|降低|改善|促进|增强|削弱|有助于)/
const STAT_ANCHOR = /(p\s*[<>=]|p\s*值|t\s*\(|F\s*\(|χ²|卡方|β\s*=|b\s*=|M\s*=|SD\s*=|OR\s*=|95%\s*CI|置信区间)/
const EFFECT_SIZE = /(Cohen|效应量|η²|eta|partial\s*eta|d\s*=|OR\s*=|风险比|Hedges|R²)/
const SAMPLE = /(N\s*=|样本量|被试|研究对象|名幼儿|名儿童|名教师|名家长|个家庭|所幼儿园|人参与)/
const PAGE_ANCHOR = /(第\s*\d+\s*[页頁]|p\.\s*\d+|P\s*\d+|页码|第\s*\d+\s*章|第[一二三四五六七八九十]+节|[一二三四五六七八九十]+、[\u4e00-\u9fffA-Za-z]{2,10}|[（(][一二三四五六七八九十]+[）)][\u4e00-\u9fffA-Za-z]{2,10})/
const SOURCE_ANCHOR = /(【原文】|原文指出|原文报告|原文显示|原文未说明|作者认为|作者指出)/
const ABSOLUTE = /(所有|全部|完全|总是|从未|一定|无一例外|必然)/
const RELIABILITY = /(Cronbach|α\s*=|克隆巴赫|信度|重测|评分者一致|Kappa|ICC)/
const ETHICS = /(伦理|知情同意|审查|IRB|监护人同意)/
const CITATION = /(\[\d+(?:[-,，]\d+)*\]|（\s*[A-Za-z\u4e00-\u9fff][^（）]{0,40},\s*(19|20)\d{2}\s*）|\(\s*[A-Za-z][^()]{0,40},\s*(19|20)\d{2}\s*\))/
const MODEL_MARKERS = /(原文未说明|待核查|【原文】|【分析】|【推论】|【\s*[ABC]\s*】|[ABC]\s*类|原文指出|作者认为)/
const ABC_MARK = /(【\s*[ABC]\s*】|[ABC]\s*类\s*(?:原文事实|事实|分析|待核查)|【原文】|【分析】|【推论】|【待核查】)/
const TABLE_FIG = /(表\s*\d+|图\s*\d+|Table\s*\d+|Figure\s*\d+|附录\s*[A-Z\d]?)/
const HYPOTHESIS_FACT = /((?:假设|H)\s*[Hh]?\s*\d*[^。]{0,12}(?:得到|被|已|完全)?\s*(?:证实|验证|成立))/
const THEORY_AS_FACT = /(依恋理论|生态系统理论|社会文化理论|社会学习理论|自我决定理论|心理社会发展理论|情绪社会化理论|社会生态模型|家庭系统理论)(?:认为|指出|主张|表明|证明|强调)/
const SIG_AS_IMPORTANCE = /显著[^。]{0,40}(?:说明|表明|意味着|证明)[^。]{0,40}(?:有效|重要|有意义|有实际|起作用|干预效果|实践价值)/
const NUMERIC_CLAIM = /(r\s*=|β\s*=|b\s*=|t\s*\(|F\s*\(|χ²|p\s*[<>=]|M\s*=|SD\s*=|\d+(?:\.\d+)?%)/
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

export function rigorCheck(input) {
  const draft = String(input.draft || '').trim()
  if (!draft) throw new Error('draft 不能为空：请传入待检查的中文分析草稿。')
  const design = String(input.design || 'unknown').toLowerCase()
  const designLabel = DESIGN_LABELS[design] || design
  const causalQuestion = ['correlational', 'qualitative', 'review', 'unknown'].includes(design)
  const pageCount = Number.isFinite(Number(input.pageCount)) && Number(input.pageCount) > 0 ? Number(input.pageCount) : 0

  const issues = []
  const sentences = splitSentences(draft)
  const stats = {
    characters: draft.length,
    sentences: sentences.length,
    pageAnchors: (draft.match(new RegExp(PAGE_ANCHOR.source, 'g')) || []).length,
    causalSentences: 0,
    statSentences: 0,
    effectSizeMentions: (draft.match(new RegExp(EFFECT_SIZE.source, 'g')) || []).length,
    tableAnchors: (draft.match(new RegExp(TABLE_FIG.source, 'g')) || []).length,
    typeA: (draft.match(/【\s*A\s*】|A\s*类\s*(?:原文事实|事实)|【原文】/g) || []).length,
    typeB: (draft.match(/【\s*B\s*】|B\s*类\s*分析|【分析】/g) || []).length,
    typeC: (draft.match(/【\s*C\s*】|C\s*类\s*待核查|【待核查】|待核查/g) || []).length,
  }

  for (const sentence of sentences) {
    const text = sentence.text
    if (CAUSAL.test(text)) {
      stats.causalSentences++
      if (causalQuestion) {
        issues.push(issue('严重', '因果表述超出设计', sentence, `当前设计为“${designLabel}”，只能支持关联或共变。请把“${firstMatch(text, CAUSAL)}”改为“与…相关”“可能影响”“提示…存在联系”，或说明这是作者原文的因果主张而非你的推断。`))
      }
    }
    if (/显著/.test(text)) {
      stats.statSentences++
      if (!STAT_ANCHOR.test(text)) {
        issues.push(issue('中等', '显著性缺少统计量', sentence, '“显著”应附检验统计量与 p 值（如 t(120)=2.31, p=.022）或说明原文未报告；不要自行推断显著性。'))
      }
    }
    if (/显著/.test(text) && causalQuestion === false && !EFFECT_SIZE.test(text)) {
      issues.push(issue('中等', '缺少效应量', sentence, '统计显著不等于实践重要。请补效应量（Cohen d、η²、OR、R²）或标注“原文未报告效应量”。'))
    }
    if (ABSOLUTE.test(text)) {
      issues.push(issue('轻微', '绝对化措辞', sentence, `“${firstMatch(text, ABSOLUTE)}”这类全称判断需要总体性证据；单一样本研究应加上范围限定（如“在本样本中”）。`))
    }
    if (/(不显著|无显著|未达显著)/.test(text) && /(表明|说明|证明|意味着|可见|因此).{0,40}(没有影响|无影响|没有作用|无作用|不存在|不起作用|没有差异|无差异)/.test(text)) {
      issues.push(issue('中等', '把“不显著”误读为“无效应”', sentence, '统计不显著只说明当前数据不足以拒绝零假设，可能源于样本量不足或测量误差，不能证明“没有影响/没有差异”。请改写为“未发现显著效应”“统计上未能支持该效应”，并说明检验力限制。'))
    }
    if (/(研究表明|研究发现|已有研究|文献指出|数据显示)/.test(text) && !CITATION.test(text) && !SOURCE_ANCHOR.test(text) && !PAGE_ANCHOR.test(text)) {
      issues.push(issue('中等', '论断缺少出处', sentence, '转述他人研究或数据时需给出作者-年份或文献编号；无法给出时标注“待核查”。'))
    }
    if (
      /(因此|所以|由此可见|这说明|这表明|据此|从而)/.test(text) &&
      /(表明|说明|证明|意味着|可见|决定|导致|关键因素)/.test(text) &&
      !PAGE_ANCHOR.test(text) &&
      !SOURCE_ANCHOR.test(text) &&
      !/(【推论】|【分析】|【原文】|推论|我认为|笔者推断)/.test(text)
    ) {
      issues.push(issue('中等', '推理链条缺少依据标注', sentence, '从证据到结论的过渡句需要标注原文依据（第 N 页/章节），或明确写成【推论】；不能把推论直接写成结论。'))
    }
    if (
      THEORY_AS_FACT.test(text) &&
      /(因此|所以|可见|说明|表明|证明)/.test(text) &&
      !CITATION.test(text) &&
      !PAGE_ANCHOR.test(text) &&
      !/(【分析】|【推论】)/.test(text)
    ) {
      issues.push(issue('中等', '理论命题被当作经验证据', sentence, '理论只能提供解释框架，不能直接证明研究结论。请补上数据/文献依据，或改写为“理论上可以预期……”“该解释与第 N 页结果一致”。'))
    }
    if (HYPOTHESIS_FACT.test(text) && !/(结果|数据|检验|支持|未支持|部分支持)/.test(text)) {
      issues.push(issue('中等', '假设与结果的边界不清', sentence, '“假设成立/被证实”是理论命题，不是数据结果。请改为“数据支持/未支持 H1”，并在结果部分给出对应统计量与页码。'))
    }
    if (SIG_AS_IMPORTANCE.test(text) && !EFFECT_SIZE.test(text)) {
      issues.push(issue('中等', '把统计显著当作实际效应', sentence, '统计显著只说明“不太可能由抽样误差解释”，不等于效应重要或有实践价值。请补效应量（d、η²、OR、R²）与置信区间，或标注“原文未报告”。'))
    }
    if (NUMERIC_CLAIM.test(text) && !PAGE_ANCHOR.test(text) && !TABLE_FIG.test(text) && !/【原文】/.test(text)) {
      issues.push(issue('中等', '数据主张缺少表格或页码锚点', sentence, '出现统计量/百分比时需标注表/图编号或页码（如“表 2”“第 5 页”），否则无法核对正文数字与原始数据是否一致。'))
    }
  }

  if (stats.pageAnchors === 0) {
    issues.push(issue('中等', '缺少页码/章节锚点', null, '全文未出现页码或章节标注。精读结论应标注原文位置（如“第 3 页”“2.1 研究工具”），否则读者无法核查。'))
  }
  if (!MODEL_MARKERS.test(draft)) {
    issues.push(issue('轻微', '未区分原文与分析', null, '建议用【原文】【分析】【推论】或“原文未说明/待核查”标记信息来源，避免把 AI 推断读成论文结论。'))
  }
  if (['experimental', 'quasi-experimental', 'correlational', 'longitudinal', 'mixed'].includes(design) && !SAMPLE.test(draft)) {
    issues.push(issue('中等', '样本信息缺失', null, '量化研究分析应报告样本量、抽样方式与样本构成（年龄、地区、园所类型），请补充或标注“原文未说明”。'))
  }
  if (/(量表|问卷|观察量表|评定)/.test(draft) && !RELIABILITY.test(draft)) {
    issues.push(issue('中等', '工具信效度未报告', null, '涉及量表或问卷时应报告信度（Cronbach α、重测、评分者一致性）与效度证据；缺失时标注“原文未报告”。'))
  }
  if (/(幼儿|儿童|家长|教师).{0,12}(测量|观察|访谈|问卷|测评)/.test(draft) && !ETHICS.test(draft)) {
    issues.push(issue('轻微', '伦理信息缺失', null, '涉及幼儿与家庭数据的研究应说明知情同意、监护人同意与伦理审查情况；可在精读中注明“原文未说明”。'))
  }
  if (stats.causalSentences > 0 && causalQuestion === false && !/(随机分配|对照组|干预|追踪|纵向)/.test(draft)) {
    issues.push(issue('中等', '因果主张缺少设计支撑证据', null, '草稿出现因果表述，但未提到随机分配、对照组、干预或纵向追踪。请核对原文设计后再决定是否保留因果措辞。'))
  }
  if (pageCount > 0) {
    const over = new Set()
    for (const match of draft.matchAll(/【第\s*(\d+)\s*页】/g)) {
      const page = Number(match[1])
      if (page <= pageCount || over.has(page)) continue
      over.add(page)
      issues.push(
        issue('中等', '引用页序超出原文页数', { text: match[0], index: match.index }, `原文只有 ${pageCount} 个提取页。若引用的是印刷页码，请写“p.${page}（印刷页码）”；否则该页码可能为自行生成，需回原文核对。`),
      )
      if (over.size >= 3) break
    }
  }
  const pendingCount = (draft.match(/待核查/g) || []).length
  if (pendingCount >= 2 && !/(高风险|中风险|低风险|风险等级|风险\s*[:：])/.test(draft)) {
    issues.push(issue('轻微', '待核查项缺少风险等级', null, `草稿有 ${pendingCount} 处“待核查”，但未标高风险/中风险/低风险。请为每个待核查项写等级与发现依据，便于决定是否引用。`))
  }
  if (/(【原文】|【分析】)/.test(draft) && !/【\s*[ABC]\s*】/.test(draft)) {
    issues.push(issue('轻微', '仍使用旧标记，未标 A/B/C', null, '本轮要求用 A 原文事实 / B 基于原文的分析 / C 待核查 标注。可保留【原文】【分析】作补充，但重要条目应能对应到 A/B/C。'))
  }

  const counts = { 严重: 0, 中等: 0, 轻微: 0 }
  for (const item of issues) counts[item.severity]++

  return {
    design,
    designLabel,
    score: Math.max(0, 100 - counts['严重'] * 20 - counts['中等'] * 8 - counts['轻微'] * 3),
    counts,
    riskCounts: { 高: counts['严重'], 中: counts['中等'], 低: counts['轻微'] },
    stats,
    issues,
    note: '自检结果基于文本规则，只用于定位需要人工复核的位置，不能替代研究设计审查；分数不代表论文质量。',
  }
}

function issue(severity, rule, sentence, suggestion) {
  return {
    severity,
    rule,
    location: sentence ? sentence.text.slice(0, 60) : '全文',
    occurrence: sentence ? sentence.index : null,
    suggestion,
  }
}

function splitSentences(text) {
  const out = []
  let index = 0
  const parts = text.split(/(?<=[。！？；\n])/)
  for (const part of parts) {
    const trimmed = part.trim()
    if (trimmed) out.push({ text: trimmed, index })
    index += part.length
  }
  return out
}

function firstMatch(text, regex) {
  const match = text.match(regex)
  return match ? match[0] : ''
}
