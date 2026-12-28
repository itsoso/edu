/**
 * Web 端轻声朗读 (Web Speech API) 与 LaTeX→自然中文口语转写 (与移动端 deskVoice.ts 语义对齐).
 */

function findMatchingBrace(s: string, openBrace: number): number {
  if (s[openBrace] !== '{') return -1
  let depth = 0
  for (let i = openBrace; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      i++
      continue
    }
    if (s[i] === '{') depth++
    else if (s[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function expandChemForSpeech(raw: string): string {
  if (!raw.includes('\\ce{')) return raw
  let out = ''
  let i = 0
  while (i < raw.length) {
    const idx = raw.indexOf('\\ce{', i)
    if (idx < 0) {
      out += raw.slice(i)
      break
    }
    out += raw.slice(i, idx)
    const openBrace = idx + 3
    const closeBrace = findMatchingBrace(raw, openBrace)
    if (closeBrace < 0) {
      out += raw.slice(idx)
      break
    }
    let inner = raw.slice(openBrace + 1, closeBrace).trim()
    inner = inner.replace(/->\[([^\]]*)\]/g, (_, rawCond: string) => {
      const cond = rawCond.trim()
      if (!cond) return ' 生成 '
      if (cond === '\\Delta' || cond === 'Δ' || cond === '△' || cond === '加热') return ' 加热生成 '
      return ` 在${cond}条件下生成 `
    })
    inner = inner.replace(/<=>/g, ' 可逆生成 ')
    inner = inner.replace(/->/g, ' 生成 ')
    inner = inner
      .split(/\s+/)
      .map((tok) => {
        if (tok === '^' || tok === '↑') return '气体'
        if (tok === 'v' || tok === '↓') return '沉淀'
        if (tok.length > 1 && tok.endsWith('^')) return `${tok.slice(0, -1)}气体`
        if (tok.length > 1 && tok.endsWith('↑')) return `${tok.slice(0, -1)}气体`
        if (tok.length > 1 && tok.endsWith('↓')) return `${tok.slice(0, -1)}沉淀`
        return tok
      })
      .join(' ')
    out += ` ${inner} `
    i = closeBrace + 1
  }
  return out
}

export function mathTextToSpeech(raw: string): string {
  if (!raw) return ''
  let s = expandChemForSpeech(String(raw))

  // 去掉所有常见 LaTeX 行内/块级分隔符
  s = s.replace(/\$\$?/g, '')
  s = s.replace(/\\[()\[\]]/g, '')
  // 展开 \text{...}, \mathrm{...}, \mathbf{...} (在科学化学式识别前处理)
  s = s.replace(/\\(?:text|mathrm|mathbf)\s*\{([^{}]*)\}/g, '$1')
  // 归一化化学式中的下标 (如 CaCO_{3} -> CaCO3, CO_2 -> CO2)
  s = s.replace(/([A-Za-z)])_\{(\d+)\}/g, '$1$2').replace(/([A-Za-z)])_(\d)(?!\d)/g, '$1$2')
  // 常见格式命令 (非字母边界防误伤)
  s = s.replace(/\\(?:left|right|cdot)(?![a-zA-Z])|\\,/g, ' ')
  // 分式 \frac / \dfrac / \tfrac
  s = s.replace(/\\[dt]?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '$2分之$1')
  // 立方根与平方根
  s = s.replace(/\\sqrt\s*\[3\]\s*\{([^{}]+)\}/g, '三次根号$1')
  s = s.replace(/\\sqrt\s*\{([^{}]+)\}/g, '根号$1')
  s = s.replace(/\\sqrt\s*([a-zA-Z0-9])/g, '根号$1')

  // 物理/化学符号与单位
  const scienceReplacements: [RegExp, string][] = [
    [/kW\s*[·⋅*]\s*h/gi, '千瓦时'],
    [/kg\s*\/\s*m\s*(?:\^?3|³)/gi, '千克每立方米'],
    [/g\s*\/\s*cm\s*(?:\^?3|³)/gi, '克每立方厘米'],
    [/m\s*\/\s*s\s*(?:\^?2|²)/gi, '米每二次方秒'],
    [/m\s*\/\s*s(?![a-zA-Z0-9₀-₉²³^])/gi, '米每秒'],
    [/km\s*\/\s*h(?![a-zA-Z0-9])/gi, '千米每小时'],
    [/℃|\\circ\s*C/g, '摄氏度'],
    [/\\Omega(?![a-zA-Z])|Ω/g, '欧姆'],
    [/\\rho(?![a-zA-Z])|ρ/g, '密度'],
    [/\\eta(?![a-zA-Z])|η/g, '效率'],
    [/\\Delta(?![a-zA-Z])|Δ/g, '变化量'],
    [/H[₂2]O[₂2](?![a-zA-Z0-9₀-₉])/g, '过氧化氢'],
    [/H[₂2]SO[₄4](?![a-zA-Z0-9₀-₉])/g, '硫酸'],
    [/Na[₂2]CO[₃3](?![a-zA-Z0-9₀-₉])/g, '碳酸钠'],
    [/Na[₂2]SO[₄4](?![a-zA-Z0-9₀-₉])/g, '硫酸钠'],
    [/CaCO[₃3](?![a-zA-Z0-9₀-₉])/g, '碳酸钙'],
    [/Ca\(OH\)[₂2](?![a-zA-Z0-9₀-₉])/g, '氢氧化钙'],
    [/Cu\(OH\)[₂2](?![a-zA-Z0-9₀-₉])/g, '氢氧化铜'],
    [/Fe\(OH\)[₃3](?![a-zA-Z0-9₀-₉])/g, '氢氧化铁'],
    [/CuSO[₄4](?![a-zA-Z0-9₀-₉])/g, '硫酸铜'],
    [/Fe[₂2]O[₃3](?![a-zA-Z0-9₀-₉])/g, '氧化铁'],
    [/NaOH(?![a-zA-Z0-9₀-₉])/g, '氢氧化钠'],
    [/NaCl(?![a-zA-Z0-9₀-₉])/g, '氯化钠'],
    [/HCl(?![a-zA-Z0-9₀-₉])/g, '盐酸'],
    [/CaO(?![a-zA-Z0-9₀-₉])/g, '氧化钙'],
    [/CO[₂2](?![a-zA-Z0-9₀-₉])/g, '二氧化碳'],
    [/H[₂2]O(?![a-zA-Z0-9₀-₉])/g, '水'],
    [/O[₂2](?![a-zA-Z0-9₀-₉])/g, '氧气'],
    [/H[₂2](?![a-zA-Z0-9₀-₉])/g, '氢气'],
    [/\\uparrow(?![a-zA-Z])|↑/g, '气体'],
    [/\\downarrow(?![a-zA-Z])|↓/g, '沉淀'],
  ]
  for (const [pat, rep] of scienceReplacements) {
    s = s.replace(pat, rep)
  }

  // 常见几何、代数与希腊符号
  const replacements: [RegExp, string][] = [
    [/\\triangle(?![a-zA-Z])/g, '三角形'],
    [/△/g, '三角形'],
    [/\\angle(?![a-zA-Z])/g, '角'],
    [/∠/g, '角'],
    [/\\perp(?![a-zA-Z])/g, '垂直于'],
    [/⊥/g, '垂直于'],
    [/\\parallel(?![a-zA-Z])/g, '平行于'],
    [/∥/g, '平行于'],
    [/\\cong(?![a-zA-Z])/g, '全等于'],
    [/≌/g, '全等于'],
    [/\\sim(?![a-zA-Z])/g, '相似于'],
    [/∽/g, '相似于'],
    [/\\odot(?![a-zA-Z])/g, '圆'],
    [/⊙/g, '圆'],
    [/\\(?:leqslant|leq|le)(?![a-zA-Z])/g, '小于等于'],
    [/≤/g, '小于等于'],
    [/\\(?:geqslant|geq|ge)(?![a-zA-Z])/g, '大于等于'],
    [/≥/g, '大于等于'],
    [/\\neq(?![a-zA-Z])/g, '不等于'],
    [/≠/g, '不等于'],
    [/\\approx(?![a-zA-Z])|≈/g, '约等于'],
    [/\\because(?![a-zA-Z])|∵/g, '因为'],
    [/\\therefore(?![a-zA-Z])|∴/g, '所以'],
    [/\\alpha(?![a-zA-Z])|α/g, '阿尔法'],
    [/\\beta(?![a-zA-Z])|β/g, '贝塔'],
    [/\\gamma(?![a-zA-Z])|γ/g, '伽马'],
    [/\\theta(?![a-zA-Z])|θ/g, '西塔'],
    [/\\times(?![a-zA-Z])/g, '乘以'],
    [/×/g, '乘以'],
    [/\\div(?![a-zA-Z])/g, '除以'],
    [/÷/g, '除以'],
    [/\\pm(?![a-zA-Z])/g, '正负'],
    [/±/g, '正负'],
    [/\\pi(?![a-zA-Z])/g, '派'],
    [/π/g, '派'],
    [/\\(?:Leftrightarrow|leftrightarrow)(?![a-zA-Z])|⇔|↔/g, '等价于'],
    [/\\(?:Rightarrow|rightarrow)(?![a-zA-Z])|⇒|→/g, '推出'],
    [/\\(?:Leftarrow|leftarrow)(?![a-zA-Z])|⇐|←/g, '反推'],
    [/\^\s*\{?2\}?/g, '的平方'],
    [/\^\s*\{?3\}?/g, '的立方'],
    [/²/g, '的平方'],
    [/³/g, '的立方'],
    [/\^\s*\{?(?:\\circ(?![a-zA-Z])|°)\}?/g, '度'],
    [/°/g, '度'],
    [/\\circ(?![a-zA-Z])/g, '度'],
  ]
  for (const [pat, rep] of replacements) {
    s = s.replace(pat, rep)
  }

  return s.replace(/[{}]/g, '').replace(/\\[a-zA-Z]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function isWebSpeechSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof window.SpeechSynthesisUtterance !== 'undefined'
  )
}

const WEB_TTS_STORAGE_KEY = 'edu.desk.webTts'
const webTtsListeners = new Set<(enabled: boolean) => void>()
let activeUtterance: SpeechSynthesisUtterance | null = null
let pendingSpeakTimer: number | null = null
let speechGen = 0

export function getWebTtsEnabled(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage?.getItem(WEB_TTS_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function setWebTtsEnabled(enabled: boolean): void {
  try {
    window.localStorage?.setItem(WEB_TTS_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    /* ignore */
  }
  webTtsListeners.forEach((fn) => {
    try {
      fn(enabled)
    } catch {
      /* ignore */
    }
  })
}

export function subscribeWebTts(listener: (enabled: boolean) => void): () => void {
  webTtsListeners.add(listener)
  return () => {
    webTtsListeners.delete(listener)
  }
}

function pickWebVoice(langPrefix: string): SpeechSynthesisVoice | null {
  try {
    const voices = window.speechSynthesis.getVoices?.() || []
    if (!voices.length) return null
    const lower = langPrefix.toLowerCase()
    const exact = voices.find((v) => v.lang?.toLowerCase() === lower && v.localService)
    if (exact) return exact
    const exactAny = voices.find((v) => v.lang?.toLowerCase() === lower)
    if (exactAny) return exactAny
    const short = lower.split('-')[0]
    return voices.find((v) => v.lang?.toLowerCase().startsWith(short)) || null
  } catch {
    return null
  }
}

function queueWebUtterance(text: string, lang: string, rate: number, volume: number): void {
  if (!isWebSpeechSupported() || !text) return
  const synth = window.speechSynthesis
  const gen = ++speechGen
  if (pendingSpeakTimer !== null) {
    window.clearTimeout(pendingSpeakTimer)
    pendingSpeakTimer = null
  }

  const start = () => {
    if (gen !== speechGen) return
    try {
      // 恢复 Chrome / Safari 可能暂停的语音队列，避免静默卡死
      if (synth.paused) synth.resume()
      const utter = new window.SpeechSynthesisUtterance(text)
      utter.lang = lang
      utter.rate = rate
      utter.volume = volume
      const matchedVoice = pickWebVoice(lang)
      if (matchedVoice) utter.voice = matchedVoice
      activeUtterance = utter
      utter.onend = () => {
        if (activeUtterance === utter) activeUtterance = null
      }
      utter.onerror = () => {
        if (activeUtterance === utter) activeUtterance = null
      }
      synth.speak(utter)
      if (synth.paused) synth.resume()
    } catch {
      activeUtterance = null
    }
  }

  try {
    // 规避 Chrome/Safari 同步 cancel() 紧跟 speak() 静默吞掉新朗读的经典缺陷
    if (synth.speaking || synth.pending) {
      synth.cancel()
      pendingSpeakTimer = window.setTimeout(() => {
        pendingSpeakTimer = null
        start()
      }, 45)
    } else {
      start()
    }
  } catch {
    /* ignore */
  }
}

export function stopDeskSpeech(): void {
  speechGen += 1
  if (pendingSpeakTimer !== null) {
    window.clearTimeout(pendingSpeakTimer)
    pendingSpeakTimer = null
  }
  activeUtterance = null
  if (!isWebSpeechSupported()) return
  try {
    window.speechSynthesis.cancel()
  } catch {
    /* ignore */
  }
}

export function speakDeskText(raw: string): void {
  if (!isWebSpeechSupported()) return
  const spoken = mathTextToSpeech(raw)
  if (!spoken) return
  queueWebUtterance(spoken, 'zh-CN', 0.96, 0.9)
}

export function speakEnglishText(raw: string): void {
  if (!isWebSpeechSupported()) return
  const clean = String(raw || '')
    .replace(/\$[^$]*\$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return
  queueWebUtterance(clean, 'en-US', 0.92, 0.92)
}

type BrowserSpeechRecognitionCtor = new () => {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((ev: any) => void) | null
  onerror: ((ev: any) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort?: () => void
}

function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as any
  return (w.SpeechRecognition || w.webkitSpeechRecognition || null) as BrowserSpeechRecognitionCtor | null
}

export function isWebDictationSupported(): boolean {
  return Boolean(getSpeechRecognitionCtor())
}

/**
 * 浏览器端单次语音听写（Web Speech API，支持说“第一题我写了B”或口头追问，降级无报错）.
 */
export function startWebDictation(opts: {
  lang?: string
  onInterim?: (text: string) => void
  onFinal: (text: string) => void
  onError?: (msg: string) => void
  onEnd?: () => void
}): { stop: () => void; cancel: () => void } | null {
  const Ctor = getSpeechRecognitionCtor()
  if (!Ctor) return null
  try {
    stopDeskSpeech()
    const rec = new Ctor()
    rec.lang = opts.lang || 'zh-CN'
    rec.continuous = false
    rec.interimResults = true
    rec.maxAlternatives = 1
    let settled = false
    let latestText = ''

    rec.onresult = (ev: any) => {
      let interim = ''
      let finalStr = ''
      const results = ev?.results
      if (results) {
        for (let i = ev.resultIndex || 0; i < results.length; i++) {
          const item = results[i]
          const txt = String(item?.[0]?.transcript || '')
          if (item?.isFinal) finalStr += txt
          else interim += txt
        }
      }
      const combined = (finalStr || interim).trim()
      if (combined) latestText = combined
      if (interim && opts.onInterim) opts.onInterim(combined)
      if (finalStr.trim() && !settled) {
        settled = true
        opts.onFinal(finalStr.trim())
      }
    }
    rec.onerror = (ev: any) => {
      if (settled) return
      const code = String(ev?.error || '')
      if (code === 'no-speech') {
        opts.onError?.('没有听到声音，请靠近麦克风再试')
      } else if (code === 'not-allowed' || code === 'service-not-allowed') {
        opts.onError?.('麦克风权限未开启，请在浏览器地址栏允许麦克风')
      } else if (code !== 'aborted') {
        opts.onError?.('语音识别暂不可用，请直接输入')
      }
    }
    rec.onend = () => {
      if (!settled && latestText) {
        settled = true
        opts.onFinal(latestText)
      }
      opts.onEnd?.()
    }
    rec.start()
    return {
      stop: () => {
        try {
          rec.stop()
        } catch {
          /* ignore */
        }
      },
      cancel: () => {
        settled = true
        latestText = ''
        try {
          if (rec.abort) rec.abort()
          else rec.stop()
        } catch {
          /* ignore */
        }
      },
    }
  } catch {
    return null
  }
}
