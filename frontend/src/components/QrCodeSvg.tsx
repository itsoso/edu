import { useEffect, useState } from 'react'
import QRCode from 'qrcode'

type Props = {
  value: string
  size?: number
}

/** 轻量标准 QR Code SVG 渲染组件 (供 iPhone 17 Pro Max 扫码一秒接入 /desk/camera) */
export default function QrCodeSvg({ value, size = 148 }: Props) {
  const [svg, setSvg] = useState<string>('')

  useEffect(() => {
    if (!value) {
      setSvg('')
      return
    }
    let active = true
    void QRCode.toString(value, {
      type: 'svg',
      width: size,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0e241f',
        light: '#eef6ee',
      },
    })
      .then((out) => {
        if (active) setSvg(out)
      })
      .catch(() => {
        if (active) setSvg('')
      })
    return () => {
      active = false
    }
  }, [value, size])

  if (!svg) return null
  return (
    <div
      className="mx-auto inline-block overflow-hidden rounded-2xl border border-[#2c5e52] bg-[#eef6ee] p-2 shadow-sm"
      style={{ width: size + 16, height: size + 16 }}
      aria-label="iPhone 配对二维码"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
