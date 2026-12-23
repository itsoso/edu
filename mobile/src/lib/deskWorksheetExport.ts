import Share from 'react-native-share'
import { api } from './api'
import { deskCameraNative } from './deskCameraNative'

export type ExportWorksheetResult =
  | { ok: true; count: number; pages: number; filename: string }
  | { ok: false; empty?: boolean; message: string }

/**
 * 一键导出「周末错题纯净 A4 重做卷 PDF」并调起 iOS 系统分享/AirPrint 面板。
 * 零原稿涂鸦、零答案剧透，保留充足白纸演算区，直接点「打印」即可通过家用打印机出纸。
 */
export async function exportPrintableWorksheetPdf(opts?: {
  days?: number
  subject?: string
  limit?: number
}): Promise<ExportWorksheetResult> {
  if (!deskCameraNative.supportsSaveTempFile()) {
    return { ok: false, message: '当前环境暂不支持原生 PDF 导出，请在 iPad / iPhone App 中使用' }
  }
  const res = await api.downloadDeskPrintableWorksheetBase64({
    days: opts?.days ?? 14,
    subject: opts?.subject,
    limit: opts?.limit ?? 6,
  })
  if (!res?.ok || !res.pdf_base64 || (res.count ?? 0) <= 0) {
    return {
      ok: false,
      empty: true,
      message: '近 14 天暂无未掌握错题可导出重做卷，继续保持！',
    }
  }
  const saved = await deskCameraNative.saveBase64TempFile(
    res.pdf_base64,
    res.filename || 'weekend_redo_worksheet.pdf'
  )
  try {
    await Share.open({
      url: saved.uri,
      type: 'application/pdf',
      title: res.title || '周末错题纯净 A4 重做卷',
      filename: res.filename?.replace(/\.pdf$/i, '') || 'weekend_redo_worksheet',
      failOnCancel: false,
    })
  } finally {
    // 延迟 90 秒再清理临时 PDF，确保 AirPrint / 隔空投送后台完成文件读取
    const timer = setTimeout(() => {
      deskCameraNative.cleanupTempFile(saved.uri)
    }, 90000)
    if (typeof (timer as any)?.unref === 'function') {
      ;(timer as any).unref()
    }
  }
  return {
    ok: true,
    count: res.count,
    pages: res.pages ?? Math.max(1, Math.ceil(res.count / 2)),
    filename: res.filename,
  }
}
