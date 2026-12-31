/**
 * API 客户端 — Bearer token 认证 (bare React Native, 无 Expo).
 *
 * 一一对应 web 的 frontend/src/api.ts (credentials: include → Authorization: Bearer).
 */
import Keychain from 'react-native-keychain'
import { API_BASE_URL } from './config'
import { recordMobileNetworkBreadcrumb } from './devFeedbackContext'

const TOKEN_SERVICE = 'life.executor.edu'

let memoryToken: string | null = null

export function getCachedToken(): string | null {
  return memoryToken
}

export async function saveToken(token: string): Promise<void> {
  memoryToken = token
  try {
    await Keychain.setGenericPassword('edu', token, { service: TOKEN_SERVICE })
  } catch {
    /* fall back to memory */
  }
}

export async function loadToken(): Promise<string | null> {
  if (memoryToken) return memoryToken
  try {
    const creds = await Keychain.getGenericPassword({ service: TOKEN_SERVICE })
    if (creds) {
      memoryToken = creds.password
      return creds.password
    }
  } catch {
    /* ignore */
  }
  return null
}

export async function clearToken(): Promise<void> {
  memoryToken = null
  try {
    await Keychain.resetGenericPassword({ service: TOKEN_SERVICE })
  } catch {
    /* ignore */
  }
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

type UnauthorizedListener = () => void
const unauthorizedListeners = new Set<UnauthorizedListener>()

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

function hasCameraHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false
  return Object.keys(headers).some((k) => {
    const lower = k.toLowerCase()
    return lower === 'x-desk-camera-token' || lower === 'x-desk-device-token'
  })
}

function maybeNotifyUnauthorized(
  status: number,
  path: string,
  headers?: Record<string, string>,
  skipAuth?: boolean
): void {
  if (status !== 401 || skipAuth) return
  if (path.startsWith('/api/auth/') || path.startsWith('/auth/')) return
  if (hasCameraHeader(headers)) return
  for (const listener of unauthorizedListeners) {
    try {
      listener()
    } catch {
      /* ignore listener errors */
    }
  }
}

/**
 * 手写 query string — RN 的 URLSearchParams polyfill 没实现 .set(),
 * 用 native URL 会报 "URL.searchParams.set is not implemented".
 */
function toQs(
  obj: Record<string, string | number | boolean | undefined | null>
): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)))
  }
  return parts.length ? '?' + parts.join('&') : ''
}

const DEFAULT_TIMEOUT_MS = 15000
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504])

type ResilientOpts = {
  skipAuth?: boolean
  timeoutMs?: number
  retries?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithResilience(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = 0,
  buildBody?: () => RequestInit['body']
): Promise<Response> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (init.signal?.aborted) {
      throw new Error('Aborted')
    }
    const hasAbort = typeof AbortController !== 'undefined' && timeoutMs > 0
    const controller = hasAbort ? new AbortController() : null
    let timedOut = false
    const onCallerAbort = () => {
      controller?.abort()
    }
    if (controller && init.signal) {
      init.signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const timer = controller
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      : null
    try {
      const attemptBody = buildBody ? buildBody() : init.body
      const fetchInit: RequestInit = controller
        ? { ...init, body: attemptBody, signal: controller.signal }
        : { ...init, body: attemptBody }
      const res = await fetch(url, fetchInit)
      if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < retries) {
        await sleep((attempt === 0 ? 350 : 900) + Math.floor(Math.random() * 120))
        continue
      }
      return res
    } catch (err) {
      if (!timedOut && init.signal?.aborted) {
        throw err
      }
      lastErr = timedOut ? new TypeError('Network request timed out') : err
      if (attempt < retries) {
        await sleep((attempt === 0 ? 350 : 900) + Math.floor(Math.random() * 120))
        continue
      }
      throw lastErr
    } finally {
      if (timer) clearTimeout(timer)
      if (controller && init.signal) {
        init.signal.removeEventListener('abort', onCallerAbort)
      }
    }
  }
  throw lastErr
}

async function request<T>(
  path: string,
  opts: RequestInit & ResilientOpts = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((opts.headers as Record<string, string>) || {}),
  }
  if (!opts.skipAuth) {
    const token = await loadToken()
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  const { skipAuth: _skip, timeoutMs, retries, ...rest } = opts
  const method = (rest.method || 'GET').toUpperCase()
  const effectiveRetries = retries !== undefined ? retries : method === 'GET' ? 1 : 0
  const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS
  const startedAt = Date.now()
  const res = await fetchWithResilience(
    API_BASE_URL + path,
    { ...rest, headers },
    effectiveTimeout,
    effectiveRetries
  )
  recordMobileNetworkBreadcrumb({
    method,
    path,
    status: res.status,
    duration_ms: Date.now() - startedAt,
  })
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path, headers, opts.skipAuth)
    // RN 的 fetch 不允许 body 被读两次, 先 text() 再尝试解析 JSON.
    let text = ''
    try {
      text = await res.text()
    } catch {
      /* ignore */
    }
    let msg = text
    if (text) {
      try {
        const j = JSON.parse(text)
        msg = j.error || j.message || text
      } catch {
        /* not JSON, keep raw text */
      }
    }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`)
  }
  if (res.status === 204) return undefined as any
  const text = await res.text()
  if (!text) return undefined as any
  try {
    return JSON.parse(text)
  } catch {
    return text as any
  }
}

type ConditionalResult<T> =
  | { notModified: true; etag: string | null }
  | { notModified: false; data: T; etag: string | null }

async function requestConditional<T>(
  path: string,
  opts: RequestInit & ResilientOpts & { etag?: string | null } = {}
): Promise<ConditionalResult<T>> {
  const { skipAuth: _skip, timeoutMs, retries, etag, ...rest } = opts
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((rest.headers as Record<string, string>) || {}),
  }
  if (etag) {
    headers['If-None-Match'] = etag
  }
  if (!opts.skipAuth) {
    const token = await loadToken()
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  const res = await fetchWithResilience(
    API_BASE_URL + path,
    { ...rest, headers },
    timeoutMs ?? DEFAULT_TIMEOUT_MS,
    retries !== undefined ? retries : 1
  )
  const nextEtag = res.headers?.get?.('ETag') || res.headers?.get?.('etag') || etag || null
  if (res.status === 304) {
    return { notModified: true, etag: nextEtag }
  }
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path, headers, opts.skipAuth)
    let text = ''
    try {
      text = await res.text()
    } catch {
      /* ignore */
    }
    let msg = text
    if (text) {
      try {
        const j = JSON.parse(text)
        msg = j.error || j.message || text
      } catch {
        /* not JSON */
      }
    }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`)
  }
  const text = await res.text()
  const data = text ? (JSON.parse(text) as T) : (undefined as any)
  return { notModified: false, data, etag: nextEtag }
}

async function requestPaged<T>(path: string): Promise<{ items: T[]; total: number }> {
  const token = await loadToken()
  const headers: Record<string, string> = {}
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await fetchWithResilience(
    `${API_BASE_URL}${path}`,
    { method: 'GET', headers },
    DEFAULT_TIMEOUT_MS,
    1
  )
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path, headers, false)
    let text = ''
    try {
      text = await res.text()
    } catch {
      /* ignore */
    }
    let msg = text
    if (text) {
      try {
        const j = JSON.parse(text)
        msg = j.error || j.message || text
      } catch {
        /* ignore */
      }
    }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`)
  }
  const items: T[] = await res.json()
  const total = parseInt(res.headers?.get?.('X-Total-Count') || '0', 10)
  return { items, total }
}

// --- multipart ---
async function requestForm<T>(
  path: string,
  formOrBuilder: FormData | (() => FormData),
  opts: ResilientOpts & { headers?: Record<string, string> } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    ...(opts.headers || {}),
  }
  if (!opts.skipAuth) {
    const token = await loadToken()
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  const buildBody =
    typeof formOrBuilder === 'function' ? () => formOrBuilder() as any : undefined
  // 不要手动设 Content-Type, fetch 会自动带 boundary
  const res = await fetchWithResilience(
    API_BASE_URL + path,
    {
      method: 'POST',
      headers,
      body: typeof formOrBuilder === 'function' ? undefined : (formOrBuilder as any),
    },
    opts.timeoutMs ?? 25000,
    opts.retries ?? 0,
    buildBody
  )
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path, headers, opts.skipAuth)
    let text = ''
    try {
      text = await res.text()
    } catch {
      /* ignore */
    }
    let msg = text
    if (text) {
      try {
        const j = JSON.parse(text)
        msg = j.error || j.message || text
      } catch {
        /* not JSON */
      }
    }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`)
  }
  return res.json()
}

// -------- Types (与 web frontend/src/api.ts 完全一致) --------
export type User = {
  id: number
  username: string
  display_name: string
  role: 'student' | 'parent'
  student_id: number | null
  join_code: string | null
  stage: string | null
}

export type BoundStudent = { id: number; display_name: string; stage: string | null }

export type Exam = {
  id: number
  exam_name: string
  exam_date: string | null
  stage: string | null
  total: number | null
  class_rank: number | null
  grade_rank: number | null
  notes: string | null
  sort_order: number
  scores: Record<string, number>
}

export type Task = {
  id: number
  week: number
  day_of_week: number
  subject: string | null
  title: string
  description: string | null
  minutes: number
  override_action?: 'skip' | 'replace' | null
  override_title?: string | null
  override_description?: string | null
  override_minutes?: number | null
  effective_title?: string
  effective_description?: string | null
  effective_minutes?: number
}

export type WeeklyGoal = {
  id: number
  owner_user_id: number
  week_start: string
  goal_text: string
  focus_type: 'redo_mistakes' | 'learn_new' | 'challenge' | 'custom' | null
  created_at: string
}

export type Checkin = {
  id: number
  task_id: number
  checkin_date: string
  completed: number
  duration_minutes: number | null
  note: string | null
}

export type ExtractedMistake = {
  question_number?: string
  question_text?: string
  wrong_answer?: string
  correct_answer?: string
  reason_guess?: string
  knowledge_point?: string
  confidence?: number
}

export type ExamAnalysis = {
  subject?: string
  exam_estimate?: string
  estimated_score?: string
  strengths?: string[]
  weaknesses?: string[]
  knowledge_gaps?: string[]
  advice?: string
  priority_focus?: string
}

export type ExamUpload = {
  id: number
  owner_user_id: number
  file_path: string
  file_name: string
  subject: string | null
  exam_name: string | null
  status: 'uploaded' | 'extracting' | 'extracted' | 'analyzing' | 'analyzed' | 'failed'
  image_url: string
  preview_url?: string
  created_at: string
  error_message: string | null
  extracted?: { subject?: string; mistakes?: ExtractedMistake[] } | null
  analysis?: ExamAnalysis | null
}

export type PracticeItem = {
  id: number
  set_id: number
  question_text: string
  expected_answer: string | null
  solution_steps: string | null
  difficulty: string | null
  student_answer: string | null
  is_correct: number | null
  score: number | null
  feedback: string | null
  graded_at: string | null
}

export type PracticeSet = {
  id: number
  source_mistake_id: number | null
  title: string
  subject: string | null
  knowledge_point: string | null
  item_count?: number
  graded_count?: number
  correct_count?: number
  status?: 'generating' | 'done' | 'failed'
  error_message?: string | null
  created_at: string
  items: PracticeItem[]
}

export type ReflectionKind =
  | 'mistake_note'
  | 'weekly_note'
  | 'free_write'
  | 'exam_feeling'

export type Reflection = {
  id: number
  owner_user_id: number
  kind: ReflectionKind
  related_id: number | null
  related_key: string | null
  content: string
  created_at: string
  updated_at: string
}

export type JournalMedia = {
  id: number
  owner_user_id: number
  reflection_id: number | null
  media_type: 'audio' | 'video'
  file_url: string
  file_name: string | null
  mime_type: string | null
  duration_secs: number | null
  file_size_bytes: number | null
  ai_opt_in: boolean
  analysis_status: 'none' | 'extracting_frames' | 'analyzing' | 'done' | 'failed'
  analysis: any | null
  analysis_prompt: string | null
  error_message: string | null
  created_at: string
}

export type EssayAnalysis = {
  score: number
  grade: string
  strengths: string[]
  weaknesses: string[]
  structure_analysis: string
  language_analysis: string
  content_analysis: string
  improvement_suggestions: string[]
  model_sentences: { original: string; improved: string; reason: string }[]
  overall_comment: string
}

export type Essay = {
  id: number
  owner_user_id: number
  title: string | null
  content: string
  source_type: 'photo' | 'document' | 'text'
  file_path: string | null
  file_name: string | null
  file_url: string | null
  file_urls?: string[]
  essay_type: string | null
  topic: string | null
  word_count: number
  status:
    | 'uploaded'
    | 'ocr_processing'
    | 'ocr_done'
    | 'analyzing'
    | 'analyzed'
    | 'failed'
  ocr_result: any | null
  analysis: EssayAnalysis | null
  error_message: string | null
  created_at: string
  updated_at: string
}

export type Assignment = {
  id: number
  student_id: number
  assigner_user_id: number
  assigner_name?: string | null
  kind: 'practice' | 'essay' | 'reading' | 'custom'
  title: string
  description: string | null
  due_date: string | null
  status: 'pending' | 'completed' | 'cancelled'
  completed_at: string | null
  created_at: string
}

export type Mistake = {
  id: number
  subject: string
  exam_name: string | null
  question_text: string | null
  wrong_answer: string | null
  correct_answer: string | null
  solution_steps: string | null
  image_url?: string | null
  reason: string
  knowledge_point: string | null
  mastered: number
  created_at: string
  mastered_at: string | null
}

export type DashboardSummary = {
  streak_days: number
  month_checkins: number
  month_distinct_days: number
  practice: { total: number; graded: number; correct: number }
  mistakes: { total: number; mastered: number }
  calendar_14d: { date: string; done: number }[]
  today: string
}

export type Course = {
  id: number
  owner_user_id: number
  child_name: string
  course_name: string
  weekday: number
  start_time: string
  end_time: string
  location: string | null
  pickup_note: string | null
  notes: string | null
  sort_order: number
  specific_date: string | null
  created_at: string
  updated_at: string
}

export type CourseInput = {
  child_name: string
  course_name: string
  weekday: number
  start_time: string
  end_time: string
  location?: string | null
  pickup_note?: string | null
  notes?: string | null
  sort_order?: number
  specific_date?: string | null
}

export type DailyTip = {
  id?: number
  tip_date?: string
  content?: string
  status?: 'generating' | 'done' | 'failed'
  error_message?: string | null
  exists?: boolean
  skipped?: boolean
  reason?: string
}

// -------- API --------
export const api = {
  // Auth
  authProvider: () =>
    request<{ provider: 'local' | 'health' }>('/api/auth/provider', {
      skipAuth: true,
      timeoutMs: 5000,
      retries: 0,
    }),
  tokenLogin: async (username: string, password: string) => {
    const data = await request<{ user: User; token: string }>(
      '/api/auth/token-login',
      { method: 'POST', body: JSON.stringify({ username, password }), skipAuth: true }
    )
    await saveToken(data.token)
    return data
  },
  tokenRegister: async (payload: {
    role: 'student' | 'parent'
    username: string
    password: string
    display_name: string
    stage?: string
    join_code?: string
  }) => {
    const data = await request<{ user: User; token: string }>(
      '/api/auth/token-register',
      { method: 'POST', body: JSON.stringify(payload), skipAuth: true }
    )
    await saveToken(data.token)
    return data
  },
  me: () =>
    request<{
      user: User | null
      auth_provider?: 'local' | 'health'
      health_issuer?: string
      session_expires_at?: number
      bound_student?: BoundStudent
    }>('/api/auth/me'),
  logout: async () => {
    await clearToken()
  },
  deleteMe: (password: string) =>
    request<{ ok: boolean }>('/api/auth/me', {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    }),

  // Exams
  listExams: () => request<Exam[]>('/api/exams'),
  createExam: (data: any) =>
    request<{ id: number }>('/api/exams', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteExam: (id: number) =>
    request<{ ok: boolean }>(`/api/exams/${id}`, { method: 'DELETE' }),
  scoresTrend: () => request<any[]>('/api/scores/trend'),

  // Tasks + checkins
  listTasks: (week?: number, day?: number, weekStart?: string) =>
    request<Task[]>(
      `/api/tasks${toQs({ week, day, week_start: weekStart })}`
    ),
  overrideTask: (
    taskId: number,
    data: {
      week_start: string
      action: 'skip' | 'replace'
      custom_title?: string
      custom_description?: string
      custom_minutes?: number
    }
  ) =>
    request<{ ok: boolean }>(`/api/tasks/${taskId}/override`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  clearTaskOverride: (taskId: number, weekStart: string) =>
    request<{ ok: boolean }>(
      `/api/tasks/${taskId}/override?week_start=${encodeURIComponent(weekStart)}`,
      { method: 'DELETE' }
    ),

  // Weekly goals
  listWeeklyGoals: (limit?: number) =>
    request<WeeklyGoal[]>(`/api/goals/weekly${limit ? '?limit=' + limit : ''}`),
  getWeeklyGoal: (weekStart: string) =>
    request<{ exists: boolean; week_start: string } & Partial<WeeklyGoal>>(
      `/api/goals/weekly/${weekStart}`
    ),
  upsertWeeklyGoal: (data: {
    week_start: string
    goal_text: string
    focus_type?: 'redo_mistakes' | 'learn_new' | 'challenge' | 'custom'
  }) =>
    request<WeeklyGoal>('/api/goals/weekly', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteWeeklyGoal: (weekStart: string) =>
    request<{ ok: boolean }>(`/api/goals/weekly/${weekStart}`, { method: 'DELETE' }),

  listCheckins: (date?: string) =>
    request<Checkin[]>(`/api/checkins${date ? '?date=' + date : ''}`),
  upsertCheckin: (data: {
    task_id: number
    checkin_date: string
    completed: boolean
    duration_minutes?: number
    note?: string
  }) =>
    request<{ ok: boolean }>('/api/checkins', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  checkinStats: () =>
    request<{ date: string; done: number; minutes: number }[]>('/api/checkins/stats'),

  // Mistakes
  listMistakes: (subject?: string, mastered?: 0 | 1) =>
    request<Mistake[]>(
      `/api/mistakes${toQs({ subject, mastered })}`
    ),
  listMistakesPaged: async (params: {
    subject?: string
    mastered?: 0 | 1
    q?: string
    limit?: number
    offset?: number
  }) => {
    const qs = toQs({
      subject: params.subject,
      mastered: params.mastered,
      q: params.q?.trim() || undefined,
      limit: params.limit ?? 50,
      offset: params.offset ?? 0,
    })
    return requestPaged<Mistake>(`/api/mistakes${qs}`)
  },
  createMistake: (data: any) =>
    request<{ id: number }>('/api/mistakes', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  scanSolveMistake: async (
    uri: string,
    name: string,
    mime: string,
    saveAsMistake: boolean
  ) => {
    const fd = new FormData()
    fd.append('file', { uri, name, type: mime } as any)
    fd.append('save_as_mistake', saveAsMistake ? '1' : '0')
    const job = await requestForm<{ job_id: string; status: 'processing' }>(
      '/api/mistakes/scan-solve',
      fd
    )
    type ScanResult = {
      question_text: string
      subject: string
      knowledge_point: string | null
      difficulty: string
      answer: string
      solution_steps: string
      common_mistakes: string
      mistake_id?: number
    }
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const state = await request<{
        status: 'processing' | 'done' | 'failed'
        result?: ScanResult
        error?: string
        detail?: string
      }>(`/api/mistakes/scan-solve/${job.job_id}`)
      if (state.status === 'done' && state.result) return state.result
      if (state.status === 'failed') {
        throw new ApiError(502, state.detail || state.error || 'scan_failed')
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new ApiError(504, 'scan_solve_timeout')
  },
  updateMistake: (id: number, data: any) =>
    request<{ ok: boolean }>(`/api/mistakes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteMistake: (id: number) =>
    request<{ ok: boolean }>(`/api/mistakes/${id}`, { method: 'DELETE' }),
  mistakeStats: () =>
    request<{ by_reason: any[]; by_subject: any[] }>('/api/mistakes/stats'),

  // Uploads (扫试卷)
  listUploads: () => request<ExamUpload[]>('/api/uploads'),
  getUpload: (id: number) => request<ExamUpload>(`/api/uploads/${id}`),
  uploadExamImage: async (
    uri: string,
    name: string,
    mime: string,
    examName?: string
  ) => {
    const fd = new FormData()
    fd.append('file', { uri, name, type: mime } as any)
    if (examName) fd.append('exam_name', examName)
    return requestForm<ExamUpload>('/api/uploads', fd)
  },
  deleteUpload: (id: number) =>
    request<{ ok: boolean }>(`/api/uploads/${id}`, { method: 'DELETE' }),
  extractMistakes: (uploadId: number) =>
    request<ExamUpload>(`/api/uploads/${uploadId}/extract`, { method: 'POST' }),
  analyzeUpload: (uploadId: number) =>
    request<ExamUpload>(`/api/uploads/${uploadId}/analyze`, { method: 'POST' }),
  saveExtractedMistakes: (uploadId: number, indices: number[]) =>
    request<{ saved: number; ids: number[] }>(
      `/api/uploads/${uploadId}/save-mistakes`,
      { method: 'POST', body: JSON.stringify({ indices }) }
    ),

  // Journal media
  uploadJournalMedia: async (
    uri: string,
    name: string,
    mime: string,
    mediaType: 'audio' | 'video',
    opts?: { durationSecs?: number; reflectionId?: number }
  ) => {
    const fd = new FormData()
    fd.append('file', { uri, name, type: mime } as any)
    fd.append('media_type', mediaType)
    if (opts?.durationSecs) fd.append('duration_secs', String(opts.durationSecs))
    if (opts?.reflectionId) fd.append('reflection_id', String(opts.reflectionId))
    return requestForm<JournalMedia>('/api/journal/media', fd)
  },
  listJournalMedia: (reflectionId?: number) =>
    request<JournalMedia[]>(
      `/api/journal/media${reflectionId ? '?reflection_id=' + reflectionId : ''}`
    ),
  getJournalMedia: (id: number) => request<JournalMedia>(`/api/journal/media/${id}`),
  deleteJournalMedia: (id: number) =>
    request<{ ok: boolean }>(`/api/journal/media/${id}`, { method: 'DELETE' }),
  analyzeJournalMedia: (id: number, prompt: string) =>
    request<JournalMedia>(`/api/journal/media/${id}/analyze`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),

  // Essays
  listEssays: async (
    params: { essay_type?: string; topic?: string; q?: string; limit?: number; offset?: number } = {}
  ) => {
    const qs = toQs({
      essay_type: params.essay_type,
      topic: params.topic,
      q: params.q,
      limit: params.limit ?? 50,
      offset: params.offset ?? 0,
    })
    return requestPaged<Essay>(`/api/essays${qs}`)
  },
  getEssay: (id: number) => request<Essay>(`/api/essays/${id}`),
  createEssayFromText: (data: {
    content: string
    title?: string
    essay_type?: string
    topic?: string
  }) =>
    request<Essay>('/api/essays', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  uploadEssayFile: async (
    uri: string,
    name: string,
    mime: string,
    sourceType: 'photo' | 'document',
    opts?: { title?: string; essay_type?: string; topic?: string }
  ) => {
    const fd = new FormData()
    fd.append('file', { uri, name, type: mime } as any)
    fd.append('source_type', sourceType)
    if (opts?.title) fd.append('title', opts.title)
    if (opts?.essay_type) fd.append('essay_type', opts.essay_type)
    if (opts?.topic) fd.append('topic', opts.topic)
    return requestForm<Essay>('/api/essays', fd)
  },
  uploadEssayPhotos: async (
    items: { uri: string; name: string; mime: string }[],
    opts?: { title?: string; essay_type?: string; topic?: string }
  ) => {
    const fd = new FormData()
    for (const it of items) {
      fd.append('files', { uri: it.uri, name: it.name, type: it.mime } as any)
    }
    fd.append('source_type', 'photo')
    if (opts?.title) fd.append('title', opts.title)
    if (opts?.essay_type) fd.append('essay_type', opts.essay_type)
    if (opts?.topic) fd.append('topic', opts.topic)
    return requestForm<Essay>('/api/essays', fd)
  },
  updateEssay: (
    id: number,
    data: Partial<Pick<Essay, 'title' | 'essay_type' | 'topic' | 'content'>>
  ) =>
    request<Essay>(`/api/essays/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteEssay: (id: number) =>
    request<{ ok: boolean }>(`/api/essays/${id}`, { method: 'DELETE' }),
  triggerEssayOcr: (id: number) =>
    request<Essay>(`/api/essays/${id}/ocr`, { method: 'POST' }),
  triggerEssayAnalysis: (id: number) =>
    request<Essay>(`/api/essays/${id}/analyze`, { method: 'POST' }),
  listEssayTopics: () => request<string[]>('/api/essays/topics'),

  // Assignments (家长布置任务)
  listAssignments: (params: { status?: string; mine_assigned?: boolean } = {}) => {
    const q = toQs({
      status: params.status,
      mine_assigned: params.mine_assigned || undefined,
    })
    return request<Assignment[]>(`/api/assignments${q}`)
  },
  createAssignment: (data: {
    title: string
    description?: string
    kind?: string
    due_date?: string
  }) =>
    request<Assignment>('/api/assignments', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateAssignment: (
    id: number,
    data: Partial<{
      status: 'pending' | 'completed' | 'cancelled'
      title: string
      description: string | null
      due_date: string | null
    }>
  ) =>
    request<Assignment>(`/api/assignments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteAssignment: (id: number) =>
    request<{ ok: boolean }>(`/api/assignments/${id}`, { method: 'DELETE' }),

  // Reflections
  listReflections: (
    params: {
      kind?: ReflectionKind
      related_id?: number
      related_key?: string
      limit?: number
      offset?: number
    } = {}
  ) =>
    request<Reflection[]>(
      `/api/reflections${toQs({
        kind: params.kind,
        related_id: params.related_id,
        related_key: params.related_key,
        limit: params.limit,
        offset: params.offset,
      })}`
    ),
  upsertReflection: (data: {
    kind: ReflectionKind
    related_id?: number | null
    related_key?: string | null
    content: string
  }) =>
    request<Reflection>('/api/reflections', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteReflection: (id: number) =>
    request<{ ok: boolean }>(`/api/reflections/${id}`, { method: 'DELETE' }),
  reflectionsStats: () =>
    request<{ kind: ReflectionKind; count: number; total_chars: number }[]>(
      '/api/reflections/stats'
    ),

  // Content
  getContent: (name: string) =>
    request<{ name: string; content: string }>(`/api/content/${name}`),
  listContent: () =>
    request<{ name: string; title: string }[]>('/api/content'),

  // LLM + stats
  llmStatus: () =>
    request<{ configured: boolean; model: string }>('/api/llm/status'),
  llmUsage: () =>
    request<{
      recent_7d: {
        date: string
        calls: number
        prompt_chars: number
        response_chars: number
        avg_latency_ms: number
      }[]
      by_endpoint: {
        endpoint: string
        calls: number
        avg_latency_ms: number
        total_chars: number
      }[]
      totals: {
        calls: number
        ok: number
        errors: number
        total_prompt_chars: number
        total_response_chars: number
      }
    }>('/api/stats/llm/usage'),

  dailyTip: () => request<DailyTip>('/api/dashboard/daily-tip'),
  dashboardSummary: () => request<DashboardSummary>('/api/dashboard/summary'),

  // Monthly reports
  listMonthlyReports: () =>
    request<{ id: number; month: string; created_at: string }[]>(
      '/api/reports/monthly'
    ),
  getMonthlyReport: (month: string) =>
    request<{
      exists: boolean
      month: string
      id?: number
      content_md?: string
      metrics?: any
      status?: 'generating' | 'done' | 'failed'
      error_message?: string | null
      created_at?: string
    }>(`/api/reports/monthly/${month}`),
  generateMonthlyReport: (month: string, force = false) =>
    request<{
      id: number
      month: string
      content_md: string
      metrics: any
      status?: 'generating' | 'done' | 'failed'
      error_message?: string | null
    }>(`/api/reports/monthly/${month}/generate`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  deleteMonthlyReport: (month: string) =>
    request<{ ok: boolean }>(`/api/reports/monthly/${month}`, { method: 'DELETE' }),

  // Practice
  listPracticeSets: () => request<PracticeSet[]>('/api/practice'),
  getPracticeSet: (id: number) => request<PracticeSet>(`/api/practice/${id}`),
  generatePractice: (mistakeId: number, count = 3) =>
    request<PracticeSet>(`/api/mistakes/${mistakeId}/generate-practice`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    }),
  gradePracticeItem: (itemId: number, studentAnswer: string) =>
    request<PracticeItem>(`/api/practice/items/${itemId}/grade`, {
      method: 'POST',
      body: JSON.stringify({ student_answer: studentAnswer }),
    }),
  deletePracticeSet: (id: number) =>
    request<{ ok: boolean }>(`/api/practice/${id}`, { method: 'DELETE' }),

  // Profile settings (signals / 画像 opt-out)
  getProfileSettings: () =>
    request<ProfileSettings>('/api/me/profile-settings'),
  updateProfileSettings: (data: Partial<ProfileSettings>) =>
    request<ProfileSettings>('/api/me/profile-settings', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  wipeMySignals: () =>
    request<{ ok: boolean }>('/api/me/signals', { method: 'DELETE' }),

  // Me / Profile (元认知镜子 — "看见自己")
  getMyProfile: () => request<MyProfileResponse>('/api/me/profile'),
  getMyProfileHistory: () =>
    request<MyProfileHistoryEntry[]>('/api/me/profile/history'),
  getMyProfileVersion: (v: number) =>
    request<{ version: number; profile: MyProfile }>(
      `/api/me/profile/version/${v}`
    ),
  correctMyProfile: (body: {
    field_path: string
    action: 'dismiss' | 'lock_value' | 'reset'
    reason?: string
    value?: any
  }) =>
    request<{ ok: boolean }>('/api/me/profile/correct', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listMyCorrections: () =>
    request<MyProfileCorrection[]>('/api/me/profile/corrections'),
  deleteMyCorrection: (id: number) =>
    request<{ ok: boolean }>(`/api/me/profile/corrections/${id}`, {
      method: 'DELETE',
    }),
  rebuildMyProfile: () =>
    request<{ ok: boolean } & Partial<MyProfileResponse>>(
      '/api/me/profile/rebuild',
      { method: 'POST' }
    ),
  wipeMyProfile: () =>
    request<{ ok: boolean }>('/api/me/profile', { method: 'DELETE' }),

  // Tutor Agent
  getTodaySuggestion: () =>
    request<{ exists: boolean; suggestion?: AgentSuggestion }>(
      '/api/agent/suggestion/today'
    ),
  refreshSuggestion: () =>
    request<{
      generated: boolean
      reason?: string
      suggestion?: AgentSuggestion
    }>('/api/agent/suggestion/refresh', { method: 'POST' }),
  acceptSuggestion: (id: number) =>
    request<{ ok: boolean; action: any; result: any }>(
      `/api/agent/suggestion/${id}/accept`,
      { method: 'POST' }
    ),
  dismissSuggestion: (id: number, reason?: string) =>
    request<{ ok: boolean }>(`/api/agent/suggestion/${id}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason || '' }),
    }),
  snoozeAgent: (days: number) =>
    request<{ ok: boolean; snoozed_until: string | null }>(
      '/api/agent/snooze',
      { method: 'POST', body: JSON.stringify({ days }) }
    ),
  listAgentActions: () => request<AgentAction[]>('/api/agent/actions'),

  // Reflector (元认知伙伴 — "想想看")
  reflectorQuestion: (data: {
    source_table: 'mistakes' | 'practice_items'
    source_id: number
  }) =>
    request<ReflectorQuestion>('/api/reflector/question', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Feynman (反向教学 — 学生教 AI)
  startFeynman: (data: {
    source_table?: string
    source_id?: number
    subject?: string
    knowledge_point?: string
    learned_from?: string
  }) =>
    request<{
      session_id: number
      opening_question: string
      topic_seed: string
      max_turns: number
      reused?: boolean
      source_context?: FeynmanSourceContext | null
    }>('/api/feynman/start', { method: 'POST', body: JSON.stringify(data) }),
  feynmanTurn: (id: number, student_answer: string) =>
    request<{
      session_id: number
      next_question?: string
      finished: boolean
      turn_count: number
      assessment?: FeynmanAssessment
    }>(`/api/feynman/${id}/turn`, {
      method: 'POST',
      body: JSON.stringify({ student_answer }),
    }),
  feynmanFinish: (id: number) =>
    request<{
      finished: boolean
      assessment?: FeynmanAssessment
      abandoned?: boolean
    }>(`/api/feynman/${id}/finish`, { method: 'POST' }),
  listFeynmanSessions: (limit?: number) =>
    request<FeynmanSessionSummary[]>(
      `/api/feynman/sessions${limit ? `?limit=${limit}` : ''}`
    ),
  listRecentFeynmanKps: (limit = 12) =>
    request<RecentFeynmanKp[]>(`/api/feynman/recent-kps?limit=${limit}`),

  // Curator (今天值得做的)
  getCuratedToday: () =>
    request<{ date: string; items: CuratedItem[] }>('/api/curator/today'),
  refreshCuratedToday: () =>
    request<{ generated: number; date: string; ids: number[] }>(
      '/api/curator/today/refresh',
      { method: 'POST' }
    ),
  completeCuratedItem: (id: number) =>
    request<{ ok: boolean }>(`/api/curator/items/${id}/complete`, {
      method: 'POST',
    }),
  dismissCuratedItem: (id: number) =>
    request<{ ok: boolean }>(`/api/curator/items/${id}/dismiss`, {
      method: 'POST',
    }),
  getCuratorHistory: () => request<any[]>('/api/curator/history'),
  getFeynmanSession: (id: number) =>
    request<FeynmanSessionFull>(`/api/feynman/${id}`),
  deleteFeynmanSession: (id: number) =>
    request<{ ok: boolean }>(`/api/feynman/${id}`, { method: 'DELETE' }),

  // Coach (P6 周日复盘)
  getCoachThisWeek: () => request<CoachReview>('/api/coach/this-week'),
  getCoachWeek: (week_start: string) =>
    request<CoachReview>(`/api/coach/week/${week_start}`),
  listCoachHistory: () => request<CoachHistoryEntry[]>('/api/coach/history'),
  regenerateCoachThisWeek: () =>
    request<{ ok: boolean }>('/api/coach/this-week/regenerate', {
      method: 'POST',
    }),
  deleteCoachWeek: (week_start: string) =>
    request<{ ok: boolean }>(`/api/coach/week/${week_start}`, {
      method: 'DELETE',
    }),

  // Guardian (P7 异常监控)
  getGuardianAlerts: () => request<GuardianAlert[]>('/api/guardian/alerts'),
  acknowledgeGuardianAlert: (id: number) =>
    request<{ ok: boolean }>(`/api/guardian/alerts/${id}/acknowledge`, {
      method: 'POST',
    }),
  scanGuardian: () =>
    request<{ written: any[]; count: number }>('/api/guardian/scan', {
      method: 'POST',
    }),

  // 课程日历 (家长接送)
  listCourses: (opts?: { child?: string; weekend?: boolean }) => {
    const q = new URLSearchParams()
    if (opts?.child) q.set('child', opts.child)
    if (opts?.weekend) q.set('weekend', '1')
    const qs = q.toString()
    return request<Course[]>(`/api/schedule/courses${qs ? `?${qs}` : ''}`)
  },
  listCourseChildren: () =>
    request<{ name: string; count: number }[]>('/api/schedule/children'),
  createCourse: (payload: CourseInput) =>
    request<Course>('/api/schedule/courses', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateCourse: (id: number, payload: CourseInput) =>
    request<Course>(`/api/schedule/courses/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteCourse: (id: number) =>
    request<{ ok: boolean }>(`/api/schedule/courses/${id}`, { method: 'DELETE' }),
  seedFamilyCourses: () =>
    request<{ inserted: number; skipped: number }>('/api/schedule/seed-family', {
      method: 'POST',
    }),

  // 下一笔 (Desk Copilot · 初三数学双屏原生陪练)
  getDeskConfig: () => request<DeskConfig>('/api/desk/config'),
  getActiveDeskSession: () =>
    request<{ session: DeskSessionState | null }>('/api/desk/sessions/active'),
  createDeskSession: (payload?: {
    experiment_mode?: 'A_timer' | 'B_vision'
    sleep_guard_enabled?: boolean
    sleep_guard_hour?: number
    slip_sentinel_enabled?: boolean
    default_subject?: DeskSubject
  }) =>
    request<DeskSessionState>('/api/desk/sessions', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  updateDeskPreferences: (
    sessionId: string,
    payload: { slip_sentinel_enabled?: boolean }
  ) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/preferences`, {
      method: 'PATCH',
      timeoutMs: 8000,
      body: JSON.stringify(payload),
    }),
  dismissDeskSlipAlert: (sessionId: string) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/dismiss-slip`, {
      method: 'POST',
      timeoutMs: 8000,
    }),
  scanDeskSheet: (
    sessionId: string,
    payload: {
      image_b64?: string
      use_sheet_frame?: boolean
      use_preview?: boolean
      import_to_plan?: boolean
      subject?: DeskSubject
    }
  ) =>
    request<DeskScanSheetResponse>(`/api/desk/sessions/${sessionId}/scan-sheet`, {
      method: 'POST',
      timeoutMs: 32000,
      body: JSON.stringify(payload),
    }),
  selectDeskSheetProblem: (
    sessionId: string,
    payload: {
      item_id?: string
      label?: string
      kind?: 'base' | 'hard' | 'redo'
      bbox?: [number, number, number, number]
      plan_item_id?: string
      preset?: 'standard' | 'challenge'
      early_min?: number
      late_min?: number
      subject?: DeskSubject
    }
  ) =>
    request<{ ok: boolean; problem_id: string; revision: number; state: DeskSessionState }>(
      `/api/desk/sessions/${sessionId}/select-sheet-problem`,
      {
        method: 'POST',
        timeoutMs: 14000,
        body: JSON.stringify(payload),
      }
    ),
  getDeskSession: (sessionId: string) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}`, {
      timeoutMs: 6500,
      retries: 1,
    }),
  pollDeskSession: (sessionId: string, etag?: string | null) =>
    requestConditional<DeskSessionState>(`/api/desk/sessions/${sessionId}`, {
      timeoutMs: 6500,
      retries: 1,
      etag,
    }),
  sendDeskCameraCommand: (
    sessionId: string,
    action: 'capture_clean' | 'capture_draft' | 'capture_preview' | 'capture_sheet',
    opts?: { cropRegion?: { x1: number; y1: number; x2: number; y2: number } }
  ) =>
    request<{ ok: boolean; command: DeskCameraCommand }>(
      `/api/desk/sessions/${sessionId}/camera-command`,
      {
        method: 'POST',
        timeoutMs: 8000,
        body: JSON.stringify({
          action,
          ...(opts?.cropRegion ? { crop_region: opts.cropRegion } : {}),
        }),
      }
    ),
  updateDeskCameraSettings: (
    sessionId: string,
    payload: Partial<DeskCameraSettings> & { trigger_preview?: boolean },
    cameraToken?: string
  ) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/camera-settings`, {
      method: 'POST',
      skipAuth: Boolean(cameraToken),
      timeoutMs: 8000,
      retries: 1,
      headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
      body: JSON.stringify(payload),
    }),
  refreshDeskPairCode: (sessionId: string) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/pair-code`, {
      method: 'POST',
      timeoutMs: 8000,
    }),
  endDeskSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/desk/sessions/${sessionId}/end`, {
      method: 'POST',
      timeoutMs: 8000,
      retries: 1,
    }),
  startDeskProblem: (
    sessionId: string,
    payload: {
      label?: string
      preset?: 'standard' | 'challenge'
      early_min?: number
      late_min?: number
      max_hints?: number
      plan_item_id?: string
      subject?: DeskSubject
    }
  ) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/problem`, {
      method: 'POST',
      timeoutMs: 10000,
      body: JSON.stringify(payload),
    }),
  startDeskProblemFromMistake: (
    sessionId: string,
    payload: {
      mistake_id?: number
      review_log_id?: number
      scaffold_mode?: 'fading_1' | 'solo_0'
    }
  ) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/start-from-mistake`, {
      method: 'POST',
      timeoutMs: 12000,
      body: JSON.stringify(payload),
    }),
  pauseDeskSession: (sessionId: string, paused: boolean) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/pause`, {
      method: 'POST',
      timeoutMs: 8000,
      retries: 1,
      body: JSON.stringify({ paused }),
    }),
  dismissDeskInvite: (sessionId: string) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/dismiss-invite`, {
      method: 'POST',
      timeoutMs: 8000,
      retries: 1,
    }),
  reportDeskMisread: (sessionId: string) =>
    request<DeskSessionState>(`/api/desk/sessions/${sessionId}/misread`, {
      method: 'POST',
      timeoutMs: 8000,
    }),
  requestDeskHint: (payload: {
    session_id: string
    problem_id?: string
    hint_level?: 1 | 2
    request_seq: number
    student_note?: string
    draft_image_b64?: string
    focus_region?: { x1: number; y1: number; x2: number; y2: number }
    enable_micro_check?: boolean
    skip_micro_check?: boolean
    force_hint?: boolean
    micro_check_choice?: string
  }) =>
    request<DeskHintResponse>('/api/desk/hint', {
      method: 'POST',
      timeoutMs: 45000,
      body: JSON.stringify(payload),
    }),
  verifyDeskSolution: (
    sessionId: string,
    payload?: {
      draft_image_b64?: string
      student_note?: string
    }
  ) =>
    request<DeskVerifyResponse>(`/api/desk/sessions/${sessionId}/verify-solution`, {
      method: 'POST',
      timeoutMs: 38000,
      body: JSON.stringify(payload || {}),
    }),
  postDeskCameraTelemetry: (
    sessionId: string,
    payload: {
      battery_pct?: number | null
      charging?: boolean
      thermal?: 'nominal' | 'fair' | 'serious' | 'critical'
      lan_preview_url?: string | null
    },
    cameraToken: string
  ) => {
    if (!cameraToken) {
      return Promise.reject(new ApiError(401, 'camera_token_missing'))
    }
    return request<{ ok: boolean }>(`/api/desk/sessions/${sessionId}/camera-telemetry`, {
      method: 'POST',
      skipAuth: true,
      timeoutMs: 6500,
      headers: { 'X-Desk-Camera-Token': cameraToken },
      body: JSON.stringify(payload),
    })
  },
  postDeskRtcSignal: (
    sessionId: string,
    payload: {
      role?: 'camera' | 'viewer'
      type: 'viewer_ready' | 'offer' | 'answer' | 'ice' | 'reset'
      epoch?: number
      sdp?: string
      candidate?: DeskRtcIceCandidate
      mode?: 'video' | 'datachannel'
    },
    cameraToken?: string
  ) =>
    request<{ ok?: boolean; stale?: boolean; epoch: number; mode?: string }>(
      `/api/desk/sessions/${sessionId}/rtc/signal`,
      {
        method: 'POST',
        skipAuth: Boolean(cameraToken),
        timeoutMs: 6500,
        headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
        body: JSON.stringify(payload),
      }
    ),
  getDeskRtcSignal: (
    sessionId: string,
    role: 'camera' | 'viewer',
    sinceIce = 0,
    cameraToken?: string
  ) =>
    request<DeskRtcSignalState>(
      `/api/desk/sessions/${sessionId}/rtc/signal?role=${role}&since_ice=${sinceIce}`,
      {
        skipAuth: Boolean(cameraToken),
        timeoutMs: 6500,
        headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
      }
    ),
  translateDeskSession: (
    sessionId: string,
    opts?: {
      mode?: DeskTranslateMode
      source?: 'live' | 'preview' | 'clean'
      cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
      auto?: boolean
      text?: string
      imageB64?: string
    }
  ) =>
    request<DeskTranslateResponse>(`/api/desk/sessions/${sessionId}/translate`, {
      method: 'POST',
      timeoutMs: opts?.auto ? 26000 : 30000,
      body: JSON.stringify({
        mode: opts?.mode ?? 'auto',
        source: opts?.source ?? 'live',
        ...(opts?.cropRegion ? { crop_region: opts.cropRegion } : {}),
        ...(opts?.auto ? { auto: true } : {}),
        ...(opts?.text ? { text: opts.text } : {}),
        ...(opts?.imageB64 ? { image_b64: opts.imageB64 } : {}),
      }),
    }),
  askDeskTranslation: (
    sessionId: string,
    question: string,
    mode: DeskTranslateMode = 'auto',
    context?: DeskTranslationResult | null
  ) =>
    request<DeskTranslateAskResponse>(`/api/desk/sessions/${sessionId}/translate/ask`, {
      method: 'POST',
      timeoutMs: 24000,
      body: JSON.stringify({
        question,
        mode,
        ...(context ? { context } : {}),
      }),
    }),
  translateDeskStandalone: (opts: {
    mode?: DeskTranslateMode
    text?: string
    imageB64?: string
    cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
  }) =>
    request<DeskTranslateResponse>('/api/desk/translate', {
      method: 'POST',
      timeoutMs: 30000,
      body: JSON.stringify({
        mode: opts.mode ?? 'auto',
        ...(opts.text ? { text: opts.text } : {}),
        ...(opts.imageB64 ? { image_b64: opts.imageB64 } : {}),
        ...(opts.cropRegion ? { crop_region: opts.cropRegion } : {}),
      }),
    }),
  askDeskTranslationStandalone: (
    question: string,
    context: DeskTranslationResult,
    mode: DeskTranslateMode = 'auto'
  ) =>
    request<DeskTranslateAskResponse>('/api/desk/translate/ask', {
      method: 'POST',
      timeoutMs: 24000,
      body: JSON.stringify({ question, context, mode }),
    }),
  checkDeskWork: (
    sessionId: string,
    opts?: {
      source?: 'live' | 'preview' | 'clean' | 'draft'
      cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
      studentNote?: string
      auto?: boolean
      imageB64?: string
    }
  ) =>
    request<DeskCheckWorkResponse>(`/api/desk/sessions/${sessionId}/check-work`, {
      method: 'POST',
      timeoutMs: 30000,
      body: JSON.stringify({
        source: opts?.source ?? 'live',
        ...(opts?.auto ? { auto: true } : {}),
        ...(opts?.studentNote ? { student_note: opts.studentNote } : {}),
        ...(opts?.cropRegion ? { crop_region: opts.cropRegion } : {}),
        ...(opts?.imageB64 ? { image_b64: opts.imageB64 } : {}),
      }),
    }),
  saveDeskCheckMistake: (
    sessionId: string | null | undefined,
    payload: {
      subject: string
      question_ref: string
      question_summary: string
      detected_answer: string
      feedback: string
      hint?: string
      correct_explanation?: string
      include_image?: boolean
      image_b64?: string
    }
  ) =>
    request<{ ok: boolean; existed?: boolean; mistake_id: number; has_image: boolean }>(
      sessionId
        ? `/api/desk/sessions/${sessionId}/check-work/save-mistake`
        : '/api/desk/check-work/save-mistake',
      {
        method: 'POST',
        timeoutMs: 20000,
        body: JSON.stringify(payload),
      }
    ),
  listDeskVocab: (status: 'due' | 'active' | 'mastered' | 'all' = 'active', limit = 60, q?: string) => {
    const qPart = q && q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''
    return request<DeskVocabListResponse>(`/api/desk/vocab?status=${status}&limit=${limit}${qPart}`, {
      timeoutMs: 12000,
    })
  },
  saveDeskVocab: (payload: {
    word: string
    meaning: string
    phonetic?: string
    note?: string
    context_en?: string
    source_title?: string
    mode?: DeskTranslateMode
  }) =>
    request<{ ok: boolean; existed: boolean; item: DeskVocabItem }>('/api/desk/vocab', {
      method: 'POST',
      timeoutMs: 12000,
      body: JSON.stringify(payload),
    }),
  updateDeskVocab: (
    vocabId: number,
    update: boolean | { mastered?: boolean; review_result?: 'good' | 'again' | 'mastered' }
  ) =>
    request<{ ok: boolean; item: DeskVocabItem }>(`/api/desk/vocab/${vocabId}`, {
      method: 'PATCH',
      timeoutMs: 12000,
      body: JSON.stringify(typeof update === 'boolean' ? { mastered: update } : update),
    }),
  deleteDeskVocab: (vocabId: number) =>
    request<{ ok: boolean; id: number }>(`/api/desk/vocab/${vocabId}`, {
      method: 'DELETE',
      timeoutMs: 12000,
    }),
  routeDeskVoiceCommand: (payload: {
    transcript: string
    has_problem?: boolean
    has_context?: boolean
    require_wake_word?: boolean
  }) =>
    request<DeskVoiceRouteResponse>('/api/desk/voice-route', {
      method: 'POST',
      timeoutMs: 10000,
      body: JSON.stringify(payload),
    }),
  autoRotateDeskCamera: (sessionId: string, imageB64?: string | null) =>
    request<DeskAutoRotateResponse>(`/api/desk/sessions/${sessionId}/auto-rotate`, {
      method: 'POST',
      timeoutMs: 16000,
      body: JSON.stringify(imageB64 ? { image_b64: imageB64 } : {}),
    }),
  checkDeskWorkStandalone: (opts: {
    studentNote?: string
    imageB64?: string
    cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
  }) =>
    request<DeskCheckWorkResponse>('/api/desk/check-work', {
      method: 'POST',
      timeoutMs: 30000,
      body: JSON.stringify({
        ...(opts.studentNote ? { student_note: opts.studentNote } : {}),
        ...(opts.imageB64 ? { image_b64: opts.imageB64 } : {}),
        ...(opts.cropRegion ? { crop_region: opts.cropRegion } : {}),
      }),
    }),
  getDeskPrintableWorksheetMeta: (opts?: {
    days?: number
    subject?: string
    limit?: number
  }) =>
    request<DeskWorksheetMetaResponse>(
      `/api/desk/printable-worksheet/meta${toQs({
        days: opts?.days,
        subject: opts?.subject,
        limit: opts?.limit,
      })}`
    ),
  downloadDeskPrintableWorksheetBase64: (opts?: {
    days?: number
    subject?: string
    limit?: number
  }) =>
    request<DeskWorksheetPdfBase64Response>(
      `/api/desk/printable-worksheet.pdf${toQs({
        format: 'base64',
        days: opts?.days,
        subject: opts?.subject,
        limit: opts?.limit,
      })}`,
      { timeoutMs: 32000 }
    ),
  postDeskObservation: (
    sessionId: string,
    event:
      | 'hand_occluded'
      | 'paper_moved'
      | 'visible'
      | 'new_stroke'
      | 'repeated_erase'
      | 'idle_tick',
    cameraToken?: string
  ) =>
    request<{
      ok?: boolean
      outcome: { action: string; kind?: string; reason?: string }
      state?: DeskSessionState
    }>(`/api/desk/sessions/${sessionId}/observe${cameraToken ? '?slim=1' : ''}`, {
      method: 'POST',
      skipAuth: Boolean(cameraToken),
      timeoutMs: 7000,
      retries: 1,
      headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
      body: JSON.stringify({ event }),
    }),
  finishDeskProblem: (
    sessionId: string,
    payload: {
      parked: boolean
      park_note?: string
      save_to_mistakes?: boolean
      stuck_reason?: DeskStuckReason | ''
    }
  ) =>
    request<DeskFinishResponse>(`/api/desk/sessions/${sessionId}/finish-problem`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listDeskLogs: (days = 14) => request<DeskLogItem[]>(`/api/desk/logs?days=${days}`),
  getDeskYesterdayReview: (limit = 2, days = 3) =>
    request<DeskYesterdayReviewResponse>(`/api/desk/yesterday-review?limit=${limit}&days=${days}`),
  getDeskEveningPlan: () => request<DeskEveningPlanResponse>('/api/desk/evening-plan'),
  saveDeskEveningPlan: (payload: {
    target_finish_time: string
    items: DeskEveningPlanItem[]
    sort_easy_first?: boolean
  }) =>
    request<DeskEveningPlanResponse>('/api/desk/evening-plan', {
      method: 'PUT',
      timeoutMs: 10000,
      body: JSON.stringify(payload),
    }),
  parseDeskEveningPlanPhoto: (imageB64: string) =>
    request<{ items: DeskEveningPlanItem[] }>('/api/desk/evening-plan/parse-photo', {
      method: 'POST',
      timeoutMs: 28000,
      body: JSON.stringify({ image_b64: imageB64 }),
    }),
  cropDeskCleanFrame: (
    sessionId: string,
    cropRegion: { x1: number; y1: number; x2: number; y2: number }
  ) =>
    request<{ ok: boolean; problem_id: string; revision: number; blueprint_status: string }>(
      `/api/desk/sessions/${sessionId}/clean-frame/crop`,
      {
        method: 'POST',
        body: JSON.stringify({ crop_region: cropRegion }),
      }
    ),
  rotateDeskCleanFrame: (sessionId: string, degrees: 90 | 180 | 270 = 90) =>
    request<{
      ok: boolean
      problem_id: string
      revision: number
      clean_revision: number
      blueprint_status: string
      state: DeskSessionState
    }>(`/api/desk/sessions/${sessionId}/clean-frame/rotate`, {
      method: 'POST',
      timeoutMs: 12000,
      body: JSON.stringify({ degrees }),
    }),
  retryDeskPresolve: (sessionId: string) =>
    request<{ ok: boolean; state: DeskSessionState }>(
      `/api/desk/sessions/${sessionId}/retry-presolve`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  getDeskStats: (days = 14) => request<DeskExperimentStats>(`/api/desk/stats?days=${days}`),
  generateDeskWeekendDrill: (payload?: {
    days?: number
    focus_reason?: DeskStuckReason | ''
    count?: number
    subject?: DeskSubject | 'all'
  }) =>
    request<DeskWeekendDrillResponse>('/api/desk/weekend-drill', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  getDeskParentWeeklySummary: () =>
    request<DeskParentWeeklySummary>('/api/desk/parent-weekly-summary'),
  listDeskTrustedCameras: () => request<DeskTrustedCameraItem[]>('/api/desk/trusted-cameras'),
  revokeDeskTrustedCamera: (deviceId: number) =>
    request<{ ok: boolean; id: number }>(`/api/desk/trusted-cameras/${deviceId}`, {
      method: 'DELETE',
    }),
  updateDeskTransfer: (
    logId: number,
    transfer_status: 'pending' | 'step1_ok' | 'full_ok' | 'skipped'
  ) =>
    request<{ ok: boolean; id: number; transfer_status: string }>(
      `/api/desk/logs/${logId}/transfer`,
      {
        method: 'PATCH',
        body: JSON.stringify({ transfer_status }),
      }
    ),
  pairDeskCamera: (
    code: string,
    client = 'ios-app',
    opts?: { rememberDevice?: boolean; deviceName?: string }
  ) =>
    request<DeskPairResponse>('/api/desk/pair', {
      method: 'POST',
      skipAuth: true,
      body: JSON.stringify({
        code,
        client,
        remember_device: Boolean(opts?.rememberDevice),
        device_name: opts?.deviceName || '灯杆观察眼',
      }),
    }),
  bindDeskTrustedCamera: (
    sessionId: string,
    cameraToken: string,
    deviceName = '灯杆观察眼',
    client = 'ios-app'
  ) =>
    request<{ ok: boolean; trusted_device: DeskTrustedDeviceCredentials }>(
      `/api/desk/sessions/${sessionId}/camera/bind`,
      {
        method: 'POST',
        skipAuth: true,
        headers: { 'X-Desk-Camera-Token': cameraToken },
        body: JSON.stringify({ device_name: deviceName, client }),
      }
    ),
  autoConnectDeskCamera: (deviceToken: string, client = 'ios-app') =>
    request<DeskAutoConnectResponse>('/api/desk/camera/auto-connect', {
      method: 'POST',
      skipAuth: true,
      timeoutMs: 7000,
      retries: 1,
      headers: { 'X-Desk-Device-Token': deviceToken },
      body: JSON.stringify({ client }),
    }),
  getDeskCameraStatus: (sessionId: string, cameraToken: string, ackCmdId?: string) =>
    request<{
      session_id: string
      paused: boolean
      ended: boolean
      experiment_mode: 'A_timer' | 'B_vision'
      problem: DeskProblemState | null
      camera_settings?: DeskCameraSettings
      pending_command?: DeskCameraCommand | null
      rtc_viewer_wanted?: boolean
    }>(
      `/api/desk/sessions/${sessionId}/camera-status${ackCmdId ? `?ack_cmd_id=${encodeURIComponent(ackCmdId)}` : ''}`,
      {
        skipAuth: true,
        timeoutMs: 6500,
        retries: 1,
        headers: { 'X-Desk-Camera-Token': cameraToken },
      }
    ),
  pollDeskCameraStatus: (
    sessionId: string,
    cameraToken: string,
    etag?: string | null
  ) =>
    requestConditional<{
      session_id: string
      paused: boolean
      ended: boolean
      experiment_mode: 'A_timer' | 'B_vision'
      problem: DeskProblemState | null
      camera_settings?: DeskCameraSettings
      pending_command?: DeskCameraCommand | null
      rtc_viewer_wanted?: boolean
    }>(`/api/desk/sessions/${sessionId}/camera-status`, {
      skipAuth: true,
      timeoutMs: 6500,
      retries: 1,
      etag,
      headers: { 'X-Desk-Camera-Token': cameraToken },
    }),
  uploadDeskCleanFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; problem_id: string; revision: number; blueprint_status: string }>(
      `/api/desk/sessions/${sessionId}/clean-frame`,
      {
        method: 'POST',
        skipAuth: Boolean(cameraToken),
        timeoutMs: 25000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64 }),
      }
    ),
  uploadDeskCleanFrameFile: (
    sessionId: string,
    fileUri: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    requestForm<{
      ok: boolean
      problem_id: string
      revision: number
      blueprint_status: string
    }>(
      `/api/desk/sessions/${sessionId}/clean-frame`,
      () => {
        const fd = new FormData()
        fd.append('file', { uri: fileUri, name: 'clean.jpg', type: 'image/jpeg' } as any)
        return fd
      },
      {
        skipAuth: Boolean(cameraToken),
        timeoutMs: 25000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
      }
    ),
  uploadDeskDraftFrame: (
    sessionId: string,
    imageB64: string,
    hasNewStroke = true,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; revision: number }>(
      `/api/desk/sessions/${sessionId}/draft-frame`,
      {
        method: 'POST',
        skipAuth: Boolean(cameraToken),
        timeoutMs: 25000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64, has_new_stroke: hasNewStroke }),
      }
    ),
  uploadDeskDraftFrameFile: (
    sessionId: string,
    fileUri: string,
    hasNewStroke = true,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    requestForm<{ ok: boolean; revision: number }>(
      `/api/desk/sessions/${sessionId}/draft-frame`,
      () => {
        const fd = new FormData()
        fd.append('file', { uri: fileUri, name: 'draft.jpg', type: 'image/jpeg' } as any)
        fd.append('has_new_stroke', hasNewStroke ? '1' : '0')
        return fd
      },
      {
        skipAuth: Boolean(cameraToken),
        timeoutMs: 25000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
      }
    ),
  uploadDeskPreviewFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; preview_revision: number }>(
      `/api/desk/sessions/${sessionId}/preview-frame`,
      {
        method: 'POST',
        skipAuth: Boolean(cameraToken),
        timeoutMs: 18000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64 }),
      }
    ),
  uploadDeskPreviewFrameFile: (
    sessionId: string,
    fileUri: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    requestForm<{ ok: boolean; preview_revision: number }>(
      `/api/desk/sessions/${sessionId}/preview-frame`,
      () => {
        const fd = new FormData()
        fd.append('file', { uri: fileUri, name: 'preview.jpg', type: 'image/jpeg' } as any)
        return fd
      },
      {
        skipAuth: Boolean(cameraToken),
        timeoutMs: 18000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
      }
    ),
  uploadDeskSheetFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; sheet_revision: number }>(
      `/api/desk/sessions/${sessionId}/sheet-frame`,
      {
        method: 'POST',
        skipAuth: Boolean(cameraToken),
        timeoutMs: 28000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64 }),
      }
    ),
  getDeskLiveFrameMeta: (sessionId: string) =>
    request<DeskLiveFrameMeta>(`/api/desk/sessions/${sessionId}/live-frame?meta=1`, {
      timeoutMs: 4500,
    }),
  uploadDeskLiveFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; live_revision: number }>(
      `/api/desk/sessions/${sessionId}/live-frame`,
      {
        method: 'POST',
        skipAuth: Boolean(cameraToken),
        timeoutMs: 8000,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64 }),
      }
    ),
  uploadDeskLiveFrameFile: (
    sessionId: string,
    fileUri: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    requestForm<{ ok: boolean; live_revision: number }>(
      `/api/desk/sessions/${sessionId}/live-frame`,
      () => {
        const fd = new FormData()
        fd.append('file', { uri: fileUri, name: 'live.jpg', type: 'image/jpeg' } as any)
        return fd
      },
      {
        skipAuth: Boolean(cameraToken),
        timeoutMs: 8000,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
      }
    ),
  uploadDeskSheetFrameFile: (
    sessionId: string,
    fileUri: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    requestForm<{ ok: boolean; sheet_revision: number }>(
      `/api/desk/sessions/${sessionId}/sheet-frame`,
      () => {
        const fd = new FormData()
        fd.append('file', { uri: fileUri, name: 'sheet.jpg', type: 'image/jpeg' } as any)
        return fd
      },
      {
        skipAuth: Boolean(cameraToken),
        timeoutMs: 28000,
        retries: 2,
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
      }
    ),

  // ---------- 统一学习 Agent 与产品开发反馈 ----------
  agentBootstrap: () => request<AgentBootstrap>('/api/agent/bootstrap'),
  listAgentConversations: (limit = 25) =>
    request<{ items: AgentConversation[] }>(`/api/agent/conversations${toQs({ limit })}`),
  listAgentMessages: (conversationId: number) =>
    request<{ conversation: AgentConversation; messages: AgentMessage[] }>(
      `/api/agent/conversations/${conversationId}/messages`
    ),
  deleteAgentConversation: (conversationId: number) =>
    request<{ ok: boolean }>(`/api/agent/conversations/${conversationId}`, {
      method: 'DELETE',
    }),
  streamAgentChat: async (
    payload: {
      conversation_id?: number
      client_turn_id?: string
      message: string
      surface?: 'mobile' | 'web'
      current_route?: string
    },
    onEvent: (ev: AgentStreamEvent) => void,
    opts?: { abortRef?: { abort?: () => void } }
  ): Promise<void> => {
    const token = await loadToken()
    const startedAt = Date.now()
    return new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      let cursor = 0
      let pending = ''
      let settled = false

      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        if (opts?.abortRef) opts.abortRef.abort = undefined
        if (err) reject(err)
        else resolve()
      }

      const dispatchBlock = (block: string) => {
        let evName = 'message'
        const dataLines: string[] = []
        for (const rawLine of block.split(/\r?\n/)) {
          const line = rawLine.trimEnd()
          if (!line || line.startsWith(':')) continue
          if (line.startsWith('event:')) {
            evName = line.slice(6).trim() || 'message'
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
        if (!dataLines.length) return
        const joined = dataLines.join('\n')
        try {
          onEvent({ event: evName, data: JSON.parse(joined) })
        } catch {
          onEvent({ event: evName, data: { text: joined } })
        }
      }

      const drain = (flushAll: boolean) => {
        const full = xhr.responseText || ''
        if (full.length > cursor) {
          pending += full.slice(cursor)
          cursor = full.length
        }
        const blocks = pending.split(/\r?\n\r?\n/)
        pending = blocks.pop() ?? ''
        for (const b of blocks) {
          if (b.trim()) dispatchBlock(b)
        }
        if (flushAll && pending.trim()) {
          dispatchBlock(pending)
          pending = ''
        }
      }

      xhr.open('POST', `${API_BASE_URL}/api/agent/chat/stream`, true)
      xhr.setRequestHeader('Content-Type', 'application/json')
      xhr.setRequestHeader('Accept', 'text/event-stream')
      if (token) {
        xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      }
      xhr.timeout = 120000

      xhr.onprogress = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          drain(false)
        }
      }
      xhr.onload = () => {
        recordMobileNetworkBreadcrumb({
          method: 'POST',
          path: '/api/agent/chat/stream',
          status: xhr.status,
          duration_ms: Date.now() - startedAt,
        })
        if (xhr.status >= 200 && xhr.status < 300) {
          drain(true)
          finish()
        } else {
          maybeNotifyUnauthorized(xhr.status, '/api/agent/chat/stream')
          let msg = `HTTP ${xhr.status}`
          try {
            const j = JSON.parse(xhr.responseText || '{}')
            msg = j.error || j.message || msg
          } catch {
            /* ignore */
          }
          finish(new ApiError(xhr.status, msg))
        }
      }
      xhr.onerror = () => finish(new Error('网络波动，请稍后重试'))
      xhr.ontimeout = () => finish(new Error('请求超时，请稍后重试'))
      xhr.onabort = () => finish()

      if (opts?.abortRef) {
        opts.abortRef.abort = () => {
          try {
            xhr.abort()
          } catch {
            /* ignore */
          }
          finish()
        }
      }
      xhr.send(JSON.stringify(payload))
    })
  },
  confirmWriteIntent: (intentId: string) =>
    request<{ ok: boolean; intent_id: string; status: 'confirmed'; receipt: Record<string, any> }>(
      `/api/agent/write-intents/${encodeURIComponent(intentId)}/confirm`,
      { method: 'POST' }
    ),
  cancelWriteIntent: (intentId: string) =>
    request<{ ok: boolean; intent_id: string; status: 'cancelled' }>(
      `/api/agent/write-intents/${encodeURIComponent(intentId)}/cancel`,
      { method: 'POST' }
    ),
  submitDevFeedback: (payload: Record<string, any>) =>
    request<DevFeedbackItem>('/api/dev-feedback', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listMyDevFeedback: (limit = 20) =>
    request<{ items: DevFeedbackItem[] }>(`/api/dev-feedback/mine${toQs({ limit })}`),
  replyDevFeedback: (
    feedbackId: number,
    payload: { action: 'reply' | 'confirm_plan' | 'reopen'; text?: string }
  ) =>
    request<DevFeedbackItem>(`/api/dev-feedback/${feedbackId}/reply`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

// ---------- 统一学习 Agent 与产品反馈 types ----------
export type AgentBootstrap = {
  greeting: string
  today: string
  focus_summary: {
    unmastered_mistakes: number
    top_mistake_subject: string | null
    today_tasks_done: number
    today_tasks_total: number
    pending_assignments: number
    latest_exam_name: string | null
    latest_exam_total: number | null
    streak_days: number
    weekly_goal: string | null
    my_open_feedback_count: number
  }
  starter_chips: { label: string; prompt: string }[]
  capabilities: {
    is_parent: boolean
    is_admin: boolean
    is_review_demo: boolean
    allow_write_intents: boolean
    allow_antigravity_remote: boolean
  }
}

export type AgentConversation = {
  id: number
  title: string
  last_message_at: string
  created_at: string
  message_count?: number
}

export type CoCreationTurn = {
  role: 'user' | 'system'
  action?: string
  text: string
  quick_options?: string[]
  created_at?: string
}

export type DevFeedbackItem = {
  id: number
  category: 'bug' | 'ui' | 'ux' | 'idea'
  surface: 'mobile' | 'web'
  route: string
  description: string
  repro_steps: string
  expected_behavior: string
  actual_behavior: string
  target_mode: 'issue' | 'idea' | 'antigravity'
  draft_id?: string | null
  image_count: number
  feedback_status: 'pending' | 'acked'
  stage: 'queued' | 'discussing' | 'processing' | 'shipped' | 'archived'
  stage_label: string
  hub_status: string
  hub_request_id?: string | null
  release_ref?: string | null
  system_reply?: string | null
  pending_interaction?: {
    kind?: string
    prompt?: string
    quick_options?: string[]
  } | null
  cocreation_thread: CoCreationTurn[]
  user_resolution: 'none' | 'plan_confirmed' | 'reopened'
  sandbox_demo?: boolean
  created_at: string
  updated_at: string
}

export type DevFeedbackDraftCardData = {
  card_type: 'dev_feedback_draft'
  draft_id: string
  category: 'bug' | 'ui' | 'ux' | 'idea'
  surface: 'mobile' | 'web'
  route: string
  description: string
  repro_steps: string
  expected_behavior: string
  actual_behavior: string
  target_mode: 'issue' | 'idea' | 'antigravity'
  allow_antigravity_remote: boolean
  antigravity_remote?: {
    slash_command?: string
    model?: string
    workspace_mode?: 'worktree' | 'main' | 'sandbox'
    auto_dispatch?: boolean
  } | null
  allow_screenshot: boolean
  allow_diagnostics: boolean
  is_review_demo?: boolean
  status: string
}

export type StudyActionCardData = {
  card_type: 'study_action'
  action_id: string
  action: 'generate_practice' | 'start_feynman' | 'open_desk' | 'export_weekend_sheet' | 'navigate'
  title: string
  summary: string
  subject?: string | null
  knowledge_point?: string | null
  mistake_id?: number | null
  route: string
}

export type WriteIntentCardData = {
  card_type: 'write_intent'
  intent_id: string
  action_type: string
  summary: string
  payload: Record<string, any>
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired'
  expires_at?: string
  receipt?: Record<string, any>
}

export type DevFeedbackStatusListCardData = {
  card_type: 'dev_feedback_status_list'
  items: DevFeedbackItem[]
}

export type AgentCard =
  | DevFeedbackDraftCardData
  | StudyActionCardData
  | WriteIntentCardData
  | DevFeedbackStatusListCardData

export type AgentMessage = {
  id: number
  conversation_id: number
  client_turn_id?: string | null
  role: 'user' | 'assistant'
  content: string
  cards: AgentCard[]
  tool_trace: Record<string, any>[]
  created_at: string
}

export type AgentStreamEvent = {
  event: string
  data: Record<string, any>
}

export function authedImageSource(path: string, authToken: string | null) {
  const isRelative = path.startsWith('/')
  const uri = isRelative ? `${API_BASE_URL}${path}` : path
  const isSameOrigin =
    isRelative ||
    uri === API_BASE_URL ||
    uri.startsWith(`${API_BASE_URL}/`) ||
    uri.startsWith(`${API_BASE_URL}?`)
  return {
    uri,
    headers: authToken && isSameOrigin ? { Authorization: `Bearer ${authToken}` } : undefined,
  }
}

export function deskImageSource(
  sessionId: string,
  kind: 'clean-frame' | 'draft-frame' | 'preview-frame' | 'sheet-frame' | 'live-frame',
  rev: number,
  authToken: string | null,
  opts?: { thumb?: boolean }
) {
  const thumbQs = opts?.thumb ? '&thumb=1' : ''
  return {
    uri: `${API_BASE_URL}/api/desk/sessions/${sessionId}/${kind}?rev=${rev}${thumbQs}`,
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  }
}

// -------- Coach (P6) types --------
export type CoachHighlights = {
  strengths: string[]
  watchouts: string[]
  focus_for_next_week: string
}

export type CoachReview = {
  exists: boolean
  week_start: string
  status?: 'generating' | 'done' | 'failed'
  content_md?: string
  highlights?: CoachHighlights
  metrics?: any
  error_message?: string | null
  build_method?: string
  build_cost_usd?: number
  created_at?: string
}

export type CoachHistoryEntry = {
  week_start: string
  status: 'generating' | 'done' | 'failed'
  build_method?: string
  build_cost_usd?: number
  created_at: string
}

// -------- Guardian (P7) types --------
export type GuardianSeverity = 'low' | 'medium' | 'high'
export type GuardianCategory =
  | 'engagement_drop'
  | 'give_up_pattern'
  | 'pace_too_high'
  | 'reflection_drop'
  | 'goal_drift'

export type GuardianAlert = {
  id: number
  severity: GuardianSeverity
  category: GuardianCategory
  title: string
  message: string | null
  evidence: any
  audience: 'student' | 'parent'
  expires_at: string | null
  created_at: string
}

// -------- Reflector types --------
export type ReflectorQuestion = {
  question: string
  trigger: string
  source_table: string
  source_id: number
  llm: 'llm' | 'fallback'
}

// -------- Feynman types --------
export type FeynmanAssessment = {
  understood: 'understood' | 'mechanical' | 'confused'
  weak_points: string[]
  confidence: number
  topic: string
}

export type FeynmanSessionSummary = {
  id: number
  source_table: string | null
  source_id: number | null
  topic_seed: string | null
  status: 'in_progress' | 'finished' | 'abandoned'
  turn_count: number
  assessment: FeynmanAssessment | null
  created_at: string
  finished_at: string | null
  manual_subject?: string | null
  manual_knowledge_point?: string | null
}

export type FeynmanTurn = { role: 'ai' | 'student'; content: string; ts: string }

export type FeynmanSourceContext = {
  subject: string
  question: string
  knowledge_point?: string
  image_url?: string | null
}

export type FeynmanSessionFull = FeynmanSessionSummary & {
  conversation: FeynmanTurn[]
  source_context?: FeynmanSourceContext | null
}

export type RecentFeynmanKp = {
  subject: string
  knowledge_point: string
  session_count: number
  last_spoken_at: string
  last_understood: boolean
}

// -------- Me Profile types --------
export type KnowledgePoint = {
  mastery: number
  confidence?: number
  last_practiced_at?: string | null
  practice_count?: number
  correct_count?: number
  wrong_count?: number
}

export type ErrorPattern = {
  id: string | number
  subject: string
  description: string
  evidence_mistake_ids?: number[]
  occurrences?: number
  confidence?: number
  trend?: 'new' | 'rising' | 'weakening' | 'stable' | string
}

export type CognitiveStyle = {
  best_time_window?: string
  hint_usage_pattern?: 'tries_first' | 'looks_first' | 'rarely_used' | string
  ideal_session_length_min?: number
}

export type Engagement = {
  score_7d?: number
  checkin_rate_7d?: number
  avg_session_minutes_7d?: number
  active_days_7d?: number
  trend?: 'rising' | 'falling' | 'stable' | string
}

export type AgentStrategies = {
  tutor: Record<
    string,
    { accept_rate: number; dismiss_rate: number; sample_size: number }
  >
  curator: Record<
    string,
    { completion_rate: number; dismiss_rate: number; sample_size: number }
  >
  feynman: { completion_rate?: number; sample_size?: number }
  guardian: { ack_rate?: number; sample_size?: number }
  preferred_action_hours: number[]
  learned_at: string
}

export type MyProfile = {
  schema_version?: number
  knowledge?: Record<string, Record<string, KnowledgePoint>>
  error_patterns?: ErrorPattern[]
  cognitive_style?: CognitiveStyle
  engagement?: Engagement
  self_narrative?: string
  computed_at?: string
  agent_strategies?: AgentStrategies
  [k: string]: any
}

export type MyProfileResponse = {
  exists: boolean
  version?: number
  source_summary?: string
  profile?: MyProfile
  computed_at?: string
}

export type MyProfileHistoryEntry = {
  version: number
  source_summary?: string
  build_method?: string
  is_monthly_snapshot?: boolean
  created_at: string
}

export type MyProfileCorrection = {
  id: number
  field_path: string
  action: 'dismiss' | 'lock_value' | 'reset' | string
  reason?: string | null
  value?: any
  created_at: string
}

export type ProfileSettings = {
  signals_enabled: boolean
  profile_enabled: boolean
  journal_volume_in_profile: boolean
  agent_enabled?: boolean
  snoozed_until?: string | null
}

export type AgentSuggestion = {
  id: number
  suggestion_id: string
  kind:
    | 'pattern_drill'
    | 'knowledge_refresh'
    | 'goal_followup'
    | 'subject_review'
    | string
  wording: string
  rationale: string
  evidence_refs: any
  accept_action: any
  profile_version: number
  created_at: string
}

export type CuratedItem = {
  id: number
  kind:
    | 'review_mistake'
    | 'pattern_drill'
    | 'goal_aligned'
    | 'challenge'
    | 'rest_recommended'
  source_table: string | null
  source_id: number | null
  subject?: string | null
  title: string
  description: string | null
  rationale: string | null
  estimated_minutes: number | null
  priority: number
  status: 'pending' | 'completed' | 'dismissed' | 'expired'
  completed_at: string | null
  created_at: string
}

export type AgentAction = {
  id: number
  suggestion_id?: number | string
  kind?: string
  wording?: string
  response?: string
  created_at: string
  [k: string]: any
}

// -------- Desk Copilot (下一笔 v2.0) types --------
export type DeskSubject = '数学' | '科学'

export type DeskCameraTelemetry = {
  battery_pct: number | null
  charging: boolean
  thermal: 'nominal' | 'fair' | 'serious' | 'critical'
  lan_preview_url?: string | null
  updated_at?: number
}

export type DeskVerificationResult = {
  verdict: 'correct' | 'minor_slip' | 'needs_rethink' | 'incomplete' | 'unclear'
  feedback: string
  first_issue_line: string
  draft_region?: DeskRegion | null
  ts: number
}

export type DeskVerifyResponse = DeskVerificationResult

export type DeskWorksheetMetaResponse = {
  count: number
  pages: number
  subject: string
  days: number
  items: Array<{
    id: number
    subject: string
    knowledge_point: string
    has_image: boolean
    prereq_label?: string
  }>
  top_prereq_gaps?: DeskPrereqGap[]
}

export type DeskWorksheetPdfBase64Response = {
  ok: boolean
  filename: string
  title?: string
  count: number
  pages?: number
  pdf_base64: string
}

export type DeskConfig = {
  vision_configured: boolean
  vision_model: string
  solver_configured: boolean
  solver_model: string
  hint_model: string
  solver_protocol: string
  solver_fallback_configured?: boolean
  solver_fallback_model?: string
}

export type DeskYesterdayReviewItem = {
  id: number
  study_date: string
  subject?: DeskSubject
  problem_label: string
  topic_tag: string | null
  duration_sec: number
  hints_count: number
  parked: number
  park_note: string | null
  stuck_reason?: string | null
  stuck_reason_label?: string
  transfer_prompt: string
  transfer_status: 'pending' | 'step1_ok' | 'full_ok' | 'skipped'
  saved_mistake_id?: number | null
  clean_image_url?: string | null
  knowledge_node_id?: string | null
  prereq_nodes?: DeskPrereqNode[]
}

export type DeskPrereqNode = {
  id: string
  name: string
  grade: string
  category: string
  remediation_tip: string
}

export type DeskPrereqGap = {
  node_id: string
  name: string
  grade: string
  category: string
  impact_score: number
  affected_topics: string[]
  remediation_tip: string
}

export type DeskFireOutcome = {
  node_id: string
  node_name: string
  grade?: string
  prereqs?: DeskPrereqNode[]
  credited_prereqs: Array<{
    id: string
    name: string
    grade: string
    credit: number
    interval_days: number
  }>
  compressed_review_count: number
}

export type DeskErrorbookSuggestion = {
  mistake_id: number
  subject: DeskSubject | string
  title: string
  reason?: string
  clean_image_url?: string | null
}

export type DeskYesterdayReviewResponse = {
  items: DeskYesterdayReviewItem[]
  total_pending: number
  fire_compressed_count?: number
  top_prereq_gaps?: DeskPrereqGap[]
  errorbook_suggestions?: DeskErrorbookSuggestion[]
}

export type DeskMicroCheck = {
  prompt: string
  options: [string, string] | string[]
}

export type DeskMicroBoardElement =
  | { type: 'line'; x1: number; y1: number; x2: number; y2: number; dashed?: boolean; tone?: 'base' | 'focus' | 'highlight' }
  | { type: 'circle'; cx: number; cy: number; r: number; dashed?: boolean; tone?: 'base' | 'focus' | 'highlight' }
  | { type: 'polygon'; points: string; dashed?: boolean; tone?: 'base' | 'focus' | 'highlight' }
  | { type: 'curve'; d: string; dashed?: boolean; tone?: 'base' | 'focus' | 'highlight' }
  | { type: 'point'; cx: number; cy: number; label?: string; dashed?: boolean; tone?: 'base' | 'focus' | 'highlight' }

export type DeskMicroBoardStep = {
  caption: string
  elements: DeskMicroBoardElement[]
}

export type DeskMicroBoard = {
  title: string
  viewBox: string
  steps: DeskMicroBoardStep[]
}

export type DeskSlipAlert = {
  id: string
  line_ref: string
  message: string
  focus_bbox?: [number, number, number, number] | null
  revision: number
  created_at: number
}

export type DeskSheetItem = {
  id: string
  label: string
  title: string
  kind: 'base' | 'hard' | 'redo'
  est_min: number
  subject?: DeskSubject
  topic_tag?: string
  sheet_bbox?: [number, number, number, number] | null
  status?: 'pending' | 'done' | 'parked'
}

export type DeskScanSheetResponse = {
  ok: boolean
  sheet_items: DeskSheetItem[]
  plan?: DeskEveningPlan | null
  pacing?: DeskEveningPacing | null
  state: DeskSessionState
}

export type DeskRegion = {
  label: string
  bbox: [number, number, number, number]
}

export type DeskProblemExtract = {
  subject?: DeskSubject
  topic_tag: string
  difficulty_tier: string
  problem_text: string
  given_conditions: string[]
  target_question: string
  condition_regions: DeskRegion[]
  legible: boolean
}

export type DeskHintItem = {
  level: number
  question: string
  reason_tag: string
  region: DeskRegion | null
  draft_region?: DeskRegion | null
  micro_board?: DeskMicroBoard | null
  show_clean_diagram: boolean
  source: string
  ts: number
}

export type DeskPendingInvite = {
  kind: 'hint_invite' | 'time_check' | 'copy_slip'
  message: string
  created_at: number
}

export type DeskProblemState = {
  problem_id: string
  label: string
  subject?: DeskSubject
  preset: 'standard' | 'challenge'
  early_min: number
  late_min: number
  effective_late_min: number
  elapsed_sec: number
  has_clean_frame: boolean
  clean_revision?: number
  draft_frame_count: number
  draft_revision: number
  draft_analysis_warm?: boolean
  draft_legible?: boolean
  blueprint_status: 'idle' | 'extracting' | 'solving' | 'ready' | 'failed'
  problem_extract: DeskProblemExtract | null
  hints_given: DeskHintItem[]
  hints_used: number
  max_hints: number
  source_mistake_id?: number | null
  source_log_id?: number | null
  plan_item_id?: string | null
  redo_mode?: '' | 'fading_1' | 'solo_0'
  misread_count: number
  pending_invite: DeskPendingInvite | null
  slip_alert?: DeskSlipAlert | null
  last_verification?: DeskVerificationResult | null
  late_reminded: boolean
}

export type DeskCameraCommand = {
  id: string
  action: 'capture_clean' | 'capture_draft' | 'capture_preview' | 'capture_sheet'
  ts: number
}

export type DeskCameraExposure = 'anti_glare' | 'standard' | 'bright'

export type DeskCameraSettings = {
  zoom: 1 | 1.5 | 2
  rotation: 0 | 90 | 180 | 270
  dim_screen: boolean
  exposure?: DeskCameraExposure
  live_view?: boolean
}

export type DeskLiveFrameMeta = {
  has_live_frame: boolean
  live_revision: number
  live_view: boolean
  camera_connected: boolean
  paused: boolean
  ended: boolean
  rotation?: 0 | 90 | 180 | 270
}

export type DeskSessionState = {
  session_id: string
  experiment_mode: 'A_timer' | 'B_vision'
  default_subject?: DeskSubject
  sleep_guard_enabled: boolean
  sleep_guard_hour: number
  sleep_guard_active: boolean
  slip_sentinel_enabled?: boolean
  pair_code: string | null
  pair_code_expires_in: number
  camera_connected: boolean
  camera_client: string
  camera_last_seen_age_sec?: number | null
  camera_settings?: DeskCameraSettings
  camera_telemetry?: DeskCameraTelemetry | null
  has_preview_frame?: boolean
  preview_revision?: number
  has_live_frame?: boolean
  live_revision?: number
  has_sheet_frame?: boolean
  sheet_revision?: number
  sheet_items?: DeskSheetItem[]
  pending_camera_cmd?: DeskCameraCommand | null
  paused: boolean
  occluded: boolean
  ended: boolean
  problem: DeskProblemState | null
}

export type DeskHintResponse = {
  action: 'ask_question' | 'clarify_reading' | 'hold' | 'stale_discarded' | 'limit_reached' | 'micro_check'
  question?: string
  micro_check?: DeskMicroCheck | null
  region?: DeskRegion | null
  draft_region?: DeskRegion | null
  micro_board?: DeskMicroBoard | null
  show_clean_diagram?: boolean
  hint_level?: number
  hints_used?: number
  max_hints?: number
  revision?: number
  source?: string
  reason_tag?: string
  vision_cache_hit?: boolean
  latency_ms?: number
}

export type DeskStatsBucket = {
  count: number
  avg_duration_sec: number
  max_duration_sec: number
  avg_hints: number
  misread_total: number
  parked_count: number
  transfer_checked: number
  transfer_pass_rate: number | null
}

export type DeskStuckReason =
  | 'read_miss'
  | 'aux_line'
  | 'algebra_slip'
  | 'case_split'
  | 'concept_gap'

export type DeskExperimentStats = {
  days: number
  overall: DeskStatsBucket
  A_timer: DeskStatsBucket
  B_vision: DeskStatsBucket
  stuck_breakdown?: { reason: DeskStuckReason | string; label: string; count: number }[]
  top_prereq_gaps?: DeskPrereqGap[]
  weekend_focus?: {
    top_reason: string
    top_label: string
    recent_topics: string[]
  }
}

export type DeskTrustedDeviceCredentials = {
  device_id: number
  device_token: string
  device_name: string
  client_type: string
}

export type DeskTrustedCameraItem = {
  id: number
  device_name: string
  client_type: string
  created_at: string
  last_seen_at: string | null
}

export type DeskPairResponse = {
  session_id: string
  camera_token: string
  experiment_mode: 'A_timer' | 'B_vision'
  problem: DeskProblemState | null
  camera_settings?: DeskCameraSettings
  trusted_device?: DeskTrustedDeviceCredentials
}

export type DeskAutoConnectResponse =
  | { waiting: true; device_name: string }
  | {
      waiting: false
      device_name: string
      session_id: string
      camera_token: string
      experiment_mode: 'A_timer' | 'B_vision'
      problem: DeskProblemState | null
      camera_settings?: DeskCameraSettings
    }

export type DeskWeekendDrillItem = {
  title: string
  subject?: DeskSubject
  topic_tag: string
  stuck_reason_label: string
  problem_text: string
  first_step_goal: string
  self_check_clue: string
}

export type DeskRealPhotoDrillCard = {
  mistake_id: number
  log_id: number | null
  subject?: DeskSubject
  title: string
  topic_tag: string
  stuck_reason_label: string
  question_text: string
  image_url: string
  first_step_goal: string
  self_check_clue: string
}

export type DeskWeekendDrillResponse = {
  subject?: string
  focus_reason: string
  focus_label: string
  source_count: number
  top_prereq_gaps?: DeskPrereqGap[]
  real_photo_cards?: DeskRealPhotoDrillCard[]
  drills: DeskWeekendDrillItem[]
}

export type DeskParentNightItem = {
  study_date: string
  problems_count: number
  finish_time: string | null
  longest_min: number
  smart_stop_count: number
  sleep_guard_hit: boolean
}

export type DeskParentWeeklySummary = {
  period_days: number
  active_days: number
  total_problems: number
  avg_finish_time: string | null
  finish_delta_min: number | null
  transfer_pass_rate: number | null
  smart_stop_count: number
  recent_nights?: DeskParentNightItem[]
  top_prereq_gaps?: Array<Omit<DeskPrereqGap, 'impact_score'> & { impact_score?: number }>
  sentences: string[]
  privacy_note: string
}

export type DeskEveningPlanItem = {
  id: string
  title: string
  kind: 'base' | 'hard' | 'redo'
  subject?: DeskSubject
  est_min: number
  status: 'pending' | 'done' | 'parked'
  actual_sec?: number | null
  source_mistake_id?: number | null
  sheet_bbox?: [number, number, number, number] | null
  topic_tag?: string
}

export type DeskEveningPlan = {
  study_date: string
  target_finish_time: string
  items: DeskEveningPlanItem[]
}

export type DeskEveningPacing = {
  total_count: number
  done_count: number
  parked_count: number
  remaining_count: number
  remaining_est_min: number
  remaining_hard_count: number
  remaining_base_count: number
  target_finish_time: string
  projected_finish_time: string
  buffer_min: number
  recommended_hard_budget_min: number
  needs_easy_first_sort: boolean
  tone: 'empty' | 'done' | 'ahead' | 'on_track' | 'tight'
  message: string
}

export type DeskEveningPlanResponse = {
  study_date: string
  plan: DeskEveningPlan | null
  pacing: DeskEveningPacing
}

export type DeskFinishResponse = {
  ok: boolean
  log_id: number
  saved_mistake_id: number | null
  auto_transfer_status?: string | null
  auto_mastered_mistake_id?: number | null
  evening_plan?: DeskEveningPlan | null
  evening_pacing?: DeskEveningPacing | null
  knowledge_node?: {
    id: string
    name: string
    grade: string
    category: string
    prereqs: DeskPrereqNode[]
  } | null
  fire_outcome?: DeskFireOutcome | null
  clean_image_url?: string | null
  summary: {
    problem_label: string
    subject?: DeskSubject
    topic_tag: string
    duration_sec: number
    hints_count: number
    misread_count: number
    parked: boolean
    park_note: string
    stuck_reason?: string
    stuck_reason_label?: string
    transfer_prompt: string
  }
}

export type DeskLogItem = {
  id: number
  study_date: string
  experiment_mode: 'A_timer' | 'B_vision'
  subject?: DeskSubject
  problem_label: string
  topic_tag: string | null
  duration_sec: number
  hints_count: number
  misread_count: number
  parked: number
  park_note: string | null
  stuck_reason?: string | null
  stuck_reason_label?: string | null
  transfer_prompt: string | null
  transfer_status: 'pending' | 'step1_ok' | 'full_ok' | 'skipped'
  saved_mistake_id: number | null
  clean_image_url?: string | null
  created_at: string
}

export type DeskRtcIceCandidate = {
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
}

export type DeskRtcSignalState = {
  epoch: number
  offer: string | null
  answer: string | null
  mode: '' | 'video' | 'datachannel'
  viewer_wanted: boolean
  camera_ready: boolean
  remote_ice: DeskRtcIceCandidate[]
  next_ice_idx: number
  live_view: boolean
  paused: boolean
  ended: boolean
}

export type DeskTranslateMode = 'auto' | 'paper' | 'exam'

export type DeskTranslationParagraph = {
  en: string
  zh: string
}

export type DeskTranslationGlossaryItem = {
  word: string
  phonetic?: string
  meaning: string
  note?: string
}

export type DeskTranslationResult = {
  legible: boolean
  detected_kind: 'paper' | 'exam' | 'book' | 'general'
  title: string
  summary: string
  paragraphs: DeskTranslationParagraph[]
  glossary: DeskTranslationGlossaryItem[]
  key_sentence: {
    en: string
    structure: string
    zh: string
  } | null
  exam_tip: string
}

export type DeskTranslateResponse = {
  status: 'ok' | 'moving' | 'unchanged'
  skipped?: boolean
  mode?: DeskTranslateMode
  cropped?: boolean
  latency_ms?: number
  translation?: DeskTranslationResult
}

export type DeskTranslateAskResponse = {
  ok: boolean
  answer: string
  highlight_quote?: string
  latency_ms?: number
}

export type DeskCheckWorkItem = {
  question_ref: string
  question_summary: string
  detected_answer: string
  verdict: 'correct' | 'incorrect' | 'partial' | 'unanswered'
  feedback: string
  hint: string
  correct_explanation: string
}

export type DeskCheckWorkResult = {
  legible: boolean
  subject: string
  overall_summary: string
  items: DeskCheckWorkItem[]
}

export type DeskCheckWorkResponse = {
  ok: boolean
  status?: 'ok' | 'writing' | 'unchanged'
  cropped?: boolean
  latency_ms?: number
  check?: DeskCheckWorkResult
}

export type DeskVocabItem = {
  id: number
  word: string
  phonetic: string
  meaning: string
  note: string
  context_en: string
  source_title: string
  mode: string
  seen_count: number
  mastered: boolean
  interval_days?: number
  next_review_date?: string
  review_count?: number
  is_due?: boolean
  created_at: string
  updated_at: string
}

export type DeskVocabListResponse = {
  due_count?: number
  active_count: number
  mastered_count: number
  items: DeskVocabItem[]
}

export type DeskVoiceRouteResponse = {
  ok: boolean
  matched: boolean
  intent:
    | 'check_work'
    | 'translate'
    | 'ask_followup'
    | 'verify'
    | 'hint'
    | 'misread'
    | 'capture_clean'
    | 'park'
    | 'finish'
    | 'pause'
    | 'none'
  student_note: string
  question: string
  latency_ms?: number
}

export type DeskAutoRotateResponse = {
  ok: boolean
  applied_delta: number
  rotation: 0 | 90 | 180 | 270
  confidence: 'high' | 'medium' | 'low'
  reason: string
  latency_ms?: number
  state?: DeskSessionState
}
