/**
 * ECE Research Reader (幼研智读) — Host half.
 *
 * Registers eight tools that make paper reading verifiable instead of guessed:
 *   ece_read_paper     page-anchored source extraction, navigation and tables
 *   ece_analysis_pack  reading modes and the analysis frames (A–E + quality/table/critique)
 *   ece_diagram        Mermaid mindmap / research-flow / variable-relation builder
 *   ece_rigor_check    textual rigor audit of a draft
 *   ece_quality_report A/B/C evidence register + six checks -> quality report
 *   ece_stat_check     body-vs-table statistical cross-check
 *   ece_critique_report six-dimension critical reading report
 *   ece_save_note      persist a reading note as Markdown
 *
 * It also appends a short behaviour protocol to the system prompt so the agent
 * reaches for these tools when the user asks for a close reading.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { extractDocument } from './lib/extract.js'
import { MODES, PARADIGM_DESIGNS, RULES, getFrame } from './lib/frames.js'
import { buildDiagram } from './lib/diagram.js'
import { rigorCheck } from './lib/rigor.js'
import { CREDIBILITY_CHECKS, QUALITATIVE_CHECKS, buildQualityReport } from './lib/quality.js'
import { collectTables, renderTables } from './lib/tables.js'
import { checkStatistics } from './lib/stats.js'
import { buildCritiqueReport } from './lib/critique.js'

const MAX_PAGE_SPAN = 12
const READ_CHARS_DEFAULT = 12000
const READ_CHARS_MAX = 40000

const PROMPT = `## 幼研智读（ECE Research Reader）
当用户在学前教育、儿童发展、教育心理或教育学语境下要求精读论文、提取文献信息、梳理研究逻辑、画研究框架图、做批判性阅读或提炼研究启示时：
1. 若用户尚未指定阅读模式，先询问：A 完整论文精读 / B 核心内容提取 / C 研究逻辑分析 / D 思维导图生成 / E 批判性阅读。
2. 读原文必须调用 ece_read_paper（先 mode=outline 看结构，再按页/章节取正文）；不得仅凭标题、摘要或常识推测正文内容、数据与页码。
3. 分析内容按三类标注：A 原文事实（附页码/章节/表图）、B 基于原文的分析（写明分析依据，不得写成作者原话）、C 待核查（解析不全、数字疑问、前后不一致、缺统计信息）。无法确认页码写“页码待核查”，不得自行生成。
4. 按 ece_analysis_pack 返回的框架组织输出；重要结论尽量给“页码→章节→表/图编号→原文关键术语→解释”五要素。调用 ece_analysis_pack 时按论文研究范式传入 design（量化/相关/实验/准实验/纵向/质性/混合/综述/理论），并遵循返回的“研究范式适配”：不适用项写“不适用”，不强行生成统计量或效应量。
5. 不得把相关关系写成因果，不得把理论假设写成实证结果，不得把统计显著写成实际效应；统计量缺失写“原文未报告”，不要补算。
6. 完整精读（A 模式）结束前，调用 ece_quality_report 生成《学术证据质量控制报告》（七节），并把高风险项同步写进正文；交付前可用 ece_rigor_check 自检草稿的措辞与证据标注。
7. 需要结构图时，先整理节点与边，再调用 ece_diagram 生成 Mermaid。
8. 做“论文逻辑推理图”时：按 研究背景→已有研究不足→理论依据→研究问题/假设→研究方法→研究结果→作者结论 逐环节取证，再调用 ece_diagram(kind=logic, chain=[…])；原文没有依据的环节必须标 unstated，并在正文写“原文未说明”，不得用学科常识补全。
9. 论文含表格时，先调用 ece_read_paper(mode=tables) 独立识别表格：表号/表题、行列变量、单元格、脚注、页码、正文提及；连续文本无法还原行列时标“无法可靠提取”，不得把数字流按顺序猜成单元格，并提醒查看原 PDF 截图。
10. 需要核对统计结果时调用 ece_stat_check：逐项登记统计项目（N/M/SD/α/r/B/β/F/t/p/CI/中介/调节/拟合）、正文位置与数值、表格 id 与行列；区分 r、B、β，不能混用。正文与表格不一致时同时列出两处并标“待人工核实”，不得擅自选一个作为正确值；p 值不等于实际重要性。
11. 做批判性阅读时，按六维（理论适切性、概念与测量一致性、研究设计适切性、数据与统计解释、论证与结论一致性、学前教育专业价值）取证；每条批评给六要素（原文、位置、问题、理由、结论影响、其他解释），并用 A–E 区分原文错误/设计局限/论证不足/理论讨论/材料不足；不得把 B/C/D/E 写成作者犯错，原文无问题要明确肯定；最后调用 ece_critique_report 生成表格与研究者启示五问。`

const HEADING_PATTERNS = [
  /^(摘\s*要|abstract|关键词|key\s*words?)\b/i,
  /^(引\s*言|前\s*言|绪\s*论|问题的提出|研究背景|文献综述|研究综述|introduction|background|literature review)\b/i,
  /^(研究设计|研究方[法式]|研究方法|研究对象|研究工具|数据收集|数据分析|method|methods|participants|measures|procedure)\b/i,
  /^(研究结果|结果与分析|数据分析|result|results|findings)\b/i,
  /^(讨\s*论|分\s*讨|discussion)\b/i,
  /^(结\s*论|结论与建议|研究结论|conclusion|conclusions)\b/i,
  /^(研究局限|局\s*限|不足|limitations?)\b/i,
  /^(未来研究|未来方向|研究展望|启示|建议|future research|implications?)\b/i,
  /^(参考文献|references|附录|致谢|appendix)\b/i,
  /^([一二三四五六七八九十]+)\s*[、.．]\s*\S{2,30}$/,
  /^[（(][一二三四五六七八九十]+[）)]\s*\S{2,30}$/,
  /^[（(]\d+[）)]\s*\S{2,30}$/,
  /^\d+(\.\d+){0,2}\s*[、.．]?\s*[\u4e00-\u9fffA-Za-z].{0,28}$/,
]

export const inject = ['tools']

export function apply(ctx) {
  const tools = ctx.tools
  const systemPrompt = ctx.get('systemPrompt')

  if (systemPrompt) {
    ctx.effect(() =>
      systemPrompt.section({ name: 'ece-research-reader', order: 60, text: PROMPT }),
    )
  }

  // Resolve the working directory lazily: the service may be registered after
  // this plugin activates, and `defaultDirectory` is the profile directory.
  const noteBase = async (exec, args) => {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory && exec?.agent) {
      try {
        const dir = await workingDirectory.ensure(exec.agent)
        if (dir) return dir
      } catch {
        /* fall through to the source directory */
      }
    }
    if (args?.source) {
      const sourcePath = path.resolve(String(args.source))
      if (path.extname(sourcePath)) return path.dirname(sourcePath)
    }
    return process.cwd()
  }

  const definitions = [
    readPaperTool(),
    analysisPackTool(),
    diagramTool(),
    rigorCheckTool(),
    qualityReportTool(),
    statCheckTool(),
    critiqueReportTool(),
    saveNoteTool(noteBase),
  ]
  for (const definition of definitions) {
    ctx.effect(() => tools.register(definition))
  }
}

/* --------------------------------------------------------------- tools */

function readPaperTool() {
  return {
    name: 'ece_read_paper',
    description:
      '幼研智读：读取并导航用户上传的学前教育/教育学论文原文（PDF、Word、TXT、Markdown、HTML）。' +
      'mode=outline 返回页数、每页字数与候选章节标题；mode=section 按章节标题定位并返回该段原文；' +
      'mode=page 按页码范围返回原文；mode=search 按关键词返回命中段落及页号；' +
      'mode=tables 独立识别表格（表号/表题、行列、单元格、表注、页码、正文提及），PDF 按文字坐标重建、Word 按表格 XML 还原，无法还原时标“无法可靠提取”并提示查看原 PDF 截图。' +
      '返回的原文带【第 N 页】标记，分析结论必须引用了这些标记才算有依据。PDF 页序为 PDF 页序，可能不同于印刷页码。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '论文文件的绝对路径（.pdf/.docx/.txt/.md/.html）。' },
        mode: { type: 'string', enum: ['outline', 'section', 'page', 'search', 'tables'], description: '读取方式。' },
        section: { type: 'string', description: 'mode=section 时的章节标题（可用标题的一部分，如“研究工具”）。' },
        page_from: { type: 'number', description: 'mode=page 的起始页，从 1 开始。' },
        page_to: { type: 'number', description: 'mode=page 的结束页，包含该页。' },
        query: { type: 'string', description: 'mode=search 时的关键词，可用空格分隔多个关键词。' },
        max_chars: { type: 'number', description: '本次返回的最大字符数，默认 12000，上限 40000。' },
      },
      required: ['path', 'mode'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderReadResult(value) }],
    },
    async execute(args) {
      const mode = String(args.mode || 'outline')
      const doc = await extractDocument(args.path, { layout: mode === 'tables' })
      const maxChars = clampNumber(args.max_chars, READ_CHARS_DEFAULT, 1000, READ_CHARS_MAX)
      const base = {
        path: doc.path,
        kind: doc.kind,
        pageCount: doc.pageCount,
        totalChars: doc.totalChars,
        mode,
        warnings: doc.warnings,
      }

      if (mode === 'outline') {
        return {
          ...base,
          pages: doc.pages.map(page => ({
            page: page.index,
            chars: page.text.length,
            head: page.text.replace(/\s+/g, ' ').slice(0, 80),
          })),
          headings: findHeadings(doc.pages),
          nextHint: '用 mode=section 或 mode=page 读取需要的原文段落，再开始结构化分析；有表格时用 mode=tables。',
        }
      }

      if (mode === 'tables') {
        const collected = collectTables(doc, { pageFrom: args.page_from, pageTo: args.page_to })
        return {
          ...base,
          mode,
          pageFrom: collected.pageFrom,
          pageTo: collected.pageTo,
          tables: collected.tables,
          tableCount: collected.tables.length,
          nextHint:
            collected.tables.length === 0
              ? '未检测到表格题注；这不等于没有表格，请查看原 PDF 页面。'
              : '用 ece_stat_check 逐项登记正文数值与表格行/列（row/col 从数据区第 1 行/列起）做交叉核查。',
        }
      }

      if (mode === 'section') {
        const heading = String(args.section || '').trim()
        if (!heading) throw new Error('mode=section 需要 section 参数（章节标题或其中一部分）。')
        const hit = findSection(doc.pages, heading)
        if (!hit) {
          return {
            ...base,
            found: false,
            availableHeadings: findHeadings(doc.pages).slice(0, 40),
            nextHint: '没有匹配到该章节标题。请从 availableHeadings 中选择，或改用 mode=search / mode=page。',
          }
        }
        const slice = sliceSection(doc.pages, hit, maxChars)
        if (slice) {
          return {
            ...base,
            found: true,
            section: hit.text,
            fromPage: hit.page,
            toPage: hit.page,
            text: slice.text,
            truncated: slice.truncated,
            nextHint: '已按标题边界截取该小节原文。若需要上下文，可用 mode=page 读取相邻页。',
          }
        }
        const collected = collectPages(doc.pages, hit.page, hit.page + MAX_PAGE_SPAN, maxChars)
        return {
          ...base,
          found: true,
          section: hit.text,
          fromPage: hit.page,
          toPage: collected.toPage,
          text: collected.text,
          truncated: collected.truncated,
          nextHint: '引用时请写“第 N 页”或章节名。若内容被截断，可提高 max_chars 或继续读取后续页。',
        }
      }

      if (mode === 'page') {
        const from = Math.max(1, clampNumber(args.page_from, 1, 1, doc.pageCount))
        const to = Math.max(from, clampNumber(args.page_to, from, from, doc.pageCount))
        const collected = collectPages(doc.pages, from, to, maxChars)
        return {
          ...base,
          fromPage: from,
          toPage: collected.toPage,
          text: collected.text,
          truncated: collected.truncated,
          nextHint: collected.truncated ? '本次返回被截断，请缩小页码范围或提高 max_chars。' : '可继续读取下一段页码。',
        }
      }

      if (mode === 'search') {
        const query = String(args.query || '').trim()
        if (!query) throw new Error('mode=search 需要 query 参数（关键词）。')
        return {
          ...base,
          query,
          hits: searchPages(doc.pages, query),
          nextHint: '命中段落只作定位用；引用前请用 mode=page 读取完整上下文。',
        }
      }

      throw new Error(`未知 mode：${mode}。可用 outline / section / page / search。`)
    },
  }
}

function analysisPackTool() {
  return {
    name: 'ece_analysis_pack',
    description:
      '幼研智读：返回分析框架与硬性规范。task=menu 返回 A–E 阅读模式；info 为文献基本信息提取；deep_read 为十项结构化精读；' +
      'logic 为研究逻辑分析（六条链：背景→问题、理论→假设、概念→变量、方法→问题、结果→结论、局限批判）；' +
      'logic_chain 为“论文逻辑推理图”的七环节取证与构图规范；diagram_spec 为图形规格；implications 为科研启示；critique 为批判性阅读；' +
      'quality 为《学术证据质量控制报告》框架（A/B/C 标记、证据追溯五要素、六项可信度检查、风险分级与七节报告）；' +
      'table_check 为表格独立识别、统计指标区分、正文—表格交叉核查与五列数据核查表规范；' +
      'critical_read（critique）为六维学术批判性阅读：理论适切性、概念与测量一致性、研究设计适切性、数据与统计解释、论证与结论一致性、学前教育专业价值，' +
      '含六项证据、A–E 问题性质、影响程度、报告表格与研究者启示五问。' +
      '可选 design：按研究范式追加“研究范式适配”一节（重点取证项、可标注不适用项、解释边界），避免对质性/理论研究强行生成统计项。' +
      '调用后必须按返回的章节逐项填写，不得删减章节或凭记忆补全原文内容。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: {
          type: 'string',
          enum: ['menu', 'info', 'deep_read', 'logic', 'logic_chain', 'diagram_spec', 'implications', 'critique', 'critical_read', 'quality', 'table_check'],
          description: '要获取的分析框架。',
        },
        design: {
          type: 'string',
          enum: PARADIGM_DESIGNS,
          description:
            '可选：论文研究范式。提供后追加“研究范式适配”一节，说明本范式重点取证、不适用（不强行生成）的项目与解释边界。',
        },
      },
      required: ['task'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderFrame(value) }],
    },
    async execute(args) {
      return getFrame(args.task, args.design)
    },
  }
}

function diagramTool() {
  return {
    name: 'ece_diagram',
    description:
      '幼研智读：把整理好的结构转换成可渲染的 Mermaid 图。kind=mindmap 生成分层思维导图；flow 生成研究流程图；' +
      'variables 生成变量关系图（实线=因果假设/理论预期，虚线=相关，边标签写明关系性质）；' +
      'logic 生成“论文逻辑推理图”：按 研究背景→已有研究不足→理论依据→研究问题/假设→研究方法→研究结果→作者结论 七环节连接，' +
      '逐环节标注 supported/partial/unstated，没有原文依据的环节画成虚线并标“不得补全”，同时返回覆盖度与缺口清单。' +
      '其他构图警告：节点过长、id 重复、因果边缺少标签、节点过多等。图中每个节点应能追溯到原文位置。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['mindmap', 'flow', 'variables', 'logic'], description: '图形类型。logic 使用 chain 参数，其余使用 nodes/edges。' },
        title: { type: 'string', description: '图的标题，通常是论文主题或研究问题。' },
        chain: {
          type: 'array',
          description:
            'kind=logic 专用：七个环节的取证结果。stage 取 研究背景/已有研究不足/理论依据/研究问题与假设/研究方法/研究结果/作者结论；' +
            'summary 只写原文事实；source 写页码或章节；status 取 supported（原文有依据）/partial（部分依据）/unstated（原文未说明）。' +
            '缺失的环节会被自动标为 unstated，不要自行补写内容。',
          items: {
            type: 'object',
            properties: {
              stage: { type: 'string' },
              summary: { type: 'string' },
              source: { type: 'string' },
              status: { type: 'string', enum: ['supported', 'partial', 'unstated'] },
            },
            required: ['stage'],
          },
        },
        nodes: {
          type: 'array',
          description: '节点清单。id 可选（缺省由 label 生成）；level 表示层级；children 供 mindmap 使用。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              level: { type: 'number' },
              children: { type: 'array', items: { type: 'object' } },
            },
          },
        },
        edges: {
          type: 'array',
          description: '边清单。relation 取 causal/associative/temporal/mediation/moderation，默认 associative。',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              label: { type: 'string' },
              relation: { type: 'string', enum: ['causal', 'associative', 'temporal', 'mediation', 'moderation'] },
            },
            required: ['from', 'to'],
          },
        },
      },
      required: ['kind'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderDiagram(value) }],
    },
    async execute(args) {
      return buildDiagram(args)
    },
  }
}

function rigorCheckTool() {
  return {
    name: 'ece_rigor_check',
    description:
      '幼研智读：对已写好的分析草稿做严谨性自检，返回分级问题清单。检查：因果措辞是否超出研究设计、' +
      '“显著”是否附统计量、是否报告效应量、是否有页码/章节锚点、是否区分原文与分析（含 A/B/C 标记）、样本与工具信效度信息是否缺失、' +
      '转述论断是否缺出处、绝对化措辞、幼儿研究的伦理信息；并检查“理论命题被当作经验证据”“假设与结果边界不清”' +
      '“把统计显著当作实际效应”“数据主张缺少表图/页码锚点”，以及引用页序是否超出原文页数。用于交付前的自查，不能替代研究设计审查。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        draft: { type: 'string', description: '要检查的中文分析草稿（Markdown 全文）。' },
        design: {
          type: 'string',
          enum: ['experimental', 'quasi-experimental', 'correlational', 'longitudinal', 'qualitative', 'mixed', 'review', 'unknown'],
          description: '被分析论文的研究设计，用于判断因果措辞是否越界。默认 unknown。',
        },
        pageCount: {
          type: 'number',
          description: '可选：原文的提取页数（ece_read_paper 返回的 pageCount）。传入后检查【第 N 页】是否超出页数，防止页码被自行生成。',
        },
      },
      required: ['draft'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderRigor(value) }],
    },
    async execute(args) {
      return rigorCheck(args)
    },
  }
}

function qualityReportTool() {
  const checksProperties = {}
  const statusEnum = ['pass', 'warn', 'fail', 'unreported', 'unchecked']
  const basisTypeEnum = ['reported', 'absent', 'explicitProblem']
  const subcheckSchema = () => ({
    type: 'object',
    description: '组合检查子维度；只允许 status/note/basis/basisType 四个字段，status 必填。',
    properties: {
      status: { type: 'string', enum: statusEnum, description: '通过 / 待核查 / 不通过 / 未报告 / 未检查。' },
      note: { type: 'string', description: '本次检查看到什么、为什么给这个状态。' },
      basis: { type: 'string', description: '依据的页码、表图、原文片段或证据编号。' },
      basisType: { type: 'string', enum: basisTypeEnum, description: 'reported 有报告依据；absent 未找到；explicitProblem 明确问题证据。' },
    },
    required: ['status'],
    additionalProperties: false,
  })

  for (const check of [...CREDIBILITY_CHECKS, ...QUALITATIVE_CHECKS]) {
    const properties = {
      status: { type: 'string', enum: statusEnum, description: '通过 / 待核查 / 不通过 / 未报告 / 未检查。' },
      note: { type: 'string', description: '本次检查看到什么、为什么给这个状态。' },
      basis: { type: 'string', description: '依据的页码、表图、原文片段或证据编号。' },
      basisType: { type: 'string', enum: basisTypeEnum, description: 'reported 有报告依据；absent 未找到；explicitProblem 明确问题证据。' },
    }
    if (check.key === 'ethicsAndPositionality') {
      properties.subchecks = {
        type: 'object',
        description: '三个固定子维度；三项必须齐全，每项 status 必填，不允许额外字段。',
        properties: {
          ethicsConsent: subcheckSchema(),
          positionality: subcheckSchema(),
          reflexivity: subcheckSchema(),
        },
        required: ['ethicsConsent', 'positionality', 'reflexivity'],
        additionalProperties: false,
      }
    }
    checksProperties[check.key] = {
      type: 'object',
      description: `${check.label}：${check.hint}`,
      properties,
      additionalProperties: false,
    }
  }

  return {
    name: 'ece_quality_report',
    description:
      '幼研智读：把 A/B/C 证据登记与结论可信度检查汇总为《学术证据质量控制报告》（七节）。' +
      '量化/混合等设计使用六项量化检查；质性设计使用六项质性检查（资料来源、编码可信度、结论范围、解释分离、理论边界、伦理与研究者立场）。' +
      'A=原文事实（附页码/章节/表图）、B=基于原文的分析（须写分析依据）、C=待核查（解析不全/数字疑问/前后不一致/缺统计信息）。' +
      '质性路径支持 unreported 与 reportingGaps（报告信息缺口，不计入质量风险）。' +
      '可选传 draft，会先跑 ece_rigor_check 规则并把问题并入风险；本工具只核对已登记内容，不证明原文没有其他信息。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '报告标题，默认“学术证据质量控制报告”。' },
        design: {
          type: 'string',
          enum: ['experimental', 'quasi-experimental', 'correlational', 'longitudinal', 'qualitative', 'quantitative', 'mixed', 'review', 'unknown'],
          description: '论文研究设计，用于规则自检、因果措辞判断与检查集选择。默认 unknown。',
        },
        draft: {
          type: 'string',
          description: '可选：整篇精读草稿。传入后运行 ece_rigor_check，把因果、显著性、页码越界等问题并入风险清单。',
        },
        pageCount: {
          type: 'number',
          description: '可选：原文提取页数（ece_read_paper 返回的 pageCount），用于检查【第 N 页】是否超出页数。',
        },
        evidence: {
          type: 'array',
          minItems: 1,
          description:
            '证据条目。每一项登记一条重要结论/事实：claim 必填；type 取 A/B/C；page/section/locator/term/explanation 为追溯五要素；' +
            '重要问题给 risk（高/中/低）与 riskBasis（发现依据）。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              claim: { type: 'string', description: '结论/要点原文表述或转述，必填。' },
              type: { type: 'string', enum: ['A', 'B', 'C'], description: 'A 原文事实；B 基于原文的分析；C 待核查。' },
              page: { type: 'string', description: '页码，如“第 4 页”“p.124（印刷页码）”；不确定写“页码待核查”。' },
              section: { type: 'string', description: '所属章节，如“（二）研究工具”“三、研究结果”。' },
              locator: { type: 'string', description: '表/图编号，如“表 2”“图 1”；没有写“原文未说明表号”。' },
              term: { type: 'string', description: '原文关键术语，保留作者用词。' },
              explanation: { type: 'string', description: 'B 类的分析依据；C 类的待核查原因。' },
              risk: { type: 'string', enum: ['高', '中', '低'], description: '重要问题才填：高/中/低风险。' },
              riskBasis: { type: 'string', description: '风险等级的发现依据（哪一页/哪张表看到什么）。' },
            },
            required: ['claim', 'type'],
          },
        },
        checks: {
          type: 'object',
          description: '结论可信度检查：量化六项或质性六项（按 design 选择）；未填写的项记为“未检查”。',
          properties: checksProperties,
          additionalProperties: false,
        },
      },
      required: ['evidence'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.markdown }],
    },
    async execute(args) {
      return buildQualityReport(args)
    },
  }
}

function statCheckTool() {
  return {
    name: 'ece_stat_check',
    description:
      '幼研智读：把正文中的统计数值与表格单元格逐项交叉核对，输出五列核查表（统计项目｜原文位置｜原文数值｜对应表格数值｜核查结论）。' +
      '支持 N/M/SD/Cronbach α/r/B/β/F/t/p/CI/中介/调节/拟合指标；区分相关系数、标准化系数与非标准化系数，不把三者混用。' +
      '数值不一致、显著性描述冲突、N 与自由度矛盾，会同时列出正文与表格位置并标“待人工核实”，不判断哪一方正确。' +
      '表格无法可靠提取时写“无法可靠提取”，不按统计常识补数；只比较已登记项目，不替代统计复核。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '论文文件绝对路径（.pdf/.docx/.txt/.md/.html）。' },
        design: {
          type: 'string',
          enum: ['experimental', 'quasi-experimental', 'correlational', 'longitudinal', 'qualitative', 'mixed', 'review', 'unknown'],
          description: '研究设计，用于报告中的解释边界。默认 unknown。',
        },
        page_from: { type: 'number', description: '可选：只扫描该页及之后的表格。' },
        page_to: { type: 'number', description: '可选：只扫描到该页。' },
        pairs: {
          type: 'array',
          minItems: 1,
          description:
            '逐项登记要核查的统计结果。item 为统计项目（如 r、β、B、M、SD、N、α、F、t、p、CI、中介、调节、CFI）；' +
            'bodyValue 为正文数值；tableId 为表号（如 T2 或“表 2”），row/col 为表格数据区第几行/第几列（从 1 开始，列不含行变量列）；' +
            '也可直接给 tableValue。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              item: { type: 'string', description: '统计项目：N/M/SD/α/r/B/β/F/t/p/CI/中介/调节/拟合指标。' },
              variable: { type: 'string', description: '变量或效应名称，如“认知重评—权威型教养”。' },
              bodyValue: { type: 'string', description: '正文报告的数值，如“.31”“p<.001”。' },
              bodyLocation: { type: 'string', description: '正文位置，如“第 3 页，三、研究结果”。' },
              tableId: { type: 'string', description: '表格 id 或表号，如“T2”“表 2”。' },
              row: { type: 'number', description: '表格数据区第几行，从 1 开始（不含表头）。' },
              col: { type: 'number', description: '表格数据区第几列，从 1 开始（不含行变量列）。' },
              tableValue: { type: 'string', description: '可直接给出表格数值；未给 row/col 时使用。' },
              tableLocation: { type: 'string', description: '表格位置，如“表 2 第 2 行 r 列”。' },
              tableHeader: { type: 'string', description: '表格列标题（如 r、β、B），用于检查指标类型是否混用。' },
              significance: { type: 'string', description: '正文的显著性描述：显著 / 不显著。' },
              df: { type: 'string', description: '自由度，如 F(1,968) 填“1,968”。' },
              n: { type: 'string', description: '样本量，用于检查 N 与自由度是否矛盾。' },
              note: { type: 'string', description: '补充说明。' },
            },
            required: ['item'],
          },
        },
      },
      required: ['path', 'pairs'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.markdown }],
    },
    async execute(args) {
      const doc = await extractDocument(args.path, { layout: true })
      const collected = collectTables(doc, { pageFrom: args.page_from, pageTo: args.page_to })
      return checkStatistics({
        pairs: args.pairs,
        tables: collected.tables,
        design: args.design,
      })
    },
  }
}

function critiqueReportTool() {
  return {
    name: 'ece_critique_report',
    description:
      '幼研智读：把六维批判性分析整理为《批判性阅读报告》，输出“分析维度｜原文依据｜发现的问题｜影响程度｜改进或借鉴建议”表格与研究者启示五问。' +
      '六个维度：理论适切性、概念与测量一致性、研究设计适切性、数据与统计解释、论证与结论一致性、学前教育专业价值。' +
      '每条批评必须带六要素（原文、位置、问题、理由、结论影响、其他解释）；问题性质用 A 原文错误/不一致、B 设计局限、C 论证不足、D 理论讨论、E 材料不足区分，' +
      '不把 B/C/D/E 写成作者犯错；缺少证据时提示改为 C/E。可传 draft 并入规则自检；本工具不评价论文整体质量，也不替代人工阅读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '报告标题，默认“批判性阅读报告”。' },
        design: {
          type: 'string',
          enum: ['experimental', 'quasi-experimental', 'correlational', 'longitudinal', 'qualitative', 'mixed', 'review', 'unknown'],
          description: '论文研究设计，用于规则自检与边界判断。默认 unknown。',
        },
        draft: { type: 'string', description: '可选：批判性阅读草稿；传入后运行 ece_rigor_check，把因果、显著性、页码越界等并入自检。' },
        pageCount: { type: 'number', description: '可选：原文提取页数（ece_read_paper 返回的 pageCount）。' },
        items: {
          type: 'array',
          minItems: 1,
          description: '六维批判条目；每条必须给出维度、A–E 类型与问题，建议补齐六要素。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dimension: {
                type: 'string',
                enum: ['理论适切性', '概念与测量一致性', '研究设计适切性', '数据与统计解释', '论证与结论一致性', '学前教育专业价值'],
                description: '六个分析维度之一。',
              },
              type: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E'], description: 'A 原文错误/不一致；B 设计局限；C 论证不足；D 理论讨论；E 材料不足无法判断。' },
              quote: { type: 'string', description: '被评价的原文内容（尽量原话/原数据）。' },
              location: { type: 'string', description: '原文位置：页码/章节/表图。' },
              problem: { type: 'string', description: '发现的问题。' },
              why: { type: 'string', description: '为什么认为这是一个问题（判断标准）。' },
              impact: { type: 'string', description: '该问题对研究结论的影响；无法判断时写“无法判断”。' },
              alternative: { type: 'string', description: '是否存在其他合理解释。' },
              severity: { type: 'string', enum: ['高', '中', '低'], description: '影响程度：高/中/低。' },
              suggestion: { type: 'string', description: '改进建议或可借鉴之处。' },
              note: { type: 'string', description: '补充说明。' },
            },
            required: ['dimension', 'type', 'problem'],
          },
        },
        strengths: {
          type: 'array',
          description: '值得肯定之处；每条给原文依据、位置与为什么重要。批判性阅读不应只挑错。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              claim: { type: 'string', description: '值得肯定的原文内容/做法。' },
              location: { type: 'string', description: '原文位置。' },
              why: { type: 'string', description: '为什么值得肯定/可借鉴。' },
            },
            required: ['claim'],
          },
        },
        implications: {
          type: 'object',
          additionalProperties: false,
          description: '研究者启示五问；每项可写字符串或字符串数组。',
          properties: {
            mostValuable: { type: 'string', description: '最值得借鉴的地方。' },
            designs: { type: 'string', description: '值得参考的研究设计。' },
            notTransferable: { type: 'string', description: '不适合直接照搬的地方。' },
            newQuestions: { type: 'string', description: '可提出的新问题。' },
            avoidGaps: { type: 'string', description: '如何避免重复原文献的不足。' },
          },
        },
      },
      required: ['items'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.markdown }],
    },
    async execute(args) {
      return buildCritiqueReport(args)
    },
  }
}

function saveNoteTool(noteBase) {
  return {
    name: 'ece_save_note',
    description:
      '幼研智读：把精读笔记保存为 Markdown 文件，便于归档到文献管理流程。默认写入会话工作区的“幼研智读笔记”目录；' +
      '无法确定工作区时写入原文所在目录。建议显式传入 dir（会话工作区下的绝对路径）以确保位置正确。' +
      '文件名由标题生成，返回文件绝对路径。只能在用户需要留存成果时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '笔记标题，建议为“作者+年份+主题”。' },
        content: { type: 'string', description: 'Markdown 正文。' },
        source: { type: 'string', description: '原文文件路径或论文出处，可选。' },
        dir: { type: 'string', description: '保存目录（绝对路径），建议传入会话工作区下的目录；缺省为会话工作区的“幼研智读笔记”。' },
      },
      required: ['title', 'content'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: `笔记已保存：${value.path}（${value.bytes} 字节）` }],
    },
    async execute(args, exec) {
      const title = String(args.title || '').trim()
      const content = String(args.content || '')
      if (!title) throw new Error('title 不能为空。')
      if (!content.trim()) throw new Error('content 不能为空。')
      const base = await noteBase(exec, args)
      const targetDir = args.dir ? path.resolve(String(args.dir)) : path.join(base, '幼研智读笔记')
      await mkdir(targetDir, { recursive: true })
      const fileName = `${sanitizeFileName(title)}.md`
      const target = path.join(targetDir, fileName)
      const header = [
        `# ${title}`,
        '',
        `- 保存时间：${new Date().toISOString()}`,
        args.source ? `- 原始文献：${String(args.source)}` : '- 原始文献：原文未说明',
        '- 生成工具：幼研智读（ECE Research Reader）',
        '',
        '> 说明：正文中的【原文】为论文原文摘录，【分析】为研究者（或 AI）的解释，【推论】为基于原文的推断；请结合原文页码核查。',
        '',
        '---',
        '',
      ].join('\n')
      const body = header + content
      await writeFile(target, body, 'utf8')
      return { path: target, bytes: Buffer.byteLength(body, 'utf8'), title }
    },
  }
}

/* ------------------------------------------------------------- helpers */

function renderReadResult(value) {
  if (value.mode === 'tables') return renderTables(value)
  const head = [
    `文件：${value.path}`,
    `类型：${value.kind}｜页数/段块：${value.pageCount}｜总字数：${value.totalChars}｜读取方式：${value.mode}`,
  ]
  if (value.warnings?.length) head.push('注意：' + value.warnings.join(' '))
  if (value.mode === 'outline') {
    head.push('', '候选章节标题：')
    for (const heading of value.headings || []) head.push(`- 第 ${heading.page} 页：${heading.text}`)
    head.push('', '每页字数：')
    head.push((value.pages || []).map(page => `第 ${page.page} 页(${page.chars} 字) ${page.head}`).join('\n'))
  } else if (value.mode === 'search') {
    head.push('', `关键词：${value.query}`)
    for (const hit of value.hits || []) head.push(`- 第 ${hit.page} 页：${hit.line}`)
  } else if (value.text) {
    head.push('', value.text)
    if (value.truncated) head.push('', '（本次返回已截断）')
  }
  if (value.nextHint) head.push('', `下一步：${value.nextHint}`)
  return head.filter(line => line !== undefined).join('\n')
}

function renderFrame(value) {
  const lines = [`# ${value.title}`, '', value.purpose, '']
  if (value.modes?.length) {
    for (const mode of value.modes) lines.push(`- ${mode.id}. ${mode.name}`)
    lines.push('')
  }
  for (const section of value.sections || []) {
    lines.push(`## ${section.heading}`)
    for (const question of section.questions || []) lines.push(`- ${question}`)
    lines.push('')
  }
  lines.push('## 硬性规范')
  for (const rule of value.rules || []) lines.push(`- ${rule}`)
  lines.push('', `下一步：${value.nextStep}`)
  return lines.join('\n')
}

function renderDiagram(value) {
  const lines = []
  if (value.kind === 'logic') {
    const coverage = value.coverage || {}
    lines.push(
      `图类型：logic（论文逻辑推理图）｜环节：${value.nodeCount}｜` +
        `原文有依据 ${coverage.supported || 0}｜部分依据 ${coverage.partial || 0}｜原文未说明 ${coverage.unstated || 0}`,
      '',
    )
  } else {
    lines.push(`图类型：${value.kind}｜节点：${value.nodeCount}｜边：${value.edgeCount}（因果 ${value.causalCount}，相关/其他 ${value.associativeCount}）`, '')
  }
  lines.push('```mermaid', value.mermaid, '```')
  if (value.kind === 'logic' && value.gaps?.length) {
    lines.push('', '待核查环节（不得补全）：')
    for (const gap of value.gaps) {
      lines.push(`- ${gap.stage}［${gap.status}］${gap.action}`)
    }
  }
  if (value.warnings?.length) {
    lines.push('', '构图警告：')
    for (const warning of value.warnings) lines.push(`- ${warning}`)
  }
  if (value.notes?.length) {
    lines.push('', '表述提醒：')
    for (const note of value.notes) lines.push(`- ${note}`)
  }
  return lines.join('\n')
}

function renderRigor(value) {
  const risk = value.riskCounts || {}
  const stats = value.stats || {}
  const lines = [
    `研究设计：${value.designLabel}｜自检分（仅供参考）：${value.score}`,
    `问题：严重 ${value.counts['严重']}｜中等 ${value.counts['中等']}｜轻微 ${value.counts['轻微']}`,
    `风险分级：高 ${risk['高'] ?? 0}｜中 ${risk['中'] ?? 0}｜低 ${risk['低'] ?? 0}`,
    `信息类型（按标记次数）：A ${stats.typeA ?? 0}｜B ${stats.typeB ?? 0}｜C ${stats.typeC ?? 0}`,
    `统计：句数 ${stats.sentences ?? 0}｜页码锚点 ${stats.pageAnchors ?? 0}｜表图锚点 ${stats.tableAnchors ?? 0}｜因果句 ${stats.causalSentences ?? 0}｜效应量提及 ${stats.effectSizeMentions ?? 0}`,
    '',
  ]
  if (!value.issues.length) lines.push('未发现规则层面的问题；仍需人工核查研究设计与统计解释。')
  for (const item of value.issues) {
    lines.push(`- [${item.severity}] ${item.rule}｜位置：${item.location}`)
    lines.push(`  建议：${item.suggestion}`)
  }
  lines.push('', value.note)
  return lines.join('\n')
}

function findHeadings(pages) {
  const headings = []
  for (const page of pages) {
    for (const rawLine of page.text.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.length > 40) continue
      if (isHeadingLine(line)) {
        if (headings.length && headings[headings.length - 1].text === line && headings[headings.length - 1].page === page.index) continue
        headings.push({ page: page.index, text: line })
        if (headings.length >= 120) return headings
      }
    }
  }
  return headings
}

/**
 * Cut a section out of its page by heading boundaries, so `mode=section` returns
 * the requested subsection instead of the whole page. Returns undefined when the
 * heading has nothing under it (caller then falls back to page collection).
 */
function sliceSection(pages, hit, maxChars) {
  const page = pages[hit.page - 1]
  if (!page) return undefined
  const lines = page.text.split('\n')
  const startLine = lines.findIndex(line => line.trim() === hit.text)
  if (startLine < 0) return undefined
  let endLine = lines.length
  for (let index = startLine + 1; index < lines.length; index++) {
    const candidate = lines[index].trim()
    if (!candidate) continue
    if (isHeadingLine(candidate)) {
      endLine = index
      break
    }
  }
  const marker = `【第 ${hit.page} 页】\n`
  let body = lines.slice(startLine, endLine).join('\n').trim()
  if (body.length < 120) return undefined
  let truncated = false
  const room = Math.max(200, maxChars - marker.length)
  if (body.length > room) {
    body = body.slice(0, room)
    truncated = true
  }
  return { text: marker + body, truncated }
}

function isHeadingLine(line) {
  return HEADING_PATTERNS.some(pattern => pattern.test(line))
}

/**
 * Locate a section start: first among detected headings, then by any line that
 * contains the requested text (so “研究工具” also matches “（二）研究工具”).
 */
function findSection(pages, heading) {
  const needle = heading.replace(/\s+/g, '')
  const headingHit = findHeadings(pages).find(item => item.text.replace(/\s+/g, '').includes(needle))
  if (headingHit) return headingHit
  for (const page of pages) {
    for (const rawLine of page.text.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.length > 80) continue
      if (line.replace(/\s+/g, '').includes(needle)) return { page: page.index, text: line }
    }
  }
  return undefined
}

function collectPages(pages, from, to, maxChars) {
  const chunks = []
  let length = 0
  let lastPage = from - 1
  let truncated = false
  for (let index = from; index <= Math.min(to, pages.length); index++) {
    const page = pages[index - 1]
    if (!page) break
    const block = `【第 ${index} 页】\n${page.text}`
    if (length + block.length > maxChars) {
      truncated = true
      if (chunks.length === 0) {
        // A single page larger than the budget: return a truncated first slice
        // instead of the whole page, so max_chars is actually respected.
        const marker = `【第 ${index} 页】\n`
        const room = Math.max(200, maxChars - marker.length)
        chunks.push(marker + page.text.slice(0, room))
        lastPage = index
      }
      break
    }
    chunks.push(block)
    length += block.length
    lastPage = index
  }
  return { text: chunks.join('\n\n'), toPage: lastPage, truncated }
}

function searchPages(pages, query) {
  const terms = query.split(/\s+/).filter(Boolean)
  const hits = []
  for (const page of pages) {
    const lines = page.text.split('\n')
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length < 2) continue
      if (terms.some(term => trimmed.includes(term))) {
        hits.push({ page: page.index, line: trimmed.slice(0, 160) })
        if (hits.length >= 30) return hits
      }
    }
  }
  return hits
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function sanitizeFileName(name) {
  return name
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 80)
    .trim() || `幼研智读笔记-${Date.now()}`
}

export { MODES, RULES }
