// Fetch wrapper for edu backend - multi-tenant session auth
import { recordNetworkBreadcrumb } from './lib/devFeedbackContext'

const BASE = '/api'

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

function hasCameraAuthHeader(headers?: HeadersInit): boolean {
  if (!headers) return false
  if (headers instanceof Headers) {
    return headers.has('X-Desk-Camera-Token') || headers.has('X-Desk-Device-Token')
  }
  if (Array.isArray(headers)) {
    return headers.some(([k]) => {
      const lower = k.toLowerCase()
      return lower === 'x-desk-camera-token' || lower === 'x-desk-device-token'
    })
  }
  return Object.keys(headers).some((k) => {
    const lower = k.toLowerCase()
    return lower === 'x-desk-camera-token' || lower === 'x-desk-device-token'
  })
}

function maybeNotifyUnauthorized(status: number, path: string, headers?: HeadersInit): void {
  if (status !== 401) return
  if (path.startsWith('/auth/') || path.startsWith('/api/auth/')) return
  if (hasCameraAuthHeader(headers)) return
  for (const listener of unauthorizedListeners) {
    try {
      listener()
    } catch {
      /* ignore listener errors */
    }
  }
}

const DEFAULT_GET_TIMEOUT_MS = 20_000
const DEFAULT_WRITE_TIMEOUT_MS = 65_000
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504])

type ResilientRequestInit = RequestInit & {
  timeoutMs?: number
  retries?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithResilience(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  retries: number
): Promise<Response> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (init.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const canAbort = typeof AbortController !== 'undefined' && timeoutMs > 0
    const controller = canAbort ? new AbortController() : null
    let timedOut = false
    const onCallerAbort = () => controller?.abort()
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
      const res = await fetch(url, controller ? { ...init, signal: controller.signal } : init)
      if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < retries) {
        await sleep(350)
        continue
      }
      return res
    } catch (err) {
      if (!timedOut && init.signal?.aborted) {
        throw err
      }
      lastErr = timedOut ? new TypeError('网络请求超时，请检查网络后重试') : err
      if (attempt < retries) {
        await sleep(350)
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

async function parseErrorMessage(res: Response): Promise<string> {
  // 一些 fetch 实现不允许 body 被读两次, 先 text() 再尝试解析 JSON.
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
  return msg || `HTTP ${res.status}`
}

async function request<T>(path: string, opts: ResilientRequestInit = {}): Promise<T> {
  const { timeoutMs, retries, ...fetchOpts } = opts
  const method = (fetchOpts.method || 'GET').toUpperCase()
  const isRead = method === 'GET' || method === 'HEAD'
  const effectiveTimeout = timeoutMs ?? (isRead ? DEFAULT_GET_TIMEOUT_MS : DEFAULT_WRITE_TIMEOUT_MS)
  const effectiveRetries = retries ?? (isRead ? 1 : 0)
  const startedAt = Date.now()

  const res = await fetchWithResilience(
    BASE + path,
    {
      credentials: 'include',
      ...fetchOpts,
      headers: {
        'Content-Type': 'application/json',
        ...(fetchOpts.headers || {}),
      },
    },
    effectiveTimeout,
    effectiveRetries
  )
  recordNetworkBreadcrumb({
    method,
    path: BASE + path,
    status: res.status,
    duration_ms: Date.now() - startedAt,
  })
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path, fetchOpts.headers)
    throw new ApiError(res.status, await parseErrorMessage(res))
  }
  // 204 no-content
  if (res.status === 204) return undefined as any
  return res.json()
}

async function requestPaged<T>(path: string): Promise<{ items: T[]; total: number }> {
  const res = await fetchWithResilience(
    BASE + path,
    { credentials: 'include' },
    DEFAULT_GET_TIMEOUT_MS,
    1
  )
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path)
    throw new ApiError(res.status, await parseErrorMessage(res))
  }
  const items: T[] = await res.json()
  const total = parseInt(res.headers.get('X-Total-Count') || '0', 10)
  return { items, total }
}

async function requestForm<T>(path: string, body: FormData, timeoutMs = DEFAULT_WRITE_TIMEOUT_MS): Promise<T> {
  const res = await fetchWithResilience(
    BASE + path,
    { method: 'POST', credentials: 'include', body },
    timeoutMs,
    0
  )
  if (!res.ok) {
    maybeNotifyUnauthorized(res.status, path)
    throw new ApiError(res.status, await parseErrorMessage(res))
  }
  return res.json() as Promise<T>
}

// ---------- Types ----------
export type User = {
  id: number
  username: string
  display_name: string
  role: 'student' | 'parent'
  student_id: number | null
  join_code: string | null
  stage: string | null
}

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
  score_ranks: Record<string, number>
}

export type ExamInsightExam = {
  id: number
  exam_name: string
  exam_date: string | null
  stage: string | null
  total: number | null
  grade_rank: number | null
}

export type ExamInsightSubject = {
  subject: string
  latest_score: number | null
  full_mark: number | null
  score_rate: number | null
  subject_rank: number | null
  delta_from_previous: number | null
  gap_score: number
  recommendation: string
}

export type LatestExamInsight = {
  exists: boolean
  latest_exam?: ExamInsightExam | null
  previous_exam?: ExamInsightExam | null
  summary?: string
  focus_subjects?: ExamInsightSubject[]
  strengths?: ExamInsightSubject[]
}

export type Task = {
  id: number
  week: number
  day_of_week: number
  subject: string | null
  title: string
  description: string | null
  minutes: number
  // 阶段 3: 如果请求带了 week_start, 这些字段会填充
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
  status:
    | 'uploaded'
    | 'extracting'
    | 'extracted'
    | 'analyzing'
    | 'analyzed'
    | 'failed'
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
  tags: string[]
  created_at: string
  items: PracticeItem[]
}

export type ReflectionKind = 'mistake_note' | 'weekly_note' | 'free_write' | 'exam_feeling'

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
  status: 'uploaded' | 'ocr_processing' | 'ocr_done' | 'analyzing' | 'analyzed' | 'failed'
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

// ---------- API ----------
export const api = {
  // Auth
  login: (username: string, password: string) =>
    request<{ user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  register: (data: {
    role: 'student' | 'parent'
    username: string
    password: string
    display_name: string
    stage?: string
    join_code?: string
  }) =>
    request<{ user: User }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  me: () =>
    request<{
      user: User | null
      auth_provider?: 'local' | 'health'
      health_issuer?: string
      session_expires_at?: number
      bound_student?: { id: number; display_name: string; stage: string | null }
    }>('/auth/me'),
  deleteMe: (password: string) =>
    request<{ ok: boolean }>('/auth/me', {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    }),

  // Exams
  listExams: () => request<Exam[]>('/exams'),
  createExam: (data: any) =>
    request<{ id: number }>('/exams', { method: 'POST', body: JSON.stringify(data) }),
  deleteExam: (id: number) =>
    request<{ ok: boolean }>(`/exams/${id}`, { method: 'DELETE' }),
  latestExamInsight: () => request<LatestExamInsight>('/exams/insights/latest'),
  scoresTrend: () => request<any[]>('/scores/trend'),

  // Tasks + checkins
  listTasks: (week?: number, day?: number, weekStart?: string) => {
    const qs = new URLSearchParams()
    if (week) qs.set('week', String(week))
    if (day) qs.set('day', String(day))
    if (weekStart) qs.set('week_start', weekStart)
    return request<Task[]>(`/tasks${qs.toString() ? '?' + qs : ''}`)
  },

  // 阶段 3: task overrides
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
    request<{ ok: boolean }>(`/tasks/${taskId}/override`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  clearTaskOverride: (taskId: number, weekStart: string) =>
    request<{ ok: boolean }>(
      `/tasks/${taskId}/override?week_start=${encodeURIComponent(weekStart)}`,
      { method: 'DELETE' }
    ),

  // 阶段 3: weekly goals
  listWeeklyGoals: (limit?: number) =>
    request<WeeklyGoal[]>(`/goals/weekly${limit ? '?limit=' + limit : ''}`),
  getWeeklyGoal: (weekStart: string) =>
    request<{ exists: boolean; week_start: string } & Partial<WeeklyGoal>>(
      `/goals/weekly/${weekStart}`
    ),
  upsertWeeklyGoal: (data: {
    week_start: string
    goal_text: string
    focus_type?: 'redo_mistakes' | 'learn_new' | 'challenge' | 'custom'
  }) =>
    request<WeeklyGoal>('/goals/weekly', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteWeeklyGoal: (weekStart: string) =>
    request<{ ok: boolean }>(`/goals/weekly/${weekStart}`, { method: 'DELETE' }),
  listCheckins: (date?: string) =>
    request<Checkin[]>(`/checkins${date ? '?date=' + date : ''}`),
  upsertCheckin: (data: any) =>
    request<{ ok: boolean }>('/checkins', { method: 'POST', body: JSON.stringify(data) }),
  checkinStats: () => request<{ date: string; done: number; minutes: number }[]>('/checkins/stats'),

  // Mistakes
  listMistakes: (subject?: string, mastered?: 0 | 1) => {
    const qs = new URLSearchParams()
    if (subject) qs.set('subject', subject)
    if (mastered !== undefined) qs.set('mastered', String(mastered))
    return request<Mistake[]>(`/mistakes${qs.toString() ? '?' + qs : ''}`)
  },
  /** 分页版. 返回 { items, total }. */
  listMistakesPaged: async (params: {
    subject?: string
    mastered?: 0 | 1
    q?: string
    limit?: number
    offset?: number
  }) => {
    const qs = new URLSearchParams()
    if (params.subject) qs.set('subject', params.subject)
    if (params.mastered !== undefined) qs.set('mastered', String(params.mastered))
    if (params.q && params.q.trim()) qs.set('q', params.q.trim())
    qs.set('limit', String(params.limit ?? 50))
    qs.set('offset', String(params.offset ?? 0))
    return requestPaged<Mistake>(`/mistakes?${qs}`)
  },
  createMistake: (data: any) =>
    request<{ id: number }>('/mistakes', { method: 'POST', body: JSON.stringify(data) }),
  scanSolveMistake: async (file: File, saveAsMistake: boolean) => {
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
    const fd = new FormData()
    fd.append('file', file)
    fd.append('save_as_mistake', saveAsMistake ? '1' : '0')
    const job = await requestForm<{ job_id: string; status: 'processing' }>('/mistakes/scan-solve', fd)
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const state = await request<{
        status: 'processing' | 'done' | 'failed'
        result?: ScanResult
        error?: string
        detail?: string
      }>(`/mistakes/scan-solve/${job.job_id}`)
      if (state.status === 'done' && state.result) return state.result
      if (state.status === 'failed') {
        throw new ApiError(502, state.detail || state.error || 'scan_failed')
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new ApiError(504, 'scan_solve_timeout')
  },
  updateMistake: (id: number, data: any) =>
    request<{ ok: boolean }>(`/mistakes/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteMistake: (id: number) =>
    request<{ ok: boolean }>(`/mistakes/${id}`, { method: 'DELETE' }),
  mistakeStats: () =>
    request<{ by_reason: any[]; by_subject: any[] }>('/mistakes/stats'),
  knowledgeGraph: () =>
    request<{ nodes: Array<{
      subject: string
      knowledge_point: string
      total: number
      mastered: number
      mastery: number
      weakness_score: number
      last_seen: string | null
    }> }>('/mistakes/knowledge-graph'),

  // Journal Media (音频/视频)
  uploadJournalMedia: async (
    file: File,
    mediaType: 'audio' | 'video',
    opts?: { durationSecs?: number; reflectionId?: number }
  ) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('media_type', mediaType)
    if (opts?.durationSecs) fd.append('duration_secs', String(opts.durationSecs))
    if (opts?.reflectionId) fd.append('reflection_id', String(opts.reflectionId))
    return requestForm<JournalMedia>('/journal/media', fd, 120_000)
  },
  listJournalMedia: (reflectionId?: number) =>
    request<JournalMedia[]>(
      `/journal/media${reflectionId ? '?reflection_id=' + reflectionId : ''}`
    ),
  getJournalMedia: (id: number) =>
    request<JournalMedia>(`/journal/media/${id}`),
  deleteJournalMedia: (id: number) =>
    request<{ ok: boolean }>(`/journal/media/${id}`, { method: 'DELETE' }),
  analyzeJournalMedia: (id: number, prompt: string) =>
    request<JournalMedia>(`/journal/media/${id}/analyze`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),

  // 作文管理
  listEssays: async (params: {
    essay_type?: string; topic?: string; q?: string
    limit?: number; offset?: number
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.essay_type) qs.set('essay_type', params.essay_type)
    if (params.topic) qs.set('topic', params.topic)
    if (params.q) qs.set('q', params.q)
    qs.set('limit', String(params.limit ?? 50))
    qs.set('offset', String(params.offset ?? 0))
    return requestPaged<Essay>(`/essays?${qs}`)
  },
  getEssay: (id: number) => request<Essay>(`/essays/${id}`),
  createEssayFromText: (data: {
    content: string; title?: string; essay_type?: string; topic?: string
  }) =>
    request<Essay>('/essays', { method: 'POST', body: JSON.stringify(data) }),
  uploadEssayFile: async (
    file: File | File[],
    sourceType: 'photo' | 'document',
    opts?: { title?: string; essay_type?: string; topic?: string }
  ) => {
    const fd = new FormData()
    const files = Array.isArray(file) ? file : [file]
    if (files.length === 1) {
      fd.append('file', files[0])
    } else {
      for (const f of files) fd.append('files', f)
    }
    fd.append('source_type', sourceType)
    if (opts?.title) fd.append('title', opts.title)
    if (opts?.essay_type) fd.append('essay_type', opts.essay_type)
    if (opts?.topic) fd.append('topic', opts.topic)
    return requestForm<Essay>('/essays', fd)
  },
  updateEssay: (id: number, data: Partial<Pick<Essay, 'title' | 'essay_type' | 'topic' | 'content'>>) =>
    request<Essay>(`/essays/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteEssay: (id: number) =>
    request<{ ok: boolean }>(`/essays/${id}`, { method: 'DELETE' }),
  triggerEssayOcr: (id: number) =>
    request<Essay>(`/essays/${id}/ocr`, { method: 'POST' }),
  triggerEssayAnalysis: (id: number) =>
    request<Essay>(`/essays/${id}/analyze`, { method: 'POST' }),
  generateEssayModel: async (id: number) => {
    type ModelEssay = {
      title: string
      content: string
      highlights: string[]
      structure_note: string
    }
    const job = await request<{ job_id: string; status: 'processing' }>(
      `/essays/${id}/model-essay`,
      { method: 'POST' },
    )
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const state = await request<{
        status: 'processing' | 'done' | 'failed'
        result?: ModelEssay
        error?: string
        detail?: string
      }>(`/essays/model-essay/${job.job_id}`)
      if (state.status === 'done' && state.result) return state.result
      if (state.status === 'failed') {
        throw new ApiError(502, state.detail || state.error || 'gen_failed')
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new ApiError(504, 'essay_model_timeout')
  },
  listEssayTopics: () => request<string[]>('/essays/topics'),

  // Assignments (家长布置任务)
  listAssignments: (params: { status?: string; mine_assigned?: boolean } = {}) => {
    const qs = new URLSearchParams()
    if (params.status) qs.set('status', params.status)
    if (params.mine_assigned) qs.set('mine_assigned', '1')
    const q = qs.toString()
    return request<Assignment[]>(`/assignments${q ? `?${q}` : ''}`)
  },
  createAssignment: (data: {
    title: string
    description?: string
    kind?: string
    due_date?: string
  }) =>
    request<Assignment>('/assignments', {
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
    request<Assignment>(`/assignments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteAssignment: (id: number) =>
    request<{ ok: boolean }>(`/assignments/${id}`, { method: 'DELETE' }),

  // Reflections (她的声音 — 永远不喂给 AI)
  listReflections: (params: {
    kind?: ReflectionKind
    related_id?: number
    related_key?: string
    limit?: number
    offset?: number
  } = {}) => {
    const qs = new URLSearchParams()
    if (params.kind) qs.set('kind', params.kind)
    if (params.related_id !== undefined) qs.set('related_id', String(params.related_id))
    if (params.related_key) qs.set('related_key', params.related_key)
    if (params.limit !== undefined) qs.set('limit', String(params.limit))
    if (params.offset !== undefined) qs.set('offset', String(params.offset))
    return request<Reflection[]>(`/reflections${qs.toString() ? '?' + qs : ''}`)
  },
  upsertReflection: (data: {
    kind: ReflectionKind
    related_id?: number | null
    related_key?: string | null
    content: string
  }) =>
    request<Reflection>('/reflections', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteReflection: (id: number) =>
    request<{ ok: boolean }>(`/reflections/${id}`, { method: 'DELETE' }),
  reflectionsStats: () =>
    request<{ kind: ReflectionKind; count: number; total_chars: number }[]>(
      '/reflections/stats'
    ),

  // Content
  getContent: (name: string) =>
    request<{ name: string; content: string }>(`/content/${name}`),
  listContent: () => request<{ name: string; title: string }[]>('/content'),

  // LLM
  llmStatus: () => request<{ configured: boolean; model: string }>('/llm/status'),

  // LLM 用量统计
  llmUsage: () =>
    request<{
      recent_7d: { date: string; calls: number; prompt_chars: number; response_chars: number; avg_latency_ms: number }[]
      by_endpoint: { endpoint: string; calls: number; avg_latency_ms: number; total_chars: number }[]
      totals: {
        calls: number
        ok: number
        errors: number
        total_prompt_chars: number
        total_response_chars: number
      }
    }>('/stats/llm/usage'),

  // 每日一句话建议
  dailyTip: () =>
    request<{
      id?: number
      tip_date?: string
      content?: string
      status?: 'generating' | 'done' | 'failed'
      error_message?: string | null
      exists?: boolean
      skipped?: boolean
      reason?: string
    }>('/dashboard/daily-tip'),

  // Dashboard summary (streak/训练/错题 等)
  dashboardSummary: () =>
    request<{
      streak_days: number
      month_checkins: number
      month_distinct_days: number
      practice: { total: number; graded: number; correct: number }
      mistakes: { total: number; mastered: number }
      calendar_14d: { date: string; done: number }[]
      today: string
    }>('/dashboard/summary'),

  // Uploads (试卷照片)
  listUploads: () => request<ExamUpload[]>('/uploads'),
  getUpload: (id: number) => request<ExamUpload>(`/uploads/${id}`),
  uploadExamImage: async (file: File, examName?: string) => {
    const fd = new FormData()
    fd.append('file', file)
    if (examName) fd.append('exam_name', examName)
    return requestForm<ExamUpload>('/uploads', fd)
  },
  deleteUpload: (id: number) =>
    request<{ ok: boolean }>(`/uploads/${id}`, { method: 'DELETE' }),
  extractMistakes: (uploadId: number) =>
    request<ExamUpload>(`/uploads/${uploadId}/extract`, { method: 'POST' }),
  analyzeUpload: (uploadId: number) =>
    request<ExamUpload>(`/uploads/${uploadId}/analyze`, { method: 'POST' }),
  saveExtractedMistakes: (uploadId: number, indices: number[]) =>
    request<{ saved: number; ids: number[] }>(`/uploads/${uploadId}/save-mistakes`, {
      method: 'POST',
      body: JSON.stringify({ indices }),
    }),

  // Monthly reports (月度复盘)
  listMonthlyReports: () =>
    request<{ id: number; month: string; created_at: string }[]>('/reports/monthly'),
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
    }>(`/reports/monthly/${month}`),
  generateMonthlyReport: (month: string, force: boolean = false) =>
    request<{
      id: number
      month: string
      content_md: string
      metrics: any
      status?: 'generating' | 'done' | 'failed'
      error_message?: string | null
    }>(`/reports/monthly/${month}/generate`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  deleteMonthlyReport: (month: string) =>
    request<{ ok: boolean }>(`/reports/monthly/${month}`, { method: 'DELETE' }),

  // Practice (二次训练)
  listPracticeSets: (tag?: string) => {
    const qs = tag ? `?tag=${encodeURIComponent(tag)}` : ''
    return request<PracticeSet[]>(`/practice${qs}`)
  },
  listPracticeTags: () =>
    request<Array<{ tag: string; count: number }>>('/practice/tags'),
  updatePracticeSetTags: (id: number, tags: string[]) =>
    request<PracticeSet>(`/practice/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ tags }),
    }),
  getPracticeSet: (id: number) => request<PracticeSet>(`/practice/${id}`),
  generatePractice: (mistakeId: number, count: number = 3) =>
    request<PracticeSet>(`/mistakes/${mistakeId}/generate-practice`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    }),
  gradePracticeItem: (itemId: number, studentAnswer: string) =>
    request<PracticeItem>(`/practice/items/${itemId}/grade`, {
      method: 'POST',
      body: JSON.stringify({ student_answer: studentAnswer }),
    }),
  deletePracticeSet: (id: number) =>
    request<{ ok: boolean }>(`/practice/${id}`, { method: 'DELETE' }),

  // 用户行为信号 / 画像 设置 (P0)
  getProfileSettings: () =>
    request<{
      signals_enabled: boolean
      profile_enabled: boolean
      journal_volume_in_profile: boolean
      agent_enabled?: boolean
      snoozed_until?: string | null
    }>('/me/profile-settings'),
  updateProfileSettings: (data: Partial<{
    signals_enabled: boolean
    profile_enabled: boolean
    journal_volume_in_profile: boolean
    agent_enabled: boolean
  }>) =>
    request<{ ok: boolean }>('/me/profile-settings', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  // Tutor Agent (P2 主动建议)
  getNextAction: () =>
    request<{ exists: boolean; action?: NextAction }>('/agent/next-action'),
  getTodaySuggestion: () =>
    request<{ exists: boolean; suggestion?: AgentSuggestion }>(
      '/agent/suggestion/today'
    ),
  refreshSuggestion: () =>
    request<{
      generated: boolean
      reason?: string
      suggestion?: AgentSuggestion
    }>('/agent/suggestion/refresh', { method: 'POST' }),
  acceptSuggestion: (id: number) =>
    request<{ ok: boolean; action: any; result: any }>(
      `/agent/suggestion/${id}/accept`,
      { method: 'POST' }
    ),
  dismissSuggestion: (id: number, reason?: string) =>
    request<{ ok: boolean }>(`/agent/suggestion/${id}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason || '' }),
    }),
  snoozeAgent: (days: number) =>
    request<{ ok: boolean; snoozed_until: string | null }>('/agent/snooze', {
      method: 'POST',
      body: JSON.stringify({ days }),
    }),
  listAgentActions: () => request<AgentAction[]>('/agent/actions'),
  wipeMySignals: () =>
    request<{ ok: boolean; deleted: number }>('/me/signals', { method: 'DELETE' }),

  // 学生画像 (P1 元认知镜子)
  getMyProfile: () => request<MyProfileResponse>('/me/profile'),
  getMyProfileHistory: () => request<ProfileHistoryItem[]>('/me/profile/history'),
  getMyProfileVersion: (v: number) => request<ProfileVersionResponse>(`/me/profile/version/${v}`),
  correctMyProfile: (body: ProfileCorrectionInput) =>
    request<{ ok: boolean; rebuild?: any }>('/me/profile/correct', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listMyCorrections: () => request<ProfileCorrection[]>('/me/profile/corrections'),
  deleteMyCorrection: (id: number) =>
    request<{ ok: boolean }>(`/me/profile/corrections/${id}`, { method: 'DELETE' }),
  rebuildMyProfile: () =>
    request<{ ok: boolean; result?: any }>('/me/profile/rebuild', { method: 'POST' }),
  wipeMyProfile: () =>
    request<{ ok: boolean; deleted_profiles: number; deleted_corrections: number }>(
      '/me/profile',
      { method: 'DELETE' }
    ),

  // Feynman (P3 反向教学 — 学生教 AI)
  startFeynman: (
    data: {
      source_table?: FeynmanSourceTable
      source_id?: number
      subject?: string
      knowledge_point?: string
      learned_from?: string
    } = {},
  ) =>
    request<FeynmanStartResponse>('/feynman/start', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  feynmanTurn: (sessionId: number, studentAnswer: string) =>
    request<FeynmanTurnResponse>(`/feynman/${sessionId}/turn`, {
      method: 'POST',
      body: JSON.stringify({ student_answer: studentAnswer }),
    }),
  feynmanFinish: (sessionId: number) =>
    request<FeynmanFinishResponse>(`/feynman/${sessionId}/finish`, {
      method: 'POST',
    }),
  // Reflector (P4 元认知伙伴 — "想想看")
  reflectorQuestion: (data: { source_table: 'mistakes' | 'practice_items'; source_id: number }) =>
    request<ReflectorQuestion>('/reflector/question', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  listFeynmanSessions: (limit?: number) =>
    request<FeynmanSessionSummary[]>(
      `/feynman/sessions${limit ? '?limit=' + limit : ''}`
    ),

  listRecentFeynmanKps: (limit = 12) =>
    request<RecentFeynmanKp[]>(`/feynman/recent-kps?limit=${limit}`),

  // Curator (今天值得做的)
  getCuratedToday: () =>
    request<{ date: string; items: CuratedItem[] }>('/curator/today'),
  refreshCuratedToday: () =>
    request<{ generated: number; date: string; ids: number[] }>(
      '/curator/today/refresh',
      { method: 'POST' }
    ),
  completeCuratedItem: (id: number) =>
    request<{ ok: boolean }>(`/curator/items/${id}/complete`, {
      method: 'POST',
    }),
  dismissCuratedItem: (id: number) =>
    request<{ ok: boolean }>(`/curator/items/${id}/dismiss`, {
      method: 'POST',
    }),
  getCuratorHistory: () => request<any[]>('/curator/history'),
  getFeynmanSession: (id: number) =>
    request<FeynmanSessionDetail>(`/feynman/${id}`),
  deleteFeynmanSession: (id: number) =>
    request<{ ok: boolean }>(`/feynman/${id}`, { method: 'DELETE' }),

  // Coach (P6 周日复盘)
  getCoachThisWeek: () => request<CoachReview>('/coach/this-week'),
  getCoachWeek: (week_start: string) =>
    request<CoachReview>(`/coach/week/${week_start}`),
  listCoachHistory: () => request<CoachHistoryEntry[]>('/coach/history'),
  regenerateCoachThisWeek: () =>
    request<{ ok: boolean }>('/coach/this-week/regenerate', {
      method: 'POST',
    }),
  deleteCoachWeek: (week_start: string) =>
    request<{ ok: boolean }>(`/coach/week/${week_start}`, {
      method: 'DELETE',
    }),

  // Guardian (P7 异常监控)
  getGuardianAlerts: () => request<GuardianAlert[]>('/guardian/alerts'),
  acknowledgeGuardianAlert: (id: number) =>
    request<{ ok: boolean }>(`/guardian/alerts/${id}/acknowledge`, {
      method: 'POST',
    }),
  scanGuardian: () =>
    request<{ written: any[]; count: number }>('/guardian/scan', {
      method: 'POST',
    }),

  // 课程日历 (家长接送)
  listCourses: (opts?: { child?: string; weekend?: boolean }) => {
    const q = new URLSearchParams()
    if (opts?.child) q.set('child', opts.child)
    if (opts?.weekend) q.set('weekend', '1')
    const qs = q.toString()
    return request<Course[]>(`/schedule/courses${qs ? `?${qs}` : ''}`)
  },
  listCourseChildren: () =>
    request<{ name: string; count: number }[]>('/schedule/children'),
  createCourse: (payload: CourseInput) =>
    request<Course>('/schedule/courses', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateCourse: (id: number, payload: CourseInput) =>
    request<Course>(`/schedule/courses/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteCourse: (id: number) =>
    request<{ ok: boolean }>(`/schedule/courses/${id}`, { method: 'DELETE' }),
  seedFamilyCourses: () =>
    request<{ inserted: number; skipped: number }>('/schedule/seed-family', {
      method: 'POST',
    }),

  // 下一笔 (Desk Copilot · 初三数学与科学双屏陪练)
  getDeskConfig: () => request<DeskConfig>('/desk/config'),
  getActiveDeskSession: () =>
    request<{ session: DeskSessionState | null }>('/desk/sessions/active'),
  createDeskSession: (payload?: {
    experiment_mode?: 'A_timer' | 'B_vision'
    sleep_guard_enabled?: boolean
    sleep_guard_hour?: number
    default_subject?: DeskSubject
  }) =>
    request<DeskSessionState>('/desk/sessions', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  getDeskSession: (sessionId: string) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}`),
  getDeskLiveFrameMeta: (sessionId: string) =>
    request<DeskLiveFrameMeta>(`/desk/sessions/${sessionId}/live-frame?meta=1`),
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
      `/desk/sessions/${sessionId}/rtc/signal`,
      {
        method: 'POST',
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
      `/desk/sessions/${sessionId}/rtc/signal?role=${role}&since_ice=${sinceIce}`,
      {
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
      imageBlob?: Blob | null
      imageB64?: string
    }
  ) => {
    if (opts?.imageBlob) {
      const fd = new FormData()
      fd.append('file', opts.imageBlob, 'frame.jpg')
      if (opts.mode) fd.append('mode', opts.mode)
      if (opts.auto) fd.append('auto', '1')
      if (opts.cropRegion) fd.append('crop_region', JSON.stringify(opts.cropRegion))
      return requestForm<DeskTranslateResponse>(`/desk/sessions/${sessionId}/translate`, fd)
    }
    return request<DeskTranslateResponse>(`/desk/sessions/${sessionId}/translate`, {
      method: 'POST',
      body: JSON.stringify({
        mode: opts?.mode ?? 'auto',
        source: opts?.source ?? 'live',
        ...(opts?.cropRegion ? { crop_region: opts.cropRegion } : {}),
        ...(opts?.auto ? { auto: true } : {}),
        ...(opts?.text ? { text: opts.text } : {}),
        ...(opts?.imageB64 ? { image_b64: opts.imageB64 } : {}),
      }),
    })
  },
  askDeskTranslation: (
    sessionId: string,
    question: string,
    mode: DeskTranslateMode = 'auto',
    context?: DeskTranslationResult | null
  ) =>
    request<DeskTranslateAskResponse>(`/desk/sessions/${sessionId}/translate/ask`, {
      method: 'POST',
      body: JSON.stringify({
        question,
        mode,
        ...(context ? { context } : {}),
      }),
    }),
  translateDeskStandalone: (opts: {
    mode?: DeskTranslateMode
    text?: string
    imageBlob?: Blob | null
    imageB64?: string
    cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
  }) => {
    if (opts.imageBlob) {
      const fd = new FormData()
      fd.append('file', opts.imageBlob, 'page.jpg')
      if (opts.mode) fd.append('mode', opts.mode)
      if (opts.cropRegion) fd.append('crop_region', JSON.stringify(opts.cropRegion))
      return requestForm<DeskTranslateResponse>('/desk/translate', fd)
    }
    return request<DeskTranslateResponse>('/desk/translate', {
      method: 'POST',
      body: JSON.stringify({
        mode: opts.mode ?? 'auto',
        ...(opts.text ? { text: opts.text } : {}),
        ...(opts.imageB64 ? { image_b64: opts.imageB64 } : {}),
        ...(opts.cropRegion ? { crop_region: opts.cropRegion } : {}),
      }),
    })
  },
  askDeskTranslationStandalone: (
    question: string,
    context: DeskTranslationResult,
    mode: DeskTranslateMode = 'auto'
  ) =>
    request<DeskTranslateAskResponse>('/desk/translate/ask', {
      method: 'POST',
      body: JSON.stringify({ question, context, mode }),
    }),
  checkDeskWork: (
    sessionId: string,
    opts?: {
      source?: 'live' | 'preview' | 'clean' | 'draft'
      cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
      studentNote?: string
      auto?: boolean
      imageBlob?: Blob | null
      imageB64?: string
    }
  ) => {
    if (opts?.imageBlob) {
      const fd = new FormData()
      fd.append('file', opts.imageBlob, 'work.jpg')
      if (opts.studentNote) fd.append('student_note', opts.studentNote)
      if (opts.auto) fd.append('auto', '1')
      if (opts.cropRegion) fd.append('crop_region', JSON.stringify(opts.cropRegion))
      return requestForm<DeskCheckWorkResponse>(`/desk/sessions/${sessionId}/check-work`, fd)
    }
    return request<DeskCheckWorkResponse>(`/desk/sessions/${sessionId}/check-work`, {
      method: 'POST',
      body: JSON.stringify({
        source: opts?.source ?? 'live',
        ...(opts?.auto ? { auto: true } : {}),
        ...(opts?.studentNote ? { student_note: opts.studentNote } : {}),
        ...(opts?.cropRegion ? { crop_region: opts.cropRegion } : {}),
        ...(opts?.imageB64 ? { image_b64: opts.imageB64 } : {}),
      }),
    })
  },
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
      imageBlob?: Blob | null
      imageB64?: string
    }
  ) => {
    const endpoint = sessionId
      ? `/desk/sessions/${sessionId}/check-work/save-mistake`
      : '/desk/check-work/save-mistake'
    if (!sessionId && payload.imageBlob && payload.include_image !== false) {
      const fd = new FormData()
      fd.append('file', payload.imageBlob, 'mistake.jpg')
      fd.append('subject', payload.subject)
      fd.append('question_ref', payload.question_ref)
      fd.append('question_summary', payload.question_summary)
      fd.append('detected_answer', payload.detected_answer)
      fd.append('feedback', payload.feedback)
      if (payload.hint) fd.append('hint', payload.hint)
      if (payload.correct_explanation) fd.append('correct_explanation', payload.correct_explanation)
      fd.append('include_image', '1')
      return requestForm<{ ok: boolean; existed?: boolean; mistake_id: number; has_image: boolean }>(endpoint, fd)
    }
    const { imageBlob: _omitBlob, imageB64, ...rest } = payload
    return request<{ ok: boolean; existed?: boolean; mistake_id: number; has_image: boolean }>(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        ...rest,
        ...(!sessionId && imageB64 && payload.include_image !== false ? { image_b64: imageB64 } : {}),
      }),
    })
  },
  listDeskVocab: (status: 'due' | 'active' | 'mastered' | 'all' = 'active', limit = 60, q?: string) => {
    const qs = new URLSearchParams({ status, limit: String(limit) })
    if (q && q.trim()) qs.set('q', q.trim())
    return request<DeskVocabListResponse>(`/desk/vocab?${qs.toString()}`)
  },
  deskVocabExportUrl: (status: 'due' | 'active' | 'mastered' | 'all' = 'all') =>
    `/api/desk/vocab/export?status=${encodeURIComponent(status)}`,
  saveDeskVocab: (payload: {
    word: string
    meaning: string
    phonetic?: string
    note?: string
    context_en?: string
    source_title?: string
    mode?: DeskTranslateMode
  }) =>
    request<{ ok: boolean; existed: boolean; item: DeskVocabItem }>('/desk/vocab', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateDeskVocab: (
    vocabId: number,
    update: boolean | { mastered?: boolean; review_result?: 'good' | 'again' | 'mastered' }
  ) =>
    request<{ ok: boolean; item: DeskVocabItem }>(`/desk/vocab/${vocabId}`, {
      method: 'PATCH',
      body: JSON.stringify(typeof update === 'boolean' ? { mastered: update } : update),
    }),
  deleteDeskVocab: (vocabId: number) =>
    request<{ ok: boolean; id: number }>(`/desk/vocab/${vocabId}`, {
      method: 'DELETE',
    }),
  routeDeskVoiceCommand: (payload: {
    transcript: string
    has_problem?: boolean
    has_context?: boolean
    require_wake_word?: boolean
  }) =>
    request<DeskVoiceRouteResponse>('/desk/voice-route', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  autoRotateDeskCamera: (sessionId: string, imageBlob?: Blob | null) => {
    if (imageBlob) {
      const fd = new FormData()
      fd.append('file', imageBlob, 'orient.jpg')
      return requestForm<DeskAutoRotateResponse>(`/desk/sessions/${sessionId}/auto-rotate`, fd)
    }
    return request<DeskAutoRotateResponse>(`/desk/sessions/${sessionId}/auto-rotate`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  },
  checkDeskWorkStandalone: (opts: {
    studentNote?: string
    imageBlob?: Blob | null
    imageB64?: string
    cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
  }) => {
    if (opts.imageBlob) {
      const fd = new FormData()
      fd.append('file', opts.imageBlob, 'work.jpg')
      if (opts.studentNote) fd.append('student_note', opts.studentNote)
      if (opts.cropRegion) fd.append('crop_region', JSON.stringify(opts.cropRegion))
      return requestForm<DeskCheckWorkResponse>('/desk/check-work', fd)
    }
    return request<DeskCheckWorkResponse>('/desk/check-work', {
      method: 'POST',
      body: JSON.stringify({
        ...(opts.studentNote ? { student_note: opts.studentNote } : {}),
        ...(opts.imageB64 ? { image_b64: opts.imageB64 } : {}),
        ...(opts.cropRegion ? { crop_region: opts.cropRegion } : {}),
      }),
    })
  },
  sendDeskCameraCommand: (
    sessionId: string,
    action: 'capture_clean' | 'capture_draft' | 'capture_preview' | 'capture_sheet',
    opts?: { cropRegion?: { x1: number; y1: number; x2: number; y2: number } }
  ) =>
    request<{ ok: boolean; command: DeskCameraCommand }>(
      `/desk/sessions/${sessionId}/camera-command`,
      {
        method: 'POST',
        body: JSON.stringify(
          opts?.cropRegion ? { action, crop_region: opts.cropRegion } : { action }
        ),
      }
    ),
  updateDeskCameraSettings: (
    sessionId: string,
    payload: Partial<DeskCameraSettings> & { trigger_preview?: boolean },
    cameraToken?: string
  ) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/camera-settings`, {
      method: 'POST',
      headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
      body: JSON.stringify(payload),
    }),
  rotateDeskCleanFrame: (sessionId: string, degrees: 90 | 180 | 270 = 90) =>
    request<{
      ok: boolean
      problem_id: string
      revision: number
      clean_revision: number
      blueprint_status: string
      state: DeskSessionState
    }>(`/desk/sessions/${sessionId}/clean-frame/rotate`, {
      method: 'POST',
      body: JSON.stringify({ degrees }),
    }),
  cropDeskCleanFrame: (
    sessionId: string,
    cropRegion: { x1: number; y1: number; x2: number; y2: number }
  ) =>
    request<{
      ok: boolean
      problem_id: string
      revision: number
      clean_revision: number
      blueprint_status: string
    }>(`/desk/sessions/${sessionId}/clean-frame/crop`, {
      method: 'POST',
      body: JSON.stringify({ crop_region: cropRegion }),
    }),
  refreshDeskPairCode: (sessionId: string) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/pair-code`, {
      method: 'POST',
    }),
  endDeskSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/desk/sessions/${sessionId}/end`, {
      method: 'POST',
    }),
  startDeskProblem: (
    sessionId: string,
    payload: {
      label?: string
      preset?: 'standard' | 'challenge'
      early_min?: number
      late_min?: number
      subject?: DeskSubject
      plan_item_id?: string
    }
  ) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/problem`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  retryDeskPresolve: (sessionId: string) =>
    request<{ ok: boolean; state: DeskSessionState }>(
      `/desk/sessions/${sessionId}/retry-presolve`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  verifyDeskSolution: (
    sessionId: string,
    payload?: { draft_image_b64?: string; student_note?: string }
  ) =>
    request<DeskVerificationResult>(`/desk/sessions/${sessionId}/verify-solution`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  pauseDeskSession: (sessionId: string, paused: boolean) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/pause`, {
      method: 'POST',
      body: JSON.stringify({ paused }),
    }),
  dismissDeskInvite: (sessionId: string) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/dismiss-invite`, {
      method: 'POST',
    }),
  dismissDeskSlipAlert: (sessionId: string) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/dismiss-slip`, {
      method: 'POST',
    }),
  startDeskProblemFromMistake: (
    sessionId: string,
    payload: {
      mistake_id?: number
      log_id?: number
      review_log_id?: number
      redo_mode?: 'fading_1' | 'solo_0'
      scaffold_mode?: 'fading_1' | 'solo_0'
      preset?: 'standard' | 'challenge'
    }
  ) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/start-from-mistake`, {
      method: 'POST',
      body: JSON.stringify({
        ...(payload.mistake_id ? { mistake_id: payload.mistake_id } : {}),
        ...(payload.review_log_id || payload.log_id
          ? { review_log_id: payload.review_log_id ?? payload.log_id }
          : {}),
        scaffold_mode: payload.scaffold_mode ?? payload.redo_mode ?? 'fading_1',
        ...(payload.preset ? { preset: payload.preset } : {}),
      }),
    }),
  reportDeskMisread: (sessionId: string) =>
    request<DeskSessionState>(`/desk/sessions/${sessionId}/misread`, {
      method: 'POST',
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
    request<DeskHintResponse>('/desk/hint', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  postDeskObservation: (
    sessionId: string,
    event: 'hand_occluded' | 'paper_moved' | 'visible' | 'new_stroke' | 'repeated_erase' | 'idle_tick',
    cameraToken?: string
  ) =>
    request<{
      ok?: boolean
      outcome: { action: string; kind?: string; reason?: string }
      state?: DeskSessionState
    }>(`/desk/sessions/${sessionId}/observe${cameraToken ? '?slim=1' : ''}`, {
      method: 'POST',
      headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
      body: JSON.stringify({ event }),
    }),
  finishDeskProblem: (
    sessionId: string,
    payload: { parked: boolean; park_note?: string; save_to_mistakes?: boolean }
  ) =>
    request<DeskFinishResponse>(`/desk/sessions/${sessionId}/finish-problem`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listDeskLogs: (days = 14) => request<DeskLogItem[]>(`/desk/logs?days=${days}`),
  getDeskYesterdayReview: (limit = 5, days = 14) =>
    request<DeskYesterdayReviewResponse>(`/desk/yesterday-review?limit=${limit}&days=${days}`),
  getDeskWeekendDrill: (days = 14, subject?: DeskSubject | 'all') =>
    request<DeskWeekendDrillResponse>('/desk/weekend-drill', {
      method: 'POST',
      body: JSON.stringify({
        days,
        ...(subject && subject !== 'all' ? { subject } : {}),
      }),
    }),
  getDeskWorksheetPdfUrl: (opts?: { days?: number; limit?: number; subject?: string }) => {
    const q = new URLSearchParams()
    if (opts?.days) q.set('days', String(opts.days))
    if (opts?.limit) q.set('limit', String(opts.limit))
    if (opts?.subject && opts.subject !== 'all') q.set('subject', opts.subject)
    const qs = q.toString()
    return `/api/desk/printable-worksheet.pdf${qs ? `?${qs}` : ''}`
  },
  getDeskParentWeeklySummary: () =>
    request<DeskParentWeeklySummary>('/desk/parent-weekly-summary'),
  getDeskEveningPlan: () =>
    request<DeskEveningPlanResponse>('/desk/evening-plan'),
  saveDeskEveningPlan: (payload: {
    target_finish_time: string
    items: DeskEveningPlanItem[]
    sort_easy_first?: boolean
  }) =>
    request<DeskEveningPlanResponse>('/desk/evening-plan', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  parseDeskEveningPlanPhoto: (imageB64: string) =>
    request<{ items: DeskEveningPlanItem[] }>('/desk/evening-plan/parse-photo', {
      method: 'POST',
      body: JSON.stringify({ image_b64: imageB64 }),
    }),
  listDeskTrustedCameras: () =>
    request<DeskTrustedCameraItem[]>('/desk/trusted-cameras'),
  revokeDeskTrustedCamera: (deviceId: number) =>
    request<{ ok: boolean; id: number }>(`/desk/trusted-cameras/${deviceId}`, {
      method: 'DELETE',
    }),
  scanDeskSheet: (
    sessionId: string,
    payload?: { subject?: DeskSubject; image_b64?: string }
  ) =>
    request<DeskScanSheetResponse>(`/desk/sessions/${sessionId}/scan-sheet`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  selectDeskSheetProblem: (
    sessionId: string,
    payload: {
      item_id?: string
      label?: string
      subject?: DeskSubject
      kind?: 'base' | 'hard' | 'redo'
      bbox?: [number, number, number, number] | null
      preset?: 'standard' | 'challenge'
      plan_item_id?: string
    }
  ) =>
    request<{
      ok: boolean
      problem_id: string
      revision: number
      state: DeskSessionState
    }>(`/desk/sessions/${sessionId}/select-sheet-problem`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getDeskStats: (days = 14) => request<DeskExperimentStats>(`/desk/stats?days=${days}`),
  updateDeskTransfer: (logId: number, transfer_status: 'pending' | 'step1_ok' | 'full_ok' | 'skipped') =>
    request<{ ok: boolean; id: number; transfer_status: string }>(`/desk/logs/${logId}/transfer`, {
      method: 'PATCH',
      body: JSON.stringify({ transfer_status }),
    }),
  pairDeskCamera: (code: string, client = 'web') =>
    request<DeskPairResponse>('/desk/pair', {
      method: 'POST',
      body: JSON.stringify({ code, client }),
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
    }>(
      `/desk/sessions/${sessionId}/camera-status${ackCmdId ? `?ack_cmd_id=${encodeURIComponent(ackCmdId)}` : ''}`,
      {
        headers: { 'X-Desk-Camera-Token': cameraToken },
      }
    ),
  uploadDeskPreviewFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; preview_revision: number }>(
      `/desk/sessions/${sessionId}/preview-frame`,
      {
        method: 'POST',
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64 }),
      }
    ),
  uploadDeskCleanFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; problem_id: string; revision: number; blueprint_status: string }>(
      `/desk/sessions/${sessionId}/clean-frame`,
      {
        method: 'POST',
        headers: {
          ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
          ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
        },
        body: JSON.stringify({ image_b64: imageB64 }),
      }
    ),
  uploadDeskDraftFrame: (
    sessionId: string,
    imageB64: string,
    hasNewStroke = true,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; revision: number }>(`/desk/sessions/${sessionId}/draft-frame`, {
      method: 'POST',
      headers: {
        ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
        ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
      },
      body: JSON.stringify({ image_b64: imageB64, has_new_stroke: hasNewStroke }),
    }),
  uploadDeskSheetFrame: (
    sessionId: string,
    imageB64: string,
    cameraToken?: string,
    frameRotation?: number
  ) =>
    request<{ ok: boolean; sheet_revision: number }>(`/desk/sessions/${sessionId}/sheet-frame`, {
      method: 'POST',
      headers: {
        ...(cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : {}),
        ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
      },
      body: JSON.stringify({ image_b64: imageB64 }),
    }),
  uploadDeskLiveFrameBlob: async (
    sessionId: string,
    blob: Blob,
    cameraToken: string,
    frameRotation?: number
  ) => {
    const res = await fetch(`${BASE}/desk/sessions/${sessionId}/live-frame`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Desk-Camera-Token': cameraToken,
        ...(frameRotation !== undefined ? { 'X-Desk-Frame-Rotation': String(frameRotation) } : {}),
      },
      body: blob,
    })
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      try {
        const text = await res.text()
        if (text) {
          try {
            const j = JSON.parse(text)
            msg = j.error || j.message || text
          } catch {
            msg = text
          }
        }
      } catch {
        /* ignore */
      }
      throw new ApiError(res.status, msg)
    }
    return res.json() as Promise<{ ok: boolean; live_revision: number }>
  },
  postDeskCameraTelemetry: (
    sessionId: string,
    payload: { battery_pct: number | null; charging: boolean; thermal: string },
    cameraToken?: string
  ) =>
    request<{ ok: boolean }>(`/desk/sessions/${sessionId}/camera-telemetry`, {
      method: 'POST',
      headers: cameraToken ? { 'X-Desk-Camera-Token': cameraToken } : undefined,
      body: JSON.stringify(payload),
    }),

  // ---------- 统一学习 Agent 与产品开发反馈 ----------
  agentBootstrap: () => request<AgentBootstrap>('/agent/bootstrap'),
  listAgentConversations: (limit = 25) =>
    request<{ items: AgentConversation[] }>(`/agent/conversations?limit=${limit}`),
  listAgentMessages: (conversationId: number) =>
    request<{ conversation: AgentConversation; messages: AgentMessage[] }>(
      `/agent/conversations/${conversationId}/messages`
    ),
  deleteAgentConversation: (conversationId: number) =>
    request<{ ok: boolean }>(`/agent/conversations/${conversationId}`, {
      method: 'DELETE',
    }),
  streamAgentChat: async (
    payload: {
      conversation_id?: number
      client_turn_id?: string
      message: string
      surface?: 'web' | 'mobile'
      current_route?: string
    },
    onEvent: (ev: AgentStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<void> => {
    const startedAt = Date.now()
    const res = await fetch(`${BASE}/agent/chat/stream`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal,
    })
    recordNetworkBreadcrumb({
      method: 'POST',
      path: `${BASE}/agent/chat/stream`,
      status: res.status,
      duration_ms: Date.now() - startedAt,
    })
    if (!res.ok) {
      maybeNotifyUnauthorized(res.status, '/agent/chat/stream')
      throw new ApiError(res.status, await parseErrorMessage(res))
    }
    const reader = res.body?.getReader()
    if (!reader) {
      throw new Error('浏览器不支持流式响应读取')
    }
    const decoder = new TextDecoder('utf-8')
    let buf = ''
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
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const blocks = buf.split(/\r?\n\r?\n/)
      buf = blocks.pop() ?? ''
      for (const b of blocks) {
        if (b.trim()) dispatchBlock(b)
      }
    }
    buf += decoder.decode()
    if (buf.trim()) dispatchBlock(buf)
  },
  confirmWriteIntent: (intentId: string) =>
    request<{ ok: boolean; intent_id: string; status: 'confirmed'; receipt: Record<string, any> }>(
      `/agent/write-intents/${encodeURIComponent(intentId)}/confirm`,
      { method: 'POST' }
    ),
  cancelWriteIntent: (intentId: string) =>
    request<{ ok: boolean; intent_id: string; status: 'cancelled' }>(
      `/agent/write-intents/${encodeURIComponent(intentId)}/cancel`,
      { method: 'POST' }
    ),
  submitDevFeedback: (payload: Record<string, any>) =>
    request<DevFeedbackItem>('/dev-feedback', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listMyDevFeedback: (limit = 20) =>
    request<{ items: DevFeedbackItem[] }>(`/dev-feedback/mine?limit=${limit}`),
  replyDevFeedback: (
    feedbackId: number,
    payload: { action: 'reply' | 'confirm_plan' | 'reopen'; text?: string }
  ) =>
    request<DevFeedbackItem>(`/dev-feedback/${feedbackId}/reply`, {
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

// ---------- Coach (P6) types ----------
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

// ---------- Guardian (P7) types ----------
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

// ---------- Reflector types ----------
export type ReflectorQuestion = {
  question: string
  trigger: string
  source_table: string
  source_id: number
  llm: 'llm' | 'fallback'
}

// ---------- Feynman types ----------
export type FeynmanSourceTable = 'mistakes' | 'practice_items' | 'manual'

export type FeynmanUnderstood = 'understood' | 'mechanical' | 'confused'

export type FeynmanAssessment = {
  understood: FeynmanUnderstood
  weak_points: string[]
  confidence: number
  topic: string
}

export type FeynmanMessage = {
  role: 'ai' | 'student'
  content: string
  ts?: string
}

export type FeynmanSourceContext = {
  subject: string
  question: string
  knowledge_point?: string
  image_url?: string | null
}

export type FeynmanStartResponse = {
  session_id: number
  opening_question: string
  topic_seed: string
  max_turns: number
  reused?: boolean
  source_context?: FeynmanSourceContext | null
}

export type FeynmanTurnResponse = {
  session_id: number
  next_question: string | null
  finished: boolean
  turn_count: number
  assessment: FeynmanAssessment | null
}

export type FeynmanFinishResponse = {
  finished: true
  abandoned?: boolean
  assessment?: FeynmanAssessment
}

export type FeynmanSessionSummary = {
  id: number
  source_table: FeynmanSourceTable | null
  source_id: number | null
  topic_seed: string | null
  status: 'in_progress' | 'finished' | 'abandoned' | string
  turn_count: number
  assessment: FeynmanAssessment | null
  created_at: string
  finished_at: string | null
  manual_subject: string | null
  manual_knowledge_point: string | null
}

export type FeynmanSessionDetail = FeynmanSessionSummary & {
  conversation: FeynmanMessage[]
  source_context?: FeynmanSourceContext | null
}

export type RecentFeynmanKp = {
  subject: string
  knowledge_point: string
  session_count: number
  last_spoken_at: string
  last_understood: boolean
}

// ---------- Profile types ----------
export type KnowledgePoint = {
  mastery: number
  confidence: number
  last_practiced_at: string | null
  practice_count: number
  locked_by_user?: boolean
}

export type ErrorPattern = {
  id?: string
  subject?: string | null
  description?: string
  occurrences?: number
  confidence?: number
  trend?: 'new' | 'rising' | 'stable' | 'weakening' | string
  first_seen?: string | null
  last_seen?: string | null
}

export type CognitiveStyle = {
  best_time_window?: string | null
  hint_usage_pattern?: string | null
  ideal_session_length?: string | null
  [k: string]: any
}

export type Engagement = {
  score_7d?: number
  checkin_rate_7d?: number
  avg_session_minutes_7d?: number
  active_days_7d?: number
  trend?: string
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

export type StudentProfile = {
  schema_version?: number | string
  computed_at?: string
  data_window_days?: number
  knowledge?: Record<string, Record<string, KnowledgePoint>>
  error_patterns?: ErrorPattern[]
  cognitive_style?: CognitiveStyle
  engagement?: Engagement
  self_narrative?: string
  user_corrections_count?: number
  agent_strategies?: AgentStrategies
}

export type MyProfileResponse =
  | {
      exists: false
      message?: string
    }
  | {
      exists: true
      version: number
      computed_at: string | null
      source_summary: string | null
      build_method: string | null
      build_cost_usd: number | null
      is_monthly_snapshot: boolean
      profile: StudentProfile
      viewer_role: 'self' | 'parent'
      can_edit: boolean
    }

export type ProfileHistoryItem = {
  version: number
  source_summary: string | null
  build_method: string | null
  is_monthly_snapshot: boolean
  created_at: string
}

export type ProfileVersionResponse = {
  version: number
  source_summary: string | null
  is_monthly_snapshot: boolean
  created_at: string
  profile: StudentProfile
}

export type ProfileCorrection = {
  id: number
  field_path: string
  action: 'dismiss' | 'lock_value' | 'reset'
  value_json: string | null
  reason: string | null
  created_at: string
}

export type ProfileCorrectionInput =
  | { field_path: string; action: 'dismiss'; reason?: string }
  | { field_path: string; action: 'lock_value'; value: number; reason?: string }
  | { field_path: string; action: 'reset' }

// ---------- Curator types ----------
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

// ---------- Tutor Agent types ----------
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

export type AgentAction = {
  id: number
  suggestion_id?: number | string
  kind?: string
  wording?: string
  response?: string
  created_at: string
  [k: string]: any
}

export type NextAction = {
  kind: 'mistake' | 'practice' | 'task' | string
  title: string
  description: string
  cta_label: string
  cta_path: string
  subject?: string | null
  knowledge_point?: string | null
  estimated_minutes?: number | null
  exam_id?: number | null
  source_mistake_id?: number | null
  practice_set_id?: number | null
  task_id?: number | null
  reason?: {
    primary?: string
    evidence?: string
    confidence?: string
    [key: string]: any
  } | null
}

// ---------- Desk Copilot (下一笔) types ----------
export type DeskSubject = '数学' | '科学'
export type DeskCameraExposure = 'anti_glare' | 'standard' | 'bright'

export type DeskCameraTelemetry = {
  battery_pct: number | null
  charging: boolean
  thermal: 'nominal' | 'fair' | 'serious' | 'critical' | string
  lan_preview_url?: string | null
  updated_at?: number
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

export type DeskVerificationResult = {
  verdict: 'correct' | 'minor_slip' | 'needs_rethink' | 'incomplete' | 'unclear'
  feedback: string
  first_issue_line?: string
  draft_region?: DeskRegion | null
  ts: number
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

export type DeskRegion = {
  label: string
  bbox: [number, number, number, number]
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

export type DeskProblemExtract = {
  topic_tag: string
  difficulty_tier: string
  problem_text: string
  given_conditions: string[]
  target_question: string
  condition_regions: DeskRegion[]
  legible: boolean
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

export type DeskCameraSettings = {
  zoom: 1 | 1.5 | 2
  rotation: 0 | 90 | 180 | 270
  dim_screen: boolean
  exposure?: DeskCameraExposure
  live_view?: boolean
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

export type DeskTrustedCameraItem = {
  id: number
  device_name: string
  client_type: string
  created_at: string
  last_seen_at: string | null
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

export type DeskSessionState = {
  session_id: string
  experiment_mode: 'A_timer' | 'B_vision'
  default_subject?: DeskSubject
  sleep_guard_enabled: boolean
  sleep_guard_hour: number
  sleep_guard_active: boolean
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

export type DeskExperimentStats = {
  days: number
  overall: DeskStatsBucket
  A_timer: DeskStatsBucket
  B_vision: DeskStatsBucket
}

export type DeskPairResponse = {
  session_id: string
  camera_token: string
  experiment_mode: 'A_timer' | 'B_vision'
  problem: DeskProblemState | null
}

export type DeskFinishResponse = {
  ok: boolean
  log_id: number
  saved_mistake_id: number | null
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
  summary: {
    problem_label: string
    subject?: DeskSubject
    topic_tag: string
    duration_sec: number
    hints_count: number
    misread_count: number
    parked: boolean
    park_note: string
    stuck_reason_label?: string
    transfer_prompt: string
  }
}

export type DeskLogItem = {
  id: number
  study_date: string
  subject?: DeskSubject
  experiment_mode: 'A_timer' | 'B_vision'
  problem_label: string
  topic_tag: string | null
  duration_sec: number
  hints_count: number
  misread_count: number
  parked: number
  park_note: string | null
  stuck_reason_label?: string
  clean_image_url?: string | null
  transfer_prompt: string | null
  transfer_status: 'pending' | 'step1_ok' | 'full_ok' | 'skipped'
  saved_mistake_id: number | null
  created_at: string
}
