/**
 * ECE Research Reader (幼研智读) — Web UI half.
 * Adds a compact reading-mode strip below the composer: pick A–E, the matching
 * instruction is copied to the clipboard and can be pasted into the chat.
 */
window.__ModuleLoader__.load({
  id: '@local/ece-research-reader',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const MODES = [
      {
        id: 'A',
        label: '完整精读',
        title: 'A 完整论文精读：基本信息 + 十项结构化精读 + 证据质控报告',
        prompt: '请用幼研智读对我上传的这篇学前教育论文做完整精读：先提取文献基本信息，再按研究背景、核心概念、理论基础、研究问题、研究方法、研究工具、研究结果、讨论、研究局限、未来方向十项逐项分析，并标注页码或章节；按 A 原文事实 / B 基于原文的分析 / C 待核查 三类标注；有表格时先用 ece_read_paper(mode=tables) 独立识别，并用 ece_stat_check 核对正文与表格数字；原文未提供的信息写“原文未说明”，不确定处写“待核查”。最后附《学术证据质量控制报告》，列出风险等级与建议人工优先核查的内容。',
      },
      {
        id: 'B',
        label: '核心提取',
        title: 'B 核心内容提取：题目、作者、年份、期刊、对象、领域、问题、变量、结论',
        prompt: '请用幼研智读提取这篇论文的核心信息：题目、作者、年份、期刊、研究对象、研究领域、研究问题、核心变量、主要结论；逐项标注原文依据（页码/章节），无法确定的写“待核查”。',
      },
      {
        id: 'C',
        label: '逻辑分析',
        title: 'C 研究逻辑分析：背景→问题、理论→假设、方法→问题、结果→结论',
        prompt: '请用幼研智读分析这篇论文的研究逻辑：研究背景如何导向研究问题，理论如何支撑研究假设或分析框架，研究方法能否回答研究问题，研究结果是否支持作者结论；指出逻辑缺口并给出修改建议。',
      },
      {
        id: 'D',
        label: '结构图',
        title: 'D 思维导图生成：思维导图 + 研究流程图 + 变量关系图（Mermaid）',
        prompt: '请用幼研智读把这篇论文整理成有层次的思维导图（研究背景→问题→理论→方法→结果→讨论→启示），同时给出研究流程图与变量关系图，使用 Mermaid 语法，箭头须区分因果假设与相关关系。',
      },
      {
        id: 'E',
        label: '批判阅读',
        title: 'E 学术批判性阅读：理论、概念测量、设计、统计、论证、专业价值六维',
        prompt: '请用幼研智读对这篇论文做学术批判性阅读：按理论适切性、概念与测量一致性、研究设计适切性、数据与统计解释、论证与结论一致性、学前教育专业价值六个维度分析；每条批评给出原文内容、位置、问题、理由、对结论的影响与其他解释，并用 A–E 区分原文错误/设计局限/论证不足/理论讨论/材料不足；最后形成《批判性阅读报告》表格与研究者启示五问。原文没有问题的维度要明确肯定，不要为了批判而挑错。',
      },
    ]

    const CSS = `
.ece-rd { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 2px 2px 4px; font-size: 12px; line-height: 1.4; }
.ece-rd__brand { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-secondary); font-weight: 600; letter-spacing: .02em; }
.ece-rd__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-brand-primary); }
.ece-rd__btn { appearance: none; border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 999px; padding: 2px 9px; font: inherit; cursor: pointer; transition: border-color .15s, color .15s, background .15s; }
.ece-rd__btn:hover { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); }
.ece-rd__btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.ece-rd__btn[data-active="true"] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.ece-rd__status { color: var(--dsw-alias-label-secondary); opacity: .85; }
.ece-rd__status[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
@media (max-width: 560px) { .ece-rd__brand { width: 100%; } }
`

    function ReaderDock() {
      const [active, setActive] = React.useState('')
      const [status, setStatus] = React.useState('')
      const [failed, setFailed] = React.useState(false)
      const timer = React.useRef(null)

      React.useEffect(() => () => {
        if (timer.current) clearTimeout(timer.current)
      }, [])

      const copy = async mode => {
        try {
          if (!navigator.clipboard || !navigator.clipboard.writeText) {
            throw new Error('clipboard unavailable')
          }
          await navigator.clipboard.writeText(mode.prompt)
          setActive(mode.id)
          setFailed(false)
          setStatus(`已复制「${mode.id} ${mode.label}」指令，粘贴到输入框发送即可`)
        } catch {
          setFailed(true)
          setStatus('无法写入剪贴板，请手动选择指令文字复制')
        }
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => setStatus(''), 4000)
      }

      return h(
        'div',
        { className: 'ece-rd', role: 'group', 'aria-label': '幼研智读 阅读模式' },
        h('style', { key: 's' }, CSS),
        h(
          'span',
          { className: 'ece-rd__brand', key: 'brand' },
          h('span', { className: 'ece-rd__dot', 'aria-hidden': true }),
          '幼研智读',
        ),
        ...MODES.map(mode =>
          h(
            'button',
            {
              key: mode.id,
              type: 'button',
              className: 'ece-rd__btn',
              title: mode.title,
              'aria-label': `${mode.id} ${mode.title}`,
              'data-active': active === mode.id ? 'true' : 'false',
              onClick: () => copy(mode),
            },
            `${mode.id} ${mode.label}`,
          ),
        ),
        status
          ? h('span', { key: 'st', className: 'ece-rd__status', 'data-error': failed ? 'true' : 'false', role: 'status' }, status)
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'ece-research-reader', order: 10 },
            ReaderDock,
          ),
        )
      },
    }
  },
})
