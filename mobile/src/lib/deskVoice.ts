import AsyncStorage from '@react-native-async-storage/async-storage'
import { NativeEventEmitter, NativeModules, Platform } from 'react-native'

export type DeskVoiceCapabilities = {
  ttsSupported: boolean
  speechAvailable: boolean
  onDeviceSupported: boolean
}

export type DeskVoiceEvent =
  | { type: 'tts_start' }
  | { type: 'tts_finish'; cancelled?: boolean }
  | { type: 'listening_start'; mode: 'oneshot' | 'wake' }
  | { type: 'partial'; text: string; mode: 'oneshot' | 'wake' }
  | { type: 'final'; text: string; mode: 'oneshot' | 'wake'; reason?: string }
  | { type: 'listening_stop'; reason?: string }
  | { type: 'error'; code?: string; message?: string }

export type DeskVoicePrefs = {
  ttsEnabled: boolean
  wakeListeningEnabled: boolean
}

export const DEFAULT_DESK_VOICE_PREFS: DeskVoicePrefs = {
  ttsEnabled: false,
  wakeListeningEnabled: false,
}

const VOICE_PREFS_KEY = 'edu.desk.voicePrefs.v1'

type NativeVoiceModuleType = {
  getCapabilities: () => Promise<DeskVoiceCapabilities>
  speak: (text: string, options: { rate?: number; volume?: number; lang?: string }) => void
  stopSpeaking: () => void
  startListening: (options: {
    mode: 'oneshot' | 'wake'
    silenceTimeoutMs?: number
    maxDurationMs?: number
    onDeviceOnly?: boolean
  }) => Promise<boolean>
  stopListening: () => void
}

const rawVoiceModule: NativeVoiceModuleType | undefined =
  Platform.OS === 'ios' || Platform.OS === 'android'
    ? NativeModules.EduDeskVoiceModule
    : undefined

const voiceEmitter = rawVoiceModule ? new NativeEventEmitter(rawVoiceModule as any) : null
let activeDictationOwner: string | null = null
const voicePrefsListeners = new Set<(prefs: DeskVoicePrefs) => void>()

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

/**
 * 将含 LaTeX / 常见数学符号的启发问句转为适合轻声朗读的自然中文口语.
 */
export function mathTextToSpeech(raw: string): string {
  if (!raw) return ''
  let s = expandChemForSpeech(String(raw))
  // 去掉 LaTeX 行内/块级分隔符与常见格式命令（加非字母边界防误伤 \leftarrow / \rightarrow）
  s = s.replace(/\$\$?/g, '')
  s = s.replace(/\\[()\[\]]/g, '')
  // 展开 \text{...} / \mathrm{...} / \mathbf{...}（在科学化学式识别前处理）
  s = s.replace(/\\(?:text|mathrm|mathbf)\s*\{([^{}]*)\}/g, '$1')
  // 归一化化学式中的下标（如 CaCO_{3} -> CaCO3, CO_2 -> CO2）
  s = s.replace(/([A-Za-z)])_\{(\d+)\}/g, '$1$2').replace(/([A-Za-z)])_(\d)(?!\d)/g, '$1$2')
  s = s.replace(/\\(?:left|right|cdot)(?![a-zA-Z])|\\,/g, ' ')
  // 分式 \frac / \dfrac / \tfrac -> b分之a
  s = s.replace(/\\[dt]?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '$2分之$1')
  // 立方根与平方根
  s = s.replace(/\\sqrt\s*\[3\]\s*\{([^{}]+)\}/g, '三次根号$1')
  s = s.replace(/\\sqrt\s*\{([^{}]+)\}/g, '根号$1')
  s = s.replace(/\\sqrt\s*([a-zA-Z0-9])/g, '根号$1')
  // 常见物理/化学科学符号与单位（初三浙教版科学高频公式，长式优先 + 边界锚定防子串误吞）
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
    [/Na[₂2]CO[₃3](?![a-zA-Z0-₉])/g, '碳酸钠'],
    [/Na[₂2]SO[₄4](?![a-zA-Z0-₉])/g, '硫酸钠'],
    [/CaCO[₃3](?![a-zA-Z0-₉])/g, '碳酸钙'],
    [/Ca\(OH\)[₂2](?![a-zA-Z0-9₀-₉])/g, '氢氧化钙'],
    [/Cu\(OH\)[₂2](?![a-zA-Z0-9₀-₉])/g, '氢氧化铜'],
    [/Fe\(OH\)[₃3](?![a-zA-Z0-9₀-₉])/g, '氢氧化铁'],
    [/CuSO[₄4](?![a-zA-Z0-9₀-₉])/g, '硫酸铜'],
    [/Fe[₂2]O[₃3](?![a-zA-Z0-₉])/g, '氧化铁'],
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
  // 常见几何与代数符号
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
  // 清理残留花括号与多余反斜杠/空白
  s = s.replace(/[{}]/g, '').replace(/\\[a-zA-Z]+/g, ' ').replace(/\s+/g, ' ').trim()
  return s
}

export type ParsedVoiceCommand = {
  matched: boolean
  intent: 'hint' | 'verify' | 'capture_clean' | 'finish' | 'park' | 'misread' | 'pause' | 'none'
  studentNote: string
}

const WAKE_PHRASES = [
  '下一笔',
  '下1笔',
  '帮我核对一下',
  '帮我核对',
  '帮我看一下',
  '帮我看下',
  '帮我看看',
  '给一点提示',
  '给点提示',
  '给个提示',
  '提示一下',
  '推不动了',
  '推不动',
  '卡住了',
  '核对一下',
  '核对解答',
  '算对了吗',
  '写对了吗',
  '定格原题',
  '拍一下原题',
  '拍原题',
  '重拍原题',
  '写完了下一题',
  '做完了下一题',
] as const

const MISREAD_PATTERNS = [/看错了/, /识别错了/, /认错了/, /读错了/]
const PAUSE_PATTERNS = [/暂停一下/, /先暂停/, /停一下/]
const CAPTURE_CLEAN_PATTERNS = [/定格原题/, /拍一下原题/, /重拍原题/, /重新拍题/, /^拍原题$/]
const PARK_PATTERNS = [/先跳过/, /留个记号/, /留记号/]
const FINISH_PATTERNS = [
  /^(?:这题|这道题)?(?:写完了|做完了)[，,、]?(?:下一题)?$/,
  /^(?:换|切|做)?下一题$/,
]
const VERIFY_PATTERNS = [
  /核对/,
  /检查一下/,
  /帮我检查/,
  /算对了吗/,
  /写对了吗/,
  /对不对/,
  /做对了吗/,
  /答案对不对/,
]

/**
 * 解析孩子的轻声口述：
 * - wake 模式（requireWakeWord=true）：必须命中唤醒词才触发，避免平时自言自语误触；
 * - oneshot 模式（requireWakeWord=false）：用户主动轻点了麦克风按钮，直接识别意图与补充说明。
 */
export function parseVoiceCommand(
  rawTranscript: string,
  requireWakeWord: boolean
): ParsedVoiceCommand {
  const cleaned = String(rawTranscript || '')
    .replace(/\s+/g, '')
    .replace(/^[，。、！？,.\!?]+|[，。、！？,.\!?]+$/g, '')
  if (cleaned.length < 2) {
    return { matched: false, intent: 'none', studentNote: '' }
  }

  let body = cleaned
  let woke = !requireWakeWord

  for (const phrase of WAKE_PHRASES) {
    const idx = cleaned.indexOf(phrase)
    if (idx !== -1) {
      woke = true
      const after = cleaned.slice(idx + phrase.length).replace(/^[，。、！？,.\!?：:]+/, '')
      // 保留有语义的唤醒表达（例如“推不动了”“核对一下最后一行”），剥掉纯称呼“下一笔”
      if (phrase === '下一笔' || phrase === '下1笔') {
        body = after
      } else {
        body = after ? `${phrase}，${after}` : phrase
      }
      break
    }
  }

  if (!woke) {
    return { matched: false, intent: 'none', studentNote: '' }
  }

  if (MISREAD_PATTERNS.some((p) => p.test(body) || p.test(cleaned))) {
    return { matched: true, intent: 'misread', studentNote: '' }
  }
  if (PAUSE_PATTERNS.some((p) => p.test(body) || p.test(cleaned))) {
    return { matched: true, intent: 'pause', studentNote: '' }
  }
  if (CAPTURE_CLEAN_PATTERNS.some((p) => p.test(body) || p.test(cleaned))) {
    return { matched: true, intent: 'capture_clean', studentNote: '' }
  }
  if (PARK_PATTERNS.some((p) => p.test(body) || p.test(cleaned))) {
    return { matched: true, intent: 'park', studentNote: '' }
  }
  if (FINISH_PATTERNS.some((p) => p.test(body))) {
    return { matched: true, intent: 'finish', studentNote: '' }
  }
  if (VERIFY_PATTERNS.some((p) => p.test(body) || p.test(cleaned))) {
    return { matched: true, intent: 'verify', studentNote: body.slice(0, 80) }
  }

  return {
    matched: true,
    intent: 'hint',
    studentNote: body.slice(0, 80),
  }
}

export async function loadDeskVoicePrefs(): Promise<DeskVoicePrefs> {
  try {
    const raw = await AsyncStorage.getItem(VOICE_PREFS_KEY)
    if (!raw) return DEFAULT_DESK_VOICE_PREFS
    const parsed = JSON.parse(raw)
    return {
      ttsEnabled:
        typeof parsed?.ttsEnabled === 'boolean'
          ? parsed.ttsEnabled
          : DEFAULT_DESK_VOICE_PREFS.ttsEnabled,
      wakeListeningEnabled:
        typeof parsed?.wakeListeningEnabled === 'boolean'
          ? parsed.wakeListeningEnabled
          : DEFAULT_DESK_VOICE_PREFS.wakeListeningEnabled,
    }
  } catch {
    return DEFAULT_DESK_VOICE_PREFS
  }
}

export async function saveDeskVoicePrefs(prefs: DeskVoicePrefs): Promise<void> {
  voicePrefsListeners.forEach((fn) => {
    try {
      fn(prefs)
    } catch {
      /* ignore */
    }
  })
  try {
    await AsyncStorage.setItem(VOICE_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* ignore storage errors */
  }
}

export function subscribeDeskVoicePrefs(listener: (prefs: DeskVoicePrefs) => void): () => void {
  voicePrefsListeners.add(listener)
  return () => {
    voicePrefsListeners.delete(listener)
  }
}

export const deskVoiceNative = {
  isSupported: Boolean(rawVoiceModule),

  setDictationOwner(owner: string | null): void {
    activeDictationOwner = owner
  },

  getDictationOwner(): string | null {
    return activeDictationOwner
  },

  async getCapabilities(): Promise<DeskVoiceCapabilities> {
    if (!rawVoiceModule) {
      return { ttsSupported: false, speechAvailable: false, onDeviceSupported: false }
    }
    try {
      return await rawVoiceModule.getCapabilities()
    } catch {
      return { ttsSupported: false, speechAvailable: false, onDeviceSupported: false }
    }
  },

  speak(text: string, opts?: { rate?: number; volume?: number; lang?: 'zh-CN' | 'en-US' }): void {
    const spoken = opts?.lang === 'en-US'
      ? String(text || '').replace(/\$[^$]*\$/g, ' ').replace(/\s+/g, ' ').trim()
      : mathTextToSpeech(text)
    if (!spoken || !rawVoiceModule) return
    try {
      rawVoiceModule.speak(spoken, {
        rate: opts?.rate ?? 0.48,
        volume: opts?.volume ?? 0.9,
        ...(opts?.lang ? { lang: opts.lang } : {}),
      })
    } catch {
      /* ignore */
    }
  },

  speakEnglish(text: string, opts?: { rate?: number; volume?: number }): void {
    this.speak(text, { rate: opts?.rate ?? 0.46, volume: opts?.volume ?? 0.9, lang: 'en-US' })
  },

  stopSpeaking(): void {
    try {
      rawVoiceModule?.stopSpeaking()
    } catch {
      /* ignore */
    }
  },

  async startListening(opts: {
    mode: 'oneshot' | 'wake'
    silenceTimeoutMs?: number
    maxDurationMs?: number
    onDeviceOnly?: boolean
  }): Promise<boolean> {
    if (!rawVoiceModule) throw new Error('native_voice_unavailable')
    return rawVoiceModule.startListening({
      mode: opts.mode,
      silenceTimeoutMs: opts.silenceTimeoutMs ?? 1600,
      maxDurationMs: opts.maxDurationMs ?? 12000,
      onDeviceOnly: opts.onDeviceOnly ?? false,
    })
  },

  stopListening(): void {
    try {
      rawVoiceModule?.stopListening()
    } catch {
      /* ignore */
    }
  },

  subscribe(listener: (ev: DeskVoiceEvent) => void): () => void {
    if (!voiceEmitter) return () => {}
    const sub = voiceEmitter.addListener('EduDeskVoiceEvent', listener)
    return () => sub.remove()
  },
}
