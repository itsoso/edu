import React, { useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import Svg, { Path, Rect } from 'react-native-svg'
import QRCode from 'qrcode'

type Props = {
  value: string
  size?: number
}

/**
 * 纯 JS 矩阵 + 单 Path react-native-svg 矢量二维码（零 DOM/Canvas 依赖）.
 *
 * 将所有深色模块按行游程合并为 1 条 <Path>，把原生 SVG 节点从 ~550 个 <Rect> 降为 1 个，
 * 彻底消除 iPad Pro 渲染与轮询重绘卡顿。
 */
export function buildQrPathData(value: string, quiet = 2): { viewSize: number; pathData: string } | null {
  if (!value) return null
  try {
    const qr = QRCode.create(value, { errorCorrectionLevel: 'M' })
    const count = qr.modules.size
    const segments: string[] = []
    for (let y = 0; y < count; y++) {
      let x = 0
      while (x < count) {
        if (!qr.modules.get(x, y)) {
          x += 1
          continue
        }
        const startX = x
        while (x < count && qr.modules.get(x, y)) {
          x += 1
        }
        const run = x - startX
        segments.push(`M${startX + quiet} ${y + quiet}h${run}v1h-${run}z`)
      }
    }
    if (segments.length === 0) return null
    return { viewSize: count + quiet * 2, pathData: segments.join('') }
  } catch {
    return null
  }
}

const QrCodeSvg = React.memo(function QrCodeSvg({ value, size = 160 }: Props) {
  const qr = useMemo(() => buildQrPathData(value, 2), [value])

  if (!qr) return null

  return (
    <View style={[styles.wrap, { width: size + 16, height: size + 16 }]}>
      <Svg width={size} height={size} viewBox={`0 0 ${qr.viewSize} ${qr.viewSize}`}>
        <Rect x={0} y={0} width={qr.viewSize} height={qr.viewSize} fill="#ffffff" />
        {qr.pathData ? <Path d={qr.pathData} fill="#0c1f1b" /> : null}
      </Svg>
    </View>
  )
})

export default QrCodeSvg

const styles = StyleSheet.create({
  wrap: {
    backgroundColor: '#ffffff',
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
})
