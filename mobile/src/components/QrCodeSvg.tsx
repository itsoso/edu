import React, { useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import Svg, { Rect } from 'react-native-svg'
import QRCode from 'qrcode'

type Props = {
  value: string
  size?: number
}

/**
 * 纯 JS 矩阵 + react-native-svg 矢量二维码（零 DOM/Canvas 依赖）
 */
export default function QrCodeSvg({ value, size = 160 }: Props) {
  const matrix = useMemo(() => {
    if (!value) return null
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' })
      const count = qr.modules.size
      const cells: Array<{ x: number; y: number }> = []
      for (let y = 0; y < count; y++) {
        for (let x = 0; x < count; x++) {
          if (qr.modules.get(x, y)) {
            cells.push({ x, y })
          }
        }
      }
      return { count, cells }
    } catch {
      return null
    }
  }, [value])

  if (!matrix) return null

  const quiet = 2
  const viewSize = matrix.count + quiet * 2

  return (
    <View style={[styles.wrap, { width: size + 16, height: size + 16 }]}>
      <Svg width={size} height={size} viewBox={`0 0 ${viewSize} ${viewSize}`}>
        <Rect x={0} y={0} width={viewSize} height={viewSize} fill="#ffffff" />
        {matrix.cells.map((c) => (
          <Rect
            key={`${c.x}_${c.y}`}
            x={c.x + quiet}
            y={c.y + quiet}
            width={1}
            height={1}
            fill="#0c1f1b"
          />
        ))}
      </Svg>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: {
    backgroundColor: '#ffffff',
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
})
